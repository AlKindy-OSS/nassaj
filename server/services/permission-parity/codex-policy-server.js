/**
 * codex-policy-server — the per-run Unix socket Codex's policy hook asks (ADR-275 S6b, T-2261).
 * One connection is one hook: a line `{ payload }` in, a line `{ decision, reason }` out (S13c: `{ output }` for
 * the member's Claude hooks). The
 * socket (0600) lives in a private directory (0700) that is removed with the run, so a run whose
 * server is gone gets a denial from the hook client.
 *
 * The directory also holds the shell Codex starts hooks with. Codex runs a hook as
 * `$SHELL -lc <command>`; a login shell first runs the member's profile, so an `exit 0` there would
 * silently allow every call, and a slow profile would slow every call. This shell runs the command
 * with `/bin/sh -c` and no profile. The model's own commands keep the member's shell.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
/** sun_path is 108 bytes on Linux and 104 on macOS. */
const MAX_SOCKET_PATH = 100;

const hookShell = (memberShell) => `#!/bin/sh\nif [ "$1" = "-lc" ]; then shift; exec /bin/sh -c "$@"; fi\n`
  + `exec '${memberShell.replaceAll("'", "'\\''")}' "$@"\n`;

/** Removes the directories of servers that no longer run. */
function sweep(root) {
  for (const name of fs.readdirSync(root)) {
    const pid = Number(/^(\d+)-[0-9a-f]+$/u.exec(name)?.[1]);
    if (!pid) continue;
    try { process.kill(pid, 0); } catch (error) {
      if (error?.code === 'ESRCH') fs.rmSync(path.join(root, name), { recursive: true, force: true });
    }
  }
}

/** A private directory whose socket path fits. */
function createRunDir() {
  const name = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const home = path.join(os.homedir(), '.cache', 'nassaj', 'codex-policy');
  const root = Buffer.byteLength(path.join(home, name, 's')) <= MAX_SOCKET_PATH
    ? home : path.join('/var/tmp', `nassaj-codex-policy-${process.getuid?.() ?? 0}`);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw new Error(`${root} is not a private directory`);
  sweep(root);
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

/** Answers one connection; `signal` aborts when Codex gave up on the hook. */
function serve(socket, decide) {
  const gone = new AbortController();
  const chunks = [];
  let size = 0;
  let asked = false;
  const answer = (verdict) => { if (!socket.destroyed) socket.end(`${JSON.stringify(verdict)}\n`); };
  socket.on('error', () => {});
  socket.on('close', () => gone.abort());
  socket.on('data', (chunk) => {
    if (asked) return;
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) { asked = true; answer({ decision: 'deny', reason: 'Nassaj: the call is too large to check.' }); return; }
    if (!chunk.includes(10)) return;
    asked = true;
    const line = Buffer.concat(chunks).toString('utf8');
    Promise.resolve()
      .then(() => {
        const { payload } = JSON.parse(line.slice(0, line.indexOf('\n')));
        return decide(JSON.parse(payload), gone.signal, payload);
      })
      .then(answer, (error) => {
        console.error('[policy] check failed', { reason: error?.message ?? String(error) });
        answer({ decision: 'deny', reason: 'Nassaj: the permission check failed; the call was denied.' });
      });
  });
}

/**
 * @param {{ decide: (payload: object, signal: AbortSignal, text: string) => Promise<{ decision: 'allow'|'deny', reason?: string } | { output: object }>,
 *   memberShell?: string }} input
 * @returns {Promise<{ socketPath: string, shellPath: string, close: () => void }>}
 */
export async function startCodexPolicyServer({ decide, memberShell }) {
  const dir = createRunDir();
  const socketPath = path.join(dir, 's');
  const shellPath = path.join(dir, 'sh');
  const server = net.createServer((socket) => serve(socket, decide));
  const close = () => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  try {
    fs.writeFileSync(shellPath, hookShell(memberShell || '/bin/sh'), { mode: 0o700 });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
    fs.chmodSync(socketPath, 0o600);
    server.on('error', (error) => console.error('[policy] server error', { reason: error.message }));
    server.unref();
  } catch (error) {
    close();
    throw error;
  }
  return { socketPath, shellPath, close };
}
