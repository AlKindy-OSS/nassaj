/** The installed Nassaj of the test of the install button: its real server, started like the launcher does, and what a user asks of it. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters as plain } from 'node:util';

import { logPath, packagedRuntime, startHost } from './host.cjs';
import { signedIn } from './window/test/account.mjs';
import { MODEL, OPENCODE_PROVIDER } from './windows-harness-install.vendor.mjs';
import { readLog } from './windows-diagnostics.mjs';

const PRELOAD = new URL('windows-harness-install.preload.mjs', import.meta.url);
const run = promisify(execFile);
const CHAT_MS = 180_000;
const JOB_MS = 12 * 60_000;
const system32 = (...parts) => path.join(process.env.SystemRoot ?? '', 'System32', ...parts);
export const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export async function until(what, check, ms) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await delay(250)) {
    const found = await check();
    if (found) return found;
  }
  throw new Error(`${what} did not come within ${ms / 1000} s`);
}

export async function powershell(command, env = {}) {
  const { stdout } = await run(system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${command}`],
    { env: { ...process.env, ...env }, maxBuffer: 1 << 24, timeout: 180_000 });
  return stdout.trim();
}

/** What the agent said in these frames: Claude sends whole texts, OpenCode sends pieces. */
export const answerIn = (frames) => frames.filter(({ kind, role }) => kind === 'stream_delta' || (kind === 'text' && role === 'assistant'))
  .map(({ content }) => content).join('');

export class Nassaj {
  #host = null;
  #call = null;
  #first = true;
  #postTimes = [];
  /** By agent: the session and the answer of its last chat with the model of this computer. */
  lastChat = {};

  /** `control` is the file of the preload; `start` replaces the launcher where there is no Windows. */
  constructor({ resources, userData, project, credentials, control, start = startHost }) {
    Object.assign(this, { resources, userData, project, credentials, control });
    this.startHost = start;
  }

  /** Set what the server meets from now on; without anything it meets the real world. */
  meet(faults = {}) {
    fs.writeFileSync(`${this.control}.new`, JSON.stringify({ environment: this.environment, ...faults }));
    fs.renameSync(`${this.control}.new`, this.control);
  }

