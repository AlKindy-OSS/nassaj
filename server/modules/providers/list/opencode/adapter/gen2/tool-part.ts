/**
 * ADR-268 S3: a gen-2 tool part in gen 1's shape, so gen 1's one tool-part reader
 * (`opencode-tool-part.ts`) serves both generations and the client gets the same cards.
 * Measured on 2.6.4 (`__fixtures__/opencode-2.6.4/run-events.jsonl`): the call id is `id` (gen 1
 * `callID`) and the part id `partID` (gen 1 `id`); `shell`, `subagent` and `patch` are gen 1's
 * `bash`, `task` and `apply_patch`, and a subagent names its agent `agent` (gen 1 `subagent_type`).
 */
type Part = Record<string, any>;

const GEN1_TOOL_NAME: Readonly<Record<string, string>> = Object.freeze({ shell: 'bash', subagent: 'task', patch: 'apply_patch' });

/** A gen-2 `subagent` input as gen 1's `task` input. */
function taskInput(input: unknown): Part {
  const { agent, ...rest } = (input && typeof input === 'object' ? input : {}) as Part;
  return agent === undefined ? rest : { ...rest, subagent_type: agent };
}

/** The gen-2 tool part with gen 1's field names and tool names. */
export function gen2ToolPartAsGen1(part: Part): Part {
  const state = part.tool === 'subagent' && part.state ? { ...part.state, input: taskInput(part.state.input) } : part.state;
  return { ...part, id: part.partID ?? part.id, callID: part.id, tool: GEN1_TOOL_NAME[part.tool] ?? part.tool, state };
}
