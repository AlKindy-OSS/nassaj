/**
 * B-1915 / ADR-248 Decision 3 — LIVE interop probe: the real Claude CLI and
 * Nassaj's refresher (claude-credential-refresher.ts) sharing one throwaway
 * CLAUDE_CONFIG_DIR, against a stub token endpoint with refresh-token rotation
 * (stub-proxy.mjs). No real token, account or network endpoint is used.
 *
 * Usage (from the repo root):
 *   tsx --tsconfig server/tsconfig.json scripts/probes/claude-refresh-interop/run-probe.ts \
 *     [--cli 2.1.325] [--scenarios solo,a,a2,b,c,d1,d2] [--n 20] [--keep]
 *
 * Prints one JSON line per scenario run and a summary. Exit 0 only when every
 * scenario passed. See README.md for the scenarios and their pass criteria.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// @ts-expect-error plain ESM helper without types
import { startStubProxy } from './stub-proxy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const LOCK = '.oauth_refresh.lock';
const STALE_WAIT_MS = 62_000;

type Args = { cli: string; scenarios: string[]; n: number; keep: boolean };

function parseArgs(argv: string[]): Args {
  const value = (flag: string, fallback: string) => {
    const index = argv.indexOf(flag);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  return {
    cli: value('--cli', '2.1.325'),
    scenarios: value('--scenarios', 'solo,a,a2,b,c,d1,d2').split(','),
    n: Number(value('--n', '20')),
    keep: argv.includes('--keep'),
  };
}

const args = parseArgs(process.argv.slice(2));
const CLI_BIN = path.join(os.userInfo().homedir, '.local', 'share', 'claude', 'versions', args.cli);
if (!/^\d+\.\d+\.\d+$/.test(args.cli) || !fs.existsSync(CLI_BIN)) throw new Error(`CLI ${args.cli} not installed`);

const ROOT = fs.mkdtempSync('/var/tmp/nassaj-refresh-probe-');
process.env.DATABASE_PATH = path.join(ROOT, 'probe-db.sqlite');
const database = await import('../../../server/modules/database/index.js');
await database.initializeDatabase();
const { refreshClaudeCredential } = await import('../../../server/modules/providers/services/claude-credential-refresher.js');
const { probeRefreshLockProtocol } = await import('../../../server/modules/providers/services/claude-refresh-lock-capability.js');

const stub = await startStubProxy(fs.mkdtempSync(path.join(ROOT, 'certs-')));
const children = new Set<ChildProcess>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const fp = (token: unknown) => (typeof token === 'string' && token
  ? crypto.createHash('sha256').update(token).digest('hex').slice(0, 12) : null);

type Run = { dir: string; cfg: string; cred: string; seeded: { accessToken: string; refreshToken: string } };

/** A fresh config dir holding a fake /login credential that expires in 4 minutes. */
function newRun(label: string): Run {
  stub.resetRun();
  const dir = fs.mkdtempSync(path.join(ROOT, `${label}-`));
  const cfg = path.join(dir, 'cfg');
  for (const sub of ['cfg', 'home', 'work']) fs.mkdirSync(path.join(dir, sub), { mode: 0o700 });
  const seeded = stub.book.seed();
  const cred = path.join(cfg, '.credentials.json');
  fs.writeFileSync(cred, JSON.stringify({
    claudeAiOauth: {
      ...seeded,
      expiresAt: Date.now() + 4 * 60_000,
      scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'],
      subscriptionType: 'max',
    },
  }, null, 2), { mode: 0o600 });
  return { dir, cfg, cred, seeded };
}

type CliRun = { child: ChildProcess; done: Promise<{ code: number | null; signal: string | null; ms: number; stderrTail: string }> };

