import { runOutsideWriterContext } from '@/services/update-writer-lease.js';
import { freshFrameGuard } from '@/shared/writer-target.js';
import { isSessionId } from '@/shared/session-id.js';

import { HARNESS_CAPABILITIES } from '../../../shared/harness-capabilities.contract.js';
import { CREATION_GUARD } from './session-creation-guard.js';
import { creationSchemas, type CreationDispatch, type CreationTask } from './session-creation.js';

const creationProvider = creationSchemas.create_session.shape.task.shape.provider;

type Writer = { send(payload: unknown): void; setSessionId(id: string): void };
type User = { id: number; role: string; authorization_generation: number };
type Catalog = { models: { degraded?: boolean; OPTIONS: { value: string }[] }; revalidating?: boolean };
type Scope = { userId: number; clientMsgId: string; provider: string; sessionId: string };
type Ports<W extends Writer> = {
  getProjectPath(sourceId: string): string | null | undefined;
  getUser(id: number): User | undefined;
  getModels(provider: CreationTask['provider'], userId: number, principal: unknown): Promise<Catalog>;
  acquireWriterLease(kind: string): Promise<{ release(): void }>;
  createWriter(userId: number): W;
  accepted(scope: Scope): boolean;
  dispatchProviderCommand(type: string, data: Record<string, unknown>, writer: W, userId: number, principal: unknown): Promise<void>;
};

type IdentityChecks = {
  isPrincipalCurrent(principal: unknown, userId: number): boolean;
  getTokenEpoch(userId: number): number;
  tokenSidOf(claims: unknown): string | null;
  isTokenSidRevoked(sid: string): boolean;
  isSsoSessionIdleExpired(sid: string): boolean;
};

/** A running turn survives logout, but it cannot start new work for the signed-out session. */
export function createCreationPrincipalCheck(checks: IdentityChecks) {
  return (principal: unknown, userId: number): boolean => {
    try {
      if (!checks.isPrincipalCurrent(principal, userId)) return false;
      const p = principal as Record<string, unknown>;
      if (p.authenticationKind === 'device_session') return true; // Wallet checked by the base gate.
      if (p.authenticationKind !== 'session' || !Number.isSafeInteger(p.tokenEpoch)) return false;
      const sid = checks.tokenSidOf({ sid: p.tokenSid });
      return sid !== null && p.tokenEpoch === checks.getTokenEpoch(userId)
        && !checks.isTokenSidRevoked(sid) && !checks.isSsoSessionIdleExpired(sid);
    } catch {
      return false;
    }
  };
}

/** No picker sentinel, carrier or provider substitution. Membership is checked on the member's catalog too. */
export function validateCreationModel(task: CreationTask): boolean {
  return creationProvider.options.includes(task.provider)
    && !['auto', 'default'].includes(task.model)
    && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}(?:\[1m\])?$/.test(task.model);
}

function permissionMode({ run, task }: CreationDispatch) {
  const mode = run.permissionMode;
  if (mode === 'plan') return HARNESS_CAPABILITIES[task.provider].permissionModes.includes(mode) ? mode : null;
  // dontAsk is a Claude SDK mode outside the shared picker modes.
  if (mode === 'dontAsk') return task.provider === creationProvider.enum.claude ? mode : null;
  if (mode === 'default' || mode === 'bypassPermissions') return mode;
  // "acceptEdits" in Codex allows all workspace commands without asking.
  if (mode === 'acceptEdits' || mode === 'auto') return 'default';
  return null;
}

