/**
 * session-credential-pin — the one writer of a chat's credential pin (ADR-273 §3.3).
 *
 * A session keeps the credential its first turn RAN on. Each harness calls
 * `pinTurnCredential` where it first knows the session id, with the handle its env was built
 * from; the first write wins, so no later turn, default or client value moves a pin. Only the
 * switch route does (`moveSessionPin`), and a fork starts with its source's pins.
 *
 * With NASSAJ_MULTI_CREDENTIALS off nothing is written or read.
 */

// Namespace import on purpose: many spawn-path tests mock the database barrel with a partial
// export set; a missing export reads as "off".
import * as database from '../../modules/database/index.js';

import { GRANTABLE_UNITS } from './credential-principal.js';
import { multiCredentialsEnabled } from './multi-credentials-flag.js';
import { clearSessionRefusal } from './session-refusals.js';
import { turnCredentialReport } from './turn-credential-report.js';

/** A run on no credential of the registry (a local model server, the Qwen plan) has nothing to pin. */
const pinnable = (handle) => Boolean(handle?.credentialId) && GRANTABLE_UNITS.includes(handle.unit);

function audit(userId, sessionId, unit, credentialId, source) {
  database.auditLogDb?.record?.('session_credential_pinned', {
    userId, metadata: { sessionId, provider: unit, credentialId, source },
  });
}

/**
 * Pins a session to the credential its turn runs on, unless its writer already has a pin, and
 * tells the turn's writer which one is in force and which one the turn runs on (its final frame
 * carries both to the client).
 * Never throws: a missing pin is written by the next turn, and until the client has seen one it
 * keeps naming the credential itself.
 * @param {{ sessionId: string|null|undefined, credential: import('./credential-choice.js').CredentialHandle|null,
 *   writer?: { noteTurnCredential?: (sessionId: string, report: import('./turn-credential-report.js').TurnCredentialReport) => void }|null }} input
 * @returns {string|null} the pin in force, or null
 */
export function pinTurnCredential({ sessionId, credential, writer = null }) {
  if (!sessionId || !pinnable(credential) || !multiCredentialsEnabled()) return null;
  const { actorId, unit, credentialId } = credential;
  clearSessionRefusal(sessionId, actorId);
  try {
    if (database.credentialRegistryDb.pinSession(sessionId, actorId, unit, credentialId)) {
      audit(actorId, sessionId, unit, credentialId, 'turn');
    }
    const pinned = database.credentialRegistryDb.getPin(sessionId, actorId, unit);
    if (pinned) writer?.noteTurnCredential?.(sessionId, turnCredentialReport(pinned, credential));
    return pinned;
  } catch (error) {
    console.error('[session-credential-pin] pin not written', {
      sessionId, unit, error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** @type {((sessionId: string, serialized: string) => void)|null} */
let broadcastChange = null;

/** Wires the event a chat's open pages get when its credential moves (T-2260). */
export function configureSessionCredentialBroadcast(broadcast) {
  broadcastChange = broadcast;
}

/** Tells every open page of the chat to ask again; it names no credential, since viewers differ. */
function announceChange(sessionId) {
  try {
    broadcastChange?.(sessionId, JSON.stringify({ type: 'session_credential_changed', sessionId }));
  } catch (error) {
    console.error('[session-credential-pin] change not announced', {
      sessionId, error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Moves a writer's pin: the switch route only (M-R2-2), after it checked the credential.
 * @param {{ sessionId: string, userId: number, unit: string, credentialId: string }} pin
 */
export function moveSessionPin({ sessionId, userId, unit, credentialId }) {
  database.credentialRegistryDb.movePin(sessionId, userId, unit, credentialId);
  audit(userId, sessionId, unit, credentialId, 'switch');
  clearSessionRefusal(sessionId, userId);
  announceChange(sessionId);
}

/**
 * A fork continues on what its source runs on for this member. A source with no pin gives none.
 * @param {{ fromSessionId: string, toSessionId: string, userId: number }} input
 */
export function copySessionPins({ fromSessionId, toSessionId, userId }) {
  if (!multiCredentialsEnabled()) return;
  try {
    for (const { unit, credentialId } of database.credentialRegistryDb.copyPins(fromSessionId, toSessionId, userId)) {
      audit(userId, toSessionId, unit, credentialId, 'fork');
    }
  } catch (error) {
    console.error('[session-credential-pin] fork pins not copied', {
      sessionId: toSessionId, error: error instanceof Error ? error.message : String(error),
    });
  }
}