  async open({ env = {} } = {}) {
    const runtime = this.startHost === startHost ? packagedRuntime(this.resources) : { command: process.execPath, args: [], cwd: this.resources };
    const preload = new URL(PRELOAD);
    preload.searchParams.set('control', this.control);
    const host = await this.startHost({ userData: this.userData, source: { ...process.env, ...env }, ...(this.#first && { owner: this.credentials }),
      runtime: { ...runtime, args: ['--no-warnings', '--import', preload.href, ...runtime.args] } });
    this.#host = host;
    host.exited.then(() => { if (this.#host === host) this.#host = null; });
    this.#first = false;
    this.#call = await signedIn(this.#host.origin, this.credentials);
    this.token ??= (await this.#call('POST', '/api/auth/login', this.credentials)).token;
  }

  isOpen = () => this.#host !== null;
  get origin() { return this.#host.origin; }

  async ensureOpen() {
    if (!this.isOpen()) await this.open();
  }

  async close() {
    await this.#host?.stop();
  }

  /** "Restart now": what the launcher asks before it closes the server; `busy`, `stopped` or `forced`. */
  restartNow = () => this.#host.stopIfIdle();

  /** The server alone ends, as with "End task": what it started goes on. */
  async endByForce() {
    const { exited } = this.#host;
    process.kill(Number(fs.readFileSync(`${this.control}.pid`, 'utf8')), 'SIGKILL');
    await exited;
  }

  call = (method, url, body) => this.#call(method, url, body);

  /** `{status, body}` of a request that may be refused, as the owner or with `token`. At most 10 presses a minute are allowed. */
  async ask(method, url, body, token) {
    if (method === 'POST') {
      this.#postTimes = this.#postTimes.filter((at) => Date.now() - at < 61_000);
      if (this.#postTimes.length >= 9) await delay(61_000 - (Date.now() - this.#postTimes[0]));
      this.#postTimes.push(Date.now());
    }
    const response = await fetch(this.origin + url, { method, signal: AbortSignal.timeout(60_000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token ?? this.token}` }, body: body && JSON.stringify(body) });
    const text = await response.text();
    let answer = text;
    try { answer = JSON.parse(text); } catch { /* not JSON, shown as it is */ }
    return { status: response.status, body: answer, cache: response.headers.get('cache-control') };
  }

  async offers(token) {
    const { status, body, cache } = await this.ask('GET', '/api/providers/install-offers', undefined, token);
    assert.equal(status, 200, `Nassaj does not say which agents can be installed here (${status} for install-offers)`);
    assert.ok(body?.harnesses, 'Nassaj does not say which agents can be installed here: install-offers is not known');
    assert.match(cache ?? '', /no-store/, 'The offers may be kept by the browser');
    return body;
  }

  /** One press of "Install": the job, or the refusal of the server as an error. */
  async press(agent) {
    const { status, body } = await this.ask('POST', `/api/providers/${agent}/install`, {});
    assert.equal(status, 202, `The press on "Install" for ${agent} was refused: ${status} ${JSON.stringify(body).slice(0, 300)}`);
    return body.jobId;
  }

  job = async (id) => (await this.ask('GET', `/api/providers/update-jobs/${id}`)).body;

  /** Wait for the end of a job, whatever it is; `during` is called with each state on the way. */
  async ended(id, during = async () => {}) {
    return until('the end of the install', async () => {
      const job = await this.job(id);
      if (job.status !== 'running') return job;
      await during(job);
      return null;
    }, JOB_MS);
  }

  async install(agent, during) {
    const job = await this.ended(await this.press(agent), during);
    assert.equal(job.status, 'succeeded', `The install of ${agent} failed: ${JSON.stringify(job.error)} ${JSON.stringify(job.log).slice(-1500)}`);
    return job;
  }

  version = async (agent) => (await this.ask('GET', `/api/providers/${agent}/version-status`)).body.installedVersion;

  /** Ask `agent` about `word` with the model of this computer. */
  async chat(agent, word) {
    // Claude takes it from the local servers of the account, OpenCode from the settings that the preload gives the server.
    const provider = agent === 'claude' ? `nassaj_local_${this.modelServer.replaceAll('-', '')}` : OPENCODE_PROVIDER;
    const frames = await this.say(agent, `${provider}/${MODEL}`, `question-${word}`, `reply-${word}`);
    this.lastChat[agent] = { id: frames.findLast(({ kind }) => kind === 'complete').sessionId, reply: `reply-${word}` };
    return `reply-${word}`;
  }

  /** Send `text` in a new chat; resolves to its frames once the turn has ended with `expected` in the answer. */
  async say(agent, model, text, expected) {
    const options = { projectPath: this.project, cwd: this.project, sessionId: null, resume: false, permissionMode: 'default',
      toolsSettings: { allowedTools: [], disallowedTools: [], skipPermissions: false }, model, images: [], ...(agent === 'claude' && { engineProvider: 'local' }) };
    const socket = new WebSocket(`${this.origin.replace('http', 'ws')}/ws?token=${encodeURIComponent(this.token)}`);
    const frames = [];
    try {
      return await new Promise((resolve, reject) => {
        const fail = (what) => reject(new Error(`${agent} ${what}:\n${frames.map((frame) => JSON.stringify(frame).slice(0, 300)).slice(-12).join('\n')}`));
        setTimeout(fail, CHAT_MS, `did not answer within ${CHAT_MS / 1000} s`).unref();
        socket.onerror = () => fail('has no chat connection');
        socket.onclose = () => fail('lost the chat connection');
        socket.onopen = () => socket.send(JSON.stringify({ type: `${agent}-command`, command: text, sessionId: null, options }));
        socket.onmessage = ({ data }) => {
          const frame = JSON.parse(data);
          frames.push(frame);
          if (frame.kind === 'error') fail(`answered with an error, ${frame.code ?? ''} ${frame.content ?? ''}`);
          if (frame.kind !== 'complete') return;
          if (answerIn(frames).toLowerCase().includes(expected)) resolve(frames);
          else fail('ended without the answer');
        };
      });
    } finally {
      socket.onclose = null;
      socket.close();
    }
  }

  /** Type `lines` in a new terminal of Nassaj and wait until `expected` appears; the text on the screen. Enter answers each menu of `choose` in turn. */
  async terminal(lines, expected, { ms = 90_000, choose = [] } = {}) {
    const { terminal } = await this.call('POST', '/api/terminals', { cwd: this.project });
    const socket = new WebSocket(`${this.origin.replace('http', 'ws')}/terminal?token=${encodeURIComponent(this.token)}`);
    let output = '';
    const menus = [...choose];
    try {
      return await new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error(`The terminal did not show ${expected}: ${plain(output).slice(-1500)}`)), ms).unref();
        socket.onerror = () => reject(new Error('The terminal did not connect'));
        socket.onopen = () => socket.send(JSON.stringify({ type: 'init', terminalId: terminal.id, cols: 400, rows: 50 }));
        socket.onmessage = ({ data }) => {
          const message = JSON.parse(data);
          if (message.type === 'attached') for (const line of lines) socket.send(JSON.stringify({ type: 'input', data: `${line}\r` }));
          if (message.type === 'output') output += message.data;
          if (menus[0]?.test(plain(output))) {
            menus.shift();
            setTimeout(() => socket.send(JSON.stringify({ type: 'input', data: '\r' })), 500);
          }
          if (expected.test(plain(output))) resolve(plain(output));
        };
      });
    } finally {
      socket.close();
      await this.ask('DELETE', `/api/terminals/${terminal.id}`);
    }
  }

  /**
   * The terminal of the page for one agent (`/shell`), opened with the message that the page sends (useShellConnection.ts): the button
   * "Sign in" names its `command`, a provider terminal none, and with a `session` it resumes that chat. Resolves with what `done(screen)` returns.
   */
  async shell(provider, { command, session = null }, done, { ms = 90_000, choose = [] } = {}) {
    const socket = new WebSocket(`${this.origin.replace('http', 'ws')}/shell?token=${encodeURIComponent(this.token)}`);
    const menus = [...choose];
    let output = '';
    let refusal = null;
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.type === 'error') refusal = JSON.stringify(message);
      if (message.type === 'output') output += message.data;
      if (message.type === 'auth_url') output += `\n${message.url}\n`;
      if (menus[0]?.test(plain(output))) {
        menus.shift();
        setTimeout(() => socket.send(JSON.stringify({ type: 'input', data: '\r' })), 500);
      }
    };
    try {
      await new Promise((resolve, reject) => { Object.assign(socket, { onopen: resolve, onerror: () => reject(new Error('The terminal did not connect')) }); });
      socket.send(JSON.stringify({ type: 'init', projectPath: command ? '' : this.project, sessionId: session, hasSession: Boolean(session), provider,
        cols: 120, rows: 40, initialCommand: command, isPlainShell: Boolean(command), forceRestart: false }));
      return await until('What the terminal should show', async () => {
        assert.equal(refusal, null, 'Nassaj refused the terminal');
        return done(plain(output));
      }, ms).catch((error) => { throw new Error(`${error.message}. On the screen: ${plain(output).slice(-1500)}`); });
    } finally {
      socket.close();
    }
  }

  /** Nassaj starts OpenCode only for a member who linked the provider; the key is made up and stays on this computer. */
  linkOpencode = () => this.call('POST', '/api/providers/opencode/api-key', { apiKey: 'example-key-for-the-test', target: OPENCODE_PROVIDER });

  /** The account, a project and the model of this computer, as after the first use. */
  async prepare(model) {
    fs.mkdirSync(this.project, { recursive: true });
    await this.call('POST', '/api/user/git-config', { gitName: 'Local Test', gitEmail: 'local@example.com' });
    await this.call('POST', '/api/user/complete-onboarding', {});
    await this.call('POST', '/api/projects/create-project', { path: this.project });
    await this.call('PUT', '/api/providers/local/settings', { enabled: true, consentVersion: '1' });
    await this.call('PUT', '/api/providers/local/settings/body', { body: 'claude', enabled: true });
    const { data } = await this.call('POST', '/api/providers/local/servers',
      { name: 'Test', baseUrl: model.url, runtime: 'other', models: [{ id: MODEL, contextWindow: 200_000 }] });
    await this.call('POST', `/api/providers/local/servers/${data.id}/test`);
    this.modelServer = data.id;
  }

  /** A second person, who is neither owner nor admin; its token. */
  async addMember() {
    const { invite } = await this.call('POST', '/api/auth/invites', { role: 'user' });
    const { status, body } = await this.ask('POST', '/api/auth/invite/accept', { token: invite.token, username: 'member', password: this.credentials.password });
    assert.equal(status, 200, `The member could not join: ${JSON.stringify(body)}`);
    return body.token;
  }

  log = () => readLog(logPath(this.userData));
}
