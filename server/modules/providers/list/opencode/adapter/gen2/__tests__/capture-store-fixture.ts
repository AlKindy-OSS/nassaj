/**
 * ADR-268 S4: captures a real migrated OpenCode store (no hand-written sample may back a gen-2
 * reader test). A gen-1 binary writes a conversation (a shell tool call, then a resumed turn
 * with a subagent); a gen-2 binary then migrates the same database on its first turn, resumes
 * that conversation and writes a new one (a shell call and a subagent). The store tables are
 * dumped as SQL. Re-run on every gen-2 pin bump:
 *
 *   systemd-run --user --scope -p MemoryMax=2G \
 *     node --import tsx <this file> <opencode 1 binary> <opencode 2 binary> <scratch under /var/tmp> <out.sql>
 *
 * Hermetic: HOME, XDG_* and TMPDIR live in the scratch dir, the model is a local fake endpoint,
 * every other host goes to a dead proxy. Paths are rewritten to `/scratch`.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { type FakeStep, fakeProviderConfig, startFakeProvider } from './fake-openai-provider.js';

const DUMPED_TABLES = ['project', 'session', 'message', 'part', 'session_v2', 'session_message', 'session_part'];
const DEAD_PROXY = 'http://127.0.0.1:9';

type Scratch = { root: string; work: string; env: NodeJS.ProcessEnv };
type Run = { out: string; code: number | null };

function makeScratch(root: string): Scratch {
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  for (const dir of [home, work, path.join(root, 'tmp')]) fs.mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: path.join(root, 'tmp'),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_STATE_HOME: path.join(home, '.local/state'), XDG_CACHE_HOME: path.join(home, '.cache'),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    HTTPS_PROXY: DEAD_PROXY, HTTP_PROXY: DEAD_PROXY, https_proxy: DEAD_PROXY, http_proxy: DEAD_PROXY,
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
  return { root, work, env };
}

function run(binary: string, args: string[], scratch: Scratch, extra: NodeJS.ProcessEnv, stdin = ''): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { cwd: scratch.work, env: { ...scratch.env, ...extra }, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.stdin.end(stdin);
    child.once('close', (code) => { clearTimeout(timer); resolve({ out, code }); });
  });
}

const sessionOf = (out: string): string => {
  const id = /"sessionID":"(ses_[^"]+)"/u.exec(out)?.[1];
  if (!id) throw new Error('the turn printed no session id');
  return id;
};

/** Gen-1 config: a models.dev-shaped catalog whose `fake` provider is the local endpoint. */
function gen1Env(scratch: Scratch, url: string): NodeJS.ProcessEnv {
  const catalog = path.join(scratch.root, 'catalog.json');
  const model = { id: 'm1', name: 'm1', attachment: false, reasoning: false, temperature: true, tool_call: true,
    release_date: '2026-01-01', last_updated: '2026-01-01', modalities: { input: ['text'], output: ['text'] },
    open_weights: true, limit: { context: 100000, output: 1000 }, cost: { input: 1, output: 2, cache_read: 0 } };
  fs.writeFileSync(catalog, JSON.stringify({ fake: { id: 'fake', name: 'Fake', env: [], npm: '@ai-sdk/openai-compatible',
    api: url, models: { m1: model } } }));
  return { OPENCODE_MODELS_PATH: catalog,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { fake: { options: { apiKey: 'test' } } } }) };
}

async function gen1Turn(binary: string, scratch: Scratch, url: string, prompt: string, sessionId?: string): Promise<string> {
  const resume = sessionId ? ['--session', sessionId] : [];
  const result = await run(binary, ['run', '--format', 'json', '--model', 'fake/m1', ...resume, '--', prompt], scratch, gen1Env(scratch, url));
  if (result.code !== 0) throw new Error(`gen-1 turn exited ${result.code}`);
  return sessionOf(result.out);
}