/** The real CLI, `-p` with a trivial prompt, cwd and HOME inside the run dir, a clean env. */
function spawnCli(run: Run): CliRun {
  const started = Date.now();
  const child = spawn(CLI_BIN, ['-p', 'say ok', '--max-turns', '1', '--debug-file', path.join(run.dir, 'cli-debug.txt')], {
    cwd: path.join(run.dir, 'work'),
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: path.join(run.dir, 'home'),
      CLAUDE_CONFIG_DIR: run.cfg,
      HTTPS_PROXY: stub.proxyUrl,
      NODE_EXTRA_CA_CERTS: stub.caPath,
      NO_PROXY: '',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let stderr = '';
  child.stdout?.on('data', (chunk) => { stderr += chunk; });
  child.stderr?.on('data', (chunk) => { stderr += chunk; });
  const killer = setTimeout(() => child.kill('SIGKILL'), 90_000);
  const done = new Promise<{ code: number | null; signal: string | null; ms: number; stderrTail: string }>((resolve) => {
    child.on('exit', (code, signal) => {
      clearTimeout(killer);
      children.delete(child);
      resolve({ code, signal, ms: Date.now() - started, stderrTail: stderr.slice(-300).replace(/probe-(at|rt)-\S+/g, '<token>') });
    });
  });
  return { child, done };
}

const exchangeViaStub = async (refreshToken: string) => {
  const response = await fetch(stub.nassajTokenUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: refreshToken }),
  });
  const body = await response.json() as Record<string, unknown>;
  if (response.status !== 200) throw new Error(`exchange failed: ${String(body.error)}`);
  return {
    accessToken: String(body.access_token),
    refreshToken: String(body.refresh_token),
    expiresAt: Date.now() + Number(body.expires_in) * 1000,
  };
};

/**
 * Nassaj's refresher, called as the server calls it. The proven-version gate
 * is fed the listed version on purpose: the probe measures the lock protocol
 * against the CLI under test (args.cli), which is what the gate stands for.
 */
async function nassajRefresh(run: Run, lockWaitMs = 30_000) {
  const started = Date.now();
  try {
    const result = await refreshClaudeCredential(run.cred, { ...run.seeded, expiresAt: null }, {
      lockProtocol: () => probeRefreshLockProtocol(CLI_BIN), exchange: exchangeViaStub, lockWaitMs, pollMs: 100,
    });
    const credential = 'credential' in result ? result.credential : null;
    return { outcome: result.outcome, ms: Date.now() - started, rt: stub.book.idOf(credential?.refreshToken ?? ''), at: stub.book.idOf(credential?.accessToken ?? '') };
  } catch (error) {
    return { outcome: 'threw', ms: Date.now() - started, error: (error as Error).message };
  }
}

/** Final credential file state (ids and fingerprints only) + the stub's verdict. */
function finalState(run: Run) {
  let oauth: Record<string, unknown> | null = null;
  try { oauth = JSON.parse(fs.readFileSync(run.cred, 'utf8')).claudeAiOauth ?? null; } catch { /* missing */ }
  const latest = stub.book.latestRefresh();
  const rt = typeof oauth?.refreshToken === 'string' ? oauth.refreshToken : '';
  return {
    fileExists: fs.existsSync(run.cred),
    cleared: !rt,
    rt: stub.book.idOf(rt), rtSha12: fp(rt),
    at: stub.book.idOf(typeof oauth?.accessToken === 'string' ? oauth.accessToken : ''),
    expiresInMin: typeof oauth?.expiresAt === 'number' ? Math.round((oauth.expiresAt - Date.now()) / 60_000) : null,
    latestIssuedRt: latest?.id ?? null,
    fileHoldsLatestLiveRt: Boolean(rt && latest && latest.token === rt && !latest.spent),
    sidecar: fs.existsSync(path.join(run.cfg, '.credentials.nassaj-rotated.json')),
    locksLeft: [path.join(run.cfg, LOCK), `${fs.realpathSync(run.cfg)}.lock`, path.join(run.cfg, `${LOCK}.owner`)]
      .filter((p) => fs.existsSync(p)).map((p) => path.basename(p)),
  };
}

const exchanges = () => stub.book.log.map((entry: Record<string, unknown>) => ({ ...entry, receivedAt: undefined, answeredAt: undefined }));
const invalidGrants = () => stub.book.log.filter((entry: { result: string }) => entry.result.startsWith('invalid_grant')).length;
const rotations = (client?: string) => stub.book.log.filter((entry: { result: string; client: string }) => entry.result === 'rotated' && (!client || entry.client === client)).length;
const apiBearers = () => [...new Set(stub.state.apiCalls.filter((call: { path: string }) => call.path === '/v1/messages').map((call: { bearer: string }) => call.bearer))];

