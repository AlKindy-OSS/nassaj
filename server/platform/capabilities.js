/**
 * Operating-system controls by name (ADR-276 D3). A control that a platform cannot enforce is
 * unsupported there: the feature that needs it refuses by this name, and /health lists it.
 * Only Windows has entries. Everywhere else every control behaves as it always did.
 */

const WINDOWS_UNSUPPORTED = Object.freeze({
    'pinned-file-read': 'no /proc to prove the name of an open file; search inside conversations, permanent '
        + 'conversation deletion and the workflow handoff are off',
    'advisory-file-lock': 'no flock; the workflow supervisor, public pages and engine restamp are off',
    'process-identity': 'no /proc; a process started earlier cannot be identified, resource panels are off',
    'harness-home-isolation': 'agy, qwen and dsh isolate a member through HOME, which Windows tools ignore',
    'harness-unverified': 'this harness has not passed its Windows secret-hiding test',
    'harness-update': 'replacing an installed harness needs links, process groups and /proc; run its own update command '
        + 'in the terminal',
    'service-manager': 'no PM2 or systemd; the Nassaj launcher starts and stops the server',
    'provider-cage': 'bubblewrap exists only on Linux',
});
/** Named by their callers like the others, and enforced on every platform. */
const SUPPORTED_EVERYWHERE = Object.freeze(['harness-install']);
const WINDOWS_FILE_TRUST = Object.freeze({ everydayReads: 'path-checked', ownerOnlyFiles: 'profile-acl' });

/** A feature refused because this platform lacks a control it depends on. */
export class PlatformCapabilityError extends Error {
    constructor(capability) {
        super(`platform_feature_unsupported: ${capability}`);
        this.name = 'PlatformCapabilityError';
        this.code = 'platform_feature_unsupported';
        this.capability = capability;
    }
}

/** True when this platform enforces `capability`; an unknown name is a programming error. */
export function platformSupports(capability) {
    if (SUPPORTED_EVERYWHERE.includes(capability)) return true;
    if (!Object.hasOwn(WINDOWS_UNSUPPORTED, capability)) throw new Error(`platform_capability_unknown: ${capability}`);
    return process.platform !== 'win32';
}

/** Refuse by name when the platform lacks `capability`. */
export function requirePlatformCapability(capability) {
    if (!platformSupports(capability)) throw new PlatformCapabilityError(capability);
}

/** Every missing control with its reason; empty on a platform that has them all. */
export function unsupportedCapabilities() {
    return Object.entries(WINDOWS_UNSUPPORTED)
        .filter(([capability]) => !platformSupports(capability))
        .map(([capability, reason]) => ({ capability, reason }));
}

/** The /health field; absent where nothing is missing. */
export function platformHealthFields() {
    const unsupported = unsupportedCapabilities();
    return unsupported.length > 0 ? { platform: { unsupported, fileTrust: WINDOWS_FILE_TRUST } } : {};
}
