/**
 * What windows-opencode.test.mjs and windows-opencode.server.mjs share: a model on this computer, and the server's
 * own OpenCode code in a home folder of its own. No account and no real secret.
 *
 * Elsewhere than on Windows the server only believes it runs there: the program is started with the shell and the
 * channel it has there. That checks the test and the server's half, not Windows.
 */
import childProcess from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const isWindows = process.platform === 'win32';
export const MODEL = 'fake/m1';
const MCP_SERVER = fileURLToPath(new URL('windows-redaction.mcp.mjs', import.meta.url));

const textOf = ({ content }) => (typeof content === 'string' ? content : JSON.stringify(content ?? ''));
const chunk = (delta, finish_reason = null) => ({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta, finish_reason }] });

function answer(step, id) {
  if (!step?.tool) return [chunk({ role: 'assistant', content: step?.text ?? 'finished' }), chunk({}, 'stop')];
  const call = { index: 0, id, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.input) } };
  return [chunk({ role: 'assistant', content: null, tool_calls: [call] }), chunk({}, 'tool_calls')];
}

/**
 * A model that speaks OpenAI's chat protocol. The first message with `[[case:name]]` picks `scripts[name]`; the step is
 * the number of answers so far, and after the last step it says `finished`. `GET /page` returns `page`.
 */
export async function startModel(scripts, page) {
  const requests = [];
  const server = http.createServer((request, response) => {
    if (request.url === '/page') return void response.writeHead(200, { 'content-type': 'text/plain' }).end(page);
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (part) => { raw += part; });
    request.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ raw, body });
      const messages = body.messages ?? [];
      const name = messages.filter(({ role }) => role === 'user').map((message) => /\[\[case:([\w-]+)\]\]/.exec(textOf(message))?.[1]).find(Boolean);
      const done = messages.filter(({ role }) => role === 'assistant').length;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const part of answer(body.tools?.length ? scripts[name]?.[done] : { text: 'A title' }, `call_${requests.length}`)) response.write(`data: ${JSON.stringify(part)}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

/**
 * The MCP server of the test, in the member's own settings: the only part of them that the server keeps. The model, in
 * the inline settings of the server itself, because settings of the project are off in every chat.
 */
export function writeSettings({ home, url, secretFile, notes }) {
  const models = { m1: { name: 'm1' } };
  const options = { baseURL: `${url}/v1`, apiKey: 'example-key' };
  const provider = { providers: { fake: { package: '@ai-sdk/openai-compatible', settings: options, models } } };
  const folder = path.join(home, '.nassaj-users', '1', '.config', 'opencode');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'opencode.json'), JSON.stringify({ mcp: { test: { type: 'local', command: [process.execPath, MCP_SERVER, secretFile, notes] } } }));
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(provider);
}

/** The file that the server takes for OpenCode where it only believes in Windows. */
const standInProgram = (root) => path.join(root, 'opencode.exe');

/** Starts the real program for the stand-in, with fd 3 joined to the pipe that the server opened. */
function startStandIn(spawn, args, options) {
  const env = { ...options.env };
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}');
  if (config.shell) env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, shell: '/bin/bash' });
  const { NASSAJ_POLICY_PIPE: name, NASSAJ_POLICY_NONCE: nonce } = env;
  if (!name) return spawn(process.env.OPENCODE_TEST_PROGRAM, args, { ...options, env });
  const child = spawn(process.env.OPENCODE_TEST_PROGRAM, args, { ...options, env, stdio: [...options.stdio, 'pipe'] });
  const socket = net.connect(name);
  for (const end of [socket, child.stdio[3]]) end.on('error', () => {});
  socket.write(`${JSON.stringify({ type: 'hello', nonce })}\n`);
  socket.pipe(child.stdio[3]).pipe(socket);
  return child;
}

/** What `taskkill /T /F` does, where it does not exist. */
function killTree(execFileSync, pid) {
  let below = '';
  try {
    below = execFileSync('ps', ['-o', 'pid=', '--ppid', String(pid)], { encoding: 'utf8' });
  } catch { /* no child */ }
  for (const child of below.split('\n').filter(Boolean)) killTree(execFileSync, Number(child));
  try { process.kill(pid, 'SIGKILL'); } catch { /* ended */ }
}

/**
 * Records every process in `processes`. `control.failTaskkill` makes each taskkill fail, so that only the direct
 * kill of the child is left.
 */
function recordProcesses(root, processes, control) {
  const { spawn, execFile, execFileSync } = childProcess;
  mock.method(childProcess, 'spawn', (file, args, options) => {
    const child = file === standInProgram(root) ? startStandIn(spawn, args, options) : spawn(file, args, options);
    processes.push({ file: String(file), args, cwd: options?.cwd, env: options?.env, child });
    return child;
  });
  mock.method(childProcess, 'execFile', (file, args, options, done) => {
    if (file === standInProgram(root)) return execFile(process.env.OPENCODE_TEST_PROGRAM, args, options, done);
    if (!String(file).endsWith('taskkill.exe')) return execFile(file, args, options, done);
    if (control.failTaskkill) return void done(new Error('taskkill fails in this test'));
    if (isWindows) return execFile(file, args, options, done);
    killTree(execFileSync, Number(args[1]));
    return void done(null);
  });
  syncBuiltinESMExports();
}

/** The server's code, ready for chats of member 1 with OpenCode, in `root`. */
export async function startServer({ folder, root, home }) {
  const processes = [];
  const control = { failTaskkill: false };
  const load = (file) => import(pathToFileURL(path.resolve(folder, file)).href);
  for (const name of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE|XDG|OPENCODE(?!_TEST_PROGRAM)|NASSAJ(?!_TEST_))_/.test(name) || name === 'CLAUDECODE') delete process.env[name];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, NASSAJ_HARNESS_DATA_HOME: root, WORKSPACES_ROOT: root,
    DATABASE_PATH: path.join(root, 'auth.db'), OPENCODE_PATH: isWindows ? process.env.OPENCODE_TEST_PROGRAM : standInProgram(root) });
  if (!isWindows) {
    fs.writeFileSync(standInProgram(root), 'MZ');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    let count = 0;
    (await load('platform/policy-channel.js')).policyPipeRuntime.newName = () => path.join(root, `${process.pid}-${count += 1}.sock`);
  }
  // This test decides whether OpenCode may start on Windows, so it does not wait for that.
  const capabilities = await load('platform/capabilities.js');
  mock.module(pathToFileURL(path.resolve(folder, 'platform/capabilities.js')).href, { namedExports: { ...capabilities,
    platformSupports: (name) => name === 'harness-unverified' || capabilities.platformSupports(name) } });
  recordProcesses(root, processes, control);
  const database = await load('modules/database/index.js');
  await database.initializeDatabase();
  if (!database.userDb.getUserById(1)) database.userDb.createUser('member-1', 'hash', 'user');
  const known = await load('services/model-redaction/known-value-runtime.js');
  known.getKnownValueService().refresh('test');
  const { spawnOpenCode, abortOpenCodeSession } = await load('opencode-cli.js');
  return { load, processes, control, database, known, spawnOpenCode, abortOpenCodeSession };
}
