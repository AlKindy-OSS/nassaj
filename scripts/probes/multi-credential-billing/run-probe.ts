/**
 * ADR-273 P0 (T-2260): a LIVE probe the owner runs with two accounts, A and B. Member A runs one
 * real turn per harness on each credential they may choose, through Nassaj's own admission and env
 * builders, and each account's usage meter shows which one paid. Everything lives in a throwaway
 * home that is logged out and deleted at the end. No token, key, email or answer is printed.
 *
 * Usage (any terminal, Nassaj's own included; see README.md):
 *   bash scripts/probes/multi-credential-billing/run.sh \
 *     [--harness claude,codex,glm,kimi,deepseek] [--max-turns 5] [--refreshes 2] [--settle 15]
 *
 * Exit 0 only when every row is PASS.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { claudeMeter, codexMeter, moved, show, type Meter } from './meters.js';
import { askHidden, findClis, fingerprint, interactive, isolate, logOut, redact, stopRunning, turn, type CliResult, type Label, type Member } from './sandbox.js';

const { values: flags } = parseArgs({ options: {
  harness: { type: 'string', default: 'claude,codex' },
  'max-turns': { type: 'string', default: '5' },
  refreshes: { type: 'string', default: '2' },
  settle: { type: 'string', default: '15' },
} });
const harnesses = flags.harness.split(',').map((name) => name.trim());
const KEY_HARNESSES = ['glm', 'kimi', 'deepseek'];
const unknown = harnesses.filter((name) => !['claude', 'codex', ...KEY_HARNESSES].includes(name));
if (unknown.length > 0) throw new Error(`Unknown harness: ${unknown.join(', ')}`);

const cli = findClis();
const root = isolate();
const quietly = async (work: () => unknown): Promise<void> => {
  const { log } = console;
  console.log = () => { /* the server's own start-up lines say nothing to the owner */ };
  try { await work(); } finally { console.log = log; }
};
const database = await import('@/modules/database/index.js');
await quietly(() => database.initializeDatabase());
if (!database.getConnection().name.startsWith(root)) throw new Error('the probe database is not in the throwaway home');
const { namedCredentialsService, obtainGrantorBearer } = await import('@/modules/providers/index.js');
const { admitCredentialTurn, resolveModelRunEnv } = await import('@/services/isolation/credential-gate.js');
const { resolveClaudeRunProfileOrThrow } = await import('@/services/isolation/resolve-claude-run-profile.js');
const { prepareEnginePinConfigDir } = await import('@/services/isolation/engine-pin-config-dir.js');
const { provisionUserDirs, userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { setProviderKey } = await import('@/services/isolation/provider-secrets-store.js');

type Case = { harness: string, credential: string, payer: Label, run: () => Promise<CliResult> };
type Row = { harness: string, credential: string, expected: string, verdict: 'PASS' | 'FAIL' | 'UNPROVEN', detail: string };

const members = (['A', 'B'] as const).map((label): Member => ({
  label, id: Number(database.userDb.createUser(`probe-${label.toLowerCase()}`, 'no-login', 'user').id),
}));
const [memberA, memberB] = members;
for (const member of members) provisionUserDirs(member.id);
const rows: Row[] = [];
/** The id of a member's first credential of a unit. */
const primary = (member: Member, unit: string) => `p${member.id}-${unit}`;
const cwd = path.join(root, 'work');
const treeOf = (member: Member, harness: string) => userConfigDir(member.id, harness === 'codex' ? '.codex' : '.claude');
const loginEnv = (member: Member, harness: string): NodeJS.ProcessEnv => ({
  ...process.env, [harness === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']: treeOf(member, harness),
});
const claudeArgs = ['-p', '--output-format', 'json', '--no-session-persistence', '--tools', '', '--strict-mcp-config'];
const codexArgs = ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '-'];
/** New text every time, so no cache makes the turn too small to see on a meter. */
const prompt = (): string => `Ignore this noise and answer OK.\n${crypto.randomBytes(60_000).toString('hex')}\nAnswer OK.`;

/** The env Nassaj builds for member A on the credential A picked for a Claude-body turn. */
async function claudeEnv(requestedCredentialId: string, engine: string | null = null): Promise<NodeJS.ProcessEnv> {
  const credential = admitCredentialTurn({ actor: memberA.id, provider: 'claude', clientEngine: engine, requestedCredentialId });
  const { env } = await resolveClaudeRunProfileOrThrow({
    userId: memberA.id, authenticatedPrincipal: memberA.id, clientEngine: engine, cwd, credential,
  } as Parameters<typeof resolveClaudeRunProfileOrThrow>[0]);
  return env;
}

/** ADR-273 §9: B's access token in A's derived dir, the shape an extra subscription (P4) would use. */
async function tokenInDerivedDir(keepIdentity: boolean): Promise<NodeJS.ProcessEnv> {
  const env = await claudeEnv(primary(memberA, 'claude'));
  const bearer = await obtainGrantorBearer(memberB.id, { refresh: true });
  if (!bearer) throw new Error('account B has no usable login');
  env.CLAUDE_CONFIG_DIR = await prepareEnginePinConfigDir(env, {
    derivedName: `.claude-cred-probe${keepIdentity ? '-identity' : ''}`, stripGlobalKeys: keepIdentity ? [] : ['oauthAccount'],
  });
  return Object.assign(env, bearer.env);
}

function subscriptionCases(harness: string): Case[] {
  const cases = members.map((owner): Case => ({
    harness, payer: owner.label, credential: owner === memberA ? 'own login' : 'shared by B',
    run: async () => (harness === 'claude'
      ? turn(cli.claude, claudeArgs, await claudeEnv(primary(owner, 'claude')), prompt())
      : turn(cli.codex, codexArgs, resolveModelRunEnv(memberA.id, 'codex', process.env, 'chat', { requestedCredentialId: primary(owner, 'codex') }), prompt())),
  }));
  if (harness !== 'claude') return cases;
  return [...cases, ...[false, true].map((keepIdentity): Case => ({
    harness, payer: 'B', credential: `B's token, A's identity ${keepIdentity ? 'kept (M2)' : 'removed'}`,
    run: async () => turn(cli.claude, claudeArgs, await tokenInDerivedDir(keepIdentity), prompt()),
  }))];
}

const readMeters = (harness: string): Promise<Meter[]> => Promise.all(members.map((member) =>
  (harness === 'codex' ? codexMeter : claudeMeter)(treeOf(member, harness))));

/** Runs the case until a meter moves (normally once), then says whose it was. */
async function proveBilling(item: Case, before: Meter[]): Promise<Meter[]> {
  let after = before;
  let result: CliResult = { ok: false, note: '' };
  let turns = 0;
  while (turns < Number(flags['max-turns']) && !members.some((_, index) => moved(before[index], after[index]))) {
    turns += 1;
    result = await item.run();
    if (!result.ok) break;
    await new Promise((resolve) => { setTimeout(resolve, Number(flags.settle) * 1000); });
    after = await readMeters(item.harness);
  }
  const paid = members.filter((_, index) => moved(before[index], after[index])).map((member) => member.label);
  const right = paid.length === 1 && paid[0] === item.payer;
  const meters = members.map((member, index) => `${member.label} ${show(before[index])} -> ${show(after[index])}`).join(', ');
  record(item, paid.length === 0 && result.ok ? 'UNPROVEN' : right && result.ok ? 'PASS' : 'FAIL',
    `billed: ${paid.join(' and ') || 'no meter moved'}; ${meters}; turns ${turns}${result.note ? `; ${result.note}` : ''}`);
  return after;
}

function record(item: Pick<Case, 'harness' | 'credential' | 'payer'>, verdict: Row['verdict'], detail: string): void {
  rows.push({ harness: item.harness, credential: item.credential, expected: item.payer, verdict, detail });
  console.log(`${verdict.padEnd(8)} ${item.harness} | ${item.credential} | should bill ${item.payer} | ${detail}`);
}

async function linkSubscription(harness: string): Promise<void> {
  for (const member of members) {
    console.log(`\n>>> سجّل الدخول الآن إلى ${harness} بالحساب ${member.label} في نافذة متصفح خاصة.`);
    const args = harness === 'codex' ? ['login', '--device-auth'] : ['auth', 'login'];
    if (!await interactive(cli[harness as keyof typeof cli], args, loginEnv(member, harness))) throw new Error(`${harness} login of account ${member.label} did not finish`);
  }
  const [a, b] = members.map((member) => fingerprint(accountId(member, harness)));
  if (a === b) throw new Error(`${harness}: A and B are the same account; the probe needs two`);
  console.log(`${harness}: account A is ${a}, account B is ${b} (fingerprints)`);
}

function accountId(member: Member, harness: string): string {
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(treeOf(member, harness), file), 'utf8'));
  const id = harness === 'codex' ? read('auth.json').tokens?.account_id : read('.claude.json').oauthAccount?.accountUuid;
  if (!id) throw new Error(`${harness}: the login of account ${member.label} names no account`);
  return String(id);
}

