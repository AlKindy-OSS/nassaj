import { appConfigDb } from '@/modules/database/index.js';
import { CLAUDE_REFERENCE_VECTOR_V1 } from '@/modules/execution-permissions/fixtures/claude-reference-v1.js';
import { resolveEffectivePolicy } from '@/modules/execution-permissions/policy.js';
import { createTurnMonitor, recordFeature, type Feature } from '@/modules/websocket/services/maintenance-runtime.js';
import { parseSessionIdParam } from '@/shared/session-id.js';

const session = 'maintenance-probe';
const tool = 'synthetic-call';

/** Self-check the sealed policy evaluator without launching an agent or minting a grant. */
function policyCheck(provider: string) {
  const context = {
    launchId: 'self-check', principalId: 'probe', sessionId: session, projectId: 'probe',
    workspacePath: '/probe', provider, body: provider, engine: 'sdk', entrypoint: 'ws.chat', purpose: 'sdk_turn',
  };
  const authority = {
    source: 'sealed_release_manifest', profileId: 'full_delegation', contractVersion: 'permission-parity/v1',
    profileDigest: 'sha256:' + 'a'.repeat(64), capabilityDigest: 'sha256:' + 'b'.repeat(64), protocolGeneration: 1,
  };
  const input = { context, authority, reference: CLAUDE_REFERENCE_VECTOR_V1, requestedProfile: 'full_delegation' };
  return resolveEffectivePolicy(input).kind === 'resolved'
    && resolveEffectivePolicy({ ...input, requestedProfile: 'invalid' }).kind === 'deny';
}

async function codexToolCheck() {
  const { codexTailRow } = await import('@/modules/providers/list/codex/codex-rollout-tail.js');
  const signal = { callId: tool, label: 'synthetic' };
  const start = codexTailRow({ ...signal, kind: 'spawn' }, session, new Date().toISOString());
  const result = codexTailRow({ ...signal, kind: 'settle' }, session, new Date().toISOString());
  return start.kind === 'tool_use' && result.kind === 'tool_result' && result.toolId === start.toolId;
}

async function opencodeToolCheck() {
  const { OpenCodeSessionsProvider } = await import('@/modules/providers/list/opencode/opencode-sessions.provider.js');
  const [frame] = new OpenCodeSessionsProvider().normalizeMessage({ type: 'tool_use', part: {
    tool: 'read', callID: tool, state: { status: 'completed', input: {}, output: 'done' },
  } }, session);
  return frame?.toolId === tool && frame.kind === 'tool_use' && frame.toolResult?.isError === false;
}

async function claudeToolCheck() {
  const { ClaudeSessionsProvider } = await import('@/modules/providers/list/claude/claude-sessions.provider.js');
  const [frame] = new ClaudeSessionsProvider().normalizeMessage({
    type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: tool, name: 'Read', input: {} }] },
  }, session);
  return frame?.kind === 'tool_use' && frame.toolId === tool;
}

const toolChecks = new Map<string, () => Promise<boolean>>([
  ['codex', codexToolCheck],
  ['opencode', opencodeToolCheck],
  ['claude', claudeToolCheck],
]);

async function toolCheck(provider: string) {
  const check = toolChecks.get(provider);
  if (check) return check();
  const { normalizeSessionUpdate } = await import('@/modules/providers/shared/acp/acp-session-client.js');
  return ['tool_call', 'tool_call_update'].every(sessionUpdate => {
    const frame = normalizeSessionUpdate({sessionUpdate, toolCallId: tool, status: 'completed'});
    return frame.type === 'tool' && frame.toolCallId === tool;
  });
}

function lifecycle(provider: string, feature: 'start' | 'resume') {
  let passed = false;
  const id = parseSessionIdParam(session);
  const observer = createTurnMonitor(provider, feature === 'resume' ? id : null, (name, ok) => {
    if (name === feature) passed = ok;
  });
  if (feature === 'start') observer.observe({provider, kind: 'session_created', sessionId: id});
  observer.observe({provider, kind: 'complete', sessionId: 'other', success: true});
  if (passed) return false;
  observer.observe({provider, kind: 'complete', sessionId: id, success: true});
  return passed;
}

/** Pure synthetic fixtures exercise application boundaries independently of provider traffic. */
export async function runFunctionalChecks(provider: string, afterUpdate = false) {
  const checks: [Feature, () => boolean | Promise<boolean>][] = [
    ['start', () => lifecycle(provider, 'start')], ['resume', () => lifecycle(provider, 'resume')],
    ['permissions', () => policyCheck(provider)], ['tools', () => toolCheck(provider)],
  ];
  const results = [];
  for (const [feature, check] of checks) {
    if (afterUpdate) {
      const key = ['maintenance', 'live', feature, provider].join(':');
      try {
        if (appConfigDb.getStrict(key) !== 'open') appConfigDb.set(key, 'pending');
      } catch { /* A diagnostic write must never prevent the remaining checks. */ }
    }
    let ok = false;
    try { ok = await check(); } catch { /* Only the affected local check fails. */ }
    recordFeature(provider, 'local', feature, ok);
    results.push({ feature, ok });
  }
  return results;
}
