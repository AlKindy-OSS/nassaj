/**
 * codex-claude-tools — the Codex harness adapter of the Claude-parity engine (ADR-275 S6b, T-2261).
 * Every Codex tool call a PreToolUse hook sees becomes one or more Claude calls; the engine decides
 * them with Claude's hooks, rules and mode, and the strongest decision wins.
 *
 * The hook contract, from codex-cli 0.179.0 (measured, and its `function_hook_tool_name`):
 *  - `exec_command` is `Bash` with only `{ command }`; the call's working directory is the payload's
 *    `cwd`, so `args` here is `{ input, cwd }`;
 *  - `apply_patch` is `{ command: <patch text> }`; Codex also runs a patch written as a shell
 *    here-document, so a patch inside a Bash command is judged as edits too;
 *  - a namespaced tool is its namespace and name with nothing between (`collaborationwait_agent`);
 *  - `mcp__<server>__<tool>` is Claude's own name.
 * A tool that is not listed is denied. Tools that only read or steer the conversation are `free`:
 * whatever a sub-agent then does is judged call by call.
 */
import path from 'node:path';

import { splitBashCommand } from './bash-command-split.js';
import { editsProtectedCodexFile, shellWritesProtectedCodexFile } from './codex-protected-files.js';
import { applyPatchClaudeInputs, opencodeShellPath } from './opencode-claude-tools.js';

export const CODEX_TOOL_CODES = Object.freeze({
  unreviewed: 'parity_tool_unreviewed',
  input: 'parity_field_unreviewed',
  protectedFile: 'parity_codex_hooks_protected',
});

/** A per-call denial from the adapter; the engine turns it into a deny verdict. */
export class CodexToolDenied extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'CodexToolDenied';
    this.code = code;
  }
}

const free = (claude) => ({ claude, cls: 'free' });
const tool = (claude) => ({ claude, cls: 'tool' });
/** Sub-agent tools: v1 names carry `multi_agent_v1`, v2 names `collaboration`. */
const AGENT_NAMESPACES = ['', 'multi_agent_v1', 'collaboration'];
const AGENT_TOOLS = {
  spawn_agent: tool('Task'), wait_agent: free('TaskOutput'), list_agents: free('TaskList'), close_agent: free('TaskStop'),
  stop_agent: free('TaskStop'), interrupt_agent: free('TaskStop'), resume_agent: free('SendMessage'), send_input: free('SendMessage'),
  send_message: free('SendMessage'), followup_task: free('SendMessage'),
};
const agentTools = Object.fromEntries(AGENT_NAMESPACES.flatMap((space) => Object.entries(AGENT_TOOLS)
  .map(([name, entry]) => [`${space}${name}`, entry])));

/** Every reviewed Codex tool besides MCP tools, by hook name. */
export const CODEX_REVIEWED_TOOLS = Object.freeze({
  Bash: { claude: 'Bash', cls: 'bash' },
  apply_patch: { claude: 'Edit', cls: 'edit' },
  view_image: { claude: 'Read', cls: 'read' },
  update_plan: free('TodoWrite'),
  get_goal: free('TodoWrite'), create_goal: free('TodoWrite'), update_goal: free('TodoWrite'),
  list_agent_models: free('TaskList'),
  clocksleep: free('Sleep'), clockcurrent_time: free('Sleep'),
  get_context_remaining: free('Context'), new_context: free('Context'), environment_info: free('Context'), wait_for_environment: free('Context'),
  skillslist: free('Skill'), skillsread: tool('Skill'),
  image_genimagegen: tool('ImageGeneration'),
  list_mcp_resources: tool('ListMcpResourcesTool'), list_mcp_resource_templates: tool('ListMcpResourcesTool'),
  read_mcp_resource: tool('ReadMcpResourceTool'),
  ...agentTools,
});

/** A path as Codex resolves it: relative to the call's directory, `~` literal. */
export const codexAbsolutePath = (value, { cwd }) => path.resolve(cwd, typeof value === 'string' && value !== '' ? value : '.');

const PROTECTED_REASON = 'Nassaj: this file decides whether the permission checks run, so no tool may change it, in any mode. '
  + 'Ask the user to change it in their own terminal.';

function text(input, field, name) {
  if (typeof input[field] === 'string') return input[field];
  throw new CodexToolDenied(CODEX_TOOL_CODES.input, `Nassaj: ${name} was called without a valid "${field}".`);
}

/** The edits of a patch as Claude calls; a patch that touches a protected file is denied. */
function patchCalls(patch, cwd, codexHome) {
  return applyPatchClaudeInputs(patch, { cwd }).map(({ toolName, ...edit }) => {
    if (editsProtectedCodexFile(edit, codexHome)) throw new CodexToolDenied(CODEX_TOOL_CODES.protectedFile, PROTECTED_REASON);
    return { tool_name: toolName ?? 'Edit', tool_input: edit, cls: 'edit' };
  });
}

const PATCH_IN_COMMAND = /\*\*\* Begin Patch[\s\S]*?\*\*\* End Patch/gu;

