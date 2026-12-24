/** The throwaway home, database and two members of the billing probe. Imported after `isolate()`. */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KEEP_ENV = new Set(['PATH', 'LANG', 'LC_ALL', 'TERM', 'USER', 'SHELL', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']);
const TURN_TIMEOUT_MS = 300_000;
const LOGOUT_TIMEOUT_MS = 20_000;

const running = new Set<ChildProcess>();

export type Label = 'A' | 'B';
export type Member = { label: Label, id: number };
export type CliResult = { ok: boolean, note: string };

export const fingerprint = (value: string): string => crypto.createHash('sha256').update(value).digest('hex').slice(0, 8);

/** CLI text with anything shaped like a token or an email removed. */
export const redact = (text: string): string => text
  .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>')
  .replace(/[\w.-]{16,}/g, '<hidden>')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 200);

/**
 * The real CLIs, looked up before HOME moves. In Nassaj's own terminal `claude` is a launcher that
 * runs in the member's REAL config dir, so its directory (`server/bin`) is never used.
 */
export function findClis(): Record<'claude' | 'codex', string> {
  const folders = (process.env.PATH ?? '').split(path.delimiter).filter((folder) => !/[\\/]server[\\/]bin[\\/]?$/.test(folder));
  process.env.PATH = folders.join(path.delimiter);
  const find = (name: string) => [...folders, path.join(os.userInfo().homedir, '.local/bin')]
    .map((folder) => path.join(folder, name)).find((file) => fs.existsSync(file)) ?? name;
  return { claude: process.env.NASSAJ_MANAGED_CLAUDE_REAL_BIN || find('claude'), codex: find('codex') };
}

/** Drops every inherited credential and setting, then points HOME and the database into a new directory. */
export function isolate(): string {
  for (const key of Object.keys(process.env)) if (!KEEP_ENV.has(key)) delete process.env[key];
  process.umask(0o077);
  const root = fs.realpathSync(fs.mkdtempSync('/var/tmp/nassaj-billing-probe-'));
  for (const name of ['home/.claude', 'work', 'tmp']) fs.mkdirSync(path.join(root, name), { recursive: true });
  Object.assign(process.env, {
    HOME: path.join(root, 'home'),
    TMPDIR: path.join(root, 'tmp'),
    DATABASE_PATH: path.join(root, 'probe.sqlite'),
    NASSAJ_PROVIDER_SECRETS_KEY: crypto.randomBytes(32).toString('base64'),
    NASSAJ_MULTI_CREDENTIALS: '1',
    NASSAJ_CLAUDE_GRANT_OWN_DIR: '0',
    DISABLE_AUTOUPDATER: '1',
  });
  return root;
}

/** Ends a login or turn still running, so nothing writes into the home while it is deleted. */
export const stopRunning = (): void => { for (const child of running) child.kill('SIGKILL'); };

function track<T extends ChildProcess>(child: T): T {
  running.add(child);
  child.once('exit', () => running.delete(child));
  return child;
}

/** Runs a login on the owner's own terminal; its output never passes through this script. */
export function interactive(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    const child = track(spawn(command, args, { env, cwd: path.join(path.dirname(process.env.HOME!), 'work'), stdio: 'inherit' }));
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
}

/** Logs one account out, silently, in its own session: a closed terminal must not kill it too. */
export function logOut(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: 'ignore', detached: true, timeout: LOGOUT_TIMEOUT_MS });
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
}

/** One CLI turn: the prompt goes through stdin, the answer is only checked, never shown. */
export function turn(command: string, args: string[], env: NodeJS.ProcessEnv, prompt: string): Promise<CliResult> {
  return new Promise((resolve) => {
    const cwd = path.join(path.dirname(process.env.HOME!), 'work');
    const child = track(spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout: TURN_TIMEOUT_MS }));
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output = (output + chunk).slice(-20_000); });
    child.stdin.on('error', () => { /* the exit code below reports a child that ended early */ });
    child.once('error', (error) => resolve({ ok: false, note: redact(error.message) }));
    child.once('close', (code) => {
      const ok = code === 0 && !/"is_error":\s*true/.test(output);
      resolve({ ok, note: ok ? '' : `exit ${code}: ${redact(output.slice(-400))}` });
    });
    child.stdin.end(prompt);
  });
}

let typedAhead = '';

/** Reads one line without showing it; '' when the input ends or stays empty. */
export function askHidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  stdout.write(question);
  if (stdin.isTTY) stdin.setRawMode(true);
  return new Promise((resolve) => {
    const finish = (line: string) => {
      stdin.off('data', onData).off('end', onEnd).pause();
      if (stdin.isTTY) stdin.setRawMode(false);
      stdout.write('\n');
      resolve(line.replace(/[^\u007f]\u007f/g, '').trim());
    };
    const onEnd = () => finish(typedAhead);
    const onData = (chunk: Buffer | string) => {
      typedAhead += chunk.toString();
      if (typedAhead.includes('\u0003')) process.emit('SIGINT');
      const end = typedAhead.search(/[\r\n]/);
      if (end < 0) return;
      const line = typedAhead.slice(0, end);
      typedAhead = typedAhead.slice(end + 1);
      finish(line);
    };
    stdin.on('data', onData).once('end', onEnd).resume();
    onData('');
  });
}
