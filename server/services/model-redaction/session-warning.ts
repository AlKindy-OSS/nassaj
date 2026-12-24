/**
 * session-warning (T-1801 M5, ADR-236; qa round 1 C1, I2): the redaction warnings
 * of one run, and their audit at run start.
 *
 * The warnings combine the node's host-set status, the Claude hook check of M6
 * (`claudeHook.state`; a failing check reads as `unknown`) and, for Codex and
 * agy, whether their redaction hook ships. No harness version is ever a warning
 * (owner 2026-12-12: nassaj works with every harness version). The audit is written by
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
  assessSession, guardGapsFor, sessionWarnings, type GuardGapCode, type HookReading,
  type RedactionStatusInput, type SessionAssessment, type SessionWarningCode,
} from '../../../shared/model-redaction-coverage.js';
import { codexCoreGuardsMissing } from '../isolation/codex-core-guard-status.js';

import { claudeHookStateForUser } from './claude-hook-drift.js';
import { hookEventsReadable } from './hook-events-summary.js';
import { defaultRedactionDir } from './host-fingerprint-set.js';
import { getKnownValueService } from './known-value-runtime.js';
import { nativeRedactHookShipped } from './native-redact-status.js';

export type RunWarningDeps = {
  status: () => RedactionStatusInput;
  /**
   * The hook state for this member's run (their own spawn, else the node-wide worst). T-2189 F1: a
   * reading with its source; a bare state has no provenance and counts as measured (worst case).
   */
  claudeHookState: (userId: unknown) => HookReading | string;
  /** Fleet lag: pinned Codex guards this server's nassaj-core does not ship (default none). */
  coreGuardsMissing?: () => string[];
  /** T-1801 M7: the Codex / agy redaction hook runs for this member's session (default: core and the run's home). */
  nativeHookShipped?: (provider: string, userId: unknown, sessionId: string | null) => boolean;
  /** T-2189: false when the hook events file exists but cannot be read safely (default: true). */
  eventsReadable?: () => boolean;
};

export type RunWarningInput = { provider: string; sessionId: string | null; userId?: unknown };

export const defaultRunWarningDeps: RunWarningDeps = {
  status: () => getKnownValueService().getStatus(),
  claudeHookState: (userId) => claudeHookStateForUser(userId),
  coreGuardsMissing: () => codexCoreGuardsMissing(),
  nativeHookShipped: (provider, userId, sessionId) => nativeRedactHookShipped(provider, { userId, sessionId, requireRun: true }),
  eventsReadable: () => hookEventsReadable(defaultRedactionDir(os.homedir())),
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

/** The hook reading for a run; a failing check is `unknown` with no provenance (worst case). */
function safeHookReading(deps: RunWarningDeps, userId: unknown): HookReading {
  try {
    const value = deps.claudeHookState(userId);
    return typeof value === 'string' ? { state: value } : value;
  } catch {
    return { state: 'unknown' };
  }
}

/** Whether the Codex / agy redaction hook ships; a failing read is "not shipped". */
function safeShipped(deps: RunWarningDeps, { provider, userId = null, sessionId }: RunWarningInput): boolean {
  try {
    return deps.nativeHookShipped?.(provider, userId, sessionId) === true;
  } catch {
    return false;
  }
}

/** The warning codes for one run. Throws only when the status read throws. */
export function runWarnings({ provider, userId = null, sessionId }: RunWarningInput, deps: RunWarningDeps = defaultRunWarningDeps):
  SessionWarningCode[] {
  const isClaude = provider === 'claude';
  return sessionWarnings(deps.status(), provider, {
    claudeHookState: isClaude ? safeHookReading(deps, userId).state : null,
    nativeHookShipped: !isClaude && safeShipped(deps, { provider, userId, sessionId }),
  });
}

/** A read that throws is treated as false (unshipped hook, unreadable events). */
function safeFlag(read: (() => boolean) | undefined, fallback: boolean): boolean {
  try {
    return read ? read() === true : fallback;
  } catch {
    return false;
  }
}

/**
 * T-2189 (ADR-236 U15): the tiered view of one run for the session header. A status read that
 * throws is `unknown` (`status_unreadable`), never an error and never fine; the static guard gaps
 * are still listed as limits.
 */
export function runAssessment({ provider, userId = null, sessionId }: RunWarningInput, deps: RunWarningDeps = defaultRunWarningDeps):
  SessionAssessment {
  let status: RedactionStatusInput;
  try {
    status = deps.status();
  } catch {
    const limits = assessSession({ enabled: false, provisioned: false, stale: false, macOk: false }, provider).limits;
    return { node: 'unknown', nodeReasons: ['status_unreadable'], limits };
  }
  const isClaude = provider === 'claude';
  return assessSession(status, provider, {
    claudeHook: isClaude ? safeHookReading(deps, userId) : null,
    nativeHookShipped: !isClaude && safeShipped(deps, { provider, userId, sessionId }),
    coreGuardsMissing: runGuardGaps(provider, deps).missingGuards.length > 0,
    eventsReadable: safeFlag(deps.eventsReadable, true),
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
