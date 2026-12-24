/**
 * agy-claude-tools — the Antigravity CLI (agy) adapter of the Claude-parity engine (ADR-275 S7b,
 * T-2261). Every agy tool call its PreToolUse hook sees becomes one or more Claude calls; the
 * engine decides them with Claude's hooks, rules and mode, and the strongest decision wins.
 *
 * Tool names and arguments are the declarations agy 1.6.1 sends to its model (measured with a
 * scripted one). `args` here is `{ input: { args, artifactDir }, cwd }`: `artifactDir` is the
 * conversation's own folder under agy's brain store, where agy keeps its plan and task list.
 * A tool that is not listed is denied, and so is an unlisted field of a tool that runs or changes
 * something. Tools that only steer the conversation are `free`: what a sub-agent, schedule or
 * workflow step then does is judged call by call.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { leadingCdFolder } from './agy-leading-cd.js';
import { opencodeShellPath, sanitizeMcpName } from './opencode-claude-tools.js';
import { insideDirs, pathForms } from './path-rule-match.js';
import { kernelPath } from './read-only-command.js';

export const AGY_TOOL_CODES = Object.freeze({
  unreviewed: 'parity_tool_unreviewed',
  input: 'parity_field_unreviewed',
  question: 'parity_question_unsupported',
  policyFile: 'parity_agy_policy_protected',
});

/** The settings folder of a guarded run: `nassaj-policy-<server pid>-<random>` (agy-policy-files.js). */
export const AGY_POLICY_FOLDER = /^nassaj-policy-(\d+)-[0-9a-f]{8}$/u;
/** The hooks folder, the same for every run of a member. */
export const AGY_HOOKS_FOLDER = 'nassaj-policy-hooks';
/** Names the run's settings folder to the hooks of that run's agy process. */
export const AGY_POLICY_DIR_ENV = 'NASSAJ_AGY_POLICY_DIR';
const POLICY_FOLDER_IN_TEXT = new RegExp(`nassaj-policy-\\d+-[0-9a-f]{8}|${AGY_HOOKS_FOLDER}|${AGY_POLICY_DIR_ENV}`, 'u');

/** A per-call denial from the adapter; the engine turns it into a deny verdict. */
export class AgyToolDenied extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'AgyToolDenied';
    this.code = code;
  }
}

/** Fields agy adds for its own screen. */
const LABELS = ['toolSummary', 'toolAction', 'Description', 'waitForPreviousTools'];
const entry = (claude, cls, fields) => ({ claude, cls, ...(fields ? { fields: [...fields, ...LABELS] } : {}) });

/** Every reviewed agy tool; `fields` is present where an unknown field could change what the call does. */
export const AGY_REVIEWED_TOOLS = Object.freeze({
  run_command: entry('Bash', 'bash', ['CommandLine', 'Cwd', 'WaitMsBeforeAsync', 'IsDaemon', 'NotificationTimeoutSeconds', 'BypassSandbox']),
  read_file: entry('Read', 'read', ['Path', 'StartLine', 'EndLine', 'ByteOffset', 'AudioOptions', 'DocumentOptions', 'ImageOptions', 'SpreadsheetOptions', 'VideoOptions']),
  // The names a signed-in account's sub-agents used (transcripts of 2026-10-21; fields as the 1.6.1 binary declares them).
  view_file: entry('Read', 'read', ['AbsolutePath', 'StartLine', 'EndLine', 'ContentOffset']),
  grep_search: entry('Grep', 'read', ['SearchPath', 'Query', 'MatchPerLine', 'CaseInsensitive', 'IsRegex', 'Includes']),
  find_by_name: entry('Glob', 'read', ['SearchDirectory', 'Pattern', 'Excludes', 'Extensions', 'FullPath', 'MaxDepth', 'Type']),
  list_dir: entry('LS', 'read', ['DirectoryPath']),
  write_to_file: entry('Write', 'edit', ['TargetFile', 'CodeContent', 'Overwrite', 'Append', 'ArtifactMetadata']),
  replace_file_content: entry('Edit', 'edit', ['TargetFile', 'Instruction', 'TargetLintErrorIds', 'ArtifactMetadata', 'TargetContent', 'ReplacementContent', 'AllowMultiple', 'StartLine', 'EndLine']),
  multi_replace_file_content: entry('Edit', 'edit', ['TargetFile', 'Instruction', 'TargetLintErrorIds', 'ArtifactMetadata', 'ReplacementChunks']),
  write_file: entry('Write', 'edit', ['Path', 'Content', 'Overwrite', 'Append', 'ArtifactMetadata']),
  edit_file: entry('Edit', 'edit', ['Path', 'Target', 'Replacement', 'AllowMultiple', 'Edits', 'ArtifactMetadata']),
  search_web: entry('WebSearch', 'tool'),
  read_url: entry('WebFetch', 'fetch', ['Url']),
  read_url_content: entry('WebFetch', 'fetch', ['Url']),
  generate_image: entry('ImageGeneration', 'tool'),
  call_mcp_tool: entry('mcp', 'tool', ['ServerName', 'ToolName', 'Arguments']),
  list_resources: entry('ListMcpResourcesTool', 'tool'),
  read_resource: entry('ReadMcpResourceTool', 'tool'),
  invoke_subagent: entry('Task', 'tool'),
  define_subagent: entry('Task', 'free'),
  manage_subagents: entry('TaskStop', 'free'),
  send_message: entry('SendMessage', 'free'),
  update_steps: entry('TodoWrite', 'free'),
  schedule: entry('CronCreate', 'free'),
  manage_task: entry('TaskOutput', 'free'),
  run_workflow: entry('Workflow', 'tool'),
  swarm: entry('Workflow', 'tool'),
});

