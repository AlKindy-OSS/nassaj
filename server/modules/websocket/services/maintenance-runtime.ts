import * as db from '@/modules/database/index.js';

const agents = new Set(['claude', 'codex', 'antigravity', 'opencode', 'dsh']);
const failures = new Set(['cli_not_installed', 'codex_runtime_incompatible', 'codex_runtime_changed',
  'dsh_cap_gate', 'dsh_cap_channel', 'acp_process_exited']);
export type Feature = 'start' | 'resume' | 'tools' | 'permissions';
type Source = 'local' | 'live';
type RecordEvidence = (feature: Feature, ok: boolean) => void;

/** Only transitions reach the inbox. Successful local probes never clear live failures. */
export function recordFeature(provider: string, source: Source, feature: Feature, ok: boolean) {
  if (!agents.has(provider)) return;
  try {
    const key = ['maintenance', source, feature, provider].join(':');
    const next = ok ? 'verified' : 'open';
    const prior = db.appConfigDb.getStrict(key);
    if (prior === next) return;
    db.getConnection().transaction(() => {
      if (!ok || prior === 'open') {
        db.auditLogDb.recordStrict(`harness_${source}_${feature}_${ok ? 'restored' : 'failed'}`, {
          metadata: { provider },
        });
      }
      db.appConfigDb.set(key, next);
    })();
  } catch {
    // Diagnostics must not interrupt an otherwise valid turn.
    console.warn('[maintenance] feature recording unavailable');
  }
}

/** A turn-local observer. Keys used for pairing never enter the database or logs. */
export function createTurnMonitor(provider: string, resume: string | null,
  record: RecordEvidence = (feature, ok) => recordFeature(provider, 'live', feature, ok)) {
  const tools = new Set<string>();
  let session = resume;
  let completedTool = false;
  let admitted = false;
  let ended = false;
  let activity = false;
  const permission = (allowed: boolean) => {
    admitted = allowed;
    if (!allowed) record('permissions', false);
  };
  function observe(frame: Record<string, unknown>, requestId?: string | null) {
    if (ended || frame.provider !== provider || !agents.has(provider)) return;
    const id = frame.sessionId || frame.newSessionId || frame.actualSessionId;
    if (!session && !id && requestId && frame.clientMsgId === requestId
      && (frame.kind === 'error' || (frame.kind === 'complete' && frame.success === false))
      && typeof frame.code === 'string' && failures.has(frame.code)) {
      ended = true;
      record('start', false);
      return;
    }
    if (typeof id !== 'string' || !id || (session && id !== session)) return;
    if (!session && frame.kind === 'session_created') session = id;
    if (session !== id) return;
    if (frame.kind === 'stream_delta' || frame.kind === 'tool_use'
      || (frame.kind === 'text' && frame.role === 'assistant')) activity = true;
    const tool = frame.toolId;
    if (typeof tool === 'string' && tool.length > 0 && tool.length <= 256) {
      if (frame.kind === 'tool_use' && tools.size < 128) tools.add(tool);
      const result = frame.toolResult as {isError?: boolean} | undefined;
      const settled = frame.kind === 'tool_result' || (frame.kind === 'tool_use' && result?.isError === false);
      if (settled && tools.delete(tool) && frame.isError !== true && result?.isError !== true) completedTool = true;
    }
    if (frame.kind !== 'complete' && frame.kind !== 'error') return;
    ended = true;
    if (frame.code === 'dsh_cap_tools_api') record('tools', false);
    if (typeof frame.code === 'string' && failures.has(frame.code)) record(resume ? 'resume' : 'start', false);
    else if (frame.kind === 'complete' && !frame.notStarted && !frame.code && !frame.error
      && (frame.success === true || (frame.success === undefined && activity && !frame.exitCode))) {
      record(resume ? 'resume' : 'start', true);
      if (completedTool) record('tools', true);
      if (admitted) record('permissions', true);
    }
  }
  return { observe, permission };
}
