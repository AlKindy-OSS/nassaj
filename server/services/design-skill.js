/**
 * design-skill — hands every provider spawn the pinned design skill (T-2179, ADR-251).
 *
 * The skill is vendored byte-exact (minus its download paths) under
 * `<app>/server/assets/design-tools/impeccable` and reaches each node only through
 * the Nassaj release. A spawn gets NASSAJ_DESIGN_SKILL=<that folder>; the pointer
 * line rides the runtime-instructions facade (runtime-instructions.js), so every
 * launcher sends it in its own per-spawn instruction channel. Sibling of
 * assistant-image-dir.js, used the same way at each spawn site.
 */
import fs from 'node:fs';
import path from 'node:path';

import { DESIGN_SKILL_ENV_VAR } from '../../shared/designSkillGuidance.js';
import { findAppRoot, getModuleDir } from '../utils/runtime-paths.js';

export { DESIGN_SKILL_ENV_VAR };

/** The vendored folder of this release (source and dist-server layouts alike). */
export function designSkillDir() {
  return path.join(findAppRoot(getModuleDir(import.meta.url)), 'server', 'assets', 'design-tools', 'impeccable');
}

/**
 * The folder when it really holds the skill, else null (a broken install announces nothing).
 *
 * @param {{ dir?: string }} [options] `dir` overrides the release folder (tests).
 * @returns {string|null}
 */
export function availableDesignSkillDir({ dir = designSkillDir() } = {}) {
  try {
    return fs.statSync(path.join(dir, 'SKILL.md')).isFile() ? dir : null;
  } catch {
    return null;
  }
}

/**
 * A copy of a provider spawn env carrying NASSAJ_DESIGN_SKILL. The input is never
 * mutated; an inherited value is dropped when the folder is unavailable, so a
 * child is never pointed at a folder that is not there.
 *
 * @param {Record<string, string|undefined>} env Resolved child env.
 * @param {{ dir?: string }} [options]
 * @returns {Record<string, string|undefined>}
 */
export function withDesignSkill(env, options = {}) {
  const next = { ...env };
  const dir = availableDesignSkillDir(options);
  if (dir) next[DESIGN_SKILL_ENV_VAR] = dir;
  else delete next[DESIGN_SKILL_ENV_VAR];
  return next;
}

/**
 * In-place form for an SDK options object whose `env` the caller owns (Claude):
 * the same env object is kept, so later steps that hold it see the value.
 *
 * @param {{ env?: Record<string, string|undefined> }} sdkOptions
 * @param {{ dir?: string }} [options]
 * @returns {string|null} The announced folder, or null.
 */
export function applyDesignSkill(sdkOptions, options = {}) {
  sdkOptions.env ??= {};
  const dir = availableDesignSkillDir(options);
  if (dir) sdkOptions.env[DESIGN_SKILL_ENV_VAR] = dir;
  else delete sdkOptions.env[DESIGN_SKILL_ENV_VAR];
  return dir;
}
