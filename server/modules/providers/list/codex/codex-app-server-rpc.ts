/**
 * codex-app-server-rpc (B-2038 stage 3, ADR-222 D5 bounds and r5.3 allowlist):
 * the JSON-RPC line client of ONE `codex app-server` child over stdio.
 *
 * - Only the methods in CODEX_APP_SERVER_RUN_METHODS can be sent; anything else
 *   throws before a byte is written (r5.3, no remote-control enable, no queue,
 *   no fs, no command/exec).
 * - One frame is at most 16 MiB; at most 16 requests are pending; every call has
 *   its own deadline. A timed-out or lost reply is `unknown`, never retried.
 * - Server requests (Codex asking nassaj) are answered by `onServerRequest`.
 * - No total output cap: back-pressure is the caller's (pause()/resume()).
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

type AnyRecord = Record<string, any>;

/**
 * The only client requests this transport sends (`turn/steer`: B-2038 stage 4, at most once per
 * steer; `config/read`: ADR-280, the configured MCP server names, only for a run with the relay).
 */
export const CODEX_APP_SERVER_RUN_METHODS = Object.freeze([
  'initialize', 'hooks/list', 'remoteControl/status/read', 'configRequirements/read',
  'thread/start', 'thread/resume', 'turn/start', 'turn/interrupt', 'turn/steer', 'config/read',
] as const);
export type CodexAppServerRunMethod = (typeof CODEX_APP_SERVER_RUN_METHODS)[number];
/** The only client notification. */
export const CODEX_APP_SERVER_RUN_NOTIFICATIONS = Object.freeze(['initialized'] as const);

export const CODEX_APP_SERVER_FRAME_BYTES = 16 * 1024 * 1024;
export const CODEX_APP_SERVER_MAX_PENDING = 16;

/** A rejected or failed call. `outcome` is `rejected` (server error) or `unknown`. */
export class CodexAppServerRpcError extends Error {
  readonly code: string;
  readonly outcome: 'rejected' | 'unknown';
  readonly rpc: { code?: number; message?: string } | null;

  constructor(code: string, outcome: 'rejected' | 'unknown', rpc: AnyRecord | null = null) {
    super(rpc?.message ? `${code}: ${String(rpc.message).slice(0, 200)}` : code);
    this.name = 'CodexAppServerRpcError';
    this.code = code;
    this.outcome = outcome;
    this.rpc = rpc ? { code: rpc.code, message: rpc.message } : null;
  }
}

export type CodexServerRequest = { id: string | number; method: string; params?: AnyRecord };
/** The answer to one server request: a result, or a JSON-RPC error. */
export type CodexServerAnswer = { result: unknown } | { error: { code: number; message: string } };

export type CodexAppServerRpcOptions = {
  /** One notification and the byte length of its frame (for the caller's queue bound). */
  onNotification: (message: { method: string; params?: AnyRecord }, bytes: number) => void;
  onServerRequest: (request: CodexServerRequest) => CodexServerAnswer;
  /** Called once when the transport is gone (exit, pipe error, bad frame). */
  onClose: (reason: string) => void;
  frameBytes?: number;
};

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

