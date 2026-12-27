/**
 * opencode-governance (GL-5, ADR-062) — the fail-closed governance gate for EVERY OpenCode
 * spawn (B-1761, ADR-226: carrier, local and legacy alike), the sibling of Codex's
 * ensureCodexGovernance.
 *
 * PRINCIPLE (inherited from the 2026-07-12 Codex remediation, ADR-057 §5):
 * a governed vendor CLI must NEVER run outside nassaj governance. opencode ingests its
 * global rules from `$XDG_CONFIG_HOME/opencode/AGENTS.md` and — unlike kimi's "reference
 * not privileged" posture — obeys it at the codex level (the enforced tier). So
 * before any turn is spawned, the launcher (server/opencode-cli.js) calls this gate, with
 * the config home of the env the child actually runs with, to verify the user's effective opencode `AGENTS.md` is AUTHENTIC
 * neutral governance — a real, non-empty file (never a symlink) whose sha256 EQUALS the
 * neutral source's. If it is missing, empty, a symlink, or drifted/subverted, the gate
 * self-heals ONCE (a direct re-materialization of the read-only 0444 COPY) and re-checks.
 *
 * FAIL-CLOSED BY THROW: if governance still cannot be attested, the shared SL-2 gate
 * (ensureVendorCliGovernance) THROWS VendorGovernanceMissingError (code
 * `governance_missing`). The launcher lets it propagate and maps it to a user-facing
 * "carrier blocked: governance not initialized" message — a returning call is the proof
 * governance is in place. This gate is what lets GL-7 flip opencode's badge to
 * `enforced:true`: the badge is only honest once a REAL fail-closed gate backs it.
 *
 * COPY, not symlink (write-through invariant): materializing a real per-user COPY means
 * a hostile same-uid opencode turn can at worst damage its OWN next-turn copy — detected
 * and rewritten here — and can NEVER write THROUGH a link into the shared, fleet-wide
 * neutral source. (GL-5 also stops the shared governance symlink in
 * provider-governance.service.ts / provision-user-dirs.js — owned by other seams — so the
 * per-user copy is what actually lands on disk.)
 *
 * The neutral source is the SAME operator-home base the Claude/Codex governance uses —
 * ~/.claude/AGENTS.md — which bootstrap-node.sh points at the governance repo's AGENTS.md (the
 * build-agents neutral output). Using the operator-home base (not a hardcoded the governance repo
 * path) keeps this portable across fleet nodes. This module is a THIN opencode facade
 * over the vendor-neutral SL-1/SL-2 primitives; it hardcodes only opencode's config-home
 * shape and governance filename.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isGovernanceExempt } from '@/services/isolation/governance-exemption.js';
import {
  LOCAL_INSTRUCTIONS_FILENAME,
  LOCAL_INSTRUCTION_TIER,
  LocalInstructionsUnavailableError,
  OPENCODE_LOCAL_CONFIG_SUBDIR,
  carriesCompactTierMarks,
  instructionRevLine,
  verifyInstructionRev,
} from '@/services/isolation/opencode-local-tier-material.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';
import { resolveProviderEnv } from '@/services/isolation/resolve-provider-env.js';
import { resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { resolvedKnob } from '@/services/isolation/resolved-knob.js';
import {
  ensureVendorCliGovernance,
  GOVERNANCE_MISSING_CODE,
  VendorGovernanceMissingError,
} from '@/services/isolation/vendor-cli-governance.js';
import { bundledGovernanceSource } from '@/services/isolation/codex-governance-material.js';
import { hasUsableSource } from '@/services/isolation/vendor-cli-governance-material.js';
import { readOptionalString } from '@/shared/utils.js';

export { GOVERNANCE_MISSING_CODE, VendorGovernanceMissingError };

/** The attested-governance result shape returned by the shared SL-2 gate. */
export type OpenCodeGovernanceResult = ReturnType<typeof ensureVendorCliGovernance>;

/** The vendor id used for structured results, logs and the SL-7 digest pin. */
export const OPENCODE_VENDOR_ID = 'opencode';

/** The governance filename opencode ingests from its config-home. */
export const OPENCODE_AGENTS_FILENAME = 'AGENTS.md';

/** The `opencode` subdir under XDG_CONFIG_HOME opencode reads config + AGENTS.md from. */
const OPENCODE_CONFIG_SUBDIR = 'opencode';

/** User-facing (Arabic) message for a governance-blocked launch (any model, B-1761: neutral). */
export const OPENCODE_GOVERNANCE_MISSING_MESSAGE = 'جلسة OpenCode محجوبة: حوكمة نسّاج غير مُهيّأة.';

