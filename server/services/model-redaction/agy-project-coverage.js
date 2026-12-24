/** B-2190. A project may replace a per-member plugin or hook group. Keep a negative
 * reading through the turn even if the conflicting file is subsequently removed. */
import fs from 'node:fs';
import path from 'node:path';

import { readRegularTextSync } from '../isolation/read-regular-file-sync.js';

const turns = new Map();
const key = (userId, sessionId) => JSON.stringify([String(userId), sessionId]);
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function remember(id, cwd) {
  turns.delete(id);
  turns.set(id, cwd);
  if (turns.size > 4096) turns.delete(turns.keys().next().value);
}

function pluginsSafe(dir) {
  const plugins = stat(dir);
  if (!plugins) return true;
  if (!plugins.isDirectory()) return false;
  return ['nassaj', 'nassaj-redaction'].every(name => {
    const folder = path.join(dir, name);
    const entry = stat(folder);
    return !entry || (entry.isDirectory() && !stat(path.join(folder, 'plugin.json')));
  });
}

function configSafe(dir) {
  const entry = stat(dir);
  if (!entry) return true;
  if (!entry.isDirectory() || !pluginsSafe(path.join(dir, 'plugins'))) return false;
  const hooks = path.join(dir, 'hooks.json');
  if (!stat(hooks)) return true;
  const groups = JSON.parse(readRegularTextSync(hooks));
  return !!groups && typeof groups === 'object' && !Array.isArray(groups)
    && !Object.hasOwn(groups, 'nassaj-service-gate') && !Object.hasOwn(groups, 'redaction');
}

/** Walk both spellings of an aliased working directory. No client path is taken from the badge request. */
function safe(cwd) {
  try {
    if (!cwd || !path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) return false;
    const visited = new Set();
    for (let dir of [path.resolve(cwd), fs.realpathSync(cwd)]) {
      while (!visited.has(dir)) {
        if (visited.size >= 128 || !configSafe(path.join(dir, '.agents'))) return false;
        visited.add(dir);
        dir = path.dirname(dir);
      }
    }
    return true;
  } catch { return false; }
}

/** Check the actual launch folder for each turn, including reused ACP processes. */
export function checkAgyProject(userId, sessionId, cwd) {
  const ok = safe(cwd);
  if (userId && sessionId) remember(key(userId, sessionId), ok ? cwd : null);
  return ok;
}

/** Carry the reading from the temporary conversation id to the native id. */
export function bindAgyCoverage(userId, from, to) {
  if (userId && to) remember(key(userId, to), turns.get(key(userId, from)) ?? null);
}

/** Unknown sessions never inherit another conversation's positive reading. */
export function projectCoverageKnown(userId, sessionId) {
  const id = key(userId, sessionId);
  const cwd = turns.get(id);
  if (!cwd) return false;
  if (safe(cwd)) return true;
  remember(id, null);
  return false;
}

/** Check the effective project, including a reused process, even if the owner has opted out. */
export function agyProjectRefusal({ userId, sessionId, cleanCwd, redactionOn }) {
  if (checkAgyProject(userId, sessionId, cleanCwd) || redactionOn === false) return null;
  return {
    code: 'agy_project_protection_conflict',
    message: 'لم تُرسل الرسالة. تعذّر التحقق من حماية Antigravity في المشروع. راجع الإضافات والخطّافات في .agents ثم أعد المحاولة. / Message not sent. Check the project’s .agents plugins and hooks, then retry.',
  };
}

/** Only the authenticated, explicitly disabled host setting permits a conflict. */
export async function agyRedactionEnabled() {
  try {
    const { modelRedactionSwitchOn } = await import('./claude-hook-drift.js');
    return await modelRedactionSwitchOn() !== false;
  } catch { return true; }
}
