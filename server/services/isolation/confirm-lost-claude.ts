import { credentialGrantsDb, credentialRegistryDb, getConnection } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';
import { primaryCredentialId } from './credential-choice.js';
import { CREDENTIAL_PREDICATES } from './credential-gate.js';
import { multiCredentialsEnabled } from './multi-credentials-flag.js';

/** Confirm only the legacy fallback already running on the member's own Claude tree.
 * No grant is declined and no session pin or running process is changed.
 */
export function confirmLostClaude(userId: number, expectedOwner: number): void {
  getConnection().transaction(() => {
    const selected = credentialGrantsDb.getSelection(userId, 'claude');
    const mirrored = credentialRegistryDb.getDefault(userId, 'claude');
    const offered = credentialGrantsDb.activeOwnerIds(userId, 'claude').length > 0;
    const own = CREDENTIAL_PREDICATES.claude({
      actor: userId, mode: 'chat', model: null, engine: null, honorGrants: false,
    });
    if (multiCredentialsEnabled() || selected?.ownerUserId !== expectedOwner
      || mirrored !== primaryCredentialId(expectedOwner, 'claude') || offered || !own?.linked(userId, false)) {
      throw new AppError('Refresh Claude subscription choices before confirming.', {
        code: 'CREDENTIAL_SELECTION_CHANGED', statusCode: 409,
      });
    }
    credentialGrantsDb.select(userId, 'claude', null);
  }).immediate();
}
