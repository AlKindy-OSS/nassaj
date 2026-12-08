/**
 * native-bundle-known (T-2147, ADR-236 Addendum U4; RELEASING invariant 6): the digest of the
 * Codex/agy hook files (NATIVE_HOOK_FILES, fileSetDigest) of every redaction bundle nassaj-core has
 * shipped. A node whose nassaj-core carries one of these runs a released engine, so the Codex badge
 * reads shipped; an unknown digest reads unenforced. Hand-maintained, in the pattern of
 * KNOWN_DIST_SHA256: a release that changes a NATIVE_HOOK_FILES file adds the digest nassaj-core
 * ships (the build's NATIVE_HOOK_BUNDLE_SHA256; a test fails until it is here).
 */
export const KNOWN_NATIVE_BUNDLE_SHA256 = Object.freeze([
  // nassaj-core b2300cda3 (2026-12-05), T-1801 M7: first bundle with native-hook.js.
  '502be7541b39c7015ebd14e444d69265de7afd1db4782477f617f13c54ac37b2',
  // T-2158 (2026-12-08): claude-shapes.js gains the notebook and async-Agent shapes; nassaj-core
  // ships it once the maintainer refresh (claude-redaction-hook-bundle.mjs --install) runs at release.
  '2149d53209e60f05950a9b981ced7608d69ce03d36b0fd6195c3243a6e1e62e3',
]);