/** The path field of every tool that names one file or folder. */
const PATH_FIELD = Object.freeze({ read_file: 'Path', write_file: 'Path', edit_file: 'Path', view_file: 'AbsolutePath',
  grep_search: 'SearchPath', find_by_name: 'SearchDirectory', list_dir: 'DirectoryPath',
  write_to_file: 'TargetFile', replace_file_content: 'TargetFile', multi_replace_file_content: 'TargetFile' });

/** Where each editing tool keeps its replacements; `fields` are all that one entry of `list` may hold. */
const EDIT_SHAPE = Object.freeze({
  edit_file: { list: 'Edits', from: 'Target', to: 'Replacement', fields: ['Target', 'Replacement', 'AllowMultiple'] },
  replace_file_content: { from: 'TargetContent', to: 'ReplacementContent' },
  multi_replace_file_content: { list: 'ReplacementChunks', listOnly: true, from: 'TargetContent', to: 'ReplacementContent',
    fields: ['TargetContent', 'ReplacementContent', 'AllowMultiple', 'StartLine', 'EndLine'] },
});

const inputError = (message) => new AgyToolDenied(AGY_TOOL_CODES.input, `Nassaj: ${message}`);

/** A path as agy may resolve it: a `file:` URL, `~`, or relative to the call's directory. */
export function agyAbsolutePath(value, { cwd, home }) {
  const text = typeof value === 'string' && value !== '' ? value : '.';
  if (!/^[a-z][a-z0-9+.-]*:/iu.test(text)) return opencodeShellPath(text, { cwd, home });
  try { return fileURLToPath(text); } catch { throw inputError(`"${text.slice(0, 80)}" is not a file path.`); }
}

function textField(args, field, name) {
  if (typeof args[field] === 'string') return args[field];
  throw inputError(`${name} was called without a valid "${field}".`);
}

const POLICY_REASON = 'Nassaj: this file decides whether the permission checks run, so no tool may read or change it, in any mode.';
const RECORDS_REASON = 'Nassaj: this path is, or may lead to, one of Antigravity\'s own records, which no tool may change, in any mode.';
/** agy's own records under every conversation: its history, its sub-agents and their folders. */
const AGY_RECORDS = /(?:^|\/)\.system_generated(?:\/|$)/iu;

/** Whether a folder is, by name or behind a link, one the checks run from. */
const holdsChecks = (folder) => Object.values(pathForms(folder)).some((form) => POLICY_FOLDER_IN_TEXT.test(form));

/** The path as the kernel follows it: a link before the next `..`. Null when a link on it leads to nothing. */
function followedPath(value, { cwd, home }) {
  return kernelPath(cwd, /^file:/iu.test(value) ? decodeURIComponent(value.replace(/^file:(?:\/\/[^/]*)?/iu, '')) : value.replace(/^~(?=\/|$)/u, () => home));
}

/** The class of a file call: agy's own notes of this conversation are not project files. */
function fileClass(value, ctx, cls, artifactDir) {
  const forms = [...Object.values(pathForms(agyAbsolutePath(value, ctx))), followedPath(value, ctx)];
  if (forms.some((form) => form !== null && POLICY_FOLDER_IN_TEXT.test(form))) throw new AgyToolDenied(AGY_TOOL_CODES.policyFile, POLICY_REASON);
  if (cls === 'edit' && forms.some((form) => form === null || AGY_RECORDS.test(form))) throw new AgyToolDenied(AGY_TOOL_CODES.policyFile, RECORDS_REASON);
  const isNote = artifactDir && forms.every((form) => form !== null && insideDirs(pathForms(form), [artifactDir]));
  return isNote ? 'free' : cls;
}