/** The absolute paths a shell command writes, from each directory it may be in. */
function shellWrites(command, cwd, ctx) {
  const split = splitBashCommand(command);
  const bases = [cwd, ...split.cdTargets.map((dir) => opencodeShellPath(dir, { ...ctx, cwd }))];
  const expand = (file) => file.replace(/^\$\{?CODEX_HOME\}?/u, ctx.env?.CODEX_HOME ?? '$&').replace(/^\$\{?HOME\}?/u, ctx.home);
  // An in-place edit writes the files the splitter lists as read.
  const written = /\b(?:sed|perl)\s(?:.*\s)?-[A-Za-z]*i/u.test(command) ? [...split.fileWrites, ...split.fileReads] : split.fileWrites;
  return written.flatMap((file) => bases.map((dir) => opencodeShellPath(expand(file), { ...ctx, cwd: dir })));
}

/** A shell command: Claude's Bash call, plus the edits of every patch inside it. */
function bashCalls(input, cwd, ctx) {
  const command = text(input, 'command', 'Bash');
  if (shellWritesProtectedCodexFile(shellWrites(command, cwd, ctx), command, ctx.env?.CODEX_HOME)) {
    throw new CodexToolDenied(CODEX_TOOL_CODES.protectedFile, PROTECTED_REASON);
  }
  const moved = cwd === ctx.cwd ? command : `cd '${cwd.replaceAll("'", "'\\''")}' && ${command}`;
  const patches = command.match(PATCH_IN_COMMAND) ?? [];
  return [{ tool_name: 'Bash', tool_input: { command: moved }, cls: 'bash', bashCwd: cwd },
    ...patches.flatMap((patch) => patchCalls(patch, cwd, ctx.env?.CODEX_HOME))];
}

/**
 * The sub-agent a hook payload comes from, under Claude's name for the general one.
 * @param {{ agent_id?: string, agent_type?: string }} payload
 * @returns {{ id: string, type?: string }|undefined}
 */
export function codexAgent({ agent_id: id, agent_type: type }) {
  return id ? { id, type: type === 'default' ? 'general-purpose' : type } : undefined;
}

/** The Claude input of a sub-agent call, else the call's own input. */
function toolInput(entry, input) {
  if (entry.claude !== 'Task') return structuredClone(input);
  return { description: input.task_name ?? input.agent_type ?? 'sub-agent', prompt: input.message ?? '',
    ...(typeof input.agent_type === 'string' ? { subagent_type: input.agent_type } : {}),
    ...(typeof input.model === 'string' ? { model: input.model } : {}) };
}

/**
 * The Claude calls of one Codex call.
 * @param {{ tool: string, args: { input: unknown, cwd?: string } }} call the hook's tool name and payload
 * @param {{ cwd: string, home: string, env?: NodeJS.ProcessEnv }} ctx
 */
export function toClaudeCalls({ tool: name, args }, ctx) {
  const input = args.input ?? {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new CodexToolDenied(CODEX_TOOL_CODES.input, `Nassaj: the arguments of ${name} are not a JSON object.`);
  }
  const cwd = typeof args.cwd === 'string' && path.isAbsolute(args.cwd) ? path.resolve(args.cwd) : ctx.cwd;
  if (name === 'Bash') return bashCalls(input, cwd, ctx);
  if (name === 'apply_patch') return patchCalls(text(input, 'command', name), cwd, ctx.env?.CODEX_HOME);
  if (name === 'view_image') return [{ tool_name: 'Read', tool_input: { file_path: codexAbsolutePath(text(input, 'path', name), { cwd }) }, cls: 'read' }];
  if (/^mcp__[^_].*__./u.test(name)) return [{ tool_name: name, tool_input: structuredClone(input), cls: 'tool' }];
  if (!Object.hasOwn(CODEX_REVIEWED_TOOLS, name)) {
    throw new CodexToolDenied(CODEX_TOOL_CODES.unreviewed, `Nassaj: the Codex tool "${name}" is not one Nassaj has reviewed, so it cannot be checked against Claude's rules.`);
  }
  const entry = CODEX_REVIEWED_TOOLS[name];
  return [{ tool_name: entry.claude, tool_input: toolInput(entry, input), cls: entry.cls }];
}

/** The Codex adapter of createClaudeParityEngine. */
export const codexParityAdapter = Object.freeze({
  name: 'codex',
  reviewed: CODEX_REVIEWED_TOOLS,
  toClaudeCalls,
  absolutePath: codexAbsolutePath,
  shellPath: opencodeShellPath,
  harnessHome: (ctx) => ctx.home,
  /** What `.claude` is to Claude, on Codex: project `.codex` folders and the member's Codex home. */
  configPaths: Object.freeze({
    segments: Object.freeze(['.claude', '.codex']),
    basenames: Object.freeze([]),
    roots: (ctx) => (ctx.env?.CODEX_HOME ? [ctx.env.CODEX_HOME] : []),
    bashWrites: true,
  }),
});
