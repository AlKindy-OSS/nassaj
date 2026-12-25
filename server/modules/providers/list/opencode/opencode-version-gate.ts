/**
 * ADR-268 §2: read the installed binary's version before launch. An unreadable version
 * cannot safely select either generation's launch plan and parity plugin.
 * Only a whole `--version` output in one of the two real forms parses: gen 1 prints
 * `1.19.6`, gen 2 prints `opencode v2.6.4` (B-2078 follow-up: a fake or broken binary that
 * prints usage text with stray digits was read as a major and refused).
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
  'لم تُرسَل الرسالة لأن إصدار OpenCode غير معروف أو غير مدعوم. حدّث OpenCode من مركز التحديث';

/** Windows: no OpenCode on PATH or where its installers put it. */
export const OPENCODE_NOT_FOUND_CODE = 'opencode_not_found';
const OPENCODE_NOT_FOUND_TEXT = 'لم تُرسَل الرسالة لأن OpenCode غير موجود على هذا الجهاز. ثبّت OpenCode 2 من صفحته الرسمية';

/** The refusal thrown into the spawn's pre-launch refusal path. */
export interface OpenCodeMajorUnsupportedError extends Error {
  code: typeof OPENCODE_MAJOR_UNSUPPORTED_CODE | typeof OPENCODE_NOT_FOUND_CODE;
  installedVersion: string | null;
}

/** Injected effects of one gate check. */
export interface OpenCodeVersionGateDeps {
  /** The launch resolver (throws when OpenCode is not usable). */
  resolveBinary: () => string;
  /** `<binary> --version` output, or null when nothing was printed. */
  runVersion: (cmd: string, args: string[]) => Promise<string | null>;
  /** On-disk identity of the binary (null when it cannot be read). */
  fileKey?: (binaryPath: string) => string | null;
  platform?: NodeJS.Platform;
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

/** Whether the reported release has a supported launch adapter. */
export function isSupportedOpenCodeVersion(raw: string): boolean {
  return openCodeAdapterFor(openCodeMajorOf(raw)) !== null;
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

function isMissing({ resolveBinary }: OpenCodeVersionGateDeps): boolean {
  try {
    resolveBinary();
    return false;
  } catch {
    return true;
  }
}

/** Return a typed refusal when no supported launch plan can be identified. */
export async function resolveOpenCodeAdapter(
  deps: OpenCodeVersionGateDeps,
  cache: VersionCache = processCache,
): Promise<OpenCodeAdmission> {
  const version = await readInstalledVersion(deps, cache);
  const adapter = openCodeAdapterFor(openCodeMajorOf(version));
  if (adapter) return { adapter, refusal: null };
  const isNotFound = (deps.platform ?? process.platform) === 'win32' && isMissing(deps);
  const refusal = Object.assign(new Error(isNotFound ? OPENCODE_NOT_FOUND_TEXT : OPENCODE_MAJOR_UNSUPPORTED_TEXT), {
    code: isNotFound ? OPENCODE_NOT_FOUND_CODE : OPENCODE_MAJOR_UNSUPPORTED_CODE,
    installedVersion: version,
  }) as OpenCodeMajorUnsupportedError;
  return { adapter: null, refusal };
}

/** Check the registry binary once and recheck its identity at final PTY admission. */
export async function admitOpenCodeTerminal() {
  const [{ resolveOpenCodeBinaryPath }, { defaultRunVersion }] = await Promise.all([
    import('@/shared/utils.js'), import('../../harness-update/run-command.js'),
  ]);
  const binary = resolveOpenCodeBinaryPath();
  const identity = defaultFileKey(binary);
  const { refusal } = await resolveOpenCodeAdapter({ resolveBinary: () => binary, runVersion: defaultRunVersion });
  const current = () => identity !== null && resolveOpenCodeBinaryPath() === binary && defaultFileKey(binary) === identity;
  return { refusal, current };
}