/** Greps the CLI debug log for refresh/lock lines (no token values). */
function cliDebugRefreshLines(run: Run): string[] {
  try {
    return fs.readFileSync(path.join(run.dir, 'cli-debug.txt'), 'utf8').split('\n')
      .filter((line) => /oauth|refresh|lock|proxy|CA cert/i.test(line))
      .map((line) => line.replace(/probe-(at|rt)-\S+/g, '<token>').slice(0, 200)).slice(0, 25);
  } catch { return []; }
}

const waitFor = async (predicate: () => boolean, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
  return true;
};

const nextTokenRequest = (client: string, timeoutMs: number) => new Promise<boolean>((resolve) => {
  const timer = setTimeout(() => { stub.events.off('token-request', onRequest); resolve(false); }, timeoutMs);
  function onRequest(event: { client: string }) {
    if (event.client !== client) return;
    clearTimeout(timer);
    stub.events.off('token-request', onRequest);
    resolve(true);
  }
  stub.events.on('token-request', onRequest);
});

const lockAgeMs = (lockPath: string) => {
  try { return Date.now() - fs.statSync(lockPath).mtimeMs; } catch { return -1; }
};

let calibratedCliRefreshMs = 2_000;

/** solo: the CLI alone. Proves the proxy/CA routing and calibrates timing. */
async function scenarioSolo() {
  const run = newRun('solo');
  const sawRequest = nextTokenRequest('cli', 60_000);
  const started = Date.now();
  const cli = spawnCli(run);
  const routed = await sawRequest;
  if (routed) calibratedCliRefreshMs = Date.now() - started;
  const exit = await cli.done;
  const state = finalState(run);
  const pass = routed && rotations('cli') === 1 && invalidGrants() === 0 && state.fileHoldsLatestLiveRt
    && apiBearers().every((bearer) => bearer === state.at);
  return { pass, routed, cliRefreshAfterMs: routed ? calibratedCliRefreshMs : null, exit, apiBearers: apiBearers(), refused: stub.state.refused, debug: cliDebugRefreshLines(run), run };
}

/** a / a2: Nassaj holds the lock (slow exchange) while the CLI needs a refresh. */
async function scenarioNassajHolds(label: string, holdMs: number) {
  const run = newRun(label);
  stub.state.delays.nassaj = holdMs;
  const nassaj = nassajRefresh(run);
  await waitFor(() => fs.existsSync(path.join(run.cfg, LOCK)), 5_000);
  const cli = spawnCli(run);
  const [nassajResult, exit] = await Promise.all([nassaj, cli.done]);
  const state = finalState(run);
  const cliHitHeldLock = calibratedCliRefreshMs < holdMs;
  const pass = invalidGrants() === 0 && rotations() === 1 && rotations('nassaj') === 1 && !state.cleared
    && state.fileHoldsLatestLiveRt && nassajResult.outcome === 'refreshed';
  return { pass, holdMs, cliHitHeldLockByTiming: cliHitHeldLock, nassaj: nassajResult, cliExit: { ...exit, afterLockMs: exit.ms }, apiBearers: apiBearers(), run };
}

/** b: the CLI holds the lock (slow exchange) while Nassaj refreshes. */
async function scenarioCliHolds() {
  const run = newRun('b');
  stub.state.delays.cli = 5_000;
  const sawCli = nextTokenRequest('cli', 60_000);
  const cli = spawnCli(run);
  const cliInExchange = await sawCli;
  const cliLockHeld = fs.existsSync(path.join(run.cfg, LOCK));
  const nassajResult = await nassajRefresh(run);
  const exit = await cli.done;
  const state = finalState(run);
  const pass = cliInExchange && cliLockHeld && invalidGrants() === 0 && rotations() === 1 && rotations('cli') === 1
    && nassajResult.outcome === 'adopted' && nassajResult.rt === state.rt && state.fileHoldsLatestLiveRt;
  return { pass, cliInExchange, cliLockHeldWhenNassajStarted: cliLockHeld, nassaj: nassajResult, exit, run };
}

