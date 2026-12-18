/**
 * harness-availability module barrel (ADR-258, T-2231). The service is
 * dependency-light (no Express, no auth middleware, no database barrel), so
 * dispatch and spawn sites import it freely; server/index.js imports the router
 * from its own file.
 */
export {
  HarnessAvailabilityRefusalError,
  assertHarnessAvailable,
  availabilityRefusal,
  availabilityRefusalOfRunProvider,
  isHarnessTurnedOffByOwner,
  launchAvailabilityRefusal,
  readAvailability,
  resolveDefaultHarness,
  resolveDefaultHarnessAmong,
  resolveRequestedHarness,
  writeAvailability,
} from './harness-availability.service.js';
export { LEGACY_UNSTAMPED_SESSION_PROVIDER, sessionProviderOrLegacy } from './legacy-session-provider.js';
export type { HarnessAvailabilityActor, HarnessAvailabilityWriteResult, RequestedHarness } from './harness-availability.service.js';
