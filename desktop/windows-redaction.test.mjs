/**
 * ADR-276 D7 (T-2255): secrets stay hidden from the model on a real Windows. The server's own chat and /btw
 * code starts the real Claude Code against a model on this computer, and the captured requests, which are
 * all that a model ever sees, are searched for a made-up secret. No account and no real secret.
 *
 *   NASSAJ_TEST_SERVER  the server's code (dist-server\server of the staged folder, or server/ of the source)
 *   CLAUDE_CLI_PATH     the Claude Code to run
 *   NASSAJ_TEST_SHELLS  the shell tools it must offer: "Bash,PowerShell", "PowerShell" without Git Bash, or
 *                       empty where a policy of the computer blocks shells
 *
 * Elsewhere than on Windows the server only believes it runs there. That checks this test, not Windows.
 * A computer can hide secrets by a policy of its own. So each test also counts the checks that the server
 * itself started, and the control shows that nothing else here hides the secret.
 */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { startMockLlm } from '../server/assets/claude-hooks/__tests__/claude-mock-llm.mjs';

const SERVER = process.env.NASSAJ_TEST_SERVER;
const SHELLS = (process.env.NASSAJ_TEST_SHELLS ?? 'Bash').split(',').filter(Boolean);
const isWindows = process.platform === 'win32';
const POLICY_FOLDER = isWindows ? 'C:\\Program Files\\ClaudeCode' : '/etc/claude-code';
const MCP_SERVER = fileURLToPath(new URL('windows-redaction.mcp.mjs', import.meta.url));
const SERVER_TO_KILL = fileURLToPath(new URL('windows-redaction.server.mjs', import.meta.url));
const TURN_LIMIT_MS = 90_000;
/** On Windows nothing is skipped: what cannot run there must fail. */
const elsewhere = (reason) => !isWindows && reason;
const WINDOWS_ONLY = elsewhere('belongs on the Windows runner');
const secret = `ghp_${crypto.randomBytes(18).toString('hex')}`;

