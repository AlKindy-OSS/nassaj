/**
 * Steer hook listener (T-2126 / ADR-237 D5, D6, D8).
 *
 * One loopback HTTP listener per server process answers the CLI's http hooks
 * for every steerable run. An http hook is run by the CLI itself, so a closed
 * SDK control stream cannot cancel the tool it guards (the B-503 phantom denial
 * of SDK-callback hooks).
 *
 * Each run registers once and gets a random token, which the CLI sends in a
 * header read from the run's 0600 settings file. Threat model: every provider
 * runs as the same uid, so same-uid code can read that file; the token stops
 * OTHER local processes and uids, and replay. A request is refused with 401
 * before its body is read when the token is missing or unknown; bodies are
 * capped at 64KB; 500 requests per second per token (subagents and parallel
 * tool calls share it, and a 429 blocks the tool); the session must match the
 * run's; a tool_use_id is decided once. A decision still in flight when its
 * token is revoked is aborted (its signal) and answered deny. Losing the listener aborts every
 * registered run and revokes every token, so an orphan CLI can never get an
 * allow (it gets ECONNREFUSED or 401, and its hooks block on failure).
 */

import { createHash, randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { steerHookOutput } from './steer-taint.js';

export const STEER_HOOK_TOKEN_HEADER = 'x-nassaj-steer-token';
export const STEER_HOOK_PATH = '/steer-hook';
export const STEER_HOOK_BODY_LIMIT = 64 * 1024;
export const STEER_HOOK_RATE_PER_SECOND = 500;

export type SteerHookToolCall = {
  toolName: unknown; toolInput: unknown; toolUseId: string; agentId: string | null;
  /** Aborted when the run's token is revoked or the CLI drops the request. */
  signal: AbortSignal;
};

/** What the run answered, plus the fields of the [STEER-HOOK] line. */
export type SteerHookDecideResult = { output: object; steered: boolean; policy: string; decision: string };

export type SteerHookRegistration = {
  /** Log label of the run (never a secret). */
  runId: string;
  /** The run's session id when known (resume), else null until the CLI names it. */
  sessionId: () => string | null;
  /** D5: the CLI proved the hook live (a UserPromptSubmit with the token and the session). */
  onPromptSubmit: () => void;
  decide: (call: SteerHookToolCall) => Promise<SteerHookDecideResult>;
  /** Tears the run down (listener lost). Must not throw. */
  abort: () => void;
};

export type SteerHookServerOptions = { log?: (line: string) => void; now?: () => number };

type Entry = SteerHookRegistration & {
  boundSession: string | null; used: Set<string>; hits: number[]; inflight: Set<AbortController>;
};

const tokenKey = (token: string) => createHash('sha256').update(token).digest('hex');

const deny = (reason: string) => steerHookOutput('deny', reason);

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > STEER_HOOK_BODY_LIMIT) { resolve(null); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

function send(res: ServerResponse, status: number, body: object | null = null): void {
  if (res.headersSent || res.destroyed) return;
  res.statusCode = status;
  if (body) res.setHeader('content-type', 'application/json');
  res.end(body ? JSON.stringify(body) : undefined);
}

/** Creates a listener. Production uses the process singleton (getSteerHookServer). */
export function createSteerHookServer(options: SteerHookServerOptions = {}) {
  const log = options.log ?? ((line: string) => { console.log(line); });
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  let server: http.Server | null = null;
  let port: number | null = null;
  let starting: Promise<void> | null = null;

  const cancelInflight = (entry: Entry) => {
    for (const controller of entry.inflight) controller.abort();
    entry.inflight.clear();
  };

  const lose = (reason: string) => {
    if (!server) return;
    const lost = [...entries.values()];
    entries.clear();
    server = null; port = null;
    try { log(`[STEER-HOOK-LOST] reason=${reason} runs=${lost.length}`); } catch { /* logging never breaks */ }
    for (const entry of lost) {
      cancelInflight(entry);
      try { entry.abort(); } catch { /* one run must not stop the others */ }
    }
  };

  const allowRate = (entry: Entry): boolean => {
    const at = now();
    entry.hits = entry.hits.filter(t => at - t < 1000);
    if (entry.hits.length >= STEER_HOOK_RATE_PER_SECOND) return false;
    entry.hits.push(at);
    return true;
  };

  /** Session binding: the run's known id, else the first id the CLI named. */
  const sessionMatches = (entry: Entry, sessionId: unknown): boolean => {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    const expected = entry.sessionId() ?? entry.boundSession;
    if (expected === null) { entry.boundSession = sessionId; return true; }
    return sessionId === expected;
  };

  const onTool = async (entry: Entry, body: Record<string, unknown>, signal: AbortSignal): Promise<object> => {
    const toolUseId = body.tool_use_id;
    if (typeof toolUseId !== 'string' || !toolUseId || entry.used.has(toolUseId)) {
      return deny('This tool call was already decided or carries no id.');
    }
    entry.used.add(toolUseId);
    const started = now();
    let result: SteerHookDecideResult;
    try {
      result = await entry.decide({ toolName: body.tool_name, toolInput: body.tool_input, toolUseId,
        agentId: typeof body.agent_id === 'string' ? body.agent_id : null, signal });
    } catch {
      result = { output: deny('Steer safety check failed; the action was blocked.'), steered: true, policy: 'unknown', decision: 'deny' };
    }
    // Only steered turns and non-pass answers are logged: an un-steered pass is
    // every tool call of every steerable session.
    if (!result.steered && result.decision === 'pass') return result.output;
    try {
      const tool = typeof body.tool_name === 'string' ? body.tool_name.replace(/\s/gu, '_').slice(0, 120) : 'unknown';
      log(`[STEER-HOOK] run=${entry.runId} tool=${tool} tool_use_id=${toolUseId.replace(/\s/gu, '_').slice(0, 120)} `
        + `steered=${result.steered} policy=${result.policy} decision=${result.decision} latency_ms=${Math.max(0, now() - started)}`);
    } catch { /* logging never breaks a decision */ }
    return result.output;
  };

  const dispatch = async (entry: Entry, body: Record<string, unknown>, signal: AbortSignal): Promise<object> => {
    const event = body.hook_event_name;
    if (!sessionMatches(entry, body.session_id)) {
      return event === 'UserPromptSubmit'
        ? { decision: 'block', reason: 'This prompt does not belong to the run.' }
        : deny('This tool call does not belong to the run.');
    }
    if (event === 'UserPromptSubmit') {
      try { entry.onPromptSubmit(); } catch { /* proof is best-effort; unproven stays fail-closed */ }
      return {};
    }
    if (event === 'PreToolUse') return onTool(entry, body, signal);
    return {};
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url !== STEER_HOOK_PATH) { req.resume(); send(res, 405); return; }
    const token = req.headers[STEER_HOOK_TOKEN_HEADER];
    const entry = typeof token === 'string' && token ? entries.get(tokenKey(token)) : undefined;
    if (!entry) { req.resume(); send(res, 401); return; }
    if (!allowRate(entry)) { req.resume(); send(res, 429); return; }
    const raw = await readBody(req);
    if (raw === null) { send(res, 413); return; }
    let body: unknown;
    try { body = JSON.parse(raw); } catch { send(res, 400); return; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) { send(res, 400); return; }
    // A run revoked while its request was in flight gets a deny, never a decision.
    const key = tokenKey(token as string);
    if (!entries.has(key)) { send(res, 200, deny('The run has ended.')); return; }
    const controller = new AbortController();
    entry.inflight.add(controller);
    res.once('close', () => { if (!res.writableEnded) controller.abort(); });
    let answer: object;
    try {
      answer = await dispatch(entry, body as Record<string, unknown>, controller.signal);
    } finally {
      entry.inflight.delete(controller);
    }
    // Revoked (or lost) while deciding: never hand out what the run answered.
    if (controller.signal.aborted || entries.get(key) !== entry) { send(res, 200, deny('The run has ended.')); return; }
    send(res, 200, answer);
  };

  const listen = async (): Promise<void> => {
    const next = http.createServer((req, res) => {
      handle(req, res).catch(() => send(res, 500));
    });
    next.requestTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      next.once('error', reject);
      next.listen(0, '127.0.0.1', () => { next.off('error', reject); resolve(); });
    });
    server = next; port = (next.address() as AddressInfo).port;
    next.on('error', (error: Error) => { lose(`error:${error.message.replace(/\s/gu, '_').slice(0, 80)}`); next.close(); });
    next.on('close', () => { if (server === next) lose('closed'); });
  };

  return {
    /** Starts listening on 127.0.0.1 with an ephemeral port; idempotent, concurrent callers share one start. */
    start(): Promise<void> {
      if (server) return Promise.resolve();
      if (!starting) starting = listen().finally(() => { starting = null; });
      return starting;
    },
    /** The hook URL, or null when not listening. */
    url(): string | null {
      return port === null ? null : `http://127.0.0.1:${port}${STEER_HOOK_PATH}`;
    },
    register(registration: SteerHookRegistration): { token: string; revoke: () => void } {
      if (!server) throw new Error('steer hook listener is not running');
      const token = randomBytes(32).toString('base64url');
      const key = tokenKey(token);
      const entry: Entry = { ...registration, boundSession: null, used: new Set(), hits: [], inflight: new Set() };
      entries.set(key, entry);
      return { token, revoke: () => { if (entries.get(key) === entry) entries.delete(key); cancelInflight(entry); } };
    },
    size(): number {
      return entries.size;
    },
    /** Orderly stop (process exit): revokes every token and aborts every run. */
    async close(): Promise<void> {
      const current = server;
      if (!current) return;
      lose('shutdown');
      current.closeAllConnections?.();
      await new Promise<void>(resolve => { current.close(() => resolve()); });
    },
    /** Test seam: the listener fails the way a real socket error would. */
    __failForTests(error: Error): void {
      server?.emit('error', error);
    },
  };
}

export type SteerHookServer = ReturnType<typeof createSteerHookServer>;

let singleton: SteerHookServer | null = null;

/** The process-wide listener (created on first use, started by the runner). */
export function getSteerHookServer(): SteerHookServer {
  if (!singleton) singleton = createSteerHookServer();
  return singleton;
}

/** Final cleanup at process exit. */
export async function closeSteerHookServer(): Promise<void> {
  await singleton?.close();
}
