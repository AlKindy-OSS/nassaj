import os from 'node:os';
import path from 'node:path';

import { userDb } from '@/modules/database/index.js';
import { primaryCredentialId, resolveCredentialChoice, type CredentialHandle } from '@/services/isolation/credential-choice.js';
import { extraCredentialOfCodexHome, listCodexCredentialHomes } from '@/services/isolation/credential-extras.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';
import { resolveProviderEnv } from '@/services/isolation/resolve-provider-env.js';
import { resolvedKnob } from '@/services/isolation/resolved-knob.js';
import { AppError } from '@/shared/utils.js';

/**
 * codex-home — B-152: resolves WHICH Codex home dir(s) hold a user's session
 * transcripts, config and credentials, honoring the per-user CODEX_HOME
 * isolation wired on the spawn path in B-136.
 *
 * B-136 isolated the SPAWN env (`new Codex({ env: resolveProviderEnv(userId,
 * 'codex') })`) so each user's Codex writes into ~/.nassaj-users/<userId>/.codex,
 * but the session synchronizer, the filesystem watcher and the read-side codex
 * providers still hard-coded ~/.codex (the operator home) with no userId — so an
 * isolated user's sessions were written to their tree yet never indexed, watched
 * or surfaced. These helpers reuse the SAME central resolver (resolveProviderEnv)
 * rather than re-deriving the isolated path, so the admin sharing policy and the
 * anonymous/shared fallback stay in exactly one place.
 */

/** Operator (non-isolated / shared) Codex home: ~/.codex. */
export function operatorCodexHome(): string {
  return path.join(os.homedir(), '.codex');
}

/**
 * Resolves one user's effective CODEX_HOME through the central B-136 resolver:
 * ~/.nassaj-users/<userId>/.codex (or a grantor's). A caller with no member is
 * refused (ADR-152 A1 §3.4), never given the operator ~/.codex. A turn passes the handle
 * it was admitted on (ADR-273 PIN), so every reader of the turn sees the home it runs in;
 * without one the member's current choice is read. An extra Codex key has its own home.
 */
export function resolveCodexHomeForUser(userId: string | number | null, admitted: CredentialHandle | null = null): string {
  const credential = admitted ?? resolveCredentialChoice({ user: userId, unit: 'codex' });
  const env = resolveProviderEnv(userId, 'codex', process.env, 'chat', { credential });
  return resolvedKnob(env, 'CODEX_HOME');
}

/**
 * The DISTINCT set of Codex home dirs whose sessions must be indexed/watched:
 * the operator ~/.codex plus, when codex is isolated, each registered user's
 * per-user CODEX_HOME and the home of each of their extra Codex keys (ADR-273 M4;
 * removed credentials included, their conversations stay). Deduped via a Set so that in shared mode every user
 * collapses back to the single operator home (byte-for-byte the pre-B-152 scan).
 *
 * Enumerating users is best-effort: any DB anomaly degrades to watching/scanning
 * only the operator home rather than throwing, so a transient failure can never
 * take session indexing down.
 */
export function resolveCodexHomes(): string[] {
  const homes = new Set<string>([operatorCodexHome()]);

  try {
    for (const user of userDb.listUsers()) {
      homes.add(resolveCodexHomeForUser(user.id));
      // T-1675: keep the member's OWN tree watched while they run on a grant.
      homes.add(resolvedKnob(resolveProviderEnv(user.id, 'codex', process.env), 'CODEX_HOME'));
      for (const { home } of listCodexCredentialHomes(user.id)) homes.add(home);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to enumerate per-user Codex homes; using operator home only', {
      error: message,
    });
  }

  return [...homes];
}

/**
 * Derives the owning CODEX_HOME from a single session transcript path. Codex
 * writes rollouts under <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl, so the
 * home is the prefix before the first "/sessions/" path segment. This lets the
 * single-file (watcher-triggered) sync build the name-index lookup from the SAME
 * tree the changed file lives in, regardless of which user it belongs to. Falls
 * back to the operator home when the marker is absent (defensive; never thrown).
 */
export function codexHomeForSessionFile(filePath: string): string {
  const marker = `${path.sep}sessions${path.sep}`;
  const markerIndex = filePath.indexOf(marker);
  if (markerIndex !== -1) {
    return filePath.slice(0, markerIndex);
  }
  return operatorCodexHome();
}

/**
 * ADR-273 H-R2-2: the credential whose CODEX_HOME holds this rollout: a primary
 * (`<users root>/<id>/.codex/sessions/…`) or an extra key's own home
 * (`<users root>/<id>/.nassaj-credentials/<credId>/codex/sessions/…`), or null when
 * the file is in neither. It is evidence only, never a request: a session runs
 * on the member's choice or not at all (`codexSessionCredential`).
 */
export function codexCredentialIdForSessionFile(filePath: string): string | null {
  const home = codexHomeForSessionFile(filePath);
  const extra = extraCredentialOfCodexHome(home);
  if (extra) return extra.credentialId;
  const ownerId = Number(path.basename(path.dirname(home)));
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) return null;
  return userConfigDir(ownerId, '.codex') === home ? primaryCredentialId(ownerId, 'codex') : null;
}

/** A Codex session whose rollout lives in another credential's home (ADR-273 §3.3, L5). */
export const CREDENTIAL_SESSION_HOME_CHANGED = 'CREDENTIAL_SESSION_HOME_CHANGED';

/**
 * ADR-273 §3.3 (Codex row): the member's current Codex choice for this session.
 * A rollout recorded in another credential's home is refused with an offer to
 * start a new chat; the session never runs on the recorded credential instead
 * (qa H1). A rollout outside any member home only follows the choice.
 * @throws {AppError} CREDENTIAL_SESSION_HOME_CHANGED (409)
 */
export function codexSessionCredential(userId: unknown, sessionId: string | null, jsonlPath: string | null | undefined) {
  const choice = resolveCredentialChoice({ user: userId, unit: 'codex', sessionId });
  const recorded = typeof jsonlPath === 'string' && jsonlPath ? codexCredentialIdForSessionFile(jsonlPath) : null;
  if (!choice || !recorded || recorded === choice.credentialId) return choice;
  throw new AppError('This chat was started on another Codex credential. Start a new chat to continue on yours.', {
    code: CREDENTIAL_SESSION_HOME_CHANGED,
    statusCode: 409,
    details: {
      code: CREDENTIAL_SESSION_HOME_CHANGED, provider: 'codex', action: 'start_new_chat',
      messageAr: 'بدأت هذه المحادثة على حساب Codex آخر. ابدأ محادثة جديدة لتكمل على حسابك.',
    },
  });
}
