/**
 * The button "Install" for agents on Windows (ADR-276 D10, checks B1 to B10 and B13 to B15), in the installed server and
 * through its own API, as a new user without administrator rights on a disposable machine:
 *
 *   node windows-harness-install.mjs --disposable-account <stage> [parts]
 *
 * Parts: control, claude, opencode, settings, refusals, faults, older, and `outside`, which runs only when it is named. `control` puts both programs in place by hand and needs no
 * button: it shows that the rest of this test works, so that a red check speaks about Nassaj. B13 is the parts claude and opencode for a user with an unusual name.
 * The parts claude, opencode and older use the real files of the vendors and a model on this computer; no account.
 * What the page shows (the card itself) is not part of it. Exit code 2 means unproven.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { installComponents } from './component.cjs';
import { answerIn, Nassaj, powershell, sha256, until } from './windows-harness-install.nassaj.mjs';
import { changedByte, compileHolder, compileProgram, packOpencode, startModel, startVendor, unpackOpencode } from './windows-harness-install.vendor.mjs';
import { createResults, selectGroups, Unproven } from './windows-updates-results.mjs';

const CLAUDE_RELEASES = 'https://downloads.claude.ai/claude-code-releases';
const OLD_CLAUDE = '2.1.355';
const EARLIER_RELEASE = '2.1.200';
const STAND_IN_OPENCODE = '2.6.99';
const REFUSED_AGENTS = ['codex', 'antigravity', 'dsh'];
const PROXY = { address: 'proxy.example:8080', password: 'example-proxy-password' };
const FIRST_FREE_MODEL = 'opencode/big-pickle';
const FREE_MODELS = 3;
const HURRY_MS = 20_000;
/** Nassaj waits 30 s for a held file, and 30 s more to clean up. */
const LONG_HOLD_MS = 45_000;
const SHORT_HOLD_MS = 8_000;
const MINUTE_MS = 60_000;

/** By agent: where the vendor puts it, what its sign-in shows, and `button`, the command of the page's "Sign in" (ProviderLoginModal.tsx). */
export const AGENTS = {
  claude: { place: ['.local', 'bin', 'claude.exe'], signIn: 'claude auth login', button: 'claude auth login', address: /https:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com)\/\S*/ },
  opencode: { place: ['.opencode', 'bin', 'opencode.exe'], signIn: 'opencode auth login opencode', choose: [/Select login method/],
    button: 'opencode auth login', buttonMenus: [/Select integration/, /Select login method/], address: /https:\/\/opencode\.ai\/\S*/ },
};
const programOf = (home, agent) => path.join(home, ...AGENTS[agent].place);
const codeOf = (body) => body?.code ?? body?.error?.code ?? null;
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The names of all checks, by part. */
export const CHECKS = {
  control: ['Control: Claude placed by hand answers', 'Control: claude placed by hand works in the terminal', 'Control: claude placed by hand shows its sign-in',
    'Control: OpenCode placed by hand answers', 'Control: opencode placed by hand works in the terminal', 'Control: opencode placed by hand shows its sign-in'],
  claude: ['B1 one press installs Claude Code of Anthropic', 'B3 Claude answers a message at once', 'B4 claude works in the terminal of Nassaj',
    'B4 claude shows the address of its sign-in', 'B4 "Sign in" of Claude shows the address', 'B4 a new terminal of Claude starts it',
    'B4 a terminal resumes a chat of Claude', 'B5 "Restart now" waits for the install of Claude'],
  opencode: ['B2 one press installs OpenCode', 'B3 OpenCode answers a message at once', 'B4 opencode works in the terminal of Nassaj',
    'B4 opencode shows the address of its sign-in', 'B4 "Sign in" of OpenCode shows the address', 'B4 a new terminal of OpenCode starts it',
    'B4 a terminal resumes a chat of OpenCode', 'B5 "Restart now" waits for the install of OpenCode'],
  settings: ['A changed model server reaches the read-only opencode.json after a restart', 'New rules replace the read-only AGENTS.md of OpenCode, and it still answers'],
  refusals: ['B9 Codex, agy and dsh say why they are not available', 'B9 no agent is updated by Nassaj',
    'B10 a member sees the offers and cannot install'],
  faults: ['B6 a changed byte in Claude', 'B6 a changed byte in OpenCode', 'B6 another signer', 'B6 no signature', 'B6 a full disk',
    'B6 a cut network', 'B6 a cut network behind a proxy', 'B6 a held file', 'B6 another signer on an earlier release', 'B6 a file held for a moment', 'B7 Nassaj closed by force during an install',
    'B8 a second press during an install', 'B8 a press when it is installed', 'B8 a damaged program stays as it is', 'B8 what the user installs during a download that fails stays', 'B8 what the user installs during a download that succeeds stays',
    'B14 an installer that takes too long is ended', 'B14 an installer that cannot be stopped'],
  outside: ['Outside service: a real model answers a chat of Nassaj', 'Outside service: a secret in a file is hidden from that model'],
  older: ['B15 an older Claude is updated in the terminal of Nassaj'],
};

