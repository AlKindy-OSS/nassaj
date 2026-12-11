/**
 * Vite client-build memory sizing, shared by the build (client-build-atomic.mjs)
 * and the update pre-flight that refuses a candidate build on a host without
 * the memory to finish it (B-1948). Dependency-free on purpose: the server
 * imports it, and client-build-atomic.mjs pulls in Vite.
 *
 * Every client build path (update-button candidate, watcher, OID preview
 * consumer) runs Vite with VITE_HEAP_LIMIT_MB. Without a flag Node derives its
 * heap from host or cgroup memory (1728 MB measured under MemoryMax=3G), which
 * leaves no reliable headroom for the current Vite graph.
 */

// Measured peak, --trace-gc, 2026-12-11: 0d9196b1f reached ~1665 MB live heap
// with no limit (1765 MB before GC); v2.3.3.13 reached 1628 and 1645 MB. The
// former 1536 limit left the build alive only when GC squeezed it ~20 MB under
// the cap, so the 2.3.3.14 upgrade-path gate died with "Ineffective
// mark-compacts near heap limit".
export const VITE_MEASURED_PEAK_HEAP_MB = 1665;
// Non-heap memory of the same build (anon RSS minus committed V8 heap):
// 628 MB at a 2560 limit (2414 anon - 1786 committed), 381 MB at 1536.
export const VITE_NON_HEAP_OVERHEAD_MB = 640;
// The limit must clear the peak by >=20% and, with the non-heap overhead, stay
// 10% under MemoryMax=3G so heap exhaustion fails as a V8 error, not an OOM
// kill of the whole unit. Pinned by client-build-atomic.test.mjs.
export const VITE_HEAP_LIMIT_MB = 2048;
