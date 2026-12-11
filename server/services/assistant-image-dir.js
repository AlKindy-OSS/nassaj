/**
 * assistant-image-dir — tells every spawn ONE exact directory whose images the
 * chat can show (B-1930).
 *
 * The assistant-images route only serves server-derived roots, but nothing ever
 * told the model which of them to use, so it guessed (`<workspace>/.tmp`,
 * `/var/tmp/...`) and every image fence got 403. A brand-new session has no id at
 * spawn time, so the dir is keyed by the spawn cwd instead
 * (`<tmpBase>/nassaj-assistant-images-cwd/<cwdKey>`), which the route grants only
 * to a session whose own project root or verified overlay tree is that cwd.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  ASSISTANT_CWD_IMAGES_DIRNAME, cwdImageDir, defaultTmpBases,
} from '../routes/assistant-images.js';
import { isForbiddenProjectRoot } from '../shared/secret-path-guard.js';

/** Env var carrying the announced image dir into the spawned CLI. */
export const IMAGE_DIR_ENV_VAR = 'NASSAJ_IMAGE_DIR';

/** Create `dir` 0700 if absent; accept it only as a real dir owned by this uid. */
function ensureOwnedDir(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const info = fs.lstatSync(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : info.uid;
  if (!info.isDirectory() || info.uid !== uid) {
    throw Object.assign(new Error('untrusted image dir'), { code: 'UNTRUSTED_IMAGE_DIR' });
  }
  if ((info.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/**
 * Ensure the image dir for a working tree exists and is trusted.
 *
 * @param {string} cwd Absolute spawn cwd.
 * @param {{ tmpBase?: string }} [options] Base defaults to the first tmp base the
 *   route itself searches, so the dir is always inside an allow-listed base.
 * @returns {string|null} The absolute dir, or null when it cannot be trusted.
 */
export function ensureAssistantImageDir(cwd, { tmpBase = defaultTmpBases()[0] } = {}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)
    || typeof tmpBase !== 'string' || !path.isAbsolute(tmpBase)) return null;
  // B-1930 review B4a: the route serves nothing for a forbidden root, so announce nothing.
  if (isForbiddenProjectRoot(cwd)) return null;
  const dir = cwdImageDir(tmpBase, cwd);
  try {
    ensureOwnedDir(path.join(tmpBase, ASSISTANT_CWD_IMAGES_DIRNAME));
    ensureOwnedDir(dir);
    return dir;
  } catch (error) {
    console.warn('assistant-image-dir: image dir unavailable:', error?.code || 'mkdir_failed');
    return null;
  }
}

/**
 * The one system-prompt line announcing the dir.
 *
 * @param {string} dir Absolute image dir.
 * @returns {string}
 */
export function assistantImageInstruction(dir) {
  return `To show an image in chat, save it under $${IMAGE_DIR_ENV_VAR} (${dir}) with a unique`
    + ' file name (timestamp prefix; the folder is shared by every session in this tree) and put'
    + ' that absolute file path as the first line of an ```image fence; other paths may be refused.';
}

/**
 * Set NASSAJ_IMAGE_DIR on the spawn env and append the announcement line. On
 * failure nothing is announced and any inherited value is removed, so the model
 * is never pointed at a dir the route would refuse.
 *
 * @param {{ env?: Record<string, string>, systemPrompt?: { append?: string } }} sdkOptions
 * @param {string} cwd Absolute spawn cwd.
 * @param {{ tmpBase?: string }} [options]
 * @returns {string|null} The announced dir, or null.
 */
export function applyAssistantImageDir(sdkOptions, cwd, options = {}) {
  sdkOptions.env ??= {};
  const dir = ensureAssistantImageDir(cwd, options);
  if (!dir) {
    delete sdkOptions.env[IMAGE_DIR_ENV_VAR];
    return null;
  }
  sdkOptions.env[IMAGE_DIR_ENV_VAR] = dir;
  if (sdkOptions.systemPrompt && typeof sdkOptions.systemPrompt === 'object') {
    const current = typeof sdkOptions.systemPrompt.append === 'string' ? sdkOptions.systemPrompt.append : '';
    const line = assistantImageInstruction(dir);
    sdkOptions.systemPrompt.append = current ? `${current}\n\n${line}` : line;
  }
  return dir;
}

/**
 * A copy of a provider spawn env carrying NASSAJ_IMAGE_DIR for `cwd` (T-2175):
 * the env-only form of {@link applyAssistantImageDir} for spawns with no
 * system-prompt object. The input env is never mutated; an inherited value is
 * dropped when no trusted dir exists.
 *
 * @param {Record<string, string|undefined>} env Resolved child env.
 * @param {string} cwd Absolute spawn cwd.
 * @param {{ tmpBase?: string }} [options]
 * @returns {Record<string, string|undefined>}
 */
export function withAssistantImageDir(env, cwd, options = {}) {
  const spawnOptions = { env: { ...env } };
  applyAssistantImageDir(spawnOptions, cwd, options);
  return spawnOptions.env;
}
