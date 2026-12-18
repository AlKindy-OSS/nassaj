/** Sender-only launch information. This frame is never a permission input or a connectivity probe. */
export interface ExecutionLimits {
  type: 'execution-limits';
  sessionId: string;
  clientMsgId: string;
  provider: 'claude' | 'codex' | 'opencode' | 'dsh' | 'antigravity';
  sandbox: 'workspace-write' | 'danger-full-access' | 'unknown';
  network: 'enabled' | 'default-off' | 'unrestricted' | 'unknown';
  approval: 'never' | 'on-request' | 'skip' | 'unknown' | typeof CLAUDE_MODES[number];
  enforcement: 'sdk' | 'tool-broker' | 'print' | 'acp';
}

const CLAUDE_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto'] as const;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const FIELDS = ['type', 'sessionId', 'clientMsgId', 'provider', 'sandbox', 'network', 'approval', 'enforcement'];

/** Keep only the modes supported by Claude and its two permission brokers. */
export function readLaunchMode(value: unknown): typeof CLAUDE_MODES[number] | 'unknown' {
  return CLAUDE_MODES.find((mode) => mode === value) ?? 'unknown';
}

function matchesLauncher(frame: ExecutionLimits): boolean {
  const { provider, sandbox, network, approval, enforcement } = frame;
  if (provider === 'codex') {
    if (enforcement !== 'sdk' || !['never', 'on-request', 'unknown'].includes(approval)) return false;
    if (sandbox === 'workspace-write') return network === 'enabled' || network === 'default-off';
    if (sandbox === 'danger-full-access') return network === 'unrestricted';
    return sandbox === 'unknown' && network === 'unknown';
  }
  if (sandbox !== 'unknown' || network !== 'unknown') return false;
  if (provider === 'antigravity') {
    return (enforcement === 'print' || enforcement === 'acp') && (approval === 'skip' || approval === 'unknown');
  }
  if (readLaunchMode(approval) !== approval) return false;
  if (provider === 'claude') return enforcement === 'sdk';
  return (provider === 'opencode' || provider === 'dsh') && enforcement === 'tool-broker';
}

/** Validate an exact, bounded frame on both sides of the chat socket. */
export function readExecutionLimits(value: unknown): ExecutionLimits | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).length !== FIELDS.length || !FIELDS.every((field) => Object.prototype.hasOwnProperty.call(value, field))) return null;
  const frame = value as ExecutionLimits;
  if (frame.type !== 'execution-limits' || typeof frame.sessionId !== 'string' || !ID.test(frame.sessionId)
    || typeof frame.clientMsgId !== 'string' || !ID.test(frame.clientMsgId)) return null;
  return matchesLauncher(frame) ? frame : null;
}
