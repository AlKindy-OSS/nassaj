/**
 * codex-turn-transport (B-2038 stage 3, ADR-222 D11): which transport runs this
 * Codex turn, decided once at run start and never switched live.
 *
 *   app-server  when the owner's setting asks for it (the default) AND this
 *               release's own protocol schema declares every method the run
 *               sends (runtime-compat `appServerTurn === 'verified'`);
 *   sdk         otherwise. Nothing was spawned yet, so this is the "before
 *               turn/start" fallback of reviewer condition I-9.
 */
import { getCodexRuntimeVerdict } from '@/shared/codex-runtime-compat.js';

import type { CodexTransport } from '../../../../../shared/codex-transport.contract.js';

import { resolveCodexTransportSetting } from './codex-transport.service.js';

export type CodexTurnTransportChoice = {
  transport: CodexTransport;
  /** Why: the owner's setting, or the release check that sent the turn to the SDK. */
  reason: 'owner_setting' | 'release_unverified';
};

type VerdictReader = (identity: object) => Promise<{ checks?: Record<string, unknown> } | null | undefined>;

/** The transport for one turn of this launch identity. Never throws. */
export async function selectCodexTurnTransport(
  identity: object,
  deps: { readSetting?: () => CodexTransport; readVerdict?: VerdictReader } = {},
): Promise<CodexTurnTransportChoice> {
  const setting = (deps.readSetting ?? resolveCodexTransportSetting)();
  if (setting === 'sdk') return { transport: 'sdk', reason: 'owner_setting' };
  let checks: Record<string, unknown> | undefined;
  try {
    checks = (await (deps.readVerdict ?? getCodexRuntimeVerdict)(identity))?.checks;
  } catch {
    checks = undefined;
  }
  if (checks?.appServerTurn !== 'verified') return { transport: 'sdk', reason: 'release_unverified' };
  return { transport: 'app-server', reason: 'owner_setting' };
}