const operatorHome = (): string => readOptionalString(process.env.HOME) ?? os.homedir();

/**
 * The neutral governance source: ~/.claude/AGENTS.md — the same operator-home base the
 * Claude CLAUDE.md/NASSAJ.md and Codex governance use. Resolves (via the ~/.claude ->
 * the governance repo bootstrap symlink) to the governance repo's AGENTS.md, the build-agents neutral
 * output. Reads follow the symlink chain (safe); only writes-through are the risk.
 * A host without a governance repo has no such file; there the one that comes with Nassaj stands in, as it does for Codex.
 */
export function neutralOpenCodeGovernanceSource(): string {
  const operators = path.join(operatorHome(), '.claude', OPENCODE_AGENTS_FILENAME);
  if (hasUsableSource(operators)) return operators;
  reportBundledFallback(operators);
  return bundledGovernanceSource();
}

/** Fallback lines already logged, so that a chat start does not repeat them. */
const reportedFallbacks = new Set<string>();

/** Why the path that is there cannot be used; null when nothing is there. Never reads contents. */
function operatorSourceFault(file: string): string | null {
  let present = false;
  try {
    fs.lstatSync(file);
    present = true;
    return fs.statSync(file).isFile() ? 'empty file' : 'not a regular file';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    if (present) return `link target unreachable (${code})`;
    return code === 'ENOENT' ? null : code;
  }
}

/** Logs, once per process and reason, why the bundled rules stand in for the operator's file. */
function reportBundledFallback(file: string): void {
  const reason = operatorSourceFault(file);
  const key = `${file}: ${reason}`;
  if (reportedFallbacks.has(key)) return;
  reportedFallbacks.add(key);
  if (reason === null) {
    console.warn('[opencode] no operator instructions file; the bundled rules are in use', { path: file });
  } else {
    console.error('[opencode] operator instructions file is unusable; the bundled rules are in use', {
      path: file, reason,
    });
  }
}

/**
 * The slim source of local-model turns: ~/.claude/AGENTS.local.md (nassaj-core
 * build-agents, tier local32). There is no fallback to the full file.
 */
export function localOpenCodeGovernanceSource(): string {
  return path.join(operatorHome(), '.claude', LOCAL_INSTRUCTIONS_FILENAME);
}

/**
 * The shared agent cards the local dir's generated copies are made from:
 * ~/.claude/opencode/agent (nassaj-core/opencode/agent, present on every node).
 */
export function localAgentCardSourceDir(): string {
  return path.join(operatorHome(), '.claude', 'opencode', 'agent');
}

/** The opencode dir of a member's local-model turns, ~/.nassaj-users/<id>/.config-local/opencode. */
export function localConfigHomeForMember(userId: string | number): string {
  return path.join(userConfigDir(userId, OPENCODE_LOCAL_CONFIG_SUBDIR), OPENCODE_CONFIG_SUBDIR);
}

/** As localConfigHomeForMember; null without a member (who has no local turns). */
export function resolveOpenCodeLocalConfigHomeForUser(userId: string | number | null): string | null {
  if (userId === null || userId === undefined || userId === '') return null;
  return localConfigHomeForMember(userId);
}

/**
 * Resolves the user's effective opencode config-home — the `opencode` subdir under the
 * XDG_CONFIG_HOME that resolveProviderEnv points into the isolated per-user tree
 * (~/.nassaj-users/<id>/.config/opencode when isolated), or the operator dir
 * (~/.config/opencode) in shared mode / for anonymous ids. This is where opencode reads
 * both opencode.json (GL-2/GL-3) and the global AGENTS.md (this gate). It reuses the
 * central resolver so the isolation map lives in exactly one place (no B-152 drift).
 *
 * @param userId authenticated spawner id (null = anonymous/system)
 * @returns absolute path to `<config>/opencode`
 */
export function resolveOpenCodeConfigHomeForUser(userId: string | number | null): string {
  const env = resolveProviderEnv(userId, 'opencode', process.env, 'chat', { credential: resolveCredentialChoice({ user: userId, unit: 'opencode' }) });
  return path.join(resolvedKnob(env, 'XDG_CONFIG_HOME'), OPENCODE_CONFIG_SUBDIR);
}

/**
 * Fail-closed governance gate for an opencode spawn (GL-5, every spawn since B-1761). Verifies (and
 * self-heals once) that `<opencode-config-home>/AGENTS.md` is an authentic
 * neutral-governance COPY whose fingerprint matches the neutral source. Delegates the
 * fingerprint + single self-heal + fail-closed throw to the shared SL-2 gate.
 *
 * @param userId authenticated spawner id (null = anonymous/system)
 * @returns the attested governance result (ok:true) — the launcher spawns on return.
 * @throws {VendorGovernanceMissingError} fail-closed when governance cannot be attested
 *   after a single self-heal (missing neutral source or a write failure). The launcher
 *   must let this propagate — catching it to spawn anyway defeats the gate.
 */