/**
 * c: both start together. Nassaj's start is jittered from 400 ms before the
 * CLI spawn to 300 ms after the CLI's calibrated refresh moment (stratified
 * over the N runs), and both
 * exchanges take a random 0-800 ms, so the two meet at the lock in most runs.
 */
async function scenarioRace(index: number) {
  const run = newRun(`c${index}`);
  stub.state.delays.cli = Math.floor(Math.random() * 800);
  stub.state.delays.nassaj = Math.floor(Math.random() * 800);
  const span = calibratedCliRefreshMs + 700;
  const offsetMs = Math.floor(((index - 1 + Math.random()) / args.n) * span) - 400; // stratified over the span
  let nassaj: ReturnType<typeof nassajRefresh>;
  let cli: CliRun;
  if (offsetMs < 0) {
    nassaj = nassajRefresh(run);
    await sleep(-offsetMs);
    cli = spawnCli(run);
  } else {
    cli = spawnCli(run);
    await sleep(offsetMs);
    nassaj = nassajRefresh(run);
  }
  const [nassajResult, exit] = await Promise.all([nassaj, cli.done]);
  const state = finalState(run);
  const pass = invalidGrants() === 0 && !state.cleared && state.fileHoldsLatestLiveRt && rotations() >= 1
    && !state.sidecar && ['refreshed', 'adopted'].includes(nassajResult.outcome);
  return {
    pass, nassajStartVsCliSpawnMs: offsetMs, delays: { ...stub.state.delays }, nassaj: nassajResult, cliExit: exit.code,
    rotations: { cli: rotations('cli'), nassaj: rotations('nassaj') }, cliBearers: apiBearers(), run,
  };
}

/** d1: a SIGKILLed Nassaj leaves its locks; once older than 60 s the CLI takes them. */
async function scenarioDeadNassajLock() {
  const run = newRun('d1');
  // node itself (tsx as a loader, not the tsx wrapper) so SIGKILL hits the lock holder.
  const holder = spawn(process.execPath, ['--import', 'tsx', path.join(HERE, 'hold-lock.ts'), run.cfg], { cwd: REPO, stdio: ['ignore', 'pipe', 'inherit'] });
  children.add(holder);
  const held = await new Promise<boolean>((resolve) => {
    holder.stdout?.on('data', (chunk) => { if (String(chunk).includes('held')) resolve(true); });
    holder.on('exit', () => resolve(false));
  });
  holder.kill('SIGKILL');
  children.delete(holder);
  const lockPath = path.join(run.cfg, LOCK);
  const legacyLeft = fs.existsSync(`${fs.realpathSync(run.cfg)}.lock`);
  await waitFor(() => lockAgeMs(lockPath) >= STALE_WAIT_MS, STALE_WAIT_MS + 15_000);
  const ageAtCliStart = lockAgeMs(lockPath);
  const cli = spawnCli(run);
  const exit = await cli.done;
  const state = finalState(run);
  const pass = held && rotations('cli') === 1 && invalidGrants() === 0 && state.fileHoldsLatestLiveRt;
  return { pass, nassajHeldThenKilled: held, legacyLockLeft: legacyLeft, lockAgeAtCliStartMs: ageAtCliStart, exit, apiBearers: apiBearers(), debug: cliDebugRefreshLines(run), run };
}

/**
 * d2: a SIGKILLed CLI (mid-exchange) leaves its locks and its owner record.
 * A dead lock younger than 60 s is respected; once older, Nassaj takes it.
 * While Nassaj then holds it (slow exchange) next to the dead CLI's stale
 * owner record, a new CLI must wait and adopt, not "take over" (the record's
 * lock birthtime no longer matches).
 */