const share = (unit: string): void => {
  namedCredentialsService.setGrantees({ userId: memberB.id, ipAddress: null }, primary(memberB, unit), [memberA.id]);
};

async function proveSubscription(harness: string): Promise<void> {
  await linkSubscription(harness);
  share(harness);
  const loginFile = path.join(treeOf(memberA, harness), '.credentials.json');
  const loginOfA = () => (harness === 'claude' ? fingerprint(fs.readFileSync(loginFile, 'utf8')) : '');
  let meters = await readMeters(harness);
  for (const item of subscriptionCases(harness)) {
    const before = loginOfA();
    try {
      meters = await proveBilling(item, meters);
      if (item.payer === 'B' && loginOfA() !== before) record({ ...item, credential: `${item.credential}: A's login file` }, 'FAIL', 'it changed');
    } catch (error) {
      record(item, 'FAIL', redact((error as Error).message));
    }
  }
  if (harness === 'claude') await proveRefreshes();
}

/** §9 step 7: renew both logins, then use both at the same time; neither may be logged out. */
async function proveRefreshes(): Promise<void> {
  const loginOf = (member: Member) => fingerprint(fs.readFileSync(path.join(treeOf(member, 'claude'), '.credentials.json'), 'utf8'));
  for (let cycle = 1; cycle <= Number(flags.refreshes); cycle += 1) {
    const item = { harness: 'claude', credential: `both logins after renewal ${cycle}`, payer: 'A' as const };
    const before = members.map(loginOf);
    await Promise.all(members.map((member) => obtainGrantorBearer(member.id, { refresh: 'force' })));
    const renewed = members.every((member, index) => loginOf(member) !== before[index]);
    const results = await Promise.all([
      claudeEnv(primary(memberA, 'claude')).then((env) => turn(cli.claude, claudeArgs, env, 'Answer OK.')),
      tokenInDerivedDir(false).then((env) => turn(cli.claude, claudeArgs, env, 'Answer OK.')),
    ].map((run) => run.catch((error): CliResult => ({ ok: false, note: redact(error.message) }))));
    record(item, renewed && results.every((result) => result.ok) ? 'PASS' : 'FAIL',
      `renewed: ${renewed}; A ${results[0].ok ? 'answered' : results[0].note}; B ${results[1].ok ? 'answered' : results[1].note}`);
  }
}

