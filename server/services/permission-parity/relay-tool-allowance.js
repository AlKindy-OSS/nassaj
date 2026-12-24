/**
 * relay-tool-allowance (ADR-280 §9, T-2262): the relay's own tools (the session tools, and
 * the reminder tools of ADR-281) run without a prompt on every harness, as Claude's own messaging
 * tools do. Only their class changes, to the
 * one Claude's engine lets through in every mode; the member's hooks, deny rules and ask rules
 * are read before it, and every other MCP tool, the member's own servers' included, is decided
 * as before. The caller says which call is the relay's: by the server name of this very run.
 */

/** The relay's tool as a member's rules and hooks name it, where the harness has no fixed name for the server. */
export const relayToolName = (tool) => `mcp__nassaj_relay__${tool}`;

/**
 * The adapter of createClaudeParityEngine with this run's relay calls classed `free`.
 * @template T
 * @param {T} adapter a parity adapter
 * @param {(call: { tool: string, args: any }, claudeCall: { tool_name: string }) => string | null} relayName
 *   the name Claude's rules and hooks read for a `call` of the harness that is the relay's, else null
 * @returns {T}
 */
export function withRelayTools(adapter, relayName) {
  const toClaudeCalls = (call, ctx) => adapter.toClaudeCalls(call, ctx)
    .map((claude) => {
      const name = claude.ambiguous ? null : relayName(call, claude);
      return name === null ? claude : { ...claude, tool_name: name, cls: 'free' };
    });
  return { ...adapter, toClaudeCalls };
}