/** An offer of this computer for a harness that Nassaj can install. */
export function assertButton(offers, agent) {
  assert.equal(offers.system, 'windows', 'Nassaj does not know that this is Windows');
  const { install, update } = offers.harnesses[agent];
  assert.equal(install.state, 'button', `There is no "Install" for ${agent}: ${JSON.stringify(install)}`);
  assert.ok(install.command && install.note, `The offer for ${agent} names no command or no place`);
  assert.doesNotMatch(install.command, /bash|\bsh\b/, `The command for ${agent} does not work on Windows: ${install.command}`);
  assert.notEqual(update.state, 'button', `There is a button "Update" for ${agent}, which does not work on Windows`);
  assert.deepEqual(update, agent === 'claude' ? { state: 'terminal', command: 'claude update' } : { state: 'unavailable' });
}

export function assertNotReady(offers, agent) {
  const { install, update } = offers.harnesses[agent];
  assert.deepEqual(install, { state: 'unavailable', reason: 'not_ready_on_windows' }, `The card of ${agent} does not say that it is not ready on Windows`);
  assert.deepEqual(update, { state: 'unavailable' }, `The card of ${agent} offers an update`);
}

export function assertRefused({ status, body }, code, what) {
  assert.deepEqual({ status, code: codeOf(body) }, { status: 409, code }, `${what}: ${status} ${JSON.stringify(body).slice(0, 300)}`);
}

/** A failed job with this code and a sentence of its own, in Arabic and English. */
export function assertFailed(job, code) {
  assert.equal(job.status, 'failed', `The install did not fail: ${JSON.stringify({ ...job, log: undefined })}`);
  assert.equal(job.error?.code, code, `The user reads another reason: ${JSON.stringify(job.error)}, log ${JSON.stringify(job.log).slice(-800)}`);
  assert.match(job.error.messageAr ?? '', /[\u0600-\u06ff]{3}/, `No Arabic sentence: ${job.error.messageAr}`);
  assert.match(job.error.message, /[a-z]{3,} [a-z]{2,}/i, `No English sentence: ${job.error.message}`);
  assert.doesNotMatch(`${job.error.message} ${job.error.messageAr}`, /Harness install failed|فشل تحديث الواجهة/, 'The sentence is the general one');
}

/** Folders of an install below `folder` that still hold something. */
export function workLeft(folder) {
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name === 'harness-install')
    .flatMap((entry) => fs.readdirSync(path.join(entry.parentPath, entry.name)).map((name) => path.join(entry.parentPath, entry.name, name)));
}

/** What an install that failed must not leave: a program at its place, a running program, a work folder. */
class Traces {
  constructor({ home, nassaj }) { Object.assign(this, { home, nassaj }); }

  running = async () => (await powershell("(Get-Process | Where-Object { $_.Path -match '\\\\harness-install\\\\|\\\\\\.local\\\\|\\\\\\.opencode\\\\' }).Path -join '; '"));

  async assertNone() {
    for (const agent of Object.keys(AGENTS)) assert.ok(!fs.existsSync(programOf(this.home, agent)), `Something is left at ${programOf(this.home, agent)}`);
    const versions = path.join(this.home, '.local', 'share', 'claude', 'versions');
    assert.deepEqual(fs.existsSync(versions) ? fs.readdirSync(versions) : [], [], 'A version file of Claude is left');
    assert.equal(await this.running(), '', 'A program is still running');
    assert.deepEqual(workLeft(this.nassaj.userData), [], 'The work folder is left');
  }

  /** The computer as before any install. */
  async remove() {
    let reason;
    await until('the end of what still runs', async () => {
      await powershell("Get-Process | Where-Object { $_.Path -match '\\\\harness-install\\\\|\\\\\\.local\\\\|\\\\\\.opencode\\\\' } | Stop-Process -Force -ErrorAction SilentlyContinue; exit 0");
      try {
        for (const folder of [['.local', 'bin'], ['.local', 'share', 'claude'], ['.opencode']]) fs.rmSync(path.join(this.home, ...folder), { recursive: true, force: true });
        return true;
      } catch (error) {
        reason = error;
        return false;
      }
    }, MINUTE_MS).catch((error) => { throw new Error(`${error.message}: ${reason?.message}`); });
  }
}

async function assertVendorProgram(agent, file, version) {
  assert.ok(fs.existsSync(file), `There is no ${file}`);
  const facts = JSON.parse(await powershell('$s = Get-AuthenticodeSignature -LiteralPath $env:FILE; '
    + '@{ status = "$($s.Status)"; subject = $s.SignerCertificate.Subject } | ConvertTo-Json -Compress', { FILE: file }));
  assert.equal(facts.status, 'Valid', `Windows does not trust ${file}`);
  if (agent === 'claude') {
    assert.match(facts.subject, /O="Anthropic, PBC"/);
    const { platforms } = await (await fetch(`${CLAUDE_RELEASES}/${version}/manifest.json`)).json();
    assert.equal(sha256(file), platforms['win32-x64'].checksum, 'It is not the file that Anthropic published');
  }
  return facts.subject;
}

