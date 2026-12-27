/**
 * opencode2-claude-tools — the OpenCode 2 adapter of the Claude-parity engine (ADR-268 §4a, S2).
 * Same contract as the OpenCode 1 adapter (opencode-claude-tools.js): every call becomes one or
 * more Claude calls, every field outside the reviewed map is denied, MCP tools are split
 * against the servers configured for the spawn.
 *
 * Measured on the 2.6.4 binary (adapter/gen2/__fixtures__/opencode-2.6.4):
 *  - tools take `path`, not `filePath`; `bash` is `shell`, `task` is `subagent`, `apply_patch`
 *    is `patch` (same `patchText` grammar);
 *  - `read` and `glob` EXPAND `~` and `~/x` from the process HOME (OpenCode 1 kept `~` as a
 *    literal segment). Any other leading `~` (`~user`) is denied, never guessed;
 *  - `execute` (Code Mode) runs model-written code whose inner calls never reach the hook: it is
 *    always denied;
 *  - `run` cancels OpenCode's own question form, so the plugin replaces the body of `question`
 *    and asks through Nassaj: here it is Claude's AskUserQuestion (ADR-275 S12);
 *  - the catalog tools (`automation_*`, `opencode_*`, `classify`, `generate_*`) are not in the
 *    reviewed map, so they are denied as unreviewed.
 */
import path from 'node:path';

import shippedToolMap from './opencode2-tool-map.json' with { type: 'json' };
import {
  OPENCODE_CONFIG_PATHS, OPENCODE_TOOL_CODES, OpencodeToolDenied, applyPatchClaudeInputs, assertPlainPaths,
  claudeCallsOf, opencodeShellPath, pathArguments, powerShellInput, sanitizeMcpName, splitMcpToolName, validateArgsAgainst,
} from './opencode-claude-tools.js';
import { askUserQuestionInput } from './opencode-question.js';

export const OPENCODE2_TOOL_MAP = Object.freeze(structuredClone(shippedToolMap));
const TOOLS = OPENCODE2_TOOL_MAP.tools;

/** The reviewed built-in tool names (catalog and plugin tools are absent on purpose). */
export const OPENCODE2_REVIEWED_TOOLS = Object.freeze(Object.keys(TOOLS));

/**
 * OpenCode 2's own path resolution for a tool argument: `~` and `~/x` from HOME, relative
 * paths from cwd. Throws for another leading `~` (its meaning is not measured).
 * @param {unknown} value
 * @param {{ cwd: string, home: string }} ctx
 */
export function opencode2AbsolutePath(value, { cwd, home }) {
  const text = typeof value === 'string' && value !== '' ? value : '.';
  if (text === '~') return home;
  if (text.startsWith('~/')) return path.join(home, text.slice(2));
  if (text.startsWith('~')) {
    throw new OpencodeToolDenied(OPENCODE_TOOL_CODES.field, `Nassaj: the path "${text.slice(0, 60)}" is not supported.`);
  }
  return path.resolve(cwd, text);
}

/** The Bash input: `workdir` becomes a leading `cd`, quoted when needed (as on OpenCode 1). */
function shellInput(args) {
  const command = typeof args.command === 'string' ? args.command : '';
  if (typeof args.workdir !== 'string' || args.workdir === '') return { command };
  const dir = /^[\w@%+=:,./~-]+$/.test(args.workdir) ? args.workdir : `'${args.workdir.replaceAll("'", "'\\''")}'`;
  return { command: `cd ${dir} && ${command}` };
}

/** The AskUserQuestion input of a `question` call; a malformed one is denied. */
function questionInput(args) {
  const input = askUserQuestionInput(args);
  if (!input) throw new OpencodeToolDenied(OPENCODE_TOOL_CODES.field, 'Nassaj: question needs at least one question with its text and options.');
  return input;
}

