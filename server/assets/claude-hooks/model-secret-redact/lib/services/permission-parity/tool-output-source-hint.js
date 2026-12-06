/**
 * tool-output-source-hint (T-1801 M3, ADR-236 §1, R6): which source hint a tool result gets,
 * so the assignment rule runs only on env-shaped output.
 *  - From the call: a read or shell command naming an env file (globs included: `.env*`,
 *    `*.env`), an env dump (`printenv`, `env`, `pm2 env|show|describe`, `docker inspect`,
 *    `docker compose config`) or a database client (`sqlite3`, `psql`, `mysql`, `mariadb`).
 *  - From the content: output that holds a `KEY=value` line under a credential name
 *    (`grep -r API_KEY .`, `git diff` of an env file, `path:KEY=value`) is an env file too.
 *    The assignment rule still needs a secret-shaped value, so ordinary code is unaffected.
 */
// eslint-disable-next-line boundaries/no-unknown
import { MODEL_SOURCES } from '../model-secret-redactor.js';
// eslint-disable-next-line boundaries/no-unknown
import { isSecretName } from '../secret-patterns.js';

const ENV_BASENAME = /^(?:\.env(?:\..+)?|.+\.env|ecosystem(?:\.[\w-]+)*\.config\.c?js)$/;
const GLOB = /[*?]|\[[^\]]*\]/g;
const DB_CLIENTS = new Set(['sqlite3', 'sqlite', 'psql', 'mysql', 'mariadb']);
const PREFIXES = new Set(['sudo', 'command', 'exec', 'time', 'nice']);
const BUILTIN_TOOLS = new Set(['bash', 'read', 'grep', 'glob', 'edit', 'write', 'list', 'webfetch', 'websearch', 'task',
  'todowrite', 'todoread', 'apply_patch', 'patch', 'question', 'skill', 'codesearch', 'job_output', 'job_kill', 'web_fetch']);
/** `KEY=value` at a line start, after an optional `path:`/`path:12:` (grep) or `+`/`-` (diff). */
const ENV_LINE = /^(?:[^\s:=]{1,512}:(?:\d{1,9}[:-])?|[+-] ?)?(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,127})=\S/gm;

/** Whether a path or shell word names an env file; glob characters are ignored. */
export function isEnvPath(value) {
  if (typeof value !== 'string') return false;
  const base = (value.split('/').pop() ?? '').replace(GLOB, '');
  return base !== '' && ENV_BASENAME.test(base);
}

/** The words of a shell command, split into its pipeline/list segments (quotes stripped). */
function commandSegments(command) {
  return command.split(/\|\||&&|[|;&\n]/).map((segment) => segment.trim().split(/\s+/)
    .map((word) => word.replace(/^['"]+|['"]+$/g, '')).filter(Boolean));
}

/** The command name and the next two words of one segment, prefixes (`sudo`, …) skipped. */
function headOf(words) {
  let at = 0;
  while (PREFIXES.has(words[at])) at += 1;
  return [words[at]?.split('/').pop(), words[at + 1], words[at + 2]];
}

const dumpsEnv = ([first, second, third]) => ['printenv', 'env'].includes(first)
  || (first === 'pm2' && ['env', 'show', 'describe'].includes(second))
  || (first === 'docker' && (second === 'inspect' || (second === 'compose' && third === 'config')))
  || (first === 'docker-compose' && second === 'config');

/** The source hint of one shell command (§1, R6). */
function shellSource(command) {
  const segments = commandSegments(command);
  const heads = segments.map(headOf);
  if (heads.some(([first]) => DB_CLIENTS.has(first))) return MODEL_SOURCES.CONFIG_TABLE;
  if (heads.some(dumpsEnv)) return MODEL_SOURCES.ENV_OUTPUT;
  return segments.some((words) => words.some(isEnvPath)) ? MODEL_SOURCES.ENV_FILE : MODEL_SOURCES.CODE;
}

/**
 * The source hint for one tool call's output, from the call alone.
 * @param {string} tool the harness tool name (OpenCode or dsh)
 * @param {object} args the call's arguments
 * @returns {string} one of MODEL_SOURCES
 */
export function sourceHintFor(tool, args) {
  const name = String(tool ?? '');
  const input = args && typeof args === 'object' ? args : {};
  if (typeof input.command === 'string' && name === 'bash') return shellSource(input.command);
  const paths = [input.filePath, input.file_path, input.path, input.include, input.glob];
  if (paths.some(isEnvPath)) return MODEL_SOURCES.ENV_FILE;
  return BUILTIN_TOOLS.has(name) ? MODEL_SOURCES.CODE : MODEL_SOURCES.TEXT;
}

/** Whether `text` holds a `KEY=value` line under a credential name. Linear; stops at the first. */
export function hasSecretEnvLine(text) {
  ENV_LINE.lastIndex = 0;
  for (let match = ENV_LINE.exec(text); match; match = ENV_LINE.exec(text)) {
    if (isSecretName(match[1])) return true;
    if (match.index === ENV_LINE.lastIndex) ENV_LINE.lastIndex += 1;
  }
  return false;
}

/** The hint for a call and its output: the call's own, raised to ENV_FILE by env-shaped content. */
export function sourceHintForOutput(tool, args, text) {
  const hint = sourceHintFor(tool, args);
  if (hint !== MODEL_SOURCES.CODE && hint !== MODEL_SOURCES.TEXT) return hint;
  return hasSecretEnvLine(text) ? MODEL_SOURCES.ENV_FILE : hint;
}
