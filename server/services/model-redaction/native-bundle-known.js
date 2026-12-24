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
  // B-2145 (2026-12-23): native-engine.js reads numbered lines and search rows on agy; Codex unchanged.
  // nassaj-core gets it straight after the release that lists it here (RELEASING invariant 6).
  '0a49f9e261d951160e044b34ee89df7a91b5006fff0ea8018450d8d9286e3564',
  // B-2151 (2026-12-23): native-engine.js leaves masked JSON valid and is not slow on long `[[[[` strings, on
  // agy; Codex unchanged. nassaj-core gets it, or the B-2145 bundle before it, by the same rule.
  '0a617d06f18fdf5b78919ef0857b69f678be74739a7df9b21f0016f4fae668e0',
  // B-2181 (2026-12-23): native-engine.js masks the name and value columns of database clients on agy; Codex
  // unchanged. nassaj-core gets it, or one of the two bundles before it, by the same rule.
  'dcbc7a290215d1d785c87a08bb527875849743192543181d8038fc4f0e63fbbb',
]);
