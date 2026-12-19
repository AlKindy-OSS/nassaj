/**
 * ADR-268 §1: the one gen-2 argv builder. `--port` exists only on Nassaj's own `serve` argv and
 * `--server` only with the loopback URL Nassaj built from that serve's port; every other gen-2
 * call passes `--standalone` (`--version` alone needs neither: it starts no service). No member
 * or model text reaches these flags. `assertGen2Argv` is the guard every gen-2 spawn passes.
 */
import type { OpenCodeRunArgsInput } from '../opencode-adapter.js';

/** The only host a gen-2 listener binds to and the only server Nassaj's `run` connects to. */
export const OPENCODE2_LOOPBACK = '127.0.0.1';

/** Flags never passed in a `run` argv (bypass the plugin, auto-approve, or leave the cwd). */
const RUN_FORBIDDEN = new Set(['--pure', '--command', '--attach', '--port', '--dangerously-skip-permissions', '--auto',
  '--server', '--standalone', '--hostname', '--service', '--stdio', '--cors', '--worktree', '-w', '--fork']);
const SERVE_ARGV = Object.freeze(['serve', '--hostname', OPENCODE2_LOOPBACK, '--port', '0']);
const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/u;

/** Nassaj's own listener: loopback, a port the kernel picks. */
export function gen2ServeArgv(): string[] {
  return [...SERVE_ARGV];
}

/** The `run` argv without its server: session, model, permission args, one `--file` per path. */
export function gen2RunArgs({ sessionId, model, permissionArgs, filePaths }: OpenCodeRunArgsInput): string[] {
  const args = ['run', '--format', 'json'];
  if (sessionId) args.push('--session', sessionId);
  if (model) args.push('--model', model);
  args.push(...permissionArgs);
  // The prompt goes over stdin after the hello, so `--file` has no trailing word to swallow.
  for (const attachmentPath of filePaths) args.push('--file', attachmentPath);
  return args;
}

/** Throws when a `run` argv carries a flag Nassaj does not allow there. */
export function assertGen2RunArgs(args: readonly string[]): void {
  if (args[0] !== 'run' || args.some((arg) => RUN_FORBIDDEN.has(arg) || /^--(?:server|port|auto|worktree)=/u.test(arg))) {
    throw new Error('opencode argv carries a flag that bypasses the nassaj parity plugin');
  }
}

/** The loopback URL of a port Nassaj read from its own serve. */
export function gen2ServerUrl(port: number): string {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('opencode serve reported an invalid port');
  return `http://${OPENCODE2_LOOPBACK}:${port}`;
}

/** `run --server <url>` with the checked run args. */
export function gen2RunArgvFor(serverUrl: string, args: readonly string[]): string[] {
  assertGen2RunArgs(args);
  if (!LOOPBACK_URL.test(serverUrl)) throw new Error('opencode run may only connect to Nassaj\'s loopback server');
  return ['run', '--server', serverUrl, ...args.slice(1)];
}

/** Any other gen-2 call (models, auth, session delete, self-test): `--standalone`. */
export function gen2StandaloneArgv(subcommand: readonly string[], rest: readonly string[] = []): string[] {
  return [...subcommand, '--standalone', ...rest];
}

/** True for the argv shapes a gen-2 spawn may have; the static test runs every spawn through it. */
export function isAllowedGen2Argv(argv: readonly string[]): boolean {
  if (argv.length === 1 && argv[0] === '--version') return true;
  if (argv.length === SERVE_ARGV.length && argv.every((arg, i) => arg === SERVE_ARGV[i])) return true;
  if (argv.includes('--port') || argv.includes('--hostname') || argv.includes('--auto')) return false;
  if (argv[0] === 'run' && argv[1] === '--server') {
    try { gen2RunArgvFor(argv[2] ?? '', ['run', ...argv.slice(3)]); return true; } catch { return false; }
  }
  return !argv.includes('--server') && argv.includes('--standalone') && argv[0] !== 'serve';
}

/** Throws unless `argv` is an allowed gen-2 shape. */
export function assertGen2Argv(argv: readonly string[]): void {
  if (!isAllowedGen2Argv(argv)) throw new Error('opencode 2 argv is neither standalone nor bound to Nassaj\'s own server');
}
