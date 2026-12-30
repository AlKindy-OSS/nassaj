/**
 * Public barrel — agent session control (ADR-254, T-2209).
 *
 * claude-sdk.js builds the per-spawn `nassaj-sessions` MCP server and its
 * origin guard; server/index.js injects the gates; the relay denies the tool
 * in peer-woken turns by its full name.
 */
export {
  SESSION_CONTROL_ACTIONS, SESSION_CONTROL_SERVER_NAME, SESSION_CONTROL_TOOL, SESSION_CONTROL_TOOL_NAME,
  SESSION_CONTROL_TURN,
} from './session-control.contract.js';
export type {
  SessionControlAction, SessionControlResult, StopCode, StopOutcome, TargetResult,
} from './session-control.contract.js';
export { controlSessions, parseSessionControlInput } from './session-control.service.js';
export type { SessionControlDependencies, SessionControlRun } from './session-control.service.js';
export { createSessionControlOriginGuard } from './session-control-origin.js';
export type { SessionControlOriginGuard } from './session-control-origin.js';
export {
  configureSessionControl, getSessionControlDependencies, resetSessionControlForTests,
} from './session-control.runtime.js';
export { createRunPrincipalCheck, createSessionWriteGate } from './session-control-gates.js';
export type { RunPrincipalPorts, SessionWritePorts } from './session-control-gates.js';
export { buildSessionControlMcp, createControlSessionsHandler, SESSION_CONTROL_DEFINITION } from './session-control-mcp.js';
export { claudeCreationGate, CREATION_DEFINITIONS } from './session-control-mcp.js';
export { configureCreation, handleCreation, isCreationPrincipal } from './session-creation.js';
export { CREATION_GUARD } from './session-creation-guard.js';