function observeCreation<W extends Writer>(deps: Ports<W>, ctx: CreationDispatch, entered: () => boolean) {
  const { sourceId, task: { provider }, userId, clientMsgId } = ctx;
  const writer = deps.createWriter(userId);
  let bound: string | null = null;
  let accepted = false;
  let failure: string | undefined;
  let completed = false;
  const setSessionId = writer.setSessionId.bind(writer);
  // Providers may set their native id before emitting session_created. Only bind
  // after the workspace layer forwards the verified frame to this writer.
  writer.setSessionId = (id: string) => { if (id === bound) setSessionId(id); };
  const allow = freshFrameGuard(writer, sourceId, provider, id => {
    bound = id;
    setSessionId(id);
    ctx.onCreated(id);
  });
  const check = () => {
    if (accepted || !bound || !deps.accepted({ provider, userId, clientMsgId, sessionId: bound })) return;
    accepted = true;
    ctx.onAccepted(bound);
  };
  const send = writer.send.bind(writer);
  writer.send = (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const f = payload as Record<string, unknown>;
    if ((f.clientMsgId && f.clientMsgId !== clientMsgId) || (f.provider && f.provider !== provider)) return;
    if (f.kind === 'session_created' && (!entered() || !isSessionId(f.sessionId ?? f.newSessionId)
      || (f.actualSessionId && f.actualSessionId !== (f.sessionId ?? f.newSessionId)))) return;
    if (!allow(f) || [f.sessionId, f.newSessionId, f.actualSessionId].some(id => id && id !== bound)) return;
    check();
    if (f.kind === 'error' || (f.kind === 'complete' && (f.success === false || f.notStarted || f.error || f.exitCode))) {
      failure = f.code === 'permission_denied' || f.code === 'provider_unsupported' ? f.code : 'provider_failed';
    } else if (f.kind === 'complete' && !f.code && f.success === true && f.exitCode === 0) {
      completed = true;
    }
    send(payload);
  };
  return { writer, finish() {
    check();
    if (failure || !accepted) ctx.onFailed(failure ?? 'acceptance_unconfirmed');
    else if (completed) ctx.onCompleted();
  } };
}

async function launch<W extends Writer>(deps: Ports<W>, ctx: CreationDispatch, cwd: string, mode: string) {
  const { userId, clientMsgId, task: { provider, prompt, model } } = ctx;
  const authorized = () => ctx.isAuthorized() && deps.getProjectPath(ctx.sourceId) === cwd;
  if (!authorized()) return ctx.onFailed('source_unavailable');
  let catalog: Catalog;
  try { catalog = await deps.getModels(provider, userId, ctx.run.principal); }
  catch { return ctx.onFailed('model_unavailable'); }
  if (catalog.revalidating || catalog.models.degraded || !catalog.models.OPTIONS.some(o => o.value === model)) {
    return ctx.onFailed('model_unavailable');
  }
  const user = deps.getUser(userId);
  if (!user || user.id !== userId || !authorized()) return ctx.onFailed('source_unavailable');
  const principal = Object.freeze({
    id: user.id, role: user.role, authorizationGeneration: user.authorization_generation,
    authenticationKind: 'internal_service', authenticationCredentialId: clientMsgId,
  });
  let entered = false;
  let refusal: string | null = null;
  const guard = (actualModel: string, actualMode: string) => {
    if (actualModel !== model) refusal = 'model_unavailable';
    else if (actualMode !== mode && !(mode === 'bypassPermissions' && actualMode === 'acceptEdits')) refusal = 'permission_denied';
    else if (!authorized()) refusal = 'source_unavailable';
    if (refusal) throw new Error(refusal);
    entered = true;
  };
  const observed = observeCreation(deps, ctx, () => entered);
  const options = { cwd, model, permissionMode: mode, clientMsgId, [CREATION_GUARD]: guard };
  try {
    await deps.dispatchProviderCommand(provider + '-command', { command: prompt, options }, observed.writer, userId, principal);
  } catch { return ctx.onFailed(refusal ?? 'provider_failed'); }
  if (refusal) return ctx.onFailed(refusal);
  observed.finish();
}

/** Start an independent provider turn under its own update lease, through normal chat admission. */
export function createSessionDispatcher<W extends Writer>(deps: Ports<W>) {
  return (ctx: CreationDispatch): Promise<void> => runOutsideWriterContext(async () => {
    const cwd = deps.getProjectPath(ctx.sourceId);
    if (!cwd || !ctx.isAuthorized()) return ctx.onFailed('source_unavailable');
    if (!validateCreationModel(ctx.task)) return ctx.onFailed('model_unavailable');
    const mode = permissionMode(ctx);
    if (!mode) return ctx.onFailed('permission_denied');
    let lease;
    try { lease = await deps.acquireWriterLease('provider-turn'); }
    catch { return ctx.onFailed('update_maintenance_active'); }
    try { await launch(deps, ctx, cwd, mode); }
    finally { lease.release(); }
  });
}
