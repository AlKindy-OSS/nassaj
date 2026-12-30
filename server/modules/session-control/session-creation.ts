/** T-2294. One service behind both human-authorized MCP transports. */
import { createHash } from 'node:crypto';

import { z } from 'zod';

import type { CreationKey, CreationRow, sessionCreationDb } from '@/modules/database/index.js';
import { isSessionId } from '@/shared/session-id.js';
import { isVerifiedActorKind } from '@/shared/verified-actor-kinds.js';

import type { SessionControlRun } from './session-control.service.js';

const taskSchema = z.strictObject({
  provider: z.enum(['claude', 'codex']),
  model: z.string().min(1).max(128).regex(/^\S+$/u),
  prompt: z.string().min(1).max(32_768).regex(/\S/u),
});
const requestId = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);

export const creationSchemas = {
  create_session: z.strictObject({ request_id: requestId, task: taskSchema }),
  create_sessions: z.strictObject({ request_id: requestId, tasks: z.array(taskSchema).min(1).max(6) }),
};

export type CreationTask = z.infer<typeof taskSchema>;
export type CreationRun = SessionControlRun & { permissionMode?: string };
export type CreationDispatch = {
  run: CreationRun; userId: number; sourceId: string; task: CreationTask; clientMsgId: string;
  isAuthorized(): boolean;
  onCreated(sessionId: string): void;
  onAccepted(sessionId: string): void;
  onFailed(code: string): void;
  onCompleted(): void;
};
type Scope = { clientMsgId: string; userId: number; provider: string; sessionId: string };
export type CreationDependencies = {
  ledger: typeof sessionCreationDb;
  authorize(run: CreationRun, sourceId: string): boolean;
  isPrincipalCurrent(principal: unknown, userId: number): boolean;
  validateModel(task: CreationTask): boolean;
  dispatch(job: CreationDispatch): Promise<void>;
  audit(userId: number, metadata: Record<string, unknown>): void;
  readDelivery(scope: Scope): {
    clientMsgId: string; sessionId: string; provider: string; acceptedAt: string | null;
    lifecycleStatus: string; verdictJson: string | null; steerStatus?: string | null;
  } | undefined;
  timeoutMs?: number;
};
type Context = { run: CreationRun; deps: CreationDependencies; key: CreationKey };
let configured: CreationDependencies | undefined;

/** Replace all ports together. A run never borrows another call's identity. */
export function configureCreation(deps: CreationDependencies): void {
  configured = deps;
}

/** Interactive server-stamped principals only. A malformed device must not bypass revocation. */
export function isCreationPrincipal(principal: unknown, userId: number | null): boolean {
  if (!userId || !Number.isSafeInteger(userId) || userId < 1 || !principal || typeof principal !== 'object') return false;
  const p = principal as Record<string, unknown>;
  if (!isVerifiedActorKind(p.authenticationKind) || !Number.isSafeInteger(p.authorizationGeneration)
    || (p.userId ?? p.id) !== userId || (p.id !== undefined && p.id !== userId)) return false;
  if (p.authenticationKind === 'session') return true;
  return p.userId === userId && typeof p.deviceSessionId === 'string' && p.deviceSessionId.length > 0
    && typeof p.slotId === 'string' && p.slotId.length > 0 && Number.isSafeInteger(p.deviceGeneration);
}

function denial({ run, deps, key }: Context): string | null {
  try {
    if (run.userId !== key.userId || !isCreationPrincipal(run.principal, key.userId)
      || deps.isPrincipalCurrent(run.principal, key.userId) !== true) return 'identity_changed';
    const origin = run.originDenial();
    if (origin !== null) return origin === 'hop_denied' ? origin : 'origin_denied';
    if (run.liveSessionId() !== key.sourceId || !run.permissionMode
      || deps.authorize(run, key.sourceId) !== true) return 'permission_denied';
    return null;
  } catch { return 'permission_denied'; }
}

function audit({ deps, key }: Context, result: string, index?: number): void {
  try {
    deps.audit(key.userId, { action: 'create_session', via_session_id: key.sourceId, index, result });
  } catch { /* The ledger remains authoritative even if audit delivery fails. */ }
}

const knownErrors = new Set(['model_unavailable', 'permission_denied', 'provider_failed', 'source_unavailable',
  'update_maintenance_active', 'provider_unsupported', 'identity_changed', 'hop_denied', 'origin_denied']);

function receipt(ctx: Context, clientMsgId: string, sessionId: string, provider: string) {
  const proof = ctx.deps.readDelivery({ userId: ctx.key.userId, clientMsgId, sessionId, provider });
  if (!proof || proof.steerStatus || proof.sessionId !== sessionId || proof.clientMsgId !== clientMsgId
    || proof.provider !== provider || !proof.acceptedAt) return undefined;
  return proof;
}

