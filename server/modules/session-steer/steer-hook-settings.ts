/**
 * The run's steer hook settings FILE (T-2126 / ADR-237 G8).
 *
 * The SDK serialises an inline `settings` object onto the CLI's argv
 * (`--settings <json>`), where /proc/<pid>/cmdline shows it to every uid. A
 * path keeps argv to a filename: the file is created exclusive with mode 0600
 * in the member's private 0700 directory and unlinked when the run ends.
 * Measured on CLI 2.1.325: the token is absent from cmdline and from the CLI
 * debug log when delivered this way.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { STEER_HOOK_TOKEN_HEADER } from './steer-hook-server.js';

const FILE_PREFIX = 'steer-hook-';
const STALE_FILE_MS = 6 * 60 * 60 * 1000;

export type SteerHookSettingsFile = { readonly path: string; dispose(): void };

type HookSpec = { url: string; token: string; timeoutSec: number };

/** Settings with the steer hooks merged after whatever the run already carries. Pure. */
export function buildSteerHookSettings(base: Record<string, unknown> | null | undefined, spec: HookSpec): Record<string, unknown> {
  const hook = { type: 'http', url: spec.url, timeout: spec.timeoutSec, onFailure: 'block',
    headers: { [STEER_HOOK_TOKEN_HEADER]: spec.token } };
  const settings = { ...(base ?? {}) } as Record<string, unknown>;
  const hooks = { ...((settings.hooks as Record<string, unknown[]> | undefined) ?? {}) };
  hooks.UserPromptSubmit = [...(Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : []), { hooks: [hook] }];
  hooks.PreToolUse = [...(Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : []), { matcher: '.*', hooks: [hook] }];
  settings.hooks = hooks;
  return settings;
}

function sweepStale(dir: string, now: number): void {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(FILE_PREFIX) || !name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    try { if (now - fs.statSync(full).mtimeMs > STALE_FILE_MS) fs.unlinkSync(full); } catch { /* not ours or gone */ }
  }
}

/** Writes the file (0600, create-exclusive) under `dir` (0700). Throws on failure; never leaves a partial file. */
export function writeSteerHookSettings(dir: string, settings: Record<string, unknown>): SteerHookSettingsFile {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  sweepStale(dir, Date.now());
  const filePath = path.join(dir, `${FILE_PREFIX}${randomUUID()}.json`);
  const fd = fs.openSync(filePath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(settings));
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(filePath); } catch { /* never created */ }
    throw error;
  }
  fs.closeSync(fd);
  let disposed = false;
  return {
    path: filePath,
    dispose() {
      if (disposed) return;
      disposed = true;
      try { fs.unlinkSync(filePath); } catch { /* swept already */ }
    },
  };
}
