/**
 * B-2078: OpenCode 2 (`@opencode/cli`) does not load nassaj's V1 parity plugin, so
 * every OpenCode/GLM turn on it would wait for the parity hello and fail closed after
 * 30 s. This gate reads the installed binary's `--version` before a spawn; the ADR-268
 * adapter seam picks the generation from its major, and a major it does not support is
 * refused at once with a typed code the client localises.
 *
 * Only a whole `--version` output in one of the two real forms parses: gen 1 prints
 * `1.19.6`, gen 2 prints `opencode v2.6.4` (B-2078 follow-up: a fake or broken binary that
 * prints usage text with stray digits was read as a major and refused).
 * A binary that does not resolve, or a version that cannot be read or parsed, is
 * admitted unchanged: the launch path reports a missing binary on its own, and the
 * parity hello remains the fail-closed gate, so no turn runs ungoverned either way.
 * Only a parsed version is cached, keyed by the binary's on-disk identity, so an
 * update or reinstall is re-read on the next spawn.
 */
import fs from 'node:fs';

import { type InstalledVersionCache, installedVersionCache } from './adapter/installed-version.js';
import { type OpenCodeAdapter, openCodeAdapterFor } from './adapter/opencode-adapter.js';

/** Typed refusal code; the client maps it to `serverError.opencode_major_unsupported`. */
export const OPENCODE_MAJOR_UNSUPPORTED_CODE = 'opencode_major_unsupported';

/** Server-side text (Arabic UI); the client shows its own localised text by code. */
export const OPENCODE_MAJOR_UNSUPPORTED_TEXT =
  'لم تُرسَل: نسخة OpenCode المثبّتة هي OpenCode 2، وهذه النسخة من نسّاج لا تدعمها بعد. '
  + 'أعد تثبيت OpenCode 1 للمتابعة';

/** The refusal thrown into the spawn's pre-launch refusal path. */
export interface OpenCodeMajorUnsupportedError extends Error {
  code: typeof OPENCODE_MAJOR_UNSUPPORTED_CODE;
  installedVersion: string;
}

/** Injected effects of one gate check. */
export interface OpenCodeVersionGateDeps {
  /** The launch resolver (throws when OpenCode is not usable). */
  resolveBinary: () => string;
  /** `<binary> --version` output, or null when nothing was printed. */
  runVersion: (cmd: string, args: string[]) => Promise<string | null>;
  /** On-disk identity of the binary (null when it cannot be read). */
  fileKey?: (binaryPath: string) => string | null;
}

/** Parsed version per `<path>|<identity>`; process-wide by default (shared with store readers). */
type VersionCache = InstalledVersionCache;
const processCache: VersionCache = installedVersionCache;

/** The whole trimmed `--version` output of gen 1 (`1.19.6`) or gen 2 (`opencode v2.6.4`). */
const OPENCODE_VERSION_LINE = /^(?:opencode v)?(\d+\.\d+\.\d+(?:-[\w.]+)?)$/u;

/** The version of a whole gen-1 or gen-2 `--version` output, else null (unreadable). */
function strictOpenCodeVersion(raw: string | null | undefined): string | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  return OPENCODE_VERSION_LINE.exec(text)?.[1] ?? null;
}

/** Major number of `--version` output, or null when it does not parse. */
export function openCodeMajorOf(raw: string | null | undefined): number | null {
  const version = strictOpenCodeVersion(raw);
  return version ? Number.parseInt(version.split('.')[0], 10) : null;
}

/** Device, inode, size and mtime of the resolved binary (stat follows a launcher link). */
function defaultFileKey(binaryPath: string): string | null {
  try {
    const stat = fs.statSync(binaryPath);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

async function readInstalledVersion(deps: OpenCodeVersionGateDeps, cache: VersionCache): Promise<string | null> {
  let binaryPath: string;
  try {
    binaryPath = deps.resolveBinary();
  } catch {
    return null;
  }
  const identity = (deps.fileKey ?? defaultFileKey)(binaryPath);
  const key = identity ? `${binaryPath}|${identity}` : null;
  const cached = key ? cache.get(key) : undefined;
  if (cached) return cached;
  let version: string | null;
  try {
    version = strictOpenCodeVersion(await deps.runVersion(binaryPath, ['--version']));
  } catch {
    return null;
  }
  if (version && key) {
    cache.clear();
    cache.set(key, version);
  }
  return version;
}

/** The adapter of the installed generation, or the typed refusal when it is not supported. */
export type OpenCodeAdmission =
  | { adapter: OpenCodeAdapter; refusal: null }
  | { adapter: null; refusal: OpenCodeMajorUnsupportedError };

/**
 * ADR-268: reads the installed major and hands it to the adapter seam, which decides. An
 * unresolved or unreadable version is passed on as null (admitted on gen 1 while the
 * supported set is {1}). Never throws.
 */
export async function resolveOpenCodeAdapter(
  deps: OpenCodeVersionGateDeps,
  cache: VersionCache = processCache,
): Promise<OpenCodeAdmission> {
  const version = await readInstalledVersion(deps, cache);
  const adapter = openCodeAdapterFor(openCodeMajorOf(version));
  if (adapter) return { adapter, refusal: null };
  const refusal = Object.assign(new Error(OPENCODE_MAJOR_UNSUPPORTED_TEXT), {
    code: OPENCODE_MAJOR_UNSUPPORTED_CODE,
    installedVersion: version,
  }) as OpenCodeMajorUnsupportedError;
  return { adapter: null, refusal };
}