/** Claude inputs of one reviewed built-in call, paths absolute in OpenCode 2's resolution. */
function builtinInputs(tool, args, ctx) {
  const resolvePath = (value) => opencode2AbsolutePath(value, ctx);
  switch (tool) {
    case 'shell': return [{ ...(process.platform === 'win32' ? powerShellInput(args) : shellInput(args)), ...(args.workdir ? { bashCwd: resolvePath(args.workdir) } : {}) }];
    case 'read': return [{ file_path: resolvePath(args.path) }];
    case 'glob': assertPlainPaths([args.pattern]); return [{ pattern: args.pattern, path: resolvePath(args.path) }];
    case 'grep': return [{ pattern: args.pattern, path: resolvePath(args.path), ...(args.include === undefined ? {} : { glob: args.include }) }];
    case 'edit': return [{ file_path: resolvePath(args.path), old_string: args.oldString, new_string: args.newString,
      ...(args.replaceAll === undefined ? {} : { replace_all: args.replaceAll }) }];
    case 'write': return [{ file_path: resolvePath(args.path), content: args.content }];
    case 'patch': return applyPatchClaudeInputs(args.patchText, { ...ctx, resolvePath });
    case 'subagent': return [{ description: args.description, prompt: args.prompt, subagent_type: args.agent,
      ...(args.model === undefined ? {} : { model: args.model }) }];
    case 'webfetch': return [{ url: args.url }];
    case 'websearch': return [{ query: args.query }];
    case 'question': return [questionInput(args)];
    default: return [{ skill: args.id }];
  }
}

/** The Claude calls of one reviewed built-in call (the map entry decides denial and fields). */
function builtinClaudeCalls(tool, args, ctx, splits) {
  const entry = TOOLS[tool];
  if (entry.cls === 'denied') throw new OpencodeToolDenied(OPENCODE_TOOL_CODES.unreviewed, entry.denial);
  if (splits.length > 0) {
    throw new OpencodeToolDenied(OPENCODE_TOOL_CODES.unreviewed, `Nassaj: tool "${tool}" is ambiguous with an MCP tool.`);
  }
  validateArgsAgainst(TOOLS, tool, args);
  assertPlainPaths(pathArguments(args));
  return claudeCallsOf(entry, builtinInputs(tool, args, ctx));
}

/**
 * The Claude calls of one OpenCode 2 call.
 * @param {{ tool: string, args: Record<string, unknown> }} call
 * @param {{ cwd: string, home: string, mcpServers?: readonly string[] }} ctx
 * @returns {Array<{ tool_name: string, tool_input: object, cls: string, bashCwd?: string, ambiguous?: boolean }>}
 */
export function toClaudeCalls2({ tool, args }, ctx) {
  // A member server named e.g. "opencode" must never reclassify a reserved catalog id as MCP.
  const splits = typeof tool === 'string' && !OPENCODE2_TOOL_MAP.catalog.includes(tool)
    ? splitMcpToolName(tool, ctx.mcpServers ?? []) : [];
  if (typeof tool === 'string' && Object.hasOwn(TOOLS, tool)) return builtinClaudeCalls(tool, args, ctx, splits);
  if (splits.length === 0) {
    throw new OpencodeToolDenied(OPENCODE_TOOL_CODES.unreviewed, `Tool "${tool}" is not reviewed for Claude parity.`);
  }
  return splits.map(({ server, tool: name }) => ({ tool_name: `mcp__${sanitizeMcpName(server)}__${name}`,
    tool_input: structuredClone(args), cls: 'tool', ...(splits.length > 1 ? { ambiguous: true } : {}) }));
}

/** The OpenCode 2 adapter of createClaudeParityEngine. */
export const opencode2ParityAdapter = Object.freeze({
  name: 'opencode',
  reviewed: TOOLS,
  toClaudeCalls: toClaudeCalls2,
  absolutePath: (value, ctx) => {
    try {
      return opencode2AbsolutePath(value, ctx);
    } catch {
      return path.resolve(ctx.cwd, String(value)); // the call itself is denied in toClaudeCalls2
    }
  },
  shellPath: opencodeShellPath,
  harnessHome: (ctx) => ctx.home,
  configPaths: OPENCODE_CONFIG_PATHS,
});
