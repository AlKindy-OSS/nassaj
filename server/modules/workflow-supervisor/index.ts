/**
 * Public barrel — the workflow-supervisor module's cross-module API (ADR-053,
 * M-BG-2-CODE). The external consumer (the providers workflow-status service)
 * imports from HERE per the boundaries/dependencies contract; files INSIDE the
 * module import their siblings directly.
 *
 * The whole feature is gated behind WORKFLOW_SUPERVISOR (see ./config.ts):
 * buildScopeLivenessResolver returns null when the flag is off, so importing this
 * barrel is side-effect-free by default.
 */
export { buildScopeLivenessResolver } from '@/modules/workflow-supervisor/scope-status.js';
export type { ScopeLivenessResolver } from '@/modules/workflow-supervisor/scope-status.js';
export { probeUserWorkflowUnits, UserUnitProbeError } from '@/modules/workflow-supervisor/systemd.js';
export type { UserUnitProbe } from '@/modules/workflow-supervisor/systemd.js';
// ADR-219 S1 (T-2072): the shared delivery ledger, the pinned transcript proof scan and
// the session's own permission mode, for the cross-session relay (side-effect free).
export {
  findJsonlProof, ledgerHasDelivery, readLedger, readSessionPermissionMode, scanJsonlAfterProof,
  scanJsonlForProofFrom,
  transcriptByteSize, writeDeliveryLedgerEntries, type ProofState,
} from '@/modules/workflow-supervisor/handoff.js';
export type { DeliveryKind } from '@/modules/workflow-supervisor/handoff.js';