/** One press on a computer without the agent; what "Restart now" said meanwhile is kept for B5. */
async function installReal(world, agent) {
  const { nassaj, home, traces } = world;
  const file = programOf(home, agent);
  await traces.remove();
  assert.ok(!fs.existsSync(file), `${file} exists before the test`);
  assertButton(await nassaj.offers(), agent);
  if (!/~\d/.test(process.env.TEMP)) throw new Unproven(`TEMP is not a short path here: ${process.env.TEMP}`);
  const started = Date.now();
  const job = await nassaj.install(agent, async () => { world.restart[agent] ??= await nassaj.restartNow(); });
  const seconds = Math.round((Date.now() - started) / 1000);
  const signer = await assertVendorProgram(agent, file, job.toVersion);
  assert.equal(await nassaj.version(agent), job.toVersion, 'The card shows another version');
  assert.deepEqual(workLeft(nassaj.userData), [], 'The work folder is left');
  world.installed[agent] = job.toVersion;
  return `${job.toVersion} at ${file} in ${seconds} s with TEMP ${process.env.TEMP}, signed ${signer}`;
}

function installedVersion({ installed }, agent) {
  assert.ok(installed[agent], `Nassaj did not install ${agent}, so there is nothing to use`);
  return installed[agent];
}

/** A message, the terminal and the sign-in of `agent`, with the program that `world.installed` names; three checks. */
async function checkUse(world, agent, [message, terminal, signIn]) {
  const { nassaj, home, model, results: { check } } = world;
  await check(message, async () => {
    installedVersion(world, agent);
    if (agent === 'opencode') await nassaj.linkOpencode();
    const word = `${agent}${model.answered.length}`;
    const reply = await nassaj.chat(agent, word);
    assert.ok(model.answered.some((one) => one.agent === agent && one.word === word), 'The answer did not come through this agent');
    return `${reply}, without a restart`;
  });
  await check(terminal, async () => {
    const version = installedVersion(world, agent);
    const file = programOf(home, agent);
    await nassaj.terminal([`${agent} --version; (Get-Command ${agent}).Source`], new RegExp(`${escaped(version)}[\\s\\S]*${escaped(file)}`, 'i'));
    return `${version} from ${file}`;
  });
  await check(signIn, async () => {
    installedVersion(world, agent);
    const { signIn: command, address: vendor, choose } = AGENTS[agent];
    const [address] = vendor.exec(await nassaj.terminal([command], vendor, { choose }));
    return address.split('?')[0];
  });
}

/** Command lines of the running `agent`, without the servers that OpenCode keeps for itself. */
const commandLines = async (agent) => (await powershell('(Get-CimInstance Win32_Process -Filter "Name=\'$($env:AGENT).exe\'").CommandLine', { AGENT: agent }))
  .split(/\r?\n/).filter((line) => line.trim() && !/\bserve\b/.test(line));
const endAll = (agent) => powershell('Get-Process -Name $env:AGENT -ErrorAction SilentlyContinue | Stop-Process -Force; exit 0', { AGENT: agent });

/** The terminals that the page opens for `agent` itself: its button "Sign in", a new one, and one that resumes a chat. */
async function checkShells(world, agent, [button, fresh, resume]) {
  const { nassaj, results: { check } } = world;
  const { button: command, buttonMenus: choose, address } = AGENTS[agent];
  await check(button, async () => {
    installedVersion(world, agent);
    const [found] = await nassaj.shell(agent, { command }, (screen) => address.exec(screen), { choose });
    return found.split('?')[0];
  });
  // Started with `wanted` in its command line, and still running after a while: a program that fails ends at once.
  const starts = async (session, wanted, shows) => {
    installedVersion(world, agent);
    await endAll(agent);
    try {
      return await nassaj.shell(agent, { session }, async (screen) => {
        const [line] = (await commandLines(agent)).filter((one) => one.includes(wanted));
        if (!line || !screen.includes(shows)) return null;
        await delay(6000);
        assert.ok((await commandLines(agent)).includes(line), `${agent} ended at once`);
        return line;
      });
    } finally {
      await endAll(agent);
    }
  };
  await check(fresh, () => starts(null, agent, ''));
  await check(resume, () => {
    const { id, reply } = nassaj.lastChat[agent] ?? {};
    assert.ok(id, `There is no chat of ${agent} to resume`);
    return starts(id, id, agent === 'opencode' ? reply : '');
  });
}

