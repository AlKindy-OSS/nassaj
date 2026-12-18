import { readExecutionLimits, readLaunchMode, type ExecutionLimits } from '../../shared/execution-limits.contract.js';

import { isSameUser } from '../shared/same-user.js';

type Launch =
  | { provider: 'codex'; sandboxMode: unknown; approvalPolicy: unknown; networkAccessEnabled?: boolean }
  | { provider: 'claude' | 'opencode' | 'dsh'; mode: unknown }
  | { provider: 'antigravity'; transport: 'print' | 'acp'; skip: boolean };
type Identity = { sessionId?: string | null; clientMsgId?: string | null };
type Sender = {
  userId: unknown;
  ws?: { userId?: unknown };
  runFenceRevoked?: boolean;
  isRunOutputRevoked?(id: string): boolean;
  sendViewerFrames?(primary: unknown, mirror: unknown, sessionId: null): void;
};

function limitsOf(launch: Launch): Pick<ExecutionLimits, 'sandbox' | 'network' | 'approval' | 'enforcement'> {
  if (launch.provider === 'codex') {
    const { sandboxMode, approvalPolicy } = launch;
    const sandbox = sandboxMode === 'workspace-write' || sandboxMode === 'danger-full-access' ? sandboxMode : 'unknown';
    const approval = approvalPolicy === 'never' || approvalPolicy === 'on-request' ? approvalPolicy : 'unknown';
    // Only the SDK policy is known. Omission leaves the SDK default, not proof of a blocked connection.
    if (sandbox === 'workspace-write') {
      return { sandbox, approval, network: launch.networkAccessEnabled === true ? 'enabled' : 'default-off', enforcement: 'sdk' };
    }
    return { sandbox, approval, network: sandbox === 'danger-full-access' ? 'unrestricted' : 'unknown', enforcement: 'sdk' };
  }
  const unverified = { sandbox: 'unknown', network: 'unknown' } as const;
  if (launch.provider === 'antigravity') {
    return { ...unverified, approval: launch.skip ? 'skip' : 'unknown', enforcement: launch.transport };
  }
  return { ...unverified, approval: readLaunchMode(launch.mode), enforcement: launch.provider === 'claude' ? 'sdk' : 'tool-broker' };
}

/** Unbuffered like Claude owner notices. Null mirror target keeps this out of session fan-out and replay. */
export function sendExecutionLimits(writer: Sender | null, identity: Identity, launch: Launch): void {
  if (typeof writer?.sendViewerFrames !== 'function' || !isSameUser(writer.ws?.userId, writer.userId)) return;
  const frame = readExecutionLimits({
    type: 'execution-limits', sessionId: identity.sessionId, clientMsgId: identity.clientMsgId,
    provider: launch.provider, ...limitsOf(launch),
  });
  if (!frame || writer.runFenceRevoked || writer.isRunOutputRevoked?.(frame.sessionId) !== false) return;
  writer.sendViewerFrames(frame, frame, null);
}
