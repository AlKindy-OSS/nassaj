/**
 * ADR-268 fixture capture support (S2 and S3 capture scripts): a hermetic scratch tree under
 * /var/tmp, a probe plugin that records what OpenCode 2 hands its hooks, Nassaj's own loopback
 * `serve` with a per-run password, and one `run --server` turn. Never used by a test run.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CAPTURE_HERE = path.dirname(fileURLToPath(import.meta.url));

/** The probe plugin: records hook inputs, the tool catalog, the agents and the request context. */
const PROBE_SOURCE = `import fs from 'node:fs';
const log = (o) => fs.appendFileSync(process.env.PROBE_LOG, JSON.stringify(o) + '\\n');
export default { id: 'nassaj-capture-probe', async setup(ctx) {
  log({ kind: 'location', location: ctx.location });
  await ctx.tool.hook('execute.before', async (input) => log({ kind: 'before', input: { ...input, info: undefined } }));
  await ctx.tool.hook('execute.after', async (input) => log({ kind: 'after', input: { ...input, info: undefined } }));
  await ctx.shell.hook('create.before', async (input) => log({ kind: 'shell', input: { ...input, env: undefined } }));
  await ctx.session.hook('title', async (input) => { input.result = 'Captured'; });
  await ctx.session.hook('context', async (input) => log({ kind: 'context', agent: input.agent, messages: input.messages }));
  const agents = await ctx.agent.list();
  log({ kind: 'agents', agents: (agents.data ?? agents).map((a) => ({ id: a.id, mode: a.mode, hidden: a.hidden ?? false })) });
  log({ kind: 'tools', tools: (await ctx.tool.list()).map((t) => t.id).sort() });
} };
`;

export type Scratch = { root: string; work: string; home: string; env: NodeJS.ProcessEnv; probeLog: string; probeDir: string };

/** A fresh scratch tree: HOME, XDG_*, TMPDIR and the probe plugin all inside `root`. */
export function makeScratch(root: string): Scratch {
  if (!root.startsWith('/var/tmp/')) throw new Error('capture scratch must live under /var/tmp');
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  const probeDir = path.join(root, 'probe');
  for (const dir of [home, work, path.join(root, 'tmp'), probeDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(probeDir, 'index.js'), PROBE_SOURCE);
  const probeLog = path.join(root, 'probe.log');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, TMPDIR: path.join(root, 'tmp'), PROBE_LOG: probeLog,
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_STATE_HOME: path.join(home, '.local/state'), XDG_CACHE_HOME: path.join(home, '.cache'),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_SERVER_PASSWORD: randomBytes(32).toString('hex') };
  return { root, work, home, env, probeLog, probeDir };
}

/** Host paths become `/scratch`, so no host path lands in the repo. */
export const scrub = (text: string, root: string): string => text.split(root).join('/scratch');

/** The probe log as parsed entries, scrubbed. */
export function readProbe(scratch: Scratch): Array<Record<string, any>> {
  if (!fs.existsSync(scratch.probeLog)) return [];
  return fs.readFileSync(scratch.probeLog, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(scrub(line, scratch.root)));
}

async function readPort(serve: ReturnType<typeof spawn>): Promise<number> {
  let out = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('serve printed no port')), 30_000);
    serve.stdout?.on('data', (chunk) => {
      out += chunk;
      const match = /server listening on http:\/\/127\.0\.0\.1:(\d+)/u.exec(out);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
}

/** What one process printed and how it ended. */
export type Captured = { stdout: string; stderr: string; code: number | null };

/** Runs `binary argv` to its end (or kills it after `timeoutMs`), stdin closed with `input`. */
export async function runProcess(binary: string, argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv;
  input?: string; timeoutMs?: number }): Promise<Captured> {
  const child = spawn(binary, argv, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const captured: Captured = { stdout: '', stderr: '', code: null };
  child.stdout.on('data', (chunk) => { captured.stdout += chunk; });
  child.stderr.on('data', (chunk) => { captured.stderr += chunk; });
  child.stdin.on('error', () => {});
  child.stdin.end(options.input ?? '');
  const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 180_000);
  captured.code = await new Promise((resolve) => child.once('close', resolve));
  clearTimeout(timer);
  return captured;
}

/** A running Nassaj-style serve: its URL, the plugin load result, and stop. */
export type CaptureServe = { url: string; location: string; stop: () => void };

/** Starts serve with `env` (OPENCODE_CONFIG_CONTENT included) and forces the plugin load for the work dir. */
export async function startCaptureServe(binary: string, scratch: Scratch, env: NodeJS.ProcessEnv): Promise<CaptureServe> {
  const serve = spawn(binary, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { cwd: scratch.work, env, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const port = await readPort(serve);
    const auth = `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString('base64')}`;
    const response = await fetch(`http://127.0.0.1:${port}/api/location`, { headers: { authorization: auth, 'x-opencode-directory': scratch.work } });
    return { url: `http://127.0.0.1:${port}`, location: await response.text(), stop: () => serve.kill('SIGTERM') };
  } catch (error) {
    serve.kill('SIGTERM');
    throw error;
  }
}

/** One `run --server` turn with the prompt on stdin. */
export function runCaptureTurn(binary: string, scratch: Scratch, env: NodeJS.ProcessEnv, url: string, prompt: string,
  extra: string[] = [], timeoutMs?: number): Promise<Captured> {
  return runProcess(binary, ['run', '--server', url, '--format', 'json', ...extra], { cwd: scratch.work, env, input: prompt, timeoutMs });
}

/** The binary's own `--version` line. */
export async function versionOf(binary: string, env: NodeJS.ProcessEnv): Promise<string> {
  return (await runProcess(binary, ['--version'], { cwd: '/', env })).stdout;
}
