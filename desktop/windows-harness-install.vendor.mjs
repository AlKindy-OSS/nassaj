/** Everything the test of the install button keeps on this computer: the vendors' download servers, a small program and a model. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const CLAUDE = '/downloads.claude.ai/claude-code-releases';
const OPENCODE = '/registry.npmjs.org/@opencode/cli-windows-x64';
export const MODEL = 'test-model';
/** The provider that the test links; its address is changed to this computer, so nothing leaves it. */
export const OPENCODE_PROVIDER = 'openrouter';

const json = (response, body, status = 200) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const digest = (bytes, kind, form) => createHash(kind).update(bytes).digest(form);

function listen(answer) {
  const server = http.createServer((request, response) => void Promise.resolve(answer(request, response)).catch((error) => {
    console.error(`stand-in ${request.url}: ${error.message}`);
    response.destroy();
  }));
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`,
      close: () => { server.closeAllConnections(); server.close(); } }));
  });
}

/** The bytes with one of them changed, at the same length. */
export function changedByte(bytes) {
  const copy = Buffer.from(bytes);
  copy[Math.floor(copy.length / 2)] ^= 1;
  return copy;
}

/**
 * Both download servers. `offer` says what they have: `{claude: {version, bytes, served?}, opencode: {…}, cut?, pause?}`, where
 * `bytes` is what the vendor published, `served` what really arrives, `pause` (a promise) holds the second half back, and `cut` ends the connection in place of it.
 * A harness that is not offered is passed on to the real vendor, where `pause` holds the end of a program back; `claudeVersion` alone names its newest version.
 */
export async function startVendor() {
  let offer = {};
  const requests = [];

  async function send(response, { bytes, served = bytes }) {
    const { cut, pause } = offer;
    const half = Math.floor(served.length / 2);
    response.writeHead(200, { 'content-length': bytes.length });
    await new Promise((resolve) => { response.write(served.subarray(0, half), resolve); });
    await pause;
    if (cut) return response.destroy();
    return response.end(served.subarray(half));
  }

  async function passOn(request, response) {
    const [, host, ...rest] = request.url.split('/');
    const answer = await fetch(`https://${host}/${rest.join('/')}`);
    response.writeHead(answer.status, Object.fromEntries(['content-type', 'content-length'].filter((name) => answer.headers.has(name))
      .map((name) => [name, answer.headers.get(name)])));
    for await (const part of answer.body) if (!response.write(part)) await new Promise((resolve) => { response.once('drain', resolve); });
    if (request.url.endsWith('.exe')) await offer.pause;
    response.end();
  }

  const server = await listen((request, response) => {
    requests.push(request.url);
    const { claude, opencode } = offer;
    if (request.url === `${CLAUDE}/latest` && (claude || offer.claudeVersion)) return response.end(claude?.version ?? offer.claudeVersion);
    if (claude && request.url === `${CLAUDE}/${claude.version}/manifest.json`) {
      return json(response, { version: claude.version, platforms: { 'win32-x64': { binary: 'claude.exe', size: claude.bytes.length, checksum: digest(claude.bytes, 'sha256', 'hex') } } });
    }
    if (claude && request.url === `${CLAUDE}/${claude.version}/win32-x64/claude.exe`) return send(response, claude);
    if (opencode) {
      const name = `/-/cli-windows-x64-${opencode.version}.tgz`;
      if (request.url === OPENCODE + name) return send(response, opencode);
      if (request.url === `${OPENCODE}/latest` || request.url === `${OPENCODE}/${opencode.version}`) {
        return json(response, { name: '@opencode/cli-windows-x64', version: opencode.version, dist: {
          tarball: `https:/${OPENCODE}${name}`, integrity: `sha512-${digest(opencode.bytes, 'sha512', 'base64')}` } });
      }
    }
    return passOn(request, response);
  });
  return { ...server, requests, offer(next) { offer = next; requests.length = 0; } };
}

