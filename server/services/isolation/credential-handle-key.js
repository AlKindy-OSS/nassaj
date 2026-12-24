/**
 * The run-context key an admitted credential handle travels under (ADR-273
 * §3.1). A leaf module on purpose: entry points (chat WebSocket, REST agent,
 * background launchers) attach the handle without pulling in the gate's module
 * graph. JSON cannot carry a Symbol, so no client can forge it.
 */
export const CREDENTIAL_HANDLE = Symbol('nassaj.credentialHandle');

/**
 * ADR-273 M5: the run-context key of the credential a background job stored at
 * creation (a scheduled message), sent to the entry point as its request. Server
 * only, for the same reason (a client cannot name a credential this way).
 */
export const STORED_CREDENTIAL_REQUEST = Symbol('nassaj.storedCredentialRequest');

/** Every 409 a credential decision answers a turn with. Nothing was started. */
const TURN_REFUSAL_CODES = new Set([
  'CREDENTIAL_NOT_LINKED', 'CREDENTIAL_PIN_MISMATCH', 'CREDENTIAL_DELIVERY_UNSUPPORTED', 'CREDENTIAL_SWITCH_NEEDS_NEW_CHAT',
]);

/**
 * The client-safe form of a credential refusal, or null for any other error.
 * @param {unknown} error
 * @returns {{ code: string, message: string, credential: Record<string, unknown> }|null}
 */
export function credentialTurnRefusalOf(error) {
  const { code, details, message } = /** @type {any} */ (error ?? {});
  if (!TURN_REFUSAL_CODES.has(code) || !details || typeof details !== 'object') return null;
  return { code, message, credential: { ...details } };
}

/** The id of an extra credential: `c` + 20 lowercase base32 characters (100 random bits). */
export const EXTRA_CREDENTIAL_ID = /^c[a-z2-7]{20}$/;
