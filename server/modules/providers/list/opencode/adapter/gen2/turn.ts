/**
 * ADR-268 §1 (B1): one gen-2 turn, in the measured order.
 *  1. Nassaj spawns its own `serve` (fd 3, per-turn password) — serve.ts;
 *  2. reads the port from serve's stdout and checks the socket belongs to that serve;
 *  3. triggers the per-directory plugin load with `GET /api/location`;
 *  4. waits up to 30 s for the hello (hooks registered, the turn's directory) — hello.ts;
 *  5. only then spawns `run --server <url>` in the same cwd, same password in env, and
 *     writes the prompt to its stdin.
 * No hello, a failed step 2, or a refused hello: serve is killed and the turn is refused,
 * with no `run` and so no prompt anywhere near the model.
 *
 * The launcher reads one process: `Gen2TurnProcess` carries run's stdout and stderr and closes
 * once run closed and serve is stopped (or once serve died before run existed).
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';

import { killProcessTree, type ParityTurnIo, startParityTurnWith } from '../../opencode-parity-runtime.js';
import type { OpenCodeSpawnTurnInput, OpenCodeStartedTurn, OpenCodeTurnProcess } from '../opencode-adapter.js';

import { assertGen2Argv, gen2RunArgvFor } from './argv.js';
import { OPENCODE2_PARITY_PROTOCOL, gen2HelloPolicy } from './hello.js';
import { OPENCODE2_PASSWORD_ENV, type ServeProcess, spawnOpenCodeServe, triggerPluginLoad } from './serve.js';

/** The serve + run pair of one turn, seen by the launcher as one process. */
export class Gen2TurnProcess extends EventEmitter implements OpenCodeTurnProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  private run: ChildProcess | null = null;
  private serverUrl: string | null = null;
  private closed = false;
  /** B-2081: set by `kill`; no `run` is spawned after it. */
  private killed = false;

  constructor(private readonly serve: ServeProcess, private readonly input: OpenCodeSpawnTurnInput) {
    super();
    serve.child.once('error', (error) => this.emit('error', error));
    void serve.exited.then(() => { if (!this.run) void this.finishClose(null); });
  }

  get pid(): number | undefined {
    return this.serve.child.pid;
  }

  turnPids(): number[] {
    return [this.serve.child.pid, this.run?.pid].filter((pid): pid is number => Number.isInteger(pid));
  }

  /** Serve listens: remember its URL and force the plugin load for the turn's cwd. */
  onListening(url: string): void {
    this.serverUrl = url;
    void triggerPluginLoad(url, this.serve.password, this.input.cwd);
  }

  /** Step 5: `run --server` with the released prompt on stdin. */
  startRun(prompt: string): void {
    if (this.killed || this.closed || !this.serverUrl) { this.kill(); return; }
    const argv = gen2RunArgvFor(this.serverUrl, this.input.args);
    assertGen2Argv(argv);
    const run = this.input.spawn(this.input.binary, argv, { cwd: this.input.cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
      env: { ...this.input.env, [OPENCODE2_PASSWORD_ENV]: this.serve.password } });
    this.run = run;
    run.stdout?.pipe(this.stdout, { end: false });
    run.stderr?.pipe(this.stderr, { end: false });
    run.once('error', (error) => this.emit('error', error));
    run.once('close', (code) => { void this.finishClose(code); });
    run.stdin?.on('error', () => {});
    run.stdin?.end(prompt);
  }

  /** Kills run's tree and serve now. */
  kill(): boolean {
    this.killed = true;
    if (this.run?.pid) void killProcessTree(this.run.pid);
    void this.serve.stop();
    return true;
  }

  /** After close: nothing of the turn survives. */
  async cleanup(): Promise<void> {
    if (this.run?.pid && this.run.exitCode === null && this.run.signalCode === null) await killProcessTree(this.run.pid);
    await this.serve.stop();
  }

  private async finishClose(code: number | null): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.serve.stop();
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code);
  }
}

/** Starts one gen-2 turn; the prompt is handed to `run` only after an accepted hello. */
export function spawnOpenCode2Turn(input: OpenCodeSpawnTurnInput): OpenCodeStartedTurn {
  const serve = spawnOpenCodeServe({ spawn: input.spawn, binary: input.binary, cwd: input.cwd, env: input.env });
  const process = new Gen2TurnProcess(serve, input);
  const io: ParityTurnIo = {
    channel: serve.child.stdio[3] as ParityTurnIo['channel'],
    exited: serve.exited,
    ready: serve.listening.then(({ url }) => { process.onListening(url); return true; }, () => false),
    helloPolicy: (nonce) => gen2HelloPolicy({ nonce, pluginDigest: input.turn.pluginDigest, cwd: input.cwd }),
    protocol: OPENCODE2_PARITY_PROTOCOL,
    deliver: (prompt) => process.startRun(prompt),
    kill: () => { process.kill(); },
    cleanup: () => process.cleanup(),
    callIdOf: (part) => part.id,
  };
  return { process, parityTurn: startParityTurnWith(input.prepared, input.turn, io) };
}