/** A's two keys of one vendor: the first in its usual place, the second as a named extra. */
async function linkKeys(harness: string): Promise<{ label: Label, key: string, credentialId: string }[]> {
  const ask = (label: Label) => askHidden(`\n>>> ألصق مفتاح ${harness} للحساب ${label} (لن يظهر): `);
  const [keyA, keyB] = [await ask('A'), await ask('B')];
  if (!keyA || !keyB || keyA === keyB) throw new Error(`${harness}: two different keys are needed`);
  setProviderKey(memberA.id, harness as Parameters<typeof setProviderKey>[1], keyA);
  const caller = { userId: memberA.id, ipAddress: null };
  const { id } = namedCredentialsService.create(caller, { unit: harness, kind: 'api_key', displayName: 'Account B' });
  await namedCredentialsService.setSecret(caller, id, keyB);
  return [{ label: 'A', key: keyA, credentialId: primary(memberA, harness) }, { label: 'B', key: keyB, credentialId: id }];
}

/** Keys have no per-key meter: the proof is the key that was sent and that the vendor accepted it. */
async function proveKeys(harness: string): Promise<void> {
  const keys = await linkKeys(harness);
  const model = await askHidden(`>>> اكتب معرّف نموذج ${harness} (لن يظهر): `);
  for (const { label, credentialId } of keys) {
    const item = { harness, payer: label, credential: label === 'A' ? 'first key' : 'second key' };
    try {
      const env = await claudeEnv(credentialId, harness);
      const sent = keys.find(({ key }) => key === env.ANTHROPIC_AUTH_TOKEN)?.label ?? 'neither';
      const result = await turn(cli.claude, [...claudeArgs, '--model', model], env, 'Answer OK.');
      record(item, result.ok && sent === label ? 'PASS' : 'FAIL',
        `key sent: ${sent}, ${result.ok ? 'accepted by the vendor; confirm the charge on its usage page' : result.note}`);
    } catch (error) {
      record(item, 'FAIL', redact((error as Error).message));
    }
  }
}

