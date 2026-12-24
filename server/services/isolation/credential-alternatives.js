/**
 * credential-alternatives — the linked credentials a member could run a unit on (T-2260). It only
 * lists, so that they can be asked: nothing here is chosen for the member.
 */
// Namespace import on purpose: spawn-path tests mock the database barrel with a partial export set.
import * as database from '../../modules/database/index.js';

import { primaryCredentialId } from './credential-choice.js';
import { extraCredentialKey, requirementUnitOf } from './credential-extras.js';

/**
 * @param {number} memberId
 * @param {string} unit requirement unit in storage form (`claude`, `codex`, …)
 * @param {(unit: string, ownerId: number) => boolean} primaryLinked the gate's presence check
 * @returns {{ own: string[], shared: string[] }} linked credential ids
 */
export function linkedCredentialIds(memberId, unit, primaryLinked) {
  const { credentialExtrasDb } = database;
  const serves = (row) => requirementUnitOf(row.unit) === unit;
  const extras = credentialExtrasDb.listOwned(memberId).filter((row) => !row.isPrimary && serves(row) && extraCredentialKey(row) !== null);
  const shared = credentialExtrasDb.listShared(memberId).filter((row) => row.declinedAt === null && serves(row)
    && (row.isPrimary ? primaryLinked(unit, row.ownerUserId) : extraCredentialKey(row) !== null));
  return {
    own: [...(primaryLinked(unit, memberId) ? [primaryCredentialId(memberId, unit)] : []), ...extras.map((row) => row.id)],
    shared: shared.map((row) => row.id),
  };
}