export function ensureOpenCodeGovernance(
  userId: string | number | null,
  configHome?: string,
  options: { tier?: typeof LOCAL_INSTRUCTION_TIER } = {},
): OpenCodeGovernanceResult {
  const uid = userId === undefined || userId === '' ? null : userId;
  const home = configHome ?? resolveOpenCodeConfigHomeForUser(uid);

  // EXEMPTION FIRST (owner decision 2026-08-08). Checked HERE, in the vendor
  // facade, and not inside ensureVendorCliGovernance: that gate is deliberately
  // vendor-NEUTRAL and takes no user id (vendor-cli-governance.js §NEUTRALITY),
  // so teaching it about per-user exemptions would give it the one concept its
  // whole contract excludes. The facade is the layer that knows both the user
  // and the engine, so it is where the two meet.
  //
  // Returning BEFORE the shared gate is what makes the exemption hold: that gate
  // self-heals by re-materializing the 0444 copy, which would put back the exact
  // file the user asked to remove. It also THROWS when it cannot attest, so
  // falling through would block an exempt user's launch — punishing them for a
  // choice they were entitled to make.
  if (isGovernanceExempt(uid, OPENCODE_VENDOR_ID)) {
    return {
      ok: true,
      vendorId: OPENCODE_VENDOR_ID,
      home,
      governancePath: path.join(home, OPENCODE_AGENTS_FILENAME),
      repaired: false,
    };
  }

  if (options.tier === LOCAL_INSTRUCTION_TIER) return ensureLocalTierGovernance(home);

  const result = ensureVendorCliGovernance(OPENCODE_VENDOR_ID, home, neutralOpenCodeGovernanceSource(), {
    filename: OPENCODE_AGENTS_FILENAME,
  });
  assertFullSlotNotCompact(result);
  return result;
}

/**
 * I6 for the full slot. Refuses ONLY a compact file in it (a `tier=` tag or the local32
 * header). A missing REV is accepted and a REV that no longer matches the body only
 * warns: refusing that would be a new restriction on non-local turns.
 */
function assertFullSlotNotCompact(result: OpenCodeGovernanceResult): void {
  const copy = fs.readFileSync(result.governancePath, 'utf8');
  if (carriesCompactTierMarks(copy)) {
    console.error('[opencode] compact instructions in the full governance slot — launch BLOCKED', {
      governancePath: result.governancePath, reason: 'tier_mismatch',
    });
    throw new VendorGovernanceMissingError({
      vendorId: OPENCODE_VENDOR_ID, home: result.home, governancePath: result.governancePath, reason: 'tier_mismatch',
    });
  }
  const fault = instructionRevLine(copy) ? verifyInstructionRev(copy, null) : null;
  if (fault) {
    console.warn('[opencode] full governance REV does not match its body (launch continues)', {
      governancePath: result.governancePath, reason: 'rev_mismatch', fault,
    });
  }
}

/**
 * The local tier gate: the slim source must exist and pass the REV/tier/header check,
 * the sha256 gate copies it as AGENTS.md (repairing a tampered copy), and the copy is
 * re-checked so a source swapped mid-way still refuses. Every failure is the local
 * refusal — never the full file.
 */
function ensureLocalTierGovernance(home: string): OpenCodeGovernanceResult {
  const source = localOpenCodeGovernanceSource();
  const refuse = (reason: string): never => {
    console.error('[opencode] local instruction tier unavailable — launch BLOCKED', { home, reason });
    throw new LocalInstructionsUnavailableError(reason);
  };
  let text: string;
  try {
    text = fs.readFileSync(source, 'utf8');
  } catch {
    return refuse('slim source absent');
  }
  const sourceFault = verifyInstructionRev(text, LOCAL_INSTRUCTION_TIER);
  if (sourceFault) refuse(`slim source invalid: ${sourceFault}`);
  let result: OpenCodeGovernanceResult;
  try {
    result = ensureVendorCliGovernance(OPENCODE_VENDOR_ID, home, source, { filename: OPENCODE_AGENTS_FILENAME });
  } catch (error) {
    return refuse(`copy not attested: ${error instanceof Error ? error.message : String(error)}`);
  }
  const copyFault = verifyInstructionRev(fs.readFileSync(result.governancePath, 'utf8'), LOCAL_INSTRUCTION_TIER);
  if (copyFault) refuse(`copy invalid: ${copyFault}`);
  return result;
}