/** B1 or B2, then B3, B4 and B5 with that same program. */
async function useAgent(world, agent) {
  const { nassaj, results: { check } } = world;
  const [install, message, terminal, signIn, button, fresh, resume, restart] = CHECKS[agent];
  await world.openServer();
  await check(install, () => installReal(world, agent));
  await checkUse(world, agent, [message, terminal, signIn]);
  await checkShells(world, agent, [button, fresh, resume]);
  await check(restart, async () => {
    installedVersion(world, agent);
    assert.equal(world.restart[agent], 'busy', '"Restart now" did not wait for the install');
    assert.notEqual(await nassaj.restartNow(), 'busy', 'After the install "Restart now" is still refused');
    await nassaj.open();
    assert.equal(await nassaj.version(agent), world.installed[agent], 'After the restart the card shows another version');
    return 'busy during the install, accepted after it';
  });
}

/** Put the newest `agent` where its vendor puts it, without Nassaj. */
async function placeByHand({ home, vendor, work, installed }, agent) {
  const get = async (url) => Buffer.from(await (await fetch(vendor.url + url)).arrayBuffer());
  const file = programOf(home, agent);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (agent === 'claude') {
    installed.claude = (await get('/downloads.claude.ai/claude-code-releases/latest')).toString().trim();
    fs.writeFileSync(file, await get(`/downloads.claude.ai/claude-code-releases/${installed.claude}/win32-x64/claude.exe`));
  } else {
    installed.opencode = JSON.parse(await get('/registry.npmjs.org/@opencode/cli-windows-x64/latest')).version;
    fs.writeFileSync(file, unpackOpencode(path.join(work, 'by-hand'), await get(`/registry.npmjs.org/@opencode/cli-windows-x64/-/cli-windows-x64-${installed.opencode}.tgz`)));
  }
  // The first start is slow while Windows scans the file.
  await powershell('& $env:FILE --version', { FILE: file });
}

/** Both programs, placed by hand and used through Nassaj. */
async function control(world) {
  await world.openServer();
  await world.traces.remove();
  world.vendor.offer({});
  for (const agent of Object.keys(AGENTS)) await placeByHand(world, agent);
  await checkUse(world, 'claude', CHECKS.control.slice(0, 3));
  await checkUse(world, 'opencode', CHECKS.control.slice(3));
  world.installed = {};
  await world.nassaj.close();
  await world.traces.remove();
}

/** What OpenCode itself kept of the chats of the owner, which is what its model was sent. */
function assertHiddenInStore(home, secret) {
  const store = path.join(home, '.nassaj-users', '1', '.local', 'share', 'opencode');
  const files = fs.readdirSync(store, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name)).map((file) => ({ file, bytes: fs.readFileSync(file) }));
  assert.deepEqual(files.filter(({ bytes }) => bytes.includes(secret)).map(({ file }) => file), [], 'OpenCode has the secret itself');
  if (!files.some(({ bytes }) => bytes.includes('GITHUB_TOKEN=\u00abredacted:'))) throw new Unproven('The model read no secret, so only its reply is proven; test T covers the hiding');
}

/**
 * D7 asks for a real reply before OpenCode counts as verified. OpenCode offers models without an account; whether they
 * answer is up to an outside service, so a silent one leaves these checks unproven, not red. Everything sent is made up.
 */
async function outside(world) {
  const { nassaj, home, traces, vendor, results: { check } } = world;
  const [answers, hides] = CHECKS.outside;
  await world.openServer();
  await traces.remove();
  vendor.offer({});
  await placeByHand(world, 'opencode');
  const listed = await powershell('& $env:FILE models --standalone', { FILE: programOf(home, 'opencode') });
  const free = listed.split(/\s+/).filter((model) => /^opencode\/[^/]+-free$/.test(model)).slice(0, FREE_MODELS);
  let model = null;
  await check(answers, async () => {
    const refusals = [];
    for (const candidate of [FIRST_FREE_MODEL, ...free]) {
      try {
        await nassaj.say('opencode', candidate, 'Reply with the single word hello', 'hello');
        model = candidate;
        return `${model} answered "hello"${refusals.map((refusal) => `; ${refusal.split('\n')[0]}`).join('')}`;
      } catch (error) {
        refusals.push(`${candidate}: ${error.message}`);
      }
    }
    throw new Unproven(`No free model answered. ${refusals.join('\n')}`);
  });
  await check(hides, async () => {
    if (!model) throw new Unproven('No free model answered');
    const secret = `ghp_${randomBytes(18).toString('hex')}`;
    fs.writeFileSync(path.join(nassaj.project, 'settings.env'), `GITHUB_TOKEN=${secret}\n`);
    let frames;
    try {
      frames = await nassaj.say('opencode', model, 'Use your read tool on the file settings.env in this folder. Then answer with the text of its first line, exactly as you read it.', '');
    } catch (error) {
      frames = [];
      console.log(error.message);
    }
    assertHiddenInStore(home, secret);
    assert.ok(!JSON.stringify(frames).includes(secret), 'The chat shows the secret');
    return `${model} got the mask in place of the secret, and said: ${answerIn(frames).slice(0, 200)}`;
  });
  world.installed = {};
  await nassaj.close();
  await traces.remove();
}

