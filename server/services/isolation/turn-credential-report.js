/**
 * turn-credential-report — what a turn's final frame tells its writer about the credential
 * (ADR-273 §3.3): the one the chat names, the one this turn ran on, and why they differ.
 * Every writer (WebSocket, SSE, collected JSON) keeps one instance.
 *
 * @typedef {Readonly<{ pinnedCredentialId: string, ranOnCredentialId: string,
 *   selectionLost?: { reason: string, credential?: import('./credential-ref.js').CredentialRef } }>} TurnCredentialReport
 */
import { credentialRefField } from './credential-ref.js';
import { rejectedCredentialField } from './credential-rejection.js';

/**
 * @param {string} pinnedCredentialId the pin in force
 * @param {{ credentialId: string, actorId?: number, selectionLost?: { reason: string, credentialId?: string } }} credential the handle the turn runs on
 * @returns {TurnCredentialReport}
 */
export function turnCredentialReport(pinnedCredentialId, credential) {
  const lost = credential.selectionLost;
  return Object.freeze({
    pinnedCredentialId, ranOnCredentialId: credential.credentialId,
    ...(lost ? { selectionLost: { reason: lost.reason, ...credentialRefField('credential', lost.credentialId, Number(credential.actorId)) } } : {}),
  });
}

export class TurnCredentialReports {
  constructor() {
    /** @type {Map<string, { pinnedCredentialId: string, ranOnCredentialId?: string }>} */
    this.bySession = new Map();
  }

  /** @param {string} sessionId @param {TurnCredentialReport} report */
  note(sessionId, report) {
    this.bySession.set(sessionId, report);
  }

  /**
   * The fields to add to `frame`, or null. What the turn ran on is said once, on its own final
   * frame; a refused message (`notStarted`) ran on nothing and names the pin alone. An error
   * saying the provider refused that account names the account.
   * @param {unknown} frame
   * @param {string|null|undefined} sessionId
   * @param {unknown} viewerId the member this writer serves
   * @returns {Record<string, unknown>|null}
   */
  fieldsFor(frame, sessionId, viewerId) {
    const { kind, notStarted } = /** @type {any} */ (frame ?? {});
    const report = sessionId ? this.bySession.get(sessionId) : undefined;
    if (!report) return null;
    if (kind === 'error') {
      return rejectedCredentialField(frame, { credentialId: report.ranOnCredentialId, viewerId: Number(viewerId), sessionId });
    }
    if (kind !== 'complete') return null;
    const pinOnly = { pinnedCredentialId: report.pinnedCredentialId };
    if (notStarted === true) return pinOnly;
    this.bySession.set(sessionId, pinOnly);
    return report;
  }
}