async function scenarioDeadCliLock() {
  const run = newRun('d2');
  stub.state.delays.cli = 'hang';
  const sawCli = nextTokenRequest('cli', 60_000);
  const cli = spawnCli(run);
  const cliInExchange = await sawCli;
  const lockPath = path.join(run.cfg, LOCK);
  const present = () => ['cur', 'legacy', 'owner']
    .filter((_, i) => fs.existsSync([lockPath, `${fs.realpathSync(run.cfg)}.lock`, `${lockPath}.owner`][i]));
  const locksWhileCliHeld = present();
  cli.child.kill('SIGKILL');
  await cli.done;
  const locksAfterKill = present();
  const early = await nassajRefresh(run, 2_000);
  stub.state.delays.cli = 0;
  await waitFor(() => lockAgeMs(lockPath) >= STALE_WAIT_MS, STALE_WAIT_MS + 15_000);
  const ageAtNassajStart = lockAgeMs(lockPath);
  const deadBirth = fs.statSync(lockPath).birthtimeMs;
  stub.state.delays.nassaj = 4_000;
  const nassaj = nassajRefresh(run, 10_000);
  const retaken = await waitFor(() => { try { return fs.statSync(lockPath).birthtimeMs !== deadBirth; } catch { return false; } }, 3_000);
  const staleOwnerRecordDuringHold = fs.existsSync(`${lockPath}.owner`);
  const second = spawnCli(run);
  const [nassajResult, exit] = await Promise.all([nassaj, second.done]);
  const state = finalState(run);
  const pass = cliInExchange && locksAfterKill.includes('cur') && early.outcome === 'lock_timeout' && retaken
    && nassajResult.outcome === 'refreshed' && rotations('cli') === 0 && invalidGrants() === 0
    && state.fileHoldsLatestLiveRt && apiBearers().every((bearer) => bearer === state.at);
  return {
    pass, cliInExchange, locksWhileCliHeld, locksAfterKill, youngDeadLockRespected: early.outcome,
    lockAgeAtNassajStartMs: ageAtNassajStart, nassaj: nassajResult, staleOwnerRecordDuringHold,
    secondCli: { code: exit.code, ms: exit.ms, bearers: apiBearers() }, run,
  };
}

/** Prints one scenario record: exchange log (token ids only) + final file state. */
function report(name: string, result: Record<string, unknown> & { run: Run; pass: boolean }) {
  const { run, ...rest } = result;
  const record = { cli: args.cli, scenario: name, ...rest, exchanges: exchanges(), final: finalState(run) };
  process.stdout.write(`${JSON.stringify(record)}\n`);
  return result.pass;
}

async function main() {
  const verdicts: Record<string, string> = {};
  const want = new Set(args.scenarios);
  const solo = await scenarioSolo();
  verdicts.solo = report('solo', solo) ? 'PASS' : 'FAIL';
  if (!solo.routed) {
    verdicts.abort = 'CLI token request never reached the stub; no interop claim possible';
    return verdicts;
  }
  if (want.has('a')) verdicts.a = report('a', await scenarioNassajHolds('a', calibratedCliRefreshMs + 3_000)) ? 'PASS' : 'FAIL';
  if (want.has('a2')) verdicts.a2 = report('a2', await scenarioNassajHolds('a2', calibratedCliRefreshMs + 20_000)) ? 'PASS' : 'FAIL';
  if (want.has('b')) verdicts.b = report('b', await scenarioCliHolds()) ? 'PASS' : 'FAIL';
  if (want.has('c')) {
    let passed = 0;
    for (let i = 0; i < args.n; i += 1) if (report(`c#${i + 1}`, await scenarioRace(i + 1))) passed += 1;
    verdicts.c = `${passed}/${args.n} ${passed === args.n ? 'PASS' : 'FAIL'}`;
  }
  if (want.has('d1')) verdicts.d1 = report('d1', await scenarioDeadNassajLock()) ? 'PASS' : 'FAIL';
  if (want.has('d2')) verdicts.d2 = report('d2', await scenarioDeadCliLock()) ? 'PASS' : 'FAIL';
  return verdicts;
}

let verdicts: Record<string, string> = {};
try {
  verdicts = await main();
} finally {
  for (const child of children) child.kill('SIGKILL');
  await stub.close();
  try { database.closeConnection(); } catch { /* closed */ }
  if (!args.keep) fs.rmSync(ROOT, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify({ cli: args.cli, summary: verdicts, sandbox: args.keep ? ROOT : 'removed' })}\n`);
process.exit(Object.values(verdicts).every((verdict) => verdict.includes('PASS')) ? 0 : 1);