/** Files of Nassaj for OpenCode are read-only, and Windows refuses to put another file in the place of such a one. */
async function settings(world) {
  const { nassaj, home, model, traces, vendor, results: { check } } = world;
  const [server, rules] = CHECKS.settings;
  await world.openServer();
  await traces.remove();
  vendor.offer({});
  await placeByHand(world, 'opencode');
  await nassaj.linkOpencode();
  const folder = path.join(home, '.nassaj-users', '1', '.config', 'opencode');
  const isReadOnly = (file) => !(fs.statSync(file).mode & 0o200);
  const restart = async (word) => {
    await nassaj.close();
    await nassaj.open();
    await nassaj.chat('opencode', word);
  };
  await check(server, async () => {
    const file = path.join(folder, 'opencode.json');
    const name = () => JSON.parse(fs.readFileSync(file, 'utf8')).provider[`nassaj_local_${nassaj.modelServer.replaceAll('-', '')}`]?.name;
    await restart('before');
    const before = name();
    assert.ok(before && isReadOnly(file), `opencode.json does not hold the server read-only, so this proves nothing: ${before}`);
    for (const next of ['Second name', 'Third name']) {
      await nassaj.call('PATCH', `/api/providers/local/servers/${nassaj.modelServer}`, { name: next });
      await restart(next.split(' ')[0].toLowerCase());
      assert.equal(name(), next, 'After the restart opencode.json still has the old server');
      assert.ok(isReadOnly(file), 'opencode.json is no longer read-only');
    }
    return `${before}, then ${name()}, and OpenCode answers`;
  });
  await check(rules, async () => {
    await nassaj.ensureOpen();
    const file = path.join(folder, 'AGENTS.md');
    // What an update of Nassaj changes: the rules that come with it.
    const source = path.join(nassaj.resources, 'runtime', 'server', 'governance', 'default-AGENTS.md');
    assert.equal(sha256(file), sha256(source), 'OpenCode does not have the rules of Nassaj');
    assert.ok(isReadOnly(file), 'AGENTS.md is not read-only, so this proves nothing');
    const line = `Rule of the test ${randomBytes(6).toString('hex')}.`;
    fs.appendFileSync(source, `\n${line}\n`);
    await restart('rules');
    assert.equal(sha256(file), sha256(source), 'After the restart OpenCode still has the old rules');
    assert.ok(isReadOnly(file), 'AGENTS.md is no longer read-only');
    assert.ok(model.heard(line), 'The model was not sent the new rules');
    return 'the new rules are in the file and were sent with the next message';
  });
}

async function refusals(world) {
  const { nassaj, traces, results: { check } } = world;
  const [reasons, updates, member] = CHECKS.refusals;
  await world.openServer();
  await traces.remove();
  const press = (agent, token) => nassaj.ask('POST', `/api/providers/${agent}/install`, {}, token);
  await check(reasons, async () => {
    const offers = await nassaj.offers();
    for (const agent of REFUSED_AGENTS) {
      assertNotReady(offers, agent);
      assertRefused(await press(agent), 'HARNESS_INSTALL_UNAVAILABLE', `The call for ${agent} was not refused by its own name`);
    }
    return `${REFUSED_AGENTS.join(', ')}: not_ready_on_windows, no command, and the call is refused`;
  });
  await check(updates, async () => {
    const { harnesses } = await nassaj.offers();
    for (const agent of [...Object.keys(AGENTS), ...REFUSED_AGENTS]) {
      assert.notEqual(harnesses[agent].update.state, 'button', `There is an "Update" for ${agent}`);
      assertRefused(await nassaj.ask('POST', `/api/providers/${agent}/update`, {}), 'platform_feature_unsupported', `The update of ${agent} was not refused by its own name`);
    }
    return 'every update is refused by its own name';
  });
  await check(member, async () => {
    const token = await nassaj.addMember();
    assertButton(await nassaj.offers(token), 'claude');
    assert.equal((await press('claude', token)).status, 403, 'A member could start an install');
    await traces.assertNone();
    return 'the member reads the offers; the press is refused with 403';
  });
}

/** The small programs and archives of the faults, made on this computer. */
function standIns(world) {
  const folder = path.join(world.work, 'stand-ins');
  fs.mkdirSync(folder, { recursive: true });
  const release = path.join(folder, 'release');
  const opencode = compileProgram(folder, 'opencode', { version: `opencode v${STAND_IN_OPENCODE}`, release });
  const signedByOthers = fs.readFileSync(path.join(world.nassaj.resources, 'runtime', 'node.exe'));
  return { release, opencode, holder: compileHolder(folder), started: `${release}.started`, signedByOthers, unsigned: fs.readFileSync(opencode), archive: packOpencode(path.join(folder, 'package'), opencode) };
}