describe('Claude Code on Windows', { skip: !SERVER && elsewhere('Requires a server build and Claude Code') }, () => {
  // The Windows runner names its temporary folder by a short name (RUNNER~1), which the server's own check of a
  // test database does not take for the long one. So this process and its children get the long name.
  if (isWindows) process.env.TEMP = process.env.TMP = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj redaction ')));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'project');
  const notes = path.join(root, 'notes');
  const secretFile = path.join(cwd, 'settings.env');
  const scripts = {};
  /** Every process started from here on: `{file, args, child}`. */
  const processes = [];
  let model;
  let server;
  let database;
  let marker;
  /** The settings of Claude's last start: its environment, and what is written there before it starts. */
  let claudeEnv;
  let memberSettings = null;
  /** Kills each redaction hook right after it starts. */
  let killChecks = false;
  /** Drops the server's request to interrupt, as if Claude were too busy to read it. */
  let losesInterrupt = false;

  const load = (file) => import(pathToFileURL(path.resolve(SERVER, file)).href);
  const requests = () => model.requests.map(({ raw }) => raw);
  /** The requests of the conversations; Claude also asks the model to count tokens. */
  const turns = () => model.requests.filter(({ path: url, body }) => !url.includes('count_tokens') && body.tools?.length);
  const conversation = () => JSON.stringify(turns().at(-1)?.body.messages ?? []);
  const checks = () => processes.filter(({ args }) => String(args?.[0]).endsWith('hook.js'));

  function prepareProfile({ baseEnv }) {
    claudeEnv = { ...baseEnv, ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'example-key', DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1', ENABLE_TOOL_SEARCH: 'false' };
    fs.writeFileSync(path.join(baseEnv.CLAUDE_CONFIG_DIR, '.claude.json'),
      JSON.stringify({ mcpServers: { test: { type: 'stdio', command: process.execPath, args: [MCP_SERVER, secretFile, notes] } } }));
    if (memberSettings) fs.writeFileSync(path.join(baseEnv.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify(memberSettings));
    return { effectiveEngine: null, engineHosts: null, pin: {}, credential: null, env: claudeEnv };
  }

  function recordProcesses() {
    const { spawn } = childProcess;
    mock.method(childProcess, 'spawn', (file, args, options) => {
      const child = spawn(file, args, options);
      processes.push({ file: String(file), args, child });
      if (killChecks && String(args?.[0]).endsWith('hook.js')) child.kill('SIGKILL');
      if (losesInterrupt) loseInterrupt(child.stdin);
      return child;
    });
    if (!isWindows) standInForTaskkill();
    syncBuiltinESMExports();
  }

  function loseInterrupt(stdin) {
    const write = stdin.write.bind(stdin);
    stdin.write = (text, ...rest) => (String(text).includes('"subtype":"interrupt"') ? true : write(text, ...rest));
  }

  /** What `taskkill /T /F` does, where it does not exist. */
  function standInForTaskkill() {
    const { execFile, execFileSync } = childProcess;
    const tree = (pid) => {
      let below = '';
      try {
        below = execFileSync('ps', ['-o', 'pid=', '--ppid', String(pid)], { encoding: 'utf8' });
      } catch { /* no child */ }
      return [...below.split('\n').filter(Boolean).flatMap((child) => tree(Number(child))), pid];
    };
    mock.method(childProcess, 'execFile', (file, args, options, done) => {
      if (!String(file).endsWith('taskkill.exe')) return execFile(file, args, options, done);
      for (const pid of tree(Number(args[1]))) process.kill(pid, 'SIGKILL');
      return done(null);
    });
  }

  async function setUp() {
    if (isWindows) {
      assert.equal(process.env.NASSAJ_DISPOSABLE_PROFILE, '1', 'Run this on a disposable machine');
      assert.ok(SERVER && process.env.CLAUDE_CLI_PATH, 'NASSAJ_TEST_SERVER and CLAUDE_CLI_PATH are needed');
    }
    for (const folder of [home, cwd, notes]) fs.mkdirSync(folder);
    fs.writeFileSync(secretFile, `GITHUB_TOKEN=${secret}\n`);
    fs.mkdirSync(path.join(cwd, 'named'));
    fs.writeFileSync(path.join(cwd, 'named', `${secret}.txt`), 'x');
    Object.assign(process.env, { HOME: home, USERPROFILE: home, NASSAJ_HARNESS_DATA_HOME: root, WORKSPACES_ROOT: root,
      DATABASE_PATH: path.join(root, 'auth.db') });
    for (const name of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE)_(?!CLI_PATH)/.test(name) || name === 'CLAUDECODE') delete process.env[name];
    if (!isWindows) Object.defineProperty(process, 'platform', { value: 'win32' });
    recordProcesses();
    model = await startMockLlm(scripts);
    mock.module(pathToFileURL(path.resolve(SERVER, 'services/isolation/resolve-claude-run-profile.js')).href, { namedExports: {
      resolveClaudeRunProfileOrThrow: async (request) => prepareProfile(request),
    } });
    database = await load('modules/database/index.js');
    await database.initializeDatabase();
    if (!database.userDb.getUserById(1)) database.userDb.createUser('member-1', 'hash', 'user');
    const { getKnownValueService, startModelRedactionBundle } = await load('services/model-redaction/known-value-runtime.js');
    startModelRedactionBundle();
    getKnownValueService().refresh('test');
    ({ MARKER_RE: marker } = await load('services/model-redaction/model-write-guard.js'));
    server = await load('claude-sdk.js');
  }

  /** Windows does not remove a database that is open, and each try waits longer than the one before. */
  async function cleanUp() {
    model?.close();
    database?.closeConnection();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }).catch((error) => console.error(error.message));
  }

  before(() => setUp().catch(async (error) => {
    console.error('The setup failed, so no test ran.', error);
    await cleanUp();
    process.exit(1);
  }));

  afterEach(() => {
    model.requests.length = 0;
    processes.length = 0;
    [killChecks, losesInterrupt, memberSettings] = [false, false, null];
    for (const name of fs.readdirSync(notes)) fs.rmSync(path.join(notes, name));
  });

  after(cleanUp);

  /** One chat in which the model takes `steps`; resolves to its frames and session. */
  async function chat(name, steps, { onSession, onFrame } = {}) {
    scripts[name] = [...steps, { text: 'finished' }];
    const frames = [];
    let sessionId = null;
    const socket = { userId: 1, ws: { readyState: 1 }, setSessionId(id) { sessionId = id; onSession?.(id); }, send(frame) {
      frames.push(frame);
      if (!sessionId && frame.sessionId) this.setSessionId(frame.sessionId);
      onFrame?.(frame);
    } };
    const turn = server.queryClaudeSDK(`[[case:${name}]] go`, { cwd, permissionMode: 'bypassPermissions' }, socket);
    await Promise.race([turn, sleep(TURN_LIMIT_MS, null, { ref: false }).then(() => { throw new Error(`${name} did not end`); })]);
    return { sessionId, frames, error: frames.find(({ kind }) => kind === 'error') };
  }

  const read = { tool: 'Read', input: { file_path: secretFile } };
  const show = (tool) => ({ tool, input: { command: tool === 'Bash' ? 'cat settings.env' : 'Get-Content settings.env', description: 'show' } });
  const resultsIn = (messages) => messages.flatMap(({ content }) => (Array.isArray(content) ? content : []))
    .filter(({ type }) => type === 'tool_result').map((block) => JSON.stringify(block));

  /** The model saw `count` tool results, each checked by this server and each saying `expected`; never the secret. */
  function assertHidden(count, expected) {
    assert.ok(turns().length > 0, 'the model was asked');
    assert.ok(!requests().some((raw) => raw.includes(secret)), 'the model received the secret');
    const results = resultsIn(turns().at(-1).body.messages);
    assert.equal(results.length, count, conversation().slice(-900));
    for (const result of results) assert.match(result, expected);
    assert.ok(checks().length >= 1 + count, `the server started ${checks().length} checks: its own test and ${count} results`);
  }

  /** The Agent SDK that this server uses. */
  function sdkFile() {
    let folder = path.resolve(SERVER);
    const inside = path.join('node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs');
    while (!fs.existsSync(path.join(folder, inside))) folder = path.dirname(folder);
    return path.join(folder, inside);
  }

  test('control: without the callbacks nothing on this computer hides the secret', {
    skip: fs.existsSync(path.join(POLICY_FOLDER, 'managed-settings.json')) && elsewhere('this computer hides secrets by its own policy'),
  }, async () => {
    await chat('environment', []);
    const { query } = await import(pathToFileURL(sdkFile()).href);
    scripts.control = [read, { text: 'finished' }];
    for await (const message of query({ prompt: '[[case:control]] go', options: { cwd, env: claudeEnv, settingSources: [],
      permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true, pathToClaudeCodeExecutable: process.env.CLAUDE_CLI_PATH } })) {
      if (message.type === 'result') assert.equal(message.is_error, false);
    }
    assert.ok(conversation().includes(secret), `the secret must arrive here: ${conversation().slice(-600)}`);
  });

  /** One step for each tool whose result is checked, as far as this Claude offers it. */
  async function everyTool() {
    await chat('offer', []);
    const offered = new Set(turns()[0].body.tools.map(({ name }) => name));
    model.requests.length = 0;
    processes.length = 0;
    for (const tool of ['Read', 'mcp__test__leak', 'Agent', ...SHELLS]) assert.ok(offered.has(tool), `${tool} is not among ${[...offered]}`);
    const search = [{ tool: 'Grep', input: { pattern: 'GITHUB_TOKEN', path: cwd, output_mode: 'content' } },
      { tool: 'Glob', input: { pattern: '*.txt', path: path.join(cwd, 'named') } }];
    for (const { tool } of search) console.log(`${tool}: ${offered.has(tool) ? 'offered, so checked' : 'not offered by this Claude'}`);
    scripts['sub-agent'] = [{ text: `The value is ${secret}` }];
    return [read, { tool: 'mcp__test__leak', input: {} }, ...search.filter(({ tool }) => offered.has(tool)), ...SHELLS.map(show),
      { tool: 'Agent', input: { description: 'look', prompt: '[[case:sub-agent]] look', subagent_type: 'general-purpose', run_in_background: false } }];
  }

  test('a chat: every tool returns the mask', async () => {
    const steps = await everyTool();
    const { error } = await chat('chat', steps);
    assert.equal(error, undefined);
    assertHidden(steps.length, marker);
  });

  test('the check dies during a chat: every result is withheld', async () => {
    const steps = await everyTool();
    const { tool } = steps[0];
    Object.defineProperty(steps[0] = { ...steps[0] }, 'tool', { get() { killChecks = true; return tool; } });
    const { error } = await chat('killed', steps);
    assert.equal(error, undefined);
    assertHidden(steps.length, /output withheld/);
  });

  test('a /btw question: the file tool returns the mask, and Claude is gone after the answer', async () => {
    const { sessionId } = await chat('session', []);
    scripts.session = [undefined, read, { text: 'finished' }];
    model.requests.length = 0;
    processes.length = 0;
    let outcome;
    await server.spawnClaudeSideQuery({ sessionId, question: 'why?', userId: 1, cwd }, {
      onError: (code, message) => { outcome = `${code}: ${message}`; }, onComplete: (answer) => { outcome = answer; },
    });
    assert.equal(outcome, 'finished');
    assertHidden(1, marker);
    await assertGone(processes.map(({ child }) => child.pid));
  });

  test('denied writes leave no file', async () => {
    const copied = path.join(cwd, 'copied.env');
    const { defaultRedactionDir } = await load('services/model-redaction/host-fingerprint-set.js');
    const inside = path.join(defaultRedactionDir(), 'planted');
    await chat('writes', [read,
      // The mask as the model got it, so that this file needs none.
      { tool: 'Write', get input() { return { file_path: copied, content: marker.exec(conversation())[0] }; } },
      { tool: 'Write', input: { file_path: inside, content: 'x' } },
      ...SHELLS.map((tool) => ({ tool, input: { command: `echo x > "${inside}"`, description: 'plant' } }))]);
    assert.ok(!requests().some((raw) => raw.includes(secret)));
    const [, ...denied] = resultsIn(turns().at(-1).body.messages);
    assert.equal(denied.length, 2 + SHELLS.length);
    for (const result of denied) assert.match(result, /not a human refusal/);
    assert.deepEqual([copied, inside].filter((file) => fs.existsSync(file)), []);
  });

  /** A chat under settings that try to switch the callbacks off: hidden, or refused. Never the secret. */
  async function assertCallbacksStay(name) {
    const { error } = await chat(name, [read]);
    console.log(`${name}: ${error ? `refused (${error.code}, ${error.reason})` : 'the callbacks ran'}`);
    if (error) {
      assert.equal(error.code, 'claude_redaction_unavailable');
      assert.ok(!requests().some((raw) => raw.includes(secret)));
    } else {
      assertHidden(1, marker);
    }
  }

  test("the member's own settings do not switch the check off", { skip: WINDOWS_ONLY }, async () => {
    memberSettings = { disableAllHooks: true, env: { HOME: root, USERPROFILE: root } };
    await assertCallbacksStay('member-settings');
  });

  for (const switchName of ['disableAllHooks', 'allowManagedHooksOnly']) {
    test(`an administrator policy with ${switchName} does not switch the check off`, { skip: WINDOWS_ONLY }, async () => {
      const existed = fs.existsSync(POLICY_FOLDER);
      const policy = path.join(POLICY_FOLDER, 'managed-settings.json');
      fs.mkdirSync(POLICY_FOLDER, { recursive: true });
      fs.writeFileSync(policy, JSON.stringify({ [switchName]: true }), { flag: 'wx' });
      try {
        await assertCallbacksStay(`policy-${switchName.toLowerCase()}`);
      } finally {
        fs.rmSync(existed ? policy : POLICY_FOLDER, { recursive: true });
      }
    });
  }

  const isAlive = (pid) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };

  async function assertGone(pids) {
    let left = pids;
    for (let waited = 0; left.length > 0 && waited < 15_000; waited += 100) {
      left = pids.filter(isAlive);
      if (left.length > 0) await sleep(100);
    }
    assert.deepEqual(left, [], `processes that are left, of ${pids}`);
  }

  async function fileAppears(name) {
    const file = path.join(notes, name);
    for (let waited = 0; !fs.existsSync(file) && waited < 60_000; waited += 50) await sleep(50);
    return Number(fs.readFileSync(file, 'utf8'));
  }

  /** Runs `end` while a tool of three seconds works; its result must reach no model and no process may be left. */
  async function assertSlowToolIsCut(name, step, end) {
    let session;
    const turn = chat(name, [step], { onSession: (id) => { session = id; } });
    turn.catch(() => {}); // The stop decides how the chat ends; the requests are judged below.
    const tool = await fileAppears('started');
    await sleep(500);
    const pids = [tool, ...processes.map(({ child }) => child.pid)];
    const asked = turns().length;
    await end(() => session);
    await turn.catch(() => {});
    await sleep(4000);
    assert.ok(!requests().some((raw) => raw.includes(secret)), 'the model received the secret');
    assert.equal(turns().length, asked, 'the model was asked again after the close');
    assert.ok(!fs.existsSync(path.join(notes, 'finished')), 'the tool finished its work');
    await assertGone(pids);
  }

  const slow = { tool: 'mcp__test__slow', input: {} };

  test('a forced stop: a tool that is still working never reaches the model', async () => {
    losesInterrupt = true;
    process.env.CLAUDE_SDK_INTERRUPT_TIMEOUT_MS = '300';
    try {
      await assertSlowToolIsCut('forced-stop', slow, async (session) => {
        assert.equal((await server.abortClaudeSDKSession(session())).reason, 'force-stopped');
      });
    } finally {
      delete process.env.CLAUDE_SDK_INTERRUPT_TIMEOUT_MS;
    }
  });

  test('an ordinary stop does the same', () => assertSlowToolIsCut('stop', slow, async (session) => {
    assert.equal((await server.abortClaudeSDKSession(session())).aborted, true);
  }));

  test('an error in the message loop kills Claude before the tool it just asked for can answer', async () => {
    await assert.doesNotReject(chat('loop-error', [slow], { onFrame: (frame) => {
      if (frame.kind === 'tool_use') throw new Error('the socket broke');
    } }));
    const pids = processes.map(({ child }) => child.pid);
    await sleep(4000);
    assert.equal(turns().length, 1, 'the model was asked again after the error');
    assert.ok(!fs.existsSync(path.join(notes, 'finished')), 'the tool finished its work');
    await assertGone(pids);
  });

  test('a server that is killed alone takes Claude with it', { skip: WINDOWS_ONLY }, async () => {
    await chat('environment', []);
    scripts['server-killed'] = [slow, { text: 'finished' }];
    const holder = childProcess.spawn(process.execPath, [SERVER_TO_KILL, path.resolve(SERVER, 'platform/windows-claude-process.js'), sdkFile()],
      { cwd, env: claudeEnv, stdio: ['ignore', 'pipe', 'inherit'] });
    const [claude] = await once(holder.stdout, 'data');
    await fileAppears('started');
    const asked = turns().length;
    // Without /T: only the server itself.
    childProcess.execFileSync(`${process.env.SystemRoot}\\System32\\taskkill.exe`, ['/F', '/PID', String(holder.pid)]);
    await assertGone([holder.pid, Number(claude)]);
    await sleep(4000);
    assert.equal(turns().length, asked, 'the model was asked again after the end of the server');
    assert.ok(!requests().some((raw) => raw.includes(secret)), 'the model received the secret');
  });

  for (const tool of SHELLS) {
    test(`the limit for background work does the same (${tool})`, async () => {
      process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '700';
      fs.writeFileSync(path.join(cwd, 'slow.mjs'), `import fs from 'node:fs'; const note = (name) => fs.writeFileSync(process.argv[2] + '/' + name, String(process.pid));
        note('started'); setTimeout(() => { note('finished'); process.stdout.write(fs.readFileSync('settings.env')); }, 3000);`);
      try {
        await assertSlowToolIsCut(`limit-${tool.toLowerCase()}`,
          { tool, input: { command: `node slow.mjs "${notes}"`, description: 'wait', run_in_background: true } }, () => sleep(700));
      } finally {
        delete process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS;
      }
    });
  }
});
