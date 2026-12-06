/**
 * session-warning (T-1801 M5, ADR-236; qa round 1 C1, I2): the redaction warnings
 * of one run, and their audit at run start.
 *
 * The warnings combine the node's host-set status, the Claude hook check of M6
 * (`claudeHook.state`; a failing check reads as `unknown`) and, for a Claude
 * session, an unverified-version event of that session. The audit is written by
 * the server when a turn is admitted (chat and REST, headless included), once
 * per session and warning set, and on every run that has no session id yet.
 * T-2128 item 3: a Codex or agy run also leaves a `harness_guard_gap` row naming the tool input
 * no nassaj guard checks there (whatever the redaction switch), once per session. Fleet lag: a
 * Codex run on a server whose nassaj-core lacks guards adds `codex_core_guards_incomplete` and
 * the guard names (the launch is not refused for lag, ADR-236).
 */
import os from 'node:os';

import { auditLogDb } from '@/modules/database/index.js';

import {
  guardGapsFor, sessionWarnings, type GuardGapCode, type RedactionStatusInput, type SessionWarningCode,
} from '../../../shared/model-redaction-coverage.js';
import { codexCoreGuardsMissing } from '../isolation/codex-core-guard-status.js';

import { claudeHookStateForUser } from './claude-hook-drift.js';
import { defaultRedactionDir } from './host-fingerprint-set.js';
import { sessionHasClaudeUnverified } from './hook-events-summary.js';
import { getKnownValueService } from './known-value-runtime.js';
import { nativeHarnessUnverified, nativeRedactHookShipped } from './native-redact-status.js';

export type RunWarningDeps = {
  status: () => RedactionStatusInput;
  /** The hook state for this member's run (their own spawn, else the node-wide worst). */
  claudeHookState: (userId: unknown) => string;
  claudeUnverified: (sessionId: string) => boolean;
  /** Fleet lag: pinned Codex guards this server's nassaj-core does not ship (default none). */
  coreGuardsMissing?: () => string[];
  /** T-1801 M7: the Codex / agy redaction hook runs for this member's session (default: core and member home). */
  nativeHookShipped?: (provider: string, userId: unknown) => boolean;
  /** T-1801 M7 qa H2: the installed Codex / agy CLI is not a verified version (a warning only). */
  nativeUnverified?: (provider: string) => boolean;
};

export type RunWarningInput = { provider: string; sessionId: string | null; userId?: unknown };

export const defaultRunWarningDeps: RunWarningDeps = {
  status: () => getKnownValueService().getStatus(),
  claudeHookState: (userId) => claudeHookStateForUser(userId),
  claudeUnverified: (sessionId) => sessionHasClaudeUnverified(defaultRedactionDir(os.homedir()), sessionId),
  coreGuardsMissing: () => codexCoreGuardsMissing(),
  nativeHookShipped: (provider, userId) => nativeRedactHookShipped(provider, { userId }),
  nativeUnverified: (provider) => nativeHarnessUnverified(provider),
};

export type GuardGaps = { gaps: GuardGapCode[]; missingGuards: string[] };

/** The guard gaps of one run: the harness's static gaps, plus core lag for Codex. Never throws. */
export function runGuardGaps(provider: string, deps: Pick<RunWarningDeps, 'coreGuardsMissing'> = defaultRunWarningDeps): GuardGaps {
  const gaps = guardGapsFor(provider);
  if (provider !== 'codex') return { gaps, missingGuards: [] };
  let missingGuards: string[] = [];
  try { missingGuards = deps.coreGuardsMissing?.() ?? []; } catch { missingGuards = []; }
  return missingGuards.length > 0
    ? { gaps: [...gaps, 'codex_core_guards_incomplete'], missingGuards }
    : { gaps, missingGuards };
}

function safeHookState(deps: RunWarningDeps, userId: unknown): string {
  try {
    return deps.claudeHookState(userId);
  } catch {
    return 'unknown';
  }
}