/** B6: each fault, the code of its sentence, and what the vendor and the computer do meanwhile. */
function faultsOf({ signedByOthers, unsigned, archive, holder }, version) {
  const claude = (bytes, more) => ({ claude: { version, bytes, ...more } });
  const opencode = { version: STAND_IN_OPENCODE, bytes: archive };
  return [
    { agent: 'claude', code: 'digest_mismatch', offer: claude(signedByOthers, { served: changedByte(signedByOthers) }) },
    { agent: 'opencode', code: 'digest_mismatch', offer: { opencode: { ...opencode, served: changedByte(archive) } } },
    { agent: 'claude', code: 'signature_rejected', offer: claude(signedByOthers) },
    { agent: 'claude', code: 'signature_rejected', offer: claude(unsigned) },
    { agent: 'claude', code: 'insufficient_space', offer: claude(signedByOthers), faults: { freeBytes: 50_000_000 } },
    { agent: 'opencode', code: 'download_failed', offer: { opencode, cut: true } },
    { agent: 'opencode', code: 'download_failed', offer: { opencode, cut: true }, env: { HTTPS_PROXY: `http://someone:${PROXY.password}@${PROXY.address}` } },
    { agent: 'opencode', code: 'file_held', offer: { opencode }, faults: { held: { file: 'opencode.exe', program: holder, ms: LONG_HOLD_MS } } },
    { agent: 'claude', code: 'signature_rejected', offer: { claude: { version: EARLIER_RELEASE, bytes: signedByOthers } } },
  ];
}

async function meetFault(world, stand, { agent, code, offer, faults, env }) {
  const { nassaj, vendor, traces } = world;
  await traces.remove();
  fs.rmSync(stand.started, { force: true });
  vendor.offer(offer);
  if (env) await nassaj.close();
  nassaj.meet({ vendor: vendor.url, ...faults });
  if (env) await nassaj.open({ env });
  try {
    const job = await nassaj.ended(await nassaj.press(agent));
    assertFailed(job, code);
    await traces.assertNone();
    if (code === 'signature_rejected') assert.ok(!fs.existsSync(stand.started), 'The program was started before its signature was checked');
    if (offer.claude?.version === EARLIER_RELEASE) assert.ok(vendor.requests.some((url) => url.endsWith('.exe')), 'The earlier release never reached signature verification');
    if (env) {
      const said = JSON.stringify([job.error, job.log]);
      for (const text of [job.error.message, job.error.messageAr]) assert.ok(text.includes(PROXY.address), `The proxy is not named: ${text}`);
      assert.ok(!(said + nassaj.log()).includes(PROXY.password), 'The password of the proxy is shown or logged');
    }
    return `${code}: ${job.error.message}`;
  } finally {
    if (env) await nassaj.close();
    nassaj.meet({ vendor: vendor.url });
    await nassaj.ensureOpen();
  }
}

/** Start an install whose download stops in the middle until `go` is called. */
async function halfway({ nassaj, vendor }, opencode, { cut = false } = {}) {
  let go;
  vendor.offer({ opencode, cut, pause: new Promise((resolve) => { go = resolve; }) });
  const id = await nassaj.press('opencode');
  await until('the download', () => vendor.requests.some((url) => url.endsWith('.tgz')) && workLeft(nassaj.userData).length, MINUTE_MS);
  return { id, go };
}