/** The replacements of an editing tool. @throws when one is not an object of reviewed fields */
function replacements(name, args) {
  const { list, listOnly, fields } = EDIT_SHAPE[name];
  const items = Array.isArray(args[list]) ? args[list] : [];
  if (items.length === 0 && !listOnly) return [args];
  if (items.length === 0) throw inputError(`${name} was called without a valid "${list}".`);
  for (const item of items) {
    if (item === null || typeof item !== 'object') throw inputError(`an item of "${list}" of ${name} is not an object.`);
    assertFields(`${name} "${list}"`, { fields }, item);
  }
  return items;
}

/** Claude's Write or Edit calls of a file change. */
function editCalls(name, args, file, cls) {
  const call = (tool_name, rest) => ({ tool_name, tool_input: { file_path: file, ...rest }, cls });
  if (AGY_REVIEWED_TOOLS[name].claude === 'Write') {
    const content = textField(args, name === 'write_file' ? 'Content' : 'CodeContent', name);
    return [args.Append === true ? call('Edit', { old_string: '', new_string: content }) : call('Write', { content })];
  }
  const { from, to } = EDIT_SHAPE[name];
  return replacements(name, args).map((edit) => call('Edit', { old_string: textField(edit, from, name), new_string: textField(edit, to, name),
    ...(edit.AllowMultiple === true ? { replace_all: true } : {}) }));
}

/** The Claude call of a tool that only reads a file or searches a folder. */
function readCall(name, args, file, cls) {
  const tool_name = AGY_REVIEWED_TOOLS[name].claude;
  const call = (tool_input) => ({ tool_name, tool_input, cls });
  switch (tool_name) {
    case 'Grep': return call({ pattern: textField(args, 'Query', name), path: file,
      ...(Array.isArray(args.Includes) && args.Includes.length ? { glob: args.Includes.join(' ') } : {}) });
    case 'Glob': return call({ pattern: textField(args, 'Pattern', name), path: file });
    case 'LS': return call({ path: file });
    default: return call({ file_path: file });
  }
}

const plainWord = (folder) => (/^[\w./@%+,:=-]+$/u.test(folder) ? folder : `'${folder.replaceAll("'", "'\\''")}'`);
/** What the model reads when its command would run in the folder of the checks. */
const cdFirst = (project) => `Nassaj: this command would run in the folder of the permission checks. Start the command with "cd ${plainWord(project)} && ", or with cd and another `
  + 'existing absolute folder outside that folder, written without variables, "~" or "..". Do not go back with "cd -", and put nothing after a single "&".';

/** A shell command as Claude's Bash call, with a leading `cd` when it starts elsewhere. */
function bashCall(args, ctx) {
  const command = textField(args, 'CommandLine', 'run_command');
  if (POLICY_FOLDER_IN_TEXT.test(command)) throw new AgyToolDenied(AGY_TOOL_CODES.policyFile, POLICY_REASON);
  const start = typeof args.Cwd === 'string' && args.Cwd ? agyAbsolutePath(args.Cwd, ctx) : ctx.cwd;
  // agy starts a sub-agent with a shared workspace in its first folder, the hooks folder (1.6.3).
  const mustLeave = holdsChecks(start);
  const cwd = mustLeave ? leadingCdFolder(command) : start;
  if (cwd === null || (mustLeave && holdsChecks(cwd))) throw new AgyToolDenied(AGY_TOOL_CODES.policyFile, cdFirst(ctx.engineCwd));
  const moved = mustLeave || cwd === ctx.engineCwd ? command : `cd '${cwd.replaceAll("'", "'\\''")}' && ${command}`;
  return { tool_name: 'Bash', cls: 'bash', bashCwd: cwd, tool_input: { command: moved,
    ...(args.IsDaemon === true ? { run_in_background: true } : {}), ...(args.BypassSandbox === true ? { dangerouslyDisableSandbox: true } : {}) } };
}

