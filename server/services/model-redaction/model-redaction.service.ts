/**
 * model-redaction.service (T-1801 M2, ADR-236 decision 2): the owner switch.
 * Default ON, owner only (no admin, no member, no unverified platform principal),
 * not per member. A change is written with its STRICT audit row in one
 * transaction, then mirrored into `host.fp` by an immediate refresh. No UI (M5)
 * and no agent, MCP or CLI path reaches these functions.
 */
import os from 'node:os';

import { auditLogDb, getConnection, modelRedactionDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import { getClaudeHookDriftStatus } from './claude-hook-drift.js';
import { defaultRedactionDir, ensureHostKey, readHostKey } from './host-fingerprint-set.js';
import { getKnownValueService } from './known-value-runtime.js';
import type { KnownValueStatus } from './known-value.service.js';
import { buildSwitchRecord, readStoredSwitch } from './model-redaction-switch.js';

export type ModelRedactionActor = {
  userId: number | string | null;
  role: string | null;
  authenticationKind: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export type ModelRedactionView = {
  enabled: boolean;
  switchMacOk: boolean;
  updatedAt: string | null;
  status: KnownValueStatus;
  /** T-1801 M6: the worst Claude hook drift state over members' latest spawns, and each member's (codes only). */
  claudeHook: { state: string; problems: string[]; checkedAt: string; byUser: Record<string, { state: string; problems: string[]; checkedAt: string }> };
  /** T-2273: since when this server refuses to start Claude without the check (null: not yet); null on Windows or when it cannot be read. */
  claudeStart: { armedAt: string | null } | null;
};

/** Interactive sign-ins only; an unverified platform principal is never the owner. */
const VERIFIED_KINDS = new Set(['session', 'device_session']);

/** True for the owner on an interactive sign-in (the rule of every owner-only redaction read). */
export function isVerifiedOwner(actor: Pick<ModelRedactionActor, 'userId' | 'role' | 'authenticationKind'>): boolean {
  return actor.role === 'owner' && VERIFIED_KINDS.has(actor.authenticationKind ?? '')
    && Number.isInteger(Number(actor.userId));
}

function requireOwner(actor: ModelRedactionActor): number {
  const id = Number(actor.userId);
  if (!isVerifiedOwner(actor)) {
    throw new AppError('Only the owner may read or change this setting.', {
      code: 'MODEL_REDACTION_FORBIDDEN', statusCode: 403,
    });
  }
  return id;
}

function hostKey(): Buffer {
  return ensureHostKey(defaultRedactionDir(os.homedir()));
}

/** The host key if it exists and is intact; never creates one (GET has no side effects, M2-4). */
function existingHostKey(): Buffer | null {
  try {
    return readHostKey(defaultRedactionDir(os.homedir()));
  } catch {
    return null;
  }
}

/** Since when the start gate (claude-redaction-gate.js) refuses; null when it cannot be read, and on Windows, where it does not run. */
function claudeStart(): ModelRedactionView['claudeStart'] {
  if (process.platform === 'win32') return null;
  try {
    const armedAt = modelRedactionDb.getArmedAt();
    return { armedAt: armedAt === null ? null : new Date(armedAt).toISOString() };
  } catch {
    return null;
  }
}

/** The switch and the host-set status, for the owner. Read only: creates nothing. */
export function describeModelRedaction(actor: ModelRedactionActor): ModelRedactionView {
  requireOwner(actor);
  const stored = readStoredSwitch(existingHostKey());
  return {
    enabled: stored.enabled, switchMacOk: stored.macOk, updatedAt: stored.updatedAt,
    status: getKnownValueService().getStatus(),
    claudeHook: getClaudeHookDriftStatus(),
    claudeStart: claudeStart(),
  };
}

/** Sets the switch (owner only). An unchanged value writes and audits nothing. */
export function setModelRedactionEnabled(enabled: boolean, actor: ModelRedactionActor): ModelRedactionView {
  const userId = requireOwner(actor);
  const key = hostKey();
  getConnection().transaction(() => {
    const from = readStoredSwitch(key).enabled;
    if (from === enabled && modelRedactionDb.getSwitchRecord() !== null) return;
    modelRedactionDb.setSwitchRecord(buildSwitchRecord(key, enabled, userId, Date.now()));
    if (from === enabled) return;
    auditLogDb.recordStrict('model_redaction_switch_changed', {
      userId, metadata: { from, to: enabled },
      ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null,
    });
  })();
  getKnownValueService().refresh('switch_changed');
  return describeModelRedaction(actor);
}