/** Timeout releases the caller only. Provider callbacks keep advancing the durable row. */
function launch(ctx: Context, row: CreationRow, task: CreationTask): Promise<void> {
  const { deps, key, run } = ctx;
  const { clientMsgId: id, index } = row;
  const ledger = deps.ledger;
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, deps.timeoutMs ?? 15_000);
    const finish = () => { clearTimeout(timer); resolve(); };
    const record = (state: string, change: () => number) => {
      try {
        if (change()) {
          audit(ctx, state, index);
          if (state !== 'created') finish();
        }
      } catch { audit(ctx, 'storage_error', index); finish(); }
    };
    const onFailed = (reason: string) => {
      if (reason === 'acceptance_unconfirmed') return finish();
      const code = knownErrors.has(reason) ? reason : 'dispatch_failed';
      record(code, () => ledger.failed(id, code));
    };
    try {
      const denied = denial(ctx);
      if (denied) return onFailed(denied);
      if (deps.validateModel(task) !== true) return onFailed('model_unavailable');
      audit(ctx, 'dispatch', index);
      void deps.dispatch({
        run, userId: key.userId, sourceId: key.sourceId, clientMsgId: id, task, isAuthorized: () => !denial(ctx),
        onCreated: sid => {
          if (isSessionId(sid) && sid !== key.sourceId) record('created', () => ledger.created(id, sid));
        },
        onAccepted: sid => record('accepted', () =>
          isSessionId(sid) && receipt(ctx, id, sid, task.provider) ? ledger.accepted(id, sid) : 0),
        onCompleted: () => record('completed', () => ledger.completed(id)),
        onFailed,
      }).catch(() => onFailed('provider_failed'));
    } catch { onFailed('provider_failed'); }
  });
}

function reconcile(ctx: Context, row: CreationRow, task: CreationTask): void {
  const { ledger } = ctx.deps;
  const { sessionId, clientMsgId, status } = row;
  if (!sessionId || (status !== 'created' && status !== 'accepted')) return;
  const proof = receipt(ctx, clientMsgId, sessionId, task.provider);
  if (!proof) return;
  if (status === 'created') ledger.accepted(clientMsgId, sessionId);
  if (proof.lifecycleStatus !== 'terminal' || !proof.verdictJson) return;
  let verdict: Record<string, unknown>;
  try { verdict = JSON.parse(proof.verdictJson); } catch { return; }
  if (!verdict || verdict.sessionId !== sessionId || verdict.clientMsgId !== clientMsgId
    || verdict.provider !== task.provider || (verdict.actualSessionId !== undefined && verdict.actualSessionId !== sessionId)) return;
  if (verdict.kind === 'error' || verdict.success === false || verdict.notStarted === true || verdict.hookStopped === true
    || (typeof verdict.exitCode === 'number' && verdict.exitCode !== 0)) {
    ledger.failed(clientMsgId, 'provider_failed');
  } else if (verdict.kind === 'complete' && !verdict.error && !verdict.code
    && verdict.success === true && verdict.exitCode === 0 && verdict.sameClientMsgIdRetryable !== true) {
    ledger.completed(clientMsgId);
  }
}

function present(row: CreationRow, task: CreationTask) {
  return {
    index: row.index, provider: task.provider, model: task.model, status: row.status,
    accepted: Boolean(row.accepted), completed: row.status === 'completed',
    ...(row.sessionId ? { session_id: row.sessionId, address: 'nassaj:' + row.sessionId } : {}),
    ...(row.code ? { code: row.code } : {}),
  };
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const answer = (body: object, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(body) }], isError });
function refuse(code: string, ctx?: Context) {
  if (ctx) audit(ctx, code);
  return answer({ code, message: 'Session creation refused: ' + code }, true);
}

/** Validate, claim once, then wait for each launch or read a prior attempt without replaying it. */
export async function handleCreation(name: string, input: unknown, run: CreationRun) {
  const deps = configured;
  if (name !== 'create_session' && name !== 'create_sessions') return refuse('invalid_input');
  const parsed = creationSchemas[name].safeParse(input);
  if (!parsed.success) return refuse('invalid_input');
  if (!deps || !isCreationPrincipal(run.principal, run.userId) || !run.userId) return refuse('unauthenticated');
  try {
    const sourceId = run.liveSessionId();
    if (!isSessionId(sourceId)) return refuse('source_unavailable');
    const request = parsed.data.request_id;
    const tasks = 'tasks' in parsed.data ? parsed.data.tasks : [parsed.data.task];
    const key = { userId: run.userId, sourceId, requestHash: hash(request) };
    const ctx = { key, deps, run };
    const blocked = denial(ctx);
    if (blocked) return refuse(blocked, ctx);
    const claim = deps.ledger.reserve(key, hash(JSON.stringify([name, tasks])), tasks.length);
    if (claim.error) return refuse(claim.error, ctx);
    if (claim.fresh) {
      await Promise.all(claim.rows.map(row => launch(ctx, row, tasks[row.index])));
    } else {
      for (const row of claim.rows) reconcile(ctx, row, tasks[row.index]);
    }
    const revoked = denial(ctx);
    if (revoked) return refuse(revoked, ctx);
    return answer({ request_id: request, results: deps.ledger.read(key).map(row => present(row, tasks[row.index])) });
  } catch { return refuse('internal_error'); }
}