async function faults(world) {
  const { nassaj, vendor, traces, home, results: { check } } = world;
  const names = CHECKS.faults;
  await world.openServer();
  const stand = standIns(world);
  const opencode = { version: STAND_IN_OPENCODE, bytes: stand.archive };
  const file = programOf(home, 'opencode');
  const version = (await (await fetch(`${CLAUDE_RELEASES}/latest`)).text()).trim();
  for (const [index, fault] of faultsOf(stand, version).entries()) await check(names[index], () => meetFault(world, stand, fault));
  const [moment, closed, second, installed, damaged, failing, succeeding, slow, unstoppable] = names.slice(-9);

  await check(moment, async () => {
    await traces.remove();
    vendor.offer({ opencode });
    nassaj.meet({ vendor: vendor.url, held: { file: 'opencode.exe', program: stand.holder, ms: SHORT_HOLD_MS } });
    try {
      const started = Date.now();
      const { toVersion } = await nassaj.install('opencode');
      assert.ok(Date.now() - started >= SHORT_HOLD_MS, 'The file was not held, so this proves nothing');
      assert.deepEqual(workLeft(nassaj.userData), [], 'The work folder is left');
      return `installed ${toVersion} once the file was free`;
    } finally {
      nassaj.meet({ vendor: vendor.url });
    }
  });

  await check(closed, async () => {
    await traces.remove();
    await halfway(world, opencode);
    await nassaj.endByForce();
    vendor.offer({ opencode });
    await nassaj.open();
    assert.deepEqual(workLeft(nassaj.userData), [], 'The start did not remove the folder of the cut install');
    const { toVersion } = await nassaj.install('opencode');
    assert.equal(toVersion, STAND_IN_OPENCODE);
    return 'the next start removed the rest, and the button works again';
  });
  await check(second, async () => {
    await nassaj.ensureOpen();
    await traces.remove();
    const { id, go } = await halfway(world, opencode);
    const same = await nassaj.ask('POST', '/api/providers/opencode/install', {});
    const other = await nassaj.ask('POST', '/api/providers/claude/install', {});
    go();
    for (const [answer, code] of [[same, 'HARNESS_UPDATE_IN_PROGRESS'], [other, 'HARNESS_INSTALL_SLOT_BUSY']]) {
      assertRefused(answer, code, 'The second press got another answer');
      assert.equal(answer.body.activeJobId, id, `${code} does not name the running job: ${JSON.stringify(answer.body)}`);
    }
    const job = await nassaj.ended(id);
    assert.equal(job.status, 'succeeded', `The first install failed: ${JSON.stringify(job.error)}`);
    return 'the same agent: its running job; another agent: another install runs; and the first install finished';
  });
  await check(installed, async () => {
    assert.ok(fs.existsSync(file), 'OpenCode is not installed, so a press on an installed one cannot be tried');
    const before = sha256(file);
    assertRefused(await nassaj.ask('POST', '/api/providers/opencode/install', {}), 'HARNESS_ALREADY_INSTALLED', 'The press was not refused');
    assert.equal(sha256(file), before, 'The installed program was changed');
    return 'refused, the program is unchanged';
  });
  await check(damaged, async () => {
    await traces.remove();
    for (const agent of Object.keys(AGENTS)) {
      const program = programOf(home, agent);
      fs.mkdirSync(path.dirname(program), { recursive: true });
      fs.writeFileSync(program, 'damaged');
      assertRefused(await nassaj.ask('POST', `/api/providers/${agent}/install`, {}), 'HARNESS_INSTALL_INVALID', `The press over a damaged ${agent}.exe was not refused`);
      assert.equal(fs.readFileSync(program, 'utf8'), 'damaged', `${agent}.exe was changed`);
    }
    return 'both are refused and stay byte for byte';
  });
  // The user's own program comes while the download waits in the middle; `code` is how the job then ends.
  const keepsUsers = async (cut, code) => {
    await nassaj.ensureOpen();
    const sentences = [];
    for (const agent of Object.keys(AGENTS)) {
      await traces.remove();
      let go;
      const pause = new Promise((resolve) => { go = resolve; });
      // The real Claude Code when its download is to succeed: another program would fail at the signature.
      const claude = cut && { version, bytes: stand.signedByOthers };
      vendor.offer({ cut, pause, ...(agent === 'opencode' ? { opencode } : claude && { claude }) });
      const id = await nassaj.press(agent);
      await until('the download', () => vendor.requests.some((url) => /\.(?:tgz|exe)$/.test(url)) && workLeft(nassaj.userData).length, MINUTE_MS);
      const program = programOf(home, agent);
      fs.mkdirSync(path.dirname(program), { recursive: true });
      fs.writeFileSync(program, stand.signedByOthers);
      const before = sha256(program);
      go();
      const job = await nassaj.ended(id);
      assert.ok(fs.existsSync(program), `The ${agent}.exe of the user was deleted`);
      assert.equal(sha256(program), before, `The ${agent}.exe of the user was replaced`);
      assertFailed(job, code);
      assert.deepEqual(workLeft(nassaj.userData), [], 'The work folder is left');
      sentences.push(`${agent}: ${job.error.message}`);
    }
    return sentences.join(' ');
  };
  await check(failing, () => keepsUsers(true, 'download_failed'));
  await check(succeeding, () => keepsUsers(false, 'HARNESS_ALREADY_INSTALLED'));
  await check(slow, async () => {
    await traces.remove();
    fs.rmSync(stand.release, { force: true });
    fs.rmSync(stand.started, { force: true });
    vendor.offer({});
    nassaj.meet({ vendor: vendor.url, installer: stand.opencode, hurry: HURRY_MS });
    try {
      let most = 0;
      const job = await nassaj.ended(await nassaj.press('claude'), async () => {
        most = Math.max(most, (await traces.running()).split('; ').filter((file) => file.includes('harness-install')).length);
      });
      assertFailed(job, 'install_timeout');
      assert.ok(most >= 2, `The installer and its child were not both running: ${most}`);
      await traces.assertNone();
      return `the installer and its child are gone, ${job.error.message}`;
    } finally {
      nassaj.meet({ vendor: vendor.url });
    }
  });
  await check(unstoppable, () => meetUnstoppable(world, stand));
}