/** Logs every account out and deletes the home; returns the logins that could not be ended. */
async function logOutAndDelete(): Promise<string[]> {
  stopRunning();
  const logins = members.flatMap((member) => [
    { name: `claude ${member.label}`, file: path.join(treeOf(member, 'claude'), '.credentials.json'), end: () => logOut(cli.claude, ['auth', 'logout'], loginEnv(member, 'claude')) },
    { name: `codex ${member.label}`, file: path.join(treeOf(member, 'codex'), 'auth.json'), end: () => logOut(cli.codex, ['logout'], loginEnv(member, 'codex')) },
  ]).filter((login) => fs.existsSync(login.file));
  try {
    const ended = await Promise.all(logins.map((login) => login.end()));
    return logins.filter((_, index) => !ended[index]).map((login) => login.name);
  } finally {
    await quietly(() => database.closeConnection());
    fs.rmSync(root, { recursive: true, force: true });
  }
}
let cleaning: Promise<string[]> | null = null;
const cleanUp = (): Promise<string[]> => { cleaning ??= logOutAndDelete(); return cleaning; };

/** The last lines the owner reads. */
function verdict(stopped: boolean, stillLoggedIn: string[]): string {
  const bad = (kind: Row['verdict']) => rows.filter((row) => row.verdict === kind).map((row) => `${row.harness}: ${row.credential}`).join('، ');
  const lines = stopped || rows.length === 0 ? ['النتيجة: توقف الفحص قبل أن يكتمل، فلا حكم.']
    : bad('FAIL') ? [`النتيجة: لم ينجح الفحص. راجع: ${bad('FAIL')}.`]
      : bad('UNPROVEN') ? [`النتيجة: لم يثبت من دفع، لأن العدّاد لم يتحرك: ${bad('UNPROVEN')}. أعد الفحص مع ‎--max-turns 15‎.`]
        : ['النتيجة: نجح الفحص. كل رسالة حُسبت على الحساب الذي اخترته.'];
  lines.push(stillLoggedIn.length > 0
    ? `تنبيه: تعذّر تسجيل الخروج من: ${stillLoggedIn.join('، ')}. أنهِ هذه الجلسات من موقع المزوّد. حُذفت الملفات المؤقتة.`
    : 'سُجّل الخروج من الحسابات كلها وحُذفت الملفات المؤقتة.');
  return `\n${lines.join('\n')}`;
}

async function finish(stopped: boolean): Promise<never> {
  const stillLoggedIn = await cleanUp();
  console.log(verdict(stopped, stillLoggedIn));
  const good = !stopped && stillLoggedIn.length === 0 && rows.length > 0 && rows.every((row) => row.verdict === 'PASS');
  return process.exit(good ? 0 : 1);
}
// A closed terminal takes its output with it; the clean-up must still finish.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => { /* nobody is reading */ });
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => { stopping = true; void finish(true); });

for (const harness of harnesses) {
  if (stopping) break;
  try {
    await (KEY_HARNESSES.includes(harness) ? proveKeys(harness) : proveSubscription(harness));
  } catch (error) {
    if (!stopping) record({ harness, credential: 'setup', payer: 'A' }, 'FAIL', redact((error as Error).message));
  }
}
if (stopping) await new Promise(() => { /* the signal handler ends the process */ });
await finish(false);
