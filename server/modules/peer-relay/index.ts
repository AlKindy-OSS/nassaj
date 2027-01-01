/**
 * Public barrel — the cross-session relay (ADR-219 S1, T-2072).
 *
 * claude-sdk.js arms the hook, stamps and escapes the prompt and reads the
 * delivery descriptor; server/index.js wires the runtime (dispatcher, turn
 * runner and the intake's external seams). The `peer-message` frame is the
 * contract of the UI bubble. The P2a-min holds (frame, routes, card) left with
 * T-2212: a member who can write the target's project is delivered directly.
 */
export {
  createPeerHookDependencies, listPeerMessageViews, observePeerRunMessage, readActiveMemberCount, recordPeerPromptDecision,
  recordSessionMode,
  resetPeerRelayForTests, senderName,
} from './peer-relay.service.js';
export { buildPeerRelayHookMatcher, PEER_HOOK_MATCHER } from './peer-hook.js';
export {
  createPeerRunState, markPeerRunEnded, PEER_DELIVERY_TURN, readPeerDeliveryTurn, settlePeerRunMode,
} from './peer-run.js';
export {
  computeRelayMode, relayCliPolicy, relayModeNow, relaySdkSettings, relaySdkSpawnOptions,
} from './peer-spawn-policy.js';
export type { PeerDeliveryTurn, PeerRunState, RelayMode } from './peer-run.js';
export type { PeerSteerTarget } from './peer-steer.js';
export { peerSpendLimitNotice } from './peer-spend-limit.js';
export { stopTurn } from './peer-turn-stop.js';
export { escapePeerWrapperTags, readPeerProofRef } from './peer-wire.js';
export { codexModeCategory } from './adapters/codex.adapter.js';
export { projectPeerDeliveryMarkers } from './peer-history.js';
export { carryPeerStop, holdPeerRowsAfterSpendLimit, parkPeerRowsAfterHumanStop, releaseParkedPeerRowsForTurn } from './peer-park.js';
export { armCrossHarnessRelay, attachRelayToRun, isRelayOffered, relayAddressFor, relayServerForNativeRun } from './relay-run-attach.js';
export type { RelayRunAttachment, RelayRunInput } from './relay-run-attach.js';
export { openRelayProcess } from './relay-run-token.js';
export type { RelayProcess } from './relay-run-token.js';
export { stopRelayMcpListener } from './relay-mcp.js';
export { createPeerRelayRuntime } from './peer-relay.runtime.js';
export type { PeerRelayRuntimeInput } from './peer-relay.runtime.js';
export { PEER_MESSAGE_FRAME, toPeerMessageView } from './peer-events.js';
export type { PeerMessageFrame, PeerMessageView } from './peer-events.js';
export { assertPeerRelayTestSeamsAllowed, createPeerRelayTestSeamsRouter } from './peer-relay.test-seams.js';
export { peerRelayTestSeamsEnabled } from './peer-relay.test-seams-guard.js';
export { default as peerRelaySettingsRoutes } from './peer-relay-settings.routes.js';