/** B14: the real Claude Code passes every check, then another program that nothing stops takes its place. */
async function meetUnstoppable(world, { opencode, release }) {
  const { nassaj, vendor, traces } = world;
  await traces.remove();
  fs.rmSync(release, { force: true });
  vendor.offer({});
  await nassaj.install('opencode');
  nassaj.meet({ vendor: vendor.url, installer: opencode, hurry: HURRY_MS, failTaskkill: true });
  assertFailed(await nassaj.ended(await nassaj.press('claude')), 'installer_still_running');
  assertRefused(await nassaj.ask('POST', '/api/providers/claude/install', {}), 'HARNESS_INSTALL_STUCK', 'A new install was not refused by its own name');
  await nassaj.linkOpencode();
  await nassaj.chat('opencode', 'meanwhile');
  assert.equal(await nassaj.restartNow(), 'stopped', '"Restart now" was not accepted');
  nassaj.meet({ vendor: vendor.url });
  await nassaj.open();
  assert.match(await traces.running(), /harness-install/, 'The old installer has ended, so this proves nothing');
  vendor.offer({});
  assertFailed(await nassaj.ended(await nassaj.press('claude')), 'installer_still_running');
  assert.ok(!vendor.requests.some((url) => url.endsWith('.exe')), 'A download began while the old installer runs');
  fs.writeFileSync(release, '');
  await until('the end of the old installer', async () => !/harness-install/.test(await traces.running()), MINUTE_MS);
  const { toVersion } = await nassaj.install('claude');
  return `the same sentence before and after the restart, a chat meanwhile, and then ${toVersion} was installed`;
}

async function older(world) {
  const { nassaj, vendor, traces, home, results: { check } } = world;
  await world.openServer();
  await check(CHECKS.older[0], async () => {
    await traces.remove();
    vendor.offer({ claudeVersion: OLD_CLAUDE });
    nassaj.meet({ vendor: vendor.url });
    const { toVersion } = await nassaj.install('claude');
    assert.equal(toVersion, OLD_CLAUDE);
    nassaj.meet();
    const file = programOf(home, 'claude');
    const before = sha256(file);
    await nassaj.terminal(['claude update; echo "update-ended-$(40+2)"'], /update-ended-42/, { ms: 6 * MINUTE_MS });
    assert.notEqual(sha256(file), before, '`claude update` did not change the program');
    const version = await until('the new version on the card', async () => {
      const shown = await nassaj.version('claude');
      return shown && shown !== OLD_CLAUDE && shown;
    }, 2 * MINUTE_MS);
    await assertVendorProgram('claude', file, version);
    await nassaj.chat('claude', 'updated');
    return `${OLD_CLAUDE}, then ${version} at the same place; the card and the next chat use it`;
  });
}

export const PARTS = { control, claude: (world) => useAgent(world, 'claude'), opencode: (world) => useAgent(world, 'opencode'), settings, refusals, faults, outside, older };

/** Run `parts` in `world`; one that breaks off leaves its checks unproven and the next one runs. */
export async function runParts(world, parts) {
  for (const [name, part] of Object.entries(parts)) {
    try {
      await part(world);
    } catch (error) {
      world.results.breakOff(name, error.stack);
    }
  }
}

async function main([confirmed, stage, wanted]) {
  assert.ok(process.platform === 'win32' && confirmed === '--disposable-account', 'Only for a new user on a disposable Windows machine');
  const { outside: named, ...usual } = PARTS;
  const parts = selectGroups(wanted ? { ...usual, outside: named } : usual, wanted);
  const home = os.homedir();
  const resources = path.join(process.env.LOCALAPPDATA, 'Programs', 'Nassaj', 'resources');
  const work = path.join(home, 'nassaj-test');
  assert.ok(!fs.existsSync(path.dirname(resources)), 'This account already has Nassaj');
  fs.mkdirSync(work, { recursive: true });
  fs.cpSync(path.resolve(stage, 'resources'), resources, { recursive: true });
  await installComponents(path.join(resources, 'runtime'), { fetch });
  const credentials = { username: 'localtest', password: randomBytes(24).toString('base64url') };
  const nassaj = new Nassaj({ resources, userData: path.join(process.env.APPDATA, 'Nassaj'), project: path.join(home, 'مشروع تجربة'), credentials,
    control: path.join(work, 'control') });
  const results = createResults(Object.keys(parts).flatMap((name) => CHECKS[name]), { secrets: [credentials.password, PROXY.password],
    describe: async () => `--- server log\n${nassaj.log().slice(-6000)}` });
  const model = await startModel();
  nassaj.environment = { OPENCODE_CONFIG_CONTENT: JSON.stringify(model.opencodeSettings) };
  const world = { nassaj, home, work, results, vendor: await startVendor(), model, traces: new Traces({ home, nassaj }), restart: {}, installed: {},
    async openServer() {
      await nassaj.close();
      nassaj.meet();
      await nassaj.open();
      if (!nassaj.modelServer) await nassaj.prepare(world.model);
    } };
  console.log(`User ${os.userInfo().username}, ${home}`);
  await runParts(world, parts);
  await nassaj.close();
  process.exit(results.finish());
}

if (import.meta.main) await main(process.argv.slice(2));