/** Whether the Codex / agy redaction hook ships; a failing read is "not shipped". */
function safeShipped(deps: RunWarningDeps, provider: string, userId: unknown): boolean {
  try {
    return deps.nativeHookShipped?.(provider, userId) === true;
  } catch {
    return false;
  }
}

/** Whether the Codex / agy CLI version is unverified; a failing read is "not flagged" (warning only). */
function safeUnverified(deps: RunWarningDeps, provider: string): boolean {
  try {
    return deps.nativeUnverified?.(provider) === true;
  } catch {
    return false;
  }
}

/** The warning codes for one run. Throws only when the status read throws. */
export function runWarnings({ provider, sessionId, userId = null }: RunWarningInput, deps: RunWarningDeps = defaultRunWarningDeps):
  SessionWarningCode[] {
  const isClaude = provider === 'claude';
  return sessionWarnings(deps.status(), provider, {
    claudeHookState: isClaude ? safeHookState(deps, userId) : null,
    claudeUnverified: isClaude && sessionId !== null && deps.claudeUnverified(sessionId),
    nativeHookShipped: !isClaude && safeShipped(deps, provider, userId),
    nativeUnverified: !isClaude && safeUnverified(deps, provider),
  });
}

type AuditRow = { userId: number | null; metadata: { provider: string; sessionId: string | null; warnings: string[] } };

type GuardGapRow = {
  userId: number | null;
  metadata: { provider: string; sessionId: string | null; gaps: string[]; missingGuards?: string[] };
};

type AuditDeps = RunWarningDeps & {
  record: (row: AuditRow) => void;
  /** T-2128 item 3: the `harness_guard_gap` row (no secrets: provider, session id and codes). */
  recordGuardGap?: (row: GuardGapRow) => void;
  maxRemembered?: number;
};

export type RunAuditInput = RunWarningInput & { userId: unknown };

/** True once per session and key (a run without a session id is always new); bounded memory. */
function createOnce(cap: number): (sessionId: string | null, key: string) => boolean {
  const remembered = new Set<string>();
  return (sessionId, key) => {
    if (sessionId === null) return true;
    const entry = `${sessionId}|${key}`;
    if (remembered.has(entry)) return false;
    if (remembered.size >= cap) remembered.delete(remembered.values().next().value as string);
    remembered.add(entry);
    return true;
  };
}

const auditUserId = (userId: unknown) => {
  const id = Number(userId);
  return Number.isInteger(id) ? id : null;
};

/** Builds the run-start audit; the returned function never throws. */
export function createSessionWarningAudit(deps: AuditDeps): (input: RunAuditInput) => void {
  const once = createOnce(deps.maxRemembered ?? 5000);
  return ({ userId, provider, sessionId }) => {
    try {
      const { gaps, missingGuards } = runGuardGaps(provider, deps);
      if (gaps.length > 0 && deps.recordGuardGap && once(sessionId, `gap:${gaps.join(',')}:${missingGuards.join(',')}`)) {
        const metadata = { provider, sessionId, gaps, ...(missingGuards.length > 0 ? { missingGuards } : {}) };
        deps.recordGuardGap({ userId: auditUserId(userId), metadata });
      }
    } catch {
      /* auditing a gap must never stop a run */
    }
    try {
      const warnings = runWarnings({ provider, sessionId, userId }, deps);
      if (warnings.length === 0 || !once(sessionId, warnings.join(','))) return;
      deps.record({ userId: auditUserId(userId), metadata: { provider, sessionId, warnings } });
    } catch {
      /* auditing a warning must never stop a run */
    }
  };
}

/** The process-wide run-start audit (`model_redaction_session_warning`, `harness_guard_gap`). */
export const auditRunRedactionWarning = createSessionWarningAudit({
  ...defaultRunWarningDeps,
  record: (row) => auditLogDb.record('model_redaction_session_warning', row),
  recordGuardGap: (row) => auditLogDb.record('harness_guard_gap', row),
});
