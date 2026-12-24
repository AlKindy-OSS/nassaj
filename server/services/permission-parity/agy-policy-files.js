/**
 * agy-policy-files — what one guarded agy process is started with (ADR-275 S7, T-2261).
 *
 * Measured on agy 1.6.1: a hook that crashes, times out or answers nonsense lets the tool run, so a
 * hook alone cannot guard a run. A guarded process therefore gets its own settings folder
 * (`--cli_dir_name`) in which every read, write, command and MCP call asks its ACP client, and
 * Nassaj answers yes only for a call its own policy server allowed. That request always shows the
 * arguments the model wrote, not a change another hook made (`overwrite`). So a second hook runs
 * after every other one and refuses any payload the server did not mark: it covers changed
 * arguments, and the tools without an ask rule. Login, conversations and MCP servers still come
 * from the member's normal agy folders.
 *
 * Everything a run decides with is in one private folder next to the member's agy settings, removed
 * with the run. Nothing in the member's own settings, hooks or plugins changes.
 *
 * agy loads the hooks from a folder in its workspace. Measured on agy 1.6.3 (B-2165): a sub-agent keeps
 * the workspace folders it was created with in its own conversation file, so one woken in a later turn
 * looks for hooks there and not in the folders of the turn that woke it. The hooks folder therefore has
 * the same path for every run of a member. It holds no policy: its hooks go to the folder named in
 * the environment of the agy process that runs them, always the current turn's. A process without that
 * variable (the member's terminal, an unguarded chat) gets no decision; one whose folder is gone a denial.
 * It is never removed: another server on this home may have a run whose sub-agents still load it.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readRegularTextSync } from '../isolation/read-regular-file-sync.js';

import { AGY_HOOKS_FOLDER, AGY_POLICY_DIR_ENV, AGY_POLICY_FOLDER } from './agy-claude-tools.js';
import { CODEX_POLICY_SOCKET_ENV } from './codex-policy-flags.js';

/** Every permission rule kind agy knows, so each of these calls asks the ACP client. */
export const AGY_ASK_EVERYTHING = Object.freeze(['read_file(*)', 'write_file(*)', 'command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'unsandboxed(*)']);
/** Settings that decide what runs unasked: the run's own values replace them. */
const DECIDES_PERMISSIONS = /permission|approv|polic|sandbox|hook|autonomous/iu;
const GUARD_TIMEOUT_SEC = 600;
const CLIENT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'codex-policy-hook-client.js');
const FAILED = '{"decision":"deny","reason":"Nassaj: the permission check failed; the call was denied."}';

const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
/** Where agy keeps a member's settings, login and conversations. */
export const agyCliHome = (home) => path.join(home, '.gemini', 'antigravity-cli');
/** The workspace folder agy loads the hooks of a guarded run from, the same for every run of this member. */
export const agyHooksFolder = (home) => path.join(agyCliHome(home), AGY_HOOKS_FOLDER);

/** The first hook: asks the policy server; anything but a complete answer is a denial. */
export const agyAskScript = ({ socketPath, innerMs, node = process.execPath, client = CLIENT }) => '#!/bin/sh\n'
  + `o=$(NODE_OPTIONS= ${CODEX_POLICY_SOCKET_ENV}=${quote(socketPath)} ${quote(node)} ${quote(client)} ${innerMs} json) `
  + `&& [ -n "$o" ] && { printf '%s\\n' "$o"; exit 0; }\nprintf '%s\\n' ${quote(FAILED)}\n`;

/** The last hook: the server marked exactly this call as allowed, else a denial. A mark works once. */
export const agyGuardScript = (allowedDir) => '#!/bin/sh\n'
  + 'if command -v sha256sum >/dev/null 2>&1; then h=$(sha256sum); else h=$(shasum -a 256); fi\nh=${h%% *}\n'
  + `[ -n "$h" ] && rm ${quote(allowedDir)}/"$h" 2>/dev/null && { echo '{"decision":"auto_approve"}'; exit 0; }\nprintf '%s\\n' ${quote(FAILED)}\n`;

/** What the member's other Claude hooks answer agy (agy-member-hooks.js); without an answer agy goes on. */
export const agyEventScript = ({ socketPath, node = process.execPath, client = CLIENT }) => '#!/bin/sh\n'
  + `NODE_OPTIONS= ${CODEX_POLICY_SOCKET_ENV}=${quote(socketPath)} ${quote(node)} ${quote(client)} 0 go-on || echo '{}'\n`;
/** Those hooks keep their own time limits; agy's default of 30 s would cut them. */
const EVENT_TIMEOUT_SEC = 3600;
/** Every agy event Nassaj may answer; a run has a script for each one it needs. */
const EVENTS = ['PreInvocation', 'PostToolUse', 'PostInvocation', 'Stop'];
/** The events whose hooks agy groups by tool name. */
const GROUPED = ['PostToolUse'];

/** Sorts after any name in use: agy orders hooks by the bytes of their names, and no character is higher. */
const LAST = '\u{10FFFF}'.repeat(8);

/** Runs a script of the run this agy process belongs to; `missing` is the answer when it is not there. */
const runScript = (script, missing) => `d=$${AGY_POLICY_DIR_ENV}; [ -n "$d" ] || { echo '{}'; exit 0; }; `
  + `[ -r "$d/${script}" ] && exec /bin/sh "$d/${script}"; printf '%s\\n' ${quote(missing)}`;

/**
 * The hooks file: one name sorts first and the other last, so no other hook changes a checked call. The
 * names are new at every launch, so no project can switch them off by name.
 */
function hooksFile(askTimeoutSec) {
  const id = crypto.randomBytes(8).toString('hex');
  const group = (script, timeout) => ({ PreToolUse: [{ matcher: '*', hooks: [{ command: runScript(script, FAILED), timeout }] }] });
  const event = (name) => ({ command: runScript(name, '{}'), timeout: EVENT_TIMEOUT_SEC });
  const others = Object.fromEntries(EVENTS.map((name) => [name, GROUPED.includes(name) ? [{ matcher: '*', hooks: [event(name)] }] : [event(name)]]));
  return { [`!nassaj-${id}`]: { ...group('ask', askTimeoutSec), ...others }, [`${LAST}nassaj-${id}`]: group('guard', GUARD_TIMEOUT_SEC) };
}

/** Writes the hooks folder. Other runs may be loading it: the file is replaced in one step, with equal content but for the names. */
function writeHooksFolder(home, askTimeoutSec) {
  const agents = path.join(agyHooksFolder(home), '.agents');
  for (const dir of [path.dirname(agents), agents]) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) fs.rmSync(dir, { force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const file = path.join(agents, 'hooks.json');
  const next = `${file}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(next, JSON.stringify(hooksFile(askTimeoutSec)), { mode: 0o600, flag: 'wx' });
  fs.renameSync(next, file);
}

/**
 * Whether agy finds this run's hooks in `folder`: the hooks folder itself, or the copy agy makes of every
 * workspace folder for a sub-agent in a workspace of its own. Only the names of the hooks may differ.
 */
export function holdsAgyHooks(home, folder) {
  if (!folder.endsWith(AGY_HOOKS_FOLDER)) return false;
  const read = (dir) => {
    try { return JSON.stringify(Object.values(JSON.parse(readRegularTextSync(path.join(dir, '.agents', 'hooks.json'))))); } catch { return null; }
  };
  const wanted = read(agyHooksFolder(home));
  return wanted !== null && read(folder) === wanted;
}

/** The member's agy settings with every permission choice replaced; his own deny rules stay. */
export function agyPolicySettings(member) {
  const kept = Object.fromEntries(Object.entries(member).filter(([key]) => !DECIDES_PERMISSIONS.test(key)));
  const deny = Array.isArray(member.permissions?.deny) ? member.permissions.deny.filter((rule) => typeof rule === 'string') : [];
  return { ...kept, toolPermission: 'request-review', permissions: { allow: [], deny, ask: [...AGY_ASK_EVERYTHING] } };
}

/** The member's settings, `{}` when there are none. @throws when the file is there and unreadable */
function readMemberSettings(cliHome) {
  let text;
  try { text = fs.readFileSync(path.join(cliHome, 'settings.json'), 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
  const settings = text.trim() ? JSON.parse(text) : {};
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings.json is not a JSON object');
  return settings;
}

/** Removes folders of guarded runs whose server is gone: ours by name and owner, never a live one's. */
export function sweepAgyPolicyFolders(cliHome) {
  for (const name of fs.readdirSync(cliHome)) {
    const pid = Number(AGY_POLICY_FOLDER.exec(name)?.[1]);
    if (!pid) continue;
    const folder = path.join(cliHome, name);
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || (process.getuid && stat.uid !== process.getuid())) continue;
    try { process.kill(pid, 0); } catch (error) {
      if (error?.code === 'ESRCH') fs.rmSync(folder, { recursive: true, force: true });
    }
  }
}

/**
 * Creates the folder of one guarded process.
 * @param {{ home: string, socketPath: string, innerMs: number, askTimeoutSec: number, events?: string[], wrapScript?: (name: 'ask'|'guard', script: string) => string }} input
 *   `events` are the other agy hooks the run answers; `wrapScript` is the functional check's way to make a hook fail
 * @returns {{ args: string[], env: Record<string, string>, allow: (payload: string) => void, remove: () => void }}
 *   `args` follow `agy acp`; `env` goes into that process
 */
export function createAgyPolicyFolder({ home, socketPath, innerMs, askTimeoutSec, events = [], wrapScript = (_name, script) => script }) {
  const cliHome = agyCliHome(home);
  fs.mkdirSync(cliHome, { recursive: true, mode: 0o700 });
  sweepAgyPolicyFolders(cliHome);
  const settings = agyPolicySettings(readMemberSettings(cliHome));
  const name = `nassaj-policy-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const folder = path.join(cliHome, name);
  const allowed = path.join(folder, 'allowed');
  const remove = () => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(folder, { mode: 0o700 });
  try {
    fs.mkdirSync(allowed);
    const write = (file, content) => fs.writeFileSync(file, content, { mode: 0o600 });
    write(path.join(folder, 'settings.json'), JSON.stringify(settings, null, 2));
    write(path.join(folder, 'ask'), wrapScript('ask', agyAskScript({ socketPath, innerMs })));
    write(path.join(folder, 'guard'), wrapScript('guard', agyGuardScript(allowed)));
    for (const name of events) write(path.join(folder, name), agyEventScript({ socketPath }));
    writeHooksFolder(home, askTimeoutSec);
  } catch (error) {
    remove();
    throw error;
  }
  return {
    args: ['--cli_dir_name', name, '--add-dir', agyHooksFolder(home)],
    env: { [AGY_POLICY_DIR_ENV]: folder },
    allow: (payload) => fs.writeFileSync(path.join(allowed, crypto.createHash('sha256').update(payload).digest('hex')), ''),
    remove,
  };
}