export class CodexAppServerRpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly options: CodexAppServerRpcOptions;
  private readonly frameBytes: number;
  private readonly pending = new Map<number, Pending>();
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 0;
  private closedReason: string | null = null;
  private secret: string | null = null;

  constructor(child: ChildProcessWithoutNullStreams, options: CodexAppServerRpcOptions) {
    this.child = child;
    this.options = options;
    this.frameBytes = options.frameBytes ?? CODEX_APP_SERVER_FRAME_BYTES;
    child.stdout.on('data', chunk => this.consume(chunk as Buffer));
    child.stdout.on('error', () => this.fail('READ_ERROR'));
    child.stdout.on('end', () => this.fail('STDOUT_CLOSED'));
    child.stdin.on('error', () => this.fail('WRITE_ERROR'));
    child.on('error', () => this.fail('SPAWN_ERROR'));
    child.on('exit', () => this.fail('PROCESS_EXIT'));
  }

  /** Why the transport closed, or null while it is open. */
  get closed(): string | null { return this.closedReason; }

  /** Send one allowlisted request; resolves its result or rejects (never retried). */
  call(method: CodexAppServerRunMethod, params: AnyRecord, timeoutMs: number): Promise<any> {
    if (!(CODEX_APP_SERVER_RUN_METHODS as readonly string[]).includes(method)) {
      return Promise.reject(new CodexAppServerRpcError('METHOD_NOT_ALLOWED', 'rejected'));
    }
    if (this.closedReason) return Promise.reject(new CodexAppServerRpcError(this.closedReason, 'unknown'));
    if (this.pending.size >= CODEX_APP_SERVER_MAX_PENDING) return Promise.reject(new CodexAppServerRpcError('PENDING_LIMIT', 'rejected'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CodexAppServerRpcError('RPC_TIMEOUT', 'unknown'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  /** Send the one allowlisted notification. */
  notify(method: (typeof CODEX_APP_SERVER_RUN_NOTIFICATIONS)[number]): void {
    if (!(CODEX_APP_SERVER_RUN_NOTIFICATIONS as readonly string[]).includes(method)) throw new Error('METHOD_NOT_ALLOWED');
    this.write({ method });
  }

  /** From now on `secret` (JSON-safe characters only) is blanked in every frame the child sends. */
  redact(secret: string): void { this.secret = secret; }

  /** Stop reading stdout (OS pipe back-pressure) / read again. */
  pause(): void { this.child.stdout.pause(); }
  resume(): void { this.child.stdout.resume(); }

  /** Close stdin (the same as `codex exec` reaching the end of its input). */
  endInput(): void {
    try { this.child.stdin.end(); } catch { /* already closed */ }
  }

  private write(message: AnyRecord): void {
    if (this.closedReason) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    } catch {
      this.fail('WRITE_ERROR');
    }
  }

  private fail(reason: string): void {
    if (this.closedReason) return;
    this.closedReason = reason;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new CodexAppServerRpcError(reason, 'unknown'));
    }
    this.pending.clear();
    this.buffer = Buffer.alloc(0);
    this.options.onClose(reason);
  }

  private consume(chunk: Buffer): void {
    if (this.closedReason) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf(10)) >= 0) {
      if (newline > this.frameBytes) return this.fail('FRAME_LIMIT');
      const frame = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      if (frame.length === 0) continue;
      let message: unknown;
      const text = this.secret ? frame.toString('utf8').replaceAll(this.secret, '[redacted]') : frame.toString('utf8');
      try { message = JSON.parse(text); } catch { return this.fail('INVALID_FRAME'); }
      if (!this.dispatch(message, frame.length)) return this.fail('INVALID_FRAME');
      if (this.closedReason) return;
    }
    if (this.buffer.length > this.frameBytes) this.fail('FRAME_LIMIT');
  }

  /** Route one frame; false when it is not a JSON-RPC envelope. */
  private dispatch(message: unknown, bytes: number): boolean {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
    const frame = message as AnyRecord;
    if (typeof frame.method === 'string') {
      if (Object.hasOwn(frame, 'id')) this.answer(frame as CodexServerRequest);
      else this.options.onNotification({ method: frame.method, params: frame.params }, bytes);
      return true;
    }
    if (!Object.hasOwn(frame, 'id') || Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error')) return false;
    const waiter = this.pending.get(frame.id);
    if (!waiter) return true;
    this.pending.delete(frame.id);
    clearTimeout(waiter.timer);
    if (frame.error) waiter.reject(new CodexAppServerRpcError('RPC_REJECTED', 'rejected', frame.error));
    else waiter.resolve(frame.result);
    return true;
  }

  private answer(request: CodexServerRequest): void {
    let reply: CodexServerAnswer;
    try {
      reply = this.options.onServerRequest(request);
    } catch {
      reply = { error: { code: -32603, message: 'nassaj could not answer this request' } };
    }
    this.write({ id: request.id, ...reply });
  }
}
