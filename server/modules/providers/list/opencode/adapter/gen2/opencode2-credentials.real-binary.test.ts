/**
 * ADR-268 S5 acceptance, in the owner's terms, on a REAL OpenCode 2 binary: saving an API key
 * in Settings reaches the next gen-2 turn, saving another replaces it, and removing it means
 * the next turn sends no key. The writer drives the vendor CLI only (`auth import|list|logout
 * --standalone`); the turn is `serve` + `run --server` against a loopback endpoint that records
 * the Authorization header. Also: a login Nassaj did not store is never replaced.
 *
 * Opt-in (spawns the binary; hermetic: loopback fake model endpoint, HOME and XDG dirs in a
 * /var/tmp sandbox, no real keys):
 *   NASSAJ_TEST_REAL_OPENCODE2_BINARY=/var/tmp/<scratch>/opencode TMPDIR=/var/tmp \
 *     systemd-run --user --scope -p MemoryMax=2G \
 *     node scripts/run-isolated-node-tests.mjs server <this file>
 */
import { sandboxRoot } from '../../../../tests/helpers/hermetic-sandbox.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { runOpenCode2Cli } from './cli.js';
import { OPENCODE_GEN2_CREDENTIALS } from './credentials.js';

const BINARY = process.env.NASSAJ_TEST_REAL_OPENCODE2_BINARY?.trim() || '';
const skip = !BINARY || !fs.existsSync(BINARY) ? 'set NASSAJ_TEST_REAL_OPENCODE2_BINARY to run' : false;
const ROOT = path.join(sandboxRoot, 'oc2-cred');
const HOME = path.join(ROOT, 'home');
const WORK = path.join(ROOT, 'work');
const DATA_HOME = path.join(HOME, '.local', 'share', 'opencode');
const at = (target: string) => ({ dataHome: DATA_HOME, binary: BINARY, target });

let seen: string[] = [];
let endpoint: http.Server;

/** A chat endpoint that records the Authorization header of every request and answers "ok". */
async function startEndpoint(): Promise<string> {
  endpoint = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(String(req.headers.authorization ?? '(none)'));
      const base = { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm1' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1`;
}

function turnEnv(url: string, password: string): NodeJS.ProcessEnv {
  const config = { plugins: [], lsp: false, formatter: false, model: 'glm/m1',
    providers: { glm: { package: '@ai-sdk/openai-compatible', settings: { baseURL: url }, models: { m1: { name: 'm1' } } } } };
  return { PATH: '/usr/bin:/bin', HOME, TMPDIR: path.join(ROOT, 'tmp'), XDG_CONFIG_HOME: path.join(HOME, '.config'),
    XDG_DATA_HOME: path.dirname(DATA_HOME), XDG_STATE_HOME: path.join(HOME, '.local/state'), XDG_CACHE_HOME: path.join(HOME, '.cache'),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_SERVER_PASSWORD: password,
    HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
}

function run(args: string[], env: NodeJS.ProcessEnv, stdin: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(BINARY, args, { cwd: WORK, env, stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.stdin.end(stdin);
    child.on('close', (code) => { clearTimeout(timer); resolve(code); });
  });
}

/** One gen-2 turn on the glm provider; returns the Authorization headers the model endpoint saw. */
async function turnHeaders(url: string): Promise<string[]> {
  const env = turnEnv(url, randomBytes(16).toString('hex'));
  const serve = spawn(BINARY, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { cwd: WORK, env, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let out = '';
      serve.stdout.on('data', (chunk) => { out += chunk; const match = /:(\d+)/u.exec(out); if (match) resolve(Number(match[1])); });
      serve.once('close', () => reject(new Error('serve exited before listening')));
    });
    assert.notEqual(port, 49374);
    seen = [];
    assert.equal(await run(['run', '--server', `http://127.0.0.1:${port}`, '--format', 'json'], env, 'hi'), 0);
    return seen;
  } finally {
    serve.kill('SIGTERM');
    await new Promise((resolve) => serve.once('close', resolve));
  }
}

describe('ADR-268 S5: API keys on OpenCode 2 through the vendor CLI (real binary)', { skip }, () => {
  let url = '';
  before(async () => {
    for (const dir of [HOME, WORK, path.join(ROOT, 'tmp')]) fs.mkdirSync(dir, { recursive: true });
    url = await startEndpoint();
  });
  after(() => new Promise<void>((resolve) => { endpoint?.closeAllConnections(); endpoint?.close(() => resolve()); }));

  it('a saved key reaches the next turn, a new key replaces it, a removed key is gone', async () => {
    await OPENCODE_GEN2_CREDENTIALS.setKey(at('glm'), 'glm-key-A');
    assert.equal(await OPENCODE_GEN2_CREDENTIALS.isConfigured(at('glm')), true);
    assert.deepEqual(new Set(await turnHeaders(url)), new Set(['Bearer glm-key-A']));

    await OPENCODE_GEN2_CREDENTIALS.setKey(at('glm'), 'glm-key-B');
    assert.deepEqual(new Set(await turnHeaders(url)), new Set(['Bearer glm-key-B']));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(DATA_HOME, 'auth.json'), 'utf8')).glm, { type: 'api', key: 'glm-key-B' },
      'auth.json stays current for the rollback window');

    await OPENCODE_GEN2_CREDENTIALS.deleteKey(at('glm'));
    assert.equal(await OPENCODE_GEN2_CREDENTIALS.isConfigured(at('glm')), false);
    assert.ok((await turnHeaders(url)).every((header) => !header.includes('glm-key')), 'no key after removal');
  });

  it('a login Nassaj did not store is not replaced', async () => {
    const login = [{ id: 'cred_member_login', integrationID: 'openai', label: 'Login', active: true,
      value: { type: 'oauth', methodID: 'chatgpt', access: 'a', refresh: 'r', expires: 0 } }];
    const imported = await runOpenCode2Cli(BINARY, ['auth', 'import', '--standalone'],
      { dataHome: DATA_HOME, configContent: '{"plugins":[]}', stdin: JSON.stringify(login) });
    assert.equal(imported.code, 0);
    await assert.rejects(OPENCODE_GEN2_CREDENTIALS.setKey(at('openai'), 'sk-x'), { code: 'CREDENTIAL_IS_LOGIN' });
  });
});
