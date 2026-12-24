/**
 * codex-turn-transport (B-2038 stage 3, ADR-222 D11): which transport runs this
 * Codex turn, decided once at run start and never switched live.
 *
 *   app-server  when selected or needed for an interactive relay AND this
 *               release's own protocol schema declares every method the run
 *               sends (runtime-compat `appServerTurn === 'verified'`);
 *   sdk         otherwise. Nothing was spawned yet, so this is the "before
 *               turn/start" fallback of reviewer condition I-9. Only a run in which
 *               Claude would stop nothing starts on it; every other one is refused
 *               (codex-run-policy.ts, ADR-275 S6).
 */
import { getCodexRuntimeVerdict } from '@/shared/codex-runtime-compat.js';

import type { CodexTransport } from '../../../../../shared/codex-transport.contract.js';

import { resolveCodexTransportSetting } from './codex-transport.service.js';

export type CodexTurnTransportChoice = {
  transport: CodexTransport;
  /** A relay-required chat uses the verified process without changing the stored preference. */
  reason: 'owner_setting' | 'release_unverified' | 'member_relay';
};

type VerdictReader = (identity: object) => Promise<{ checks?: Record<string, unknown> } | null | undefined>;

/** The transport for one turn of this launch identity. Never throws. */
export async function selectCodexTurnTransport(
  identity: object,
  deps: { memberRelay?: boolean; readSetting?: () => CodexTransport | null; readVerdict?: VerdictReader } = {},
): Promise<CodexTurnTransportChoice> {
  const setting = (deps.readSetting ?? resolveCodexTransportSetting)();
  if (setting === null || (setting === 'sdk' && !deps.memberRelay)) return { transport: 'sdk', reason: 'owner_setting' };
  let checks: Record<string, unknown> | undefined;
  try {
    checks = (await (deps.readVerdict ?? getCodexRuntimeVerdict)(identity))?.checks;
  } catch {
    checks = undefined;
  }
  if (checks?.appServerTurn !== 'verified') return { transport: 'sdk', reason: 'release_unverified' };
  return { transport: 'app-server', reason: setting === 'sdk' ? 'member_relay' : 'owner_setting' };
}