const tarProgram = () => (process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar');

/** `package/bin/opencode.exe` with its folders, as npm packs it for Windows. */
export function packOpencode(folder, program) {
  const bin = path.join(folder, 'package', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(program, path.join(bin, 'opencode.exe'));
  fs.writeFileSync(path.join(folder, 'package', 'package.json'), '{"name":"@opencode/cli-windows-x64"}');
  // Relative names: the tar of Windows cannot open a path with Arabic letters that it is given.
  execFileSync(tarProgram(), ['--format=ustar', '-czf', 'opencode.tgz', 'package'], { cwd: folder });
  return fs.readFileSync(path.join(folder, 'opencode.tgz'));
}

/** The program inside an archive of the vendor. */
export function unpackOpencode(folder, archive) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'opencode.tgz'), archive);
  execFileSync(tarProgram(), ['-xf', 'opencode.tgz'], { cwd: folder });
  return fs.readFileSync(path.join(folder, 'package', 'bin', 'opencode.exe'));
}

/**
 * A program of a few kilobytes. It leaves the file `<release>.started`; `--version` answers `version`; `install` starts
 * itself once more and then both go on until `release` exists, for ten minutes at most, like an installer that
 * cannot be stopped.
 */
export function compileProgram(folder, name, { version, release }) {
  return compile(folder, name, `using System; using System.Diagnostics; using System.IO; using System.Threading;
class Program {
  static void Main(string[] args) {
    File.WriteAllText(${JSON.stringify(`${release}.started`)}, "");
    if (args.Length == 0 || args[0] == "--version") { Console.WriteLine("${version}"); return; }
    if (args[0] == "install") Process.Start(new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "go-on") { UseShellExecute = false });
    for (int second = 0; second < 600 && !File.Exists(${JSON.stringify(release)}); second++) Thread.Sleep(1000);
  }
}`);
}

/** A program that opens the file of its first argument like an antivirus (others may read it, not rename or delete it), says so with the file of the second, and lets go after the milliseconds of the third. */
export const compileHolder = (folder) => compile(folder, 'holder', `using System.IO; using System.Threading;
class Program {
  static void Main(string[] args) {
    using (new FileStream(args[0], FileMode.Open, FileAccess.Read, FileShare.Read)) { File.WriteAllText(args[1], ""); Thread.Sleep(int.Parse(args[2])); }
  }
}`);

function compile(folder, name, code) {
  const source = path.join(folder, `${name}.cs`);
  const program = path.join(folder, `${name}.exe`);
  fs.writeFileSync(source, code, 'utf8');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(compiler, ['/nologo', '/codepage:65001', `/out:${program}`, source], { stdio: ['ignore', 'pipe', 'inherit'] });
  return program;
}

const events = (response, list) => {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const event of list) response.write(event);
  response.end();
};

function answerClaude(response, text) {
  events(response, [
    { type: 'message_start', message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null,
      usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
}

function answerOpencode(response, text) {
  const chunk = (delta, reason = null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: MODEL,
    choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
  events(response, [chunk({ role: 'assistant', content: text }), chunk({}, 'stop'), 'data: [DONE]\n\n']);
}

/**
 * A model for both agents. It answers a message with `question-<word>` in it with `reply-<word>`, so an answer cannot
 * come from an earlier message, and keeps the protocol of each such answer: `claude` or `opencode`. `heard` tells whether the last question carried a text.
 */
export async function startModel() {
  const answered = [];
  let last = '';
  const server = await listen(async (request, response) => {
    let raw = '';
    for await (const part of request.setEncoding('utf8')) raw += part;
    if (request.url.startsWith('/v1/models')) return json(response, { object: 'list', data: [{ id: MODEL, object: 'model' }] });
    if (request.url.includes('count_tokens')) return json(response, { input_tokens: 1 });
    const agent = request.url.startsWith('/v1/messages') ? 'claude' : request.url.startsWith('/v1/chat/completions') ? 'opencode' : null;
    if (!agent) return json(response, { error: { message: 'not here' } }, 404);
    // A title or a summary is asked for without tools.
    const { tools, messages } = JSON.parse(raw);
    const word = tools?.length ? JSON.stringify(messages).match(/question-[a-z0-9]+/g)?.at(-1)?.slice('question-'.length) : null;
    if (word) {
      answered.push({ agent, word });
      last = raw;
    }
    return (agent === 'claude' ? answerClaude : answerOpencode)(response, word ? `reply-${word}` : 'A title');
  });
  return { ...server, answered, heard: (text) => last.includes(text), opencodeSettings: { providers: { [OPENCODE_PROVIDER]: { package: '@ai-sdk/openai-compatible',
    settings: { baseURL: `${server.url}/v1`, apiKey: 'example-key' }, models: { [MODEL]: { name: MODEL } } } } } };
}