/** One gen-2 turn through a Nassaj-style `serve` + `run --server` (ADR-268 B1). */
async function gen2Turn(binary: string, scratch: Scratch, url: string, prompt: string, sessionId?: string): Promise<string> {
  const extra = { OPENCODE_SERVER_PASSWORD: randomBytes(32).toString('hex'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...fakeProviderConfig(url), plugins: [], lsp: false, formatter: false }) };
  const serve = spawn(binary, ['serve', '--hostname', '127.0.0.1', '--port', '0'],
    { cwd: scratch.work, env: { ...scratch.env, ...extra }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('serve printed no port')), 30_000);
      serve.stdout?.on('data', (chunk) => {
        out += chunk;
        const match = /server listening on http:\/\/127\.0\.0\.1:(\d+)/u.exec(out);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
    });
    const resume = sessionId ? ['--session', sessionId] : [];
    const result = await run(binary, ['run', '--server', `http://127.0.0.1:${port}`, '--format', 'json', ...resume], scratch, extra, prompt);
    if (result.code !== 0) throw new Error(`gen-2 turn exited ${result.code}`);
    return sessionOf(result.out);
  } finally {
    serve.kill('SIGTERM');
    await new Promise((resolve) => serve.once('close', resolve));
  }
}

const sqlValue = (value: unknown): string => {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return `'${String(value).replace(/'/gu, "''")}'`;
};

/** Schema and rows of the store tables, as SQL, with scratch paths rewritten. */
function dumpStore(dbPath: string, root: string): string {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const lines = ['-- Captured by capture-store-fixture.ts from real OpenCode 1.19.6 and 2.6.4 binaries.'];
    for (const table of DUMPED_TABLES) {
      const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined;
      if (!schema) throw new Error(`table ${table} is missing`);
      lines.push(`${schema.sql};`);
      for (const row of db.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>) {
        const columns = Object.keys(row);
        lines.push(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map((c) => sqlValue(row[c])).join(', ')});`);
      }
    }
    return `${lines.join('\n').split(root).join('/scratch')}\n`;
  } finally {
    db.close();
  }
}

/** Each tool request takes the first unused step whose `for` is in the session's first prompt. */
const GEN1_SCRIPT: FakeStep[] = [
  { for: 'gen1 first', tool: 'bash', args: { command: 'echo from-gen1', description: 'echo' } },
  { for: 'gen1 first', tool: 'task', args: { description: 'probe', prompt: 'gen1 subagent task', subagent_type: 'general' } },
  { for: 'gen1 subagent task', text: 'gen1 subagent done' },
  { for: 'gen1 first', text: 'gen1 first done' },
  { text: 'gen1 second done' },
];

const GEN2_SCRIPT: FakeStep[] = [
  { for: 'gen1 first', text: 'resumed on gen2' },
  { for: 'gen2 new', tool: 'shell', args: { command: 'echo from-gen2' } },
  { for: 'gen2 new', tool: 'subagent', args: { agent: 'general', description: 'probe', prompt: 'gen2 subagent task' } },
  { for: 'gen2 subagent task', text: 'gen2 subagent done' },
  { for: 'gen2 new', text: 'gen2 new done' },
  { text: 'gen2 again done' },
];

async function main(): Promise<void> {
  const [gen1, gen2, scratchRoot, outFile] = process.argv.slice(2);
  if (!gen1 || !gen2 || !scratchRoot?.startsWith('/var/tmp/') || !outFile) {
    throw new Error('usage: capture-store-fixture <opencode 1> <opencode 2> </var/tmp/...> <out.sql>');
  }
  const scratch = makeScratch(scratchRoot);
  const provider = await startFakeProvider(GEN1_SCRIPT);
  try {
    const old = await gen1Turn(gen1, scratch, provider.url, 'gen1 first');
    await gen1Turn(gen1, scratch, provider.url, 'gen1 second', old);
    provider.setScript(GEN2_SCRIPT);
    await gen2Turn(gen2, scratch, provider.url, 'gen1 resumed on gen2', old);
    const fresh = await gen2Turn(gen2, scratch, provider.url, 'gen2 new');
    await gen2Turn(gen2, scratch, provider.url, 'gen2 again', fresh);
    const dbPath = path.join(scratch.env.XDG_DATA_HOME as string, 'opencode', 'opencode.db');
    fs.writeFileSync(outFile, dumpStore(dbPath, scratch.root));
  } finally {
    await provider.close();
  }
}

await main();