/** The Claude name and input of a tool that is neither a file, a command nor an MCP call. */
function otherCall(name, reviewed, args) {
  const call = (tool_input, tool_name = reviewed.claude) => ({ tool_name, tool_input, cls: reviewed.cls });
  switch (name) {
    case 'search_web': return call({ query: textField(args, 'query', name), ...(typeof args.domain === 'string' && args.domain ? { allowed_domains: [args.domain] } : {}) });
    case 'read_url': case 'read_url_content': return call({ url: textField(args, 'Url', name) });
    case 'invoke_subagent': return call({ description: args.Role ?? args.TypeName ?? 'sub-agent', prompt: args.Prompt ?? '',
      ...(typeof args.TypeName === 'string' ? { subagent_type: args.TypeName } : {}) });
    case 'list_resources': return call({ server: args.ServerName });
    case 'read_resource': return call({ server: args.ServerName, uri: args.Uri });
    case 'manage_task': return args.Action === 'send_input' ? { ...call(structuredClone(args), 'Bash'), cls: 'tool' }
      : call(structuredClone(args), args.Action === 'kill' ? 'TaskStop' : reviewed.claude);
    default: return call(structuredClone(args));
  }
}

/** Refuses fields the review did not cover, on the tools where one could change the call. */
function assertFields(name, reviewed, args) {
  const unknown = reviewed.fields && Object.keys(args).find((field) => !reviewed.fields.includes(field));
  if (unknown) throw inputError(`field "${unknown}" of ${name} is not reviewed for Claude parity.`);
}

/**
 * The Claude calls of one agy call.
 * @param {{ tool: string, args: { input: { args: unknown, artifactDir?: string }, cwd?: string } }} call
 * @param {{ cwd: string, home: string }} ctx
 */
export function toClaudeCalls({ tool: name, args: { input, cwd: callCwd } }, ctx) {
  const args = input?.args ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) throw inputError(`the arguments of ${name} are not a JSON object.`);
  if (name === 'ask_question') {
    throw new AgyToolDenied(AGY_TOOL_CODES.question, 'Nassaj: the question tool is not available in this session; ask the user in plain text instead.');
  }
  if (!Object.hasOwn(AGY_REVIEWED_TOOLS, name)) {
    throw new AgyToolDenied(AGY_TOOL_CODES.unreviewed, `Nassaj: the Antigravity tool "${name}" is not one Nassaj has reviewed, so it cannot be checked against Claude's rules.`);
  }
  const reviewed = AGY_REVIEWED_TOOLS[name];
  assertFields(name, reviewed, args);
  const at = { engineCwd: ctx.cwd, home: ctx.home, cwd: typeof callCwd === 'string' && path.isAbsolute(callCwd) ? path.resolve(callCwd) : ctx.cwd };
  if (name === 'run_command') return [bashCall(args, at)];
  if (name === 'call_mcp_tool') {
    const [server, tool] = [textField(args, 'ServerName', name), textField(args, 'ToolName', name)].map(sanitizeMcpName);
    return [{ tool_name: `mcp__${server}__${tool}`, tool_input: structuredClone(args.Arguments ?? {}), cls: 'tool' }];
  }
  if (Object.hasOwn(PATH_FIELD, name)) {
    const value = textField(args, PATH_FIELD[name], name);
    const file = agyAbsolutePath(value, at);
    const cls = fileClass(value, at, reviewed.cls, input.artifactDir);
    return reviewed.cls === 'read' ? [readCall(name, args, file, cls)] : editCalls(name, args, file, cls);
  }
  return [otherCall(name, reviewed, args)];
}

const NOT_CHECKABLE = 'runs several steps in one call, which cannot be compared with this member\'s Claude rules, so it is denied. Use separate commands instead.';

/**
 * Why a call that carries work no rule can see (a workflow script, a swarm, text typed into a
 * running command) is denied for a member with deny or ask rules, or in plan mode; else null.
 * @param {{ tool: string, args: { input?: { args?: { Action?: unknown } } } }} call
 */
export function uncheckableAgyCall({ tool, args }) {
  const typed = tool === 'manage_task' && args.input?.args?.Action === 'send_input';
  return typed || tool === 'run_workflow' || tool === 'swarm' ? `Nassaj: ${tool} ${NOT_CHECKABLE}` : null;
}

/** The agy adapter of createClaudeParityEngine. */
export const agyParityAdapter = Object.freeze({
  name: 'antigravity',
  reviewed: AGY_REVIEWED_TOOLS,
  toClaudeCalls,
  absolutePath: agyAbsolutePath,
  shellPath: opencodeShellPath,
  harnessHome: (ctx) => ctx.home,
  /** What `.claude` is to Claude, on agy: project `.agents` and `.gemini` folders, and the member's `~/.gemini`. */
  configPaths: Object.freeze({
    segments: Object.freeze(['.claude', '.agents', '.gemini']),
    basenames: Object.freeze([]),
    roots: (ctx) => [path.join(ctx.home, '.gemini')],
    bashWrites: true,
  }),
});
