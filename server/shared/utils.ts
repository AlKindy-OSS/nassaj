import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Stats } from 'node:fs';
import {
  access,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import spawn from 'cross-spawn';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { resolveCliExecutablePath } from '@/shared/cli-executable-path.js';
import { pathHasGitDirSegment } from '../../shared/git-safety.js';
import { tryResolveHarnessBinary, resolveHarnessBinary } from '@/shared/harness-binaries.js';
import { parseFrontMatter } from '@/shared/frontmatter.js';
import { requirePlatformCapability } from '@/platform/capabilities.js';
import { isPathInside, isUnsafeWindowsPath } from '@/platform/windows-paths.js';
import { verifyVendorBinaryDigest } from '@/services/isolation/vendor-binary-integrity.js';
import type {
  AnyRecord,
  ApiSuccessShape,
  AppErrorOptions,
  LLMProvider,
  NormalizedMessage,
  ProviderChangeActiveModelInput,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
  ProviderSessionActiveModelChange,
  ProviderSkillScanBudget,
  ProviderSkillSource,
  WorkspacePathValidationResult,
} from '@/shared/types.js';

//----------------- NORMALIZED MESSAGE HELPER INPUT TYPES ------------
/**
 * Input payload accepted by `createNormalizedMessage`.
 *
 * Callers provide provider-specific fields plus the required `kind/provider`
 * pair; this helper fills missing envelope fields (`id`, `sessionId`,
 * `timestamp`) in a consistent way.
 */
type NormalizedMessageInput =
  {
    kind: NormalizedMessage['kind'];
    provider: NormalizedMessage['provider'];
    id?: string | null;
    sessionId?: string | null;
    timestamp?: string | null;
  } & Record<string, unknown>;

// ---------------------------
//----------------- HTTP HANDLER UTILITIES ------------
/**
 * Wraps arbitrary data in the standard API success envelope.
 *
 * Use this helper in route handlers to keep successful JSON responses consistent
 * across endpoints.
 */
export function createApiSuccessResponse<TData>(
  data: TData,
): ApiSuccessShape<TData> {
  return {
    success: true,
    data,
  };
}

/**
 * Converts an async Express handler into a standard `RequestHandler` and routes
 * rejected promises to Express error middleware.
 *
 * Use this to avoid repeating `try/catch(next)` in every async route.
 */
export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    void Promise.resolve(handler(req, res, next)).catch(next);
  };
}

// ---------------------------
//----------------- SHARED ERROR UTILITIES ------------
/**
 * Shared application error with HTTP status and machine-readable code metadata.
 *
 * Throw this from service/route layers when the caller should receive a
 * controlled error response rather than a generic 500.
 */
export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.code = options.code ?? 'INTERNAL_ERROR';
    this.statusCode = options.statusCode ?? 500;
    this.details = options.details;
  }
}

// ---------------------------
//----------------- WORKSPACE PATH VALIDATION UTILITIES ------------
/**
 * Root directory that all workspace/project paths must stay under.
 *
 * This is resolved from `WORKSPACES_ROOT` when configured; otherwise it falls
 * back to the current user's home directory.
 */
export const WORKSPACES_ROOT = process.env.WORKSPACES_ROOT || os.homedir();

/**
 * System-critical paths that must never be used as workspace roots.
 *
 * The validation helper blocks these values directly and also blocks paths
 * nested under them (with explicit allow-list exceptions where necessary).
 */
export const FORBIDDEN_WORKSPACE_PATHS = [
  // Unix
  '/',
  '/etc',
  '/bin',
  '/sbin',
  '/usr',
  '/dev',
  '/proc',
  '/sys',
  '/var',
  '/boot',
  '/root',
  '/lib',
  '/lib64',
  '/opt',
  '/tmp',
  '/run',
  // Windows
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
  'C:\\System Volume Information',
  'C:\\$Recycle.Bin',
];

function stripWindowsLongPathPrefix(inputPath: string): string {
  if (inputPath.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${inputPath.slice('\\\\?\\UNC\\'.length)}`;
  }

  if (inputPath.startsWith('\\\\?\\')) {
    return inputPath.slice('\\\\?\\'.length);
  }

  return inputPath;
}

function shouldUseWindowsPathNormalization(inputPath: string): boolean {
  if (process.platform === 'win32') {
    return true;
  }

  return inputPath.startsWith('\\\\') || /^[a-zA-Z]:([\\/]|$)/.test(inputPath);
}

/**
 * Canonicalizes project/workspace paths for stable DB keys and comparisons.
 *
 * Normalization rules:
 * - trim whitespace
 * - strip Windows long-path prefixes (`\\?\` and `\\?\UNC\`)
 * - normalize path separators and dot segments
 * - trim trailing separators except for filesystem roots
 */
export function normalizeProjectPath(inputPath: string): string {
  if (typeof inputPath !== 'string') {
    return '';
  }

  const trimmed = inputPath.trim();
  if (!trimmed) {
    return '';
  }

  const withoutLongPrefix = stripWindowsLongPathPrefix(trimmed);
  const useWindowsPathRules = shouldUseWindowsPathNormalization(withoutLongPrefix);
  const normalized = useWindowsPathRules
    ? path.win32.normalize(withoutLongPrefix)
    : path.posix.normalize(withoutLongPrefix);

  if (!normalized) {
    return '';
  }

  const parser = useWindowsPathRules ? path.win32 : path.posix;
  const root = parser.parse(normalized).root;
  if (normalized === root) {
    return normalized;
  }

  return normalized.replace(/[\\/]+$/, '');
}

/** Outcome of {@link realpathThroughMissingSegments}. */
export type RealpathThroughMissingResult =
  | { ok: true; resolvedPath: string }
  | { ok: false; code: 'SYMLINK_TARGET_MISSING' | 'NO_EXISTING_ANCESTOR' | 'RESOLUTION_FAILED'; error: string };

/**
 * Resolves an absolute path whose trailing segments may not exist yet (B-1358).
 *
 * Walks up to the nearest existing ancestor, canonicalizes it with `realpath`
 * (following every symlink on the way), then re-appends the missing segments.
 * Fail-closed rules:
 * - a probe that fails `realpath` with ENOENT but still `lstat`s is a dangling
 *   symlink: a later `mkdir -p` would follow it, so it is rejected
 *   (`SYMLINK_TARGET_MISSING`), matching `server/utils/path-guard.js`;
 * - no existing ancestor up to the filesystem root is rejected;
 * - any other error (EACCES, ELOOP, ENOTDIR, ...) is rejected.
 *
 * @param absolutePath Absolute, lexically normalized path.
 * @returns The fully resolved path, or a classified rejection.
 */
export async function realpathThroughMissingSegments(
  absolutePath: string,
): Promise<RealpathThroughMissingResult> {
  const missingSegments: string[] = [];
  let probe = absolutePath;
  for (;;) {
    try {
      const realProbe = await realpath(probe);
      return { ok: true, resolvedPath: path.join(realProbe, ...missingSegments.reverse()) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        return { ok: false, code: 'RESOLUTION_FAILED', error: `Cannot resolve workspace path (${code ?? 'unknown'})` };
      }
    }
    if (await pathEntryExists(probe)) {
      return { ok: false, code: 'SYMLINK_TARGET_MISSING', error: 'Workspace path contains a symlink whose target is missing' };
    }
    const parent = path.dirname(probe);
    if (parent === probe) {
      return { ok: false, code: 'NO_EXISTING_ANCESTOR', error: 'Workspace path has no existing ancestor' };
    }
    missingSegments.push(path.basename(probe));
    probe = parent;
  }
}

/** True when `lstat` sees an entry (without following a final symlink). */
async function pathEntryExists(entryPath: string): Promise<boolean> {
  try {
    await lstat(entryPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the rejection message when `normalizedPath` is, or lies under, a
 * system-critical directory; `null` when the path is allowed.
 */
function findForbiddenWorkspacePathError(normalizedPath: string): string | null {
  if (isUnsafeWindowsPath(normalizedPath)) {
    return 'Network paths, device paths and names ending in a dot or space are not supported';
  }
  if (FORBIDDEN_WORKSPACE_PATHS.includes(normalizedPath) || normalizedPath === '/') {
    return 'Cannot use system-critical directories as workspace locations';
  }

  for (const forbiddenPath of FORBIDDEN_WORKSPACE_PATHS) {
    const normalizedForbiddenPath = normalizeProjectPath(forbiddenPath);
    // `/` is only refused as an exact match above. On Windows a POSIX entry would name `C:\dev` and the like.
    const applies = forbiddenPath !== '/' && !(process.platform === 'win32' && forbiddenPath.startsWith('/'));
    if (!applies || !isPathInside(normalizedForbiddenPath, normalizedPath)) {
      continue;
    }
    // Allow specific user-writable folders under /var.
    const isAllowedVarChild = normalizedForbiddenPath === '/var'
      && (normalizedPath.startsWith('/var/tmp') || normalizedPath.startsWith('/var/folders'));
    if (!isAllowedVarChild) {
      return `Cannot create workspace in system directory: ${forbiddenPath}`;
    }
  }
  return null;
}

/** True when `candidate` is the workspace root or below it. A root of `/` admits only itself. */
export function isInsideWorkspaceRoot(root: string, candidate: string): boolean {
  if (process.platform === 'win32') return isPathInside(root, candidate);
  return candidate === root || candidate.startsWith(`${root}/`);
}

/**
 * Validates that a user-supplied workspace path is safe to use.
 *
 * Call this before any filesystem mutation that creates or registers projects.
 * The function resolves symlinks, enforces `WORKSPACES_ROOT` containment, and
 * blocks known system directories. The root is read per call (env first, then
 * the import-time default), matching the membership admission check.
 */
const GIT_DIR_WORKSPACE_ERROR = 'Workspace path must not be inside a .git directory';

export async function validateWorkspacePath(requestedPath: string): Promise<WorkspacePathValidationResult> {
  try {
    const normalizedRequestedPath = normalizeProjectPath(requestedPath);
    if (!normalizedRequestedPath) {
      return {
        valid: false,
        error: 'Workspace path is required',
      };
    }

    const absolutePath = path.resolve(normalizedRequestedPath);
    const normalizedPath = normalizeProjectPath(absolutePath);

    const literalForbiddenError = findForbiddenWorkspacePathError(normalizedPath);
    if (literalForbiddenError) {
      return { valid: false, error: literalForbiddenError };
    }
    // B-1691 (qa F8): never a workspace or project inside a `.git` directory,
    // where `config` and `hooks/*` would become plain project files.
    if (pathHasGitDirSegment(absolutePath)) {
      return { valid: false, error: GIT_DIR_WORKSPACE_ERROR };
    }

    const resolution = await realpathThroughMissingSegments(absolutePath);
    if (!resolution.ok) {
      return { valid: false, error: resolution.error };
    }
    const resolvedPath = normalizeProjectPath(resolution.resolvedPath);
    if (pathHasGitDirSegment(resolvedPath)) {
      return { valid: false, error: GIT_DIR_WORKSPACE_ERROR };
    }
    if (resolvedPath !== normalizedPath) {
      const forbiddenError = findForbiddenWorkspacePathError(resolvedPath);
      if (forbiddenError) {
        return { valid: false, error: forbiddenError };
      }
    }

    const workspaceRoot = process.env.WORKSPACES_ROOT || WORKSPACES_ROOT;
    const resolvedWorkspaceRoot = normalizeProjectPath(await realpath(workspaceRoot));
    if (!isInsideWorkspaceRoot(resolvedWorkspaceRoot, resolvedPath)) {
      return {
        valid: false,
        error: `Workspace path must be within the allowed workspace root: ${workspaceRoot}`,
      };
    }

    try {
      await access(absolutePath);
      const pathStats = await lstat(absolutePath);
      if (pathStats.isSymbolicLink()) {
        const symlinkTarget = await readlink(absolutePath);
        const resolvedSymlinkPath = path.resolve(path.dirname(absolutePath), symlinkTarget);
        const realSymlinkPath = await realpath(resolvedSymlinkPath);
        if (!isInsideWorkspaceRoot(resolvedWorkspaceRoot, realSymlinkPath)) {
          return {
            valid: false,
            error: 'Symlink target is outside the allowed workspace root',
          };
        }
      }
    } catch (error) {
      const fileError = error as NodeJS.ErrnoException;
      if (fileError.code !== 'ENOENT') {
        throw fileError;
      }
    }

    return {
      valid: true,
      resolvedPath,
    };
  } catch (error) {
    return {
      valid: false,
      error: `Path validation failed: ${(error as Error).message}`,
    };
  }
}

// ---------------------------
//----------------- NORMALIZED PROVIDER MESSAGE UTILITIES ------------
/**
 * Generates a stable unique id for normalized provider messages.
 */
export function generateMessageId(prefix = 'msg'): string {
  return `${prefix}_${randomUUID()}`;
}

/**
 * Creates a normalized provider message and fills the shared envelope fields.
 *
 * Provider adapters and live SDK handlers pass through provider-specific fields,
 * while this helper guarantees every emitted event has an id, session id,
 * timestamp, and provider marker.
 */
export function createNormalizedMessage(fields: NormalizedMessageInput): NormalizedMessage {
  return {
    ...fields,
    id: fields.id || generateMessageId(fields.kind),
    sessionId: fields.sessionId || '',
    timestamp: fields.timestamp || new Date().toISOString(),
    provider: fields.provider,
  };
}

/**
 * Coordinator attribution for live assistant output (B-MU-UX-FIX-ASSISTANT-AUTHOR).
 *
 * Stamps `coordinatorId` (the users.id of the participant who spawned the run,
 * sourced from the JWT-authenticated socket) onto an assistant-authored
 * normalized message before it is forwarded. Mutates and returns `msg`.
 *
 * The rule mirrors the user-attribution one (which stamps `userId` on
 * kind:'text' role:'user' echoes): every message that is NOT a user-role one is
 * assistant-turn output (text/thinking/tool_use/tool_result), so it carries the
 * coordinator instead. No-op when the socket has no integer userId
 * (anonymous/single-user runs) or when the message is user-authored — those
 * keep `userId` only and never receive a coordinatorId.
 */
export function stampCoordinatorId(
  msg: NormalizedMessage,
  userId: unknown,
): NormalizedMessage {
  if (!Number.isInteger(userId)) {
    return msg;
  }
  if (msg.role === 'user') {
    return msg;
  }
  msg.coordinatorId = userId as number;
  return msg;
}

/**
 * Human-sender attribution for live user echoes (B-MU-UX-FIX-MSG-AUTHOR).
 *
 * Stamps `userId` (the users.id of the human on the JWT-authenticated socket)
 * onto a kind:'text' role:'user' normalized message — but ONLY when the
 * message is of human origin. The Claude adapter stamps `originKind` on
 * user-role text whose SDK origin is non-human (coordinator → subagent
 * prompts from the Task tool, peer/channel/task-notification injections);
 * those are machine-routed and must never be attributed to the human, or the
 * UI renders an agent directive as a message the user typed. Origin absent
 * (legacy messages, plain keyboard input) = human, stamped as before.
 *
 * Mutates and returns `msg`. No-op when the socket has no integer userId
 * (anonymous/single-user runs).
 */
export function stampHumanUserId(
  msg: NormalizedMessage,
  userId: unknown,
): NormalizedMessage {
  if (!Number.isInteger(userId)) {
    return msg;
  }
  if (msg.kind !== 'text' || msg.role !== 'user') {
    return msg;
  }
  // B-1077: user-role text carrying parentToolUseId is a sub-agent prompt or
  // prose streamed inside a Task/Agent tool, never something the human typed.
  if (msg.originKind || msg.parentToolUseId) {
    return msg;
  }
  msg.userId = userId as number;
  return msg;
}

// ---------------------------
//----------------- MCP CONFIG PARSING UTILITIES ------------
/**
 * Safely narrows an unknown value to a plain object record.
 *
 * This deliberately rejects arrays, `null`, and primitive values so callers can
 * treat the returned value as a JSON-style object map without repeating the same
 * defensive shape checks at every config read site.
 */
export const readObjectRecord = (value: any): AnyRecord | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  return value as AnyRecord;
};

/**
 * Reads an optional string from unknown input and normalizes empty or whitespace-only
 * values to `undefined`.
 *
 * This is useful when parsing config files where a field may be missing, present
 * with the wrong type, or present as an empty string that should be treated as
 * "not configured".
 */
export const readOptionalString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

/**
 * Reads an optional string array from unknown input.
 *
 * Non-array values are ignored, and any array entries that are not strings are
 * filtered out. This lets provider config readers consume loosely shaped JSON/TOML
 * data without failing on incidental invalid members.
 */
export const readStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value.filter((entry): entry is string => typeof entry === 'string');
};

/**
 * Reads an optional string-to-string map from unknown input.
 *
 * The function first ensures the source value is a plain object, then keeps only
 * keys whose values are strings. If no valid entries remain, it returns `undefined`
 * so callers can distinguish "no usable map" from an empty object that was
 * intentionally authored downstream.
 */
export const readStringRecord = (value: unknown): Record<string, string> | undefined => {
  const record = readObjectRecord(value);
  if (!record) {
    return undefined;
  }

  const normalized: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === 'string') {
      normalized[key] = entry;
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

// ---------------------------
//----------------- PROVIDER MODEL LOOKUP UTILITIES ------------
/**
 * Builds the standard "default current model" result used when a provider
 * cannot resolve a session-backed active model.
 *
 * Provider model adapters should call this after loading their supported model
 * catalog so the fallback stays aligned with the provider's current `DEFAULT`
 * selection instead of drifting to a hard-coded duplicate.
 */
export function buildDefaultProviderCurrentActiveModel(
  models: ProviderModelsDefinition,
): ProviderCurrentActiveModel {
  return {
    model: models.DEFAULT,
  };
}

// ---------------------------
//----------------- PROVIDER SESSION MODEL CHANGE UTILITIES ------------
type ProviderSessionActiveModelChangeCacheEntry = ProviderSessionActiveModelChange & {
  updatedAt: string;
};

type ProviderSessionActiveModelChangeCacheFile = {
  version: number;
  entries: Record<string, ProviderSessionActiveModelChangeCacheEntry>;
};

const PROVIDER_SESSION_ACTIVE_MODEL_CHANGE_CACHE_VERSION = 1;

/**
 * Resolves the backend-owned cache file used for session-scoped resume model
 * overrides.
 *
 * The file lives under `~/.cloudcli` because these overrides are an application
 * concern rather than a provider-native config file. Providers, routes, and
 * runtime command launchers should all use this helper instead of re-creating
 * the path so the storage location stays consistent.
 */
export function getProviderSessionActiveModelChangesPath(): string {
  return path.join(os.homedir(), '.cloudcli', 'provider-session-active-model-changes.json');
}

const buildProviderSessionActiveModelChangeKey = (
  provider: LLMProvider,
  sessionId: string,
): string => `${provider}:${sessionId}`;

const isProviderSessionActiveModelChangeCacheEntry = (
  value: unknown,
): value is ProviderSessionActiveModelChangeCacheEntry => {
  const record = readObjectRecord(value);
  return Boolean(
    record
    && typeof record.provider === 'string'
    && typeof record.sessionId === 'string'
    && typeof record.supported === 'boolean'
    && typeof record.changed === 'boolean'
    && (typeof record.model === 'string' || record.model === null)
    && typeof record.updatedAt === 'string',
  );
};

/** Keeps every readable entry; `damaged` tells a writer that something would be lost by rewriting. */
const parseProviderSessionActiveModelChangeCacheFile = (
  raw: string,
): { cacheFile: ProviderSessionActiveModelChangeCacheFile; damaged: boolean } => {
  let parsed: AnyRecord | null = null;
  try {
    parsed = readObjectRecord(JSON.parse(raw));
  } catch {
    // Not JSON: reported as damaged below.
  }
  const stored = parsed?.version === PROVIDER_SESSION_ACTIVE_MODEL_CHANGE_CACHE_VERSION
    ? readObjectRecord(parsed.entries)
    : null;
  const storedEntries = Object.entries(stored ?? {});
  const entries = storedEntries.filter((entry): entry is [string, ProviderSessionActiveModelChangeCacheEntry] =>
    isProviderSessionActiveModelChangeCacheEntry(entry[1]),
  );
  return {
    cacheFile: {
      version: PROVIDER_SESSION_ACTIVE_MODEL_CHANGE_CACHE_VERSION,
      entries: Object.fromEntries(entries),
    },
    damaged: !stored || entries.length !== storedEntries.length,
  };
};

const providerSessionModelStoreTurns = new Map<string, Promise<void>>();

/**
 * Waits for this process's exclusive turn to change one session-model store file and
 * returns its release function. Every writer of the file takes a turn, including the
 * engine restamp writer, so a read-change-replace never overlaps another one.
 * Callers must always release, and must not take a second turn while holding one.
 */
export async function acquireProviderSessionModelStoreTurn(filePath: string): Promise<() => void> {
  const key = path.resolve(filePath);
  const previous = providerSessionModelStoreTurns.get(key);
  let finish!: () => void;
  const current = new Promise<void>((resolve) => { finish = resolve; });
  providerSessionModelStoreTurns.set(key, current);
  await previous;
  return () => {
    if (providerSessionModelStoreTurns.get(key) === current) providerSessionModelStoreTurns.delete(key);
    finish();
  };
}

/**
 * Applies one change to the store under an exclusive turn and replaces the file in one
 * step (mode 0600, which the engine restamp writer requires). `change` returns false
 * when there is nothing to write.
 *
 * Only a missing file counts as empty; any other read error fails the save. A damaged
 * file is copied aside just before it is replaced: refusing the save instead would stop
 * every chat from changing its model until someone repaired the file by hand.
 */
const updateProviderSessionActiveModelChanges = async (
  filePath: string,
  change: (entries: ProviderSessionActiveModelChangeCacheFile['entries']) => boolean,
): Promise<boolean> => {
  const release = await acquireProviderSessionModelStoreTurn(filePath);
  try {
    const raw = await readFile(filePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const { cacheFile, damaged } = raw === null
      ? { cacheFile: { version: PROVIDER_SESSION_ACTIVE_MODEL_CHANGE_CACHE_VERSION, entries: {} }, damaged: false }
      : parseProviderSessionActiveModelChangeCacheFile(raw);
    if (!change(cacheFile.entries)) return false;

    // A symlinked store keeps its link: the file it points to is the one replaced.
    const target = raw === null ? filePath : await realpath(filePath);
    await writeJsonConfigAtomic(target, cacheFile, {
      beforePromotion: damaged
        ? () => copyFile(target, `${target}.damaged-${randomUUID()}`, fs.constants.COPYFILE_EXCL)
        : undefined,
    });
    return true;
  } finally {
    release();
  }
};

const buildUnsupportedProviderSessionActiveModelChange = (
  provider: LLMProvider,
  sessionId: string,
): ProviderSessionActiveModelChange => ({
  provider,
  sessionId,
  supported: false,
  changed: false,
  model: null,
});

/**
 * Reads the persisted session model-change state for one provider session.
 *
 * Runtime resume paths use this to decide whether they should inject a
 * provider-specific model argument/thread option for the next resumed turn.
 * Missing cache entries are normalized to `{ changed: false }` so callers can
 * treat absence as "use the ordinary model selection flow".
 */
export async function readProviderSessionActiveModelChange(
  provider: LLMProvider,
  sessionId: string,
  options: {
    filePath?: string;
    supported?: boolean;
  } = {},
): Promise<ProviderSessionActiveModelChange> {
  const normalizedSessionId = sessionId.trim();
  if (!normalizedSessionId) {
    return buildUnsupportedProviderSessionActiveModelChange(provider, normalizedSessionId);
  }

  const supported = options.supported ?? true;
  if (!supported) {
    return buildUnsupportedProviderSessionActiveModelChange(provider, normalizedSessionId);
  }

  const filePath = options.filePath ?? getProviderSessionActiveModelChangesPath();
  const raw = await readFile(filePath, 'utf8').catch(() => null);
  const cacheEntry = raw === null
    ? undefined
    : parseProviderSessionActiveModelChangeCacheFile(raw).cacheFile.entries[
      buildProviderSessionActiveModelChangeKey(provider, normalizedSessionId)
    ];

  if (!cacheEntry || !cacheEntry.changed || !cacheEntry.model?.trim()) {
    return {
      provider,
      sessionId: normalizedSessionId,
      supported: true,
      changed: false,
      model: null,
    };
  }

  return {
    provider,
    sessionId: normalizedSessionId,
    supported: true,
    changed: true,
    model: cacheEntry.model.trim(),
  };
}

/**
 * Persists a session model-change request for one provider.
 *
 * Provider adapters call this when the frontend explicitly selects a different
 * model for an existing session. The stored `changed: true` flag is the single
 * source of truth used later by resume paths to decide whether they should add
 * a provider-native model override on the next invocation.
 */
export async function writeProviderSessionActiveModelChange(
  provider: LLMProvider,
  input: ProviderChangeActiveModelInput,
  options: {
    filePath?: string;
    supported?: boolean;
  } = {},
): Promise<ProviderSessionActiveModelChange> {
  const normalizedSessionId = input.sessionId.trim();
  const normalizedModel = input.model.trim();
  const supported = options.supported ?? true;

  if (!supported) {
    return buildUnsupportedProviderSessionActiveModelChange(provider, normalizedSessionId);
  }

  if (!normalizedSessionId || !normalizedModel) {
    return {
      provider,
      sessionId: normalizedSessionId,
      supported: true,
      changed: false,
      model: null,
    };
  }

  const filePath = options.filePath ?? getProviderSessionActiveModelChangesPath();
  await updateProviderSessionActiveModelChanges(filePath, (entries) => {
    entries[buildProviderSessionActiveModelChangeKey(provider, normalizedSessionId)] = {
      provider,
      sessionId: normalizedSessionId,
      supported: true,
      changed: true,
      model: normalizedModel,
      updatedAt: new Date().toISOString(),
    };
    return true;
  });

  return {
    provider,
    sessionId: normalizedSessionId,
    supported: true,
    changed: true,
    model: normalizedModel,
  };
}

/**
 * Removes any persisted session model-change override for one provider session —
 * the inverse of {@link writeProviderSessionActiveModelChange}.
 *
 * The DELETE active-model route (B-252) calls this to UNPIN a session so its next
 * resumed turn stops replaying a stored re-pick and returns to the ordinary
 * model-resolution flow (afterwards {@link readProviderSessionActiveModelChange}
 * reports `changed: false` for this key).
 *
 * Idempotent and write-frugal. When the store file is absent, or holds no entry
 * for this (provider, sessionId) key, it reports `{ cleared: false }` and performs
 * NO write — so unpinning a never-pinned session neither creates the file nor
 * rewrites it, and a sibling session's entry (and the file's mtime) is left
 * untouched. When the entry IS present it is deleted and the file rewritten
 * through the SAME writer as {@link writeProviderSessionActiveModelChange} (same
 * path, same shape, same best-effort mkdir), and `{ cleared: true }` is returned.
 */
export async function removeProviderSessionActiveModelChange(
  provider: LLMProvider,
  sessionId: string,
  options: {
    filePath?: string;
  } = {},
): Promise<{ cleared: boolean }> {
  const normalizedSessionId = sessionId.trim();
  if (!normalizedSessionId) {
    return { cleared: false };
  }

  const filePath = options.filePath ?? getProviderSessionActiveModelChangesPath();
  const key = buildProviderSessionActiveModelChangeKey(provider, normalizedSessionId);
  const cleared = await updateProviderSessionActiveModelChanges(filePath, (entries) => {
    // Nothing pinned for this session: report the idempotent no-op WITHOUT
    // touching disk (a missing file stays missing; an existing file is not
    // rewritten, so its other entries and mtime are preserved).
    if (!Object.prototype.hasOwnProperty.call(entries, key)) return false;
    delete entries[key];
    return true;
  });

  return { cleared };
}

// ---------------------------
//----------------- WEBSOCKET PAYLOAD PARSING UTILITIES ------------
/**
 * Parses one websocket message payload into a plain JSON object record.
 *
 * Use this in realtime handlers that receive raw websocket payloads as `string`,
 * `Buffer`, `ArrayBuffer`, or chunk arrays. The helper converts supported
 * payload formats to UTF-8 text, parses JSON, and returns only object payloads.
 * Primitive/array/invalid payloads return `null` so callers can handle bad input
 * without throwing from deeply nested message handlers.
 */
export const parseIncomingJsonObject = (payload: unknown): AnyRecord | null => {
  let text: string | null = null;

  if (typeof payload === 'string') {
    text = payload;
  } else if (Buffer.isBuffer(payload)) {
    text = payload.toString('utf8');
  } else if (payload instanceof ArrayBuffer) {
    text = Buffer.from(payload).toString('utf8');
  } else if (Array.isArray(payload)) {
    const buffers = payload
      .map((entry) => {
        if (Buffer.isBuffer(entry)) {
          return entry;
        }

        if (entry instanceof ArrayBuffer) {
          return Buffer.from(entry);
        }

        if (ArrayBuffer.isView(entry)) {
          return Buffer.from(entry.buffer, entry.byteOffset, entry.byteLength);
        }

        return null;
      })
      .filter((entry): entry is Buffer => entry !== null);

    if (buffers.length > 0) {
      text = Buffer.concat(buffers).toString('utf8');
    }
  }

  if (typeof text !== 'string' || text.trim().length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(text) as unknown;
    return readObjectRecord(parsed);
  } catch {
    return null;
  }
};

/**
 * Reads a JSON config file and guarantees a plain object result.
 *
 * Missing files are treated as an empty config object so provider-specific MCP
 * readers can operate against first-run environments without special-case file
 * existence checks. If the file exists but contains invalid JSON, the parse error
 * is preserved and rethrown.
 */
export const readJsonConfig = async (filePath: string): Promise<Record<string, unknown>> => {
  try {
    const content = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(content) as Record<string, unknown>;
    return readObjectRecord(parsed) ?? {};
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {};
    }

    throw error;
  }
};

/**
 * Writes a JSON config file with stable, human-readable formatting.
 *
 * The parent directory is created automatically so callers can persist config into
 * provider-specific folders without pre-creating the directory tree. Output always
 * ends with a trailing newline to keep the file diff-friendly.
 */
export const writeJsonConfig = async (filePath: string, data: Record<string, unknown>): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
};

/**
 * Creates or tightens a provider-owned config directory without ever chmodding
 * through a symbolic link.
 *
 * `mkdir({ mode })` only applies to a newly-created directory; legacy installs
 * can therefore remain 0755 indefinitely.  Opening the final directory with
 * O_NOFOLLOW and applying chmod through that file descriptor closes the lstat →
 * chmod path-swap race as well as the direct symlink case.
 */
export const ensurePrivateConfigDirectory = async (
  dirPath: string,
  mode = 0o700,
): Promise<void> => {
  await mkdir(dirPath, { recursive: true, mode });

  let handle;
  try {
    handle = await open(
      dirPath,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    );
  } catch (error) {
    throw new AppError(`Refusing MCP config directory that is not a real directory: ${dirPath}`, {
      code: 'MCP_CONFIG_UNSAFE_DIRECTORY',
      statusCode: 500,
      details: { causeCode: (error as NodeJS.ErrnoException).code },
    });
  }

  try {
    await handle.chmod(mode);
    const persistedMode = (await handle.stat()).mode & 0o777;
    if (persistedMode !== mode) {
      throw new AppError(
        `Refusing config directory mode ${persistedMode.toString(8)}; expected ${mode.toString(8)}.`,
        { code: 'MCP_CONFIG_INSECURE_DIRECTORY_MODE', statusCode: 500 },
      );
    }
  } finally {
    await handle.close();
  }
};

/**
 * Writes a JSON config ATOMICALLY (tmp + rename) with an explicit mode.
 *
 * WHY THIS EXISTS ALONGSIDE writeJsonConfig (B-384 review). The MCP writers target
 * files a provider CLI is writing at the same time — `~/.nassaj-users/<id>/.claude/
 * .claude.json` is a live 45KB file the running CLI rewrites from its own in-memory
 * state. A plain `writeFile` is not atomic: a crash mid-write leaves TRUNCATED JSON,
 * which for `.claude.json` means the member loses their whole config (oauthAccount
 * included). `tmp + rename` inside the SAME directory is atomic on the local fs, so a
 * reader ever sees either the old file or the new one — never a torn one.
 *
 * The explicit mode matters just as much: `.claude.json` is classified as a credential
 * file, and a plain `writeFile` on a NEW path creates it 0644 (world-readable) under
 * the shared `nassaj` uid. The tmp file is created with the mode up front, and rename
 * preserves it, so the secret is never world-readable even for a moment.
 *
 * This does NOT solve last-writer-wins against the CLI itself — that race is a known,
 * documented limit (see the confirm-read in the MCP writers), not something a single
 * file write can close.
 */
export const writeJsonConfigAtomic = async (
  filePath: string,
  data: Record<string, unknown>,
  options: {
    mode?: number;
    directoryMode?: number;
    directoryPrepared?: boolean;
    beforePromotion?: () => Promise<void>;
    recordPromotion?: (stat: Stats, content: string) => void;
    verifyMode?: boolean;
  } = {},
): Promise<void> => {
  const mode = options.mode ?? 0o600;
  if (!options.directoryPrepared) {
    if (options.directoryMode === undefined) {
      await mkdir(path.dirname(filePath), { recursive: true });
    } else {
      await ensurePrivateConfigDirectory(path.dirname(filePath), options.directoryMode);
    }
  }
  // The tmp file MUST live in the target's own directory: rename across filesystems
  // fails with EXDEV, and a per-user tree can sit on a different mount than /tmp.
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  let staged: Awaited<ReturnType<typeof open>> | null = null;
  try {
    staged = await open(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      mode,
    );
    await staged.chmod(mode);
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    await staged.writeFile(serialized, 'utf8');
    await staged.sync();
    await options.beforePromotion?.();
    await rename(tmpPath, filePath);
    options.recordPromotion?.(await staged.stat(), serialized);
    await staged.close();
    staged = null;
    if (options.verifyMode) {
      const persistedMode = (await stat(filePath)).mode & 0o777;
      if (persistedMode !== mode) {
        throw new AppError(
          `Refusing config file mode ${persistedMode.toString(8)}; expected ${mode.toString(8)}.`,
          { code: 'MCP_CONFIG_INSECURE_MODE', statusCode: 500 },
        );
      }
    }
  } catch (error) {
    await staged?.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
};

// ---------------------------
//----------------- PROVIDER SKILL FILE UTILITIES ------------
async function hasGitMarker(dirPath: string): Promise<boolean> {
  try {
    const gitMarkerStats = await stat(path.join(dirPath, '.git'));
    return gitMarkerStats.isDirectory() || gitMarkerStats.isFile();
  } catch {
    return false;
  }
}

/**
 * Finds the highest git worktree root visible from a starting directory.
 *
 * Provider skill systems such as Codex and OpenCode walk upward through parent
 * folders when resolving repository/project skills. Use this helper when a
 * provider needs the topmost `.git` marker instead of only the nearest one, so
 * monorepos and nested package folders discover shared root-level skills once.
 */
export async function findTopmostGitRoot(startPath: string): Promise<string | null> {
  let currentPath = path.resolve(startPath);
  let topmostGitRoot: string | null = null;

  while (true) {
    if (await hasGitMarker(currentPath)) {
      topmostGitRoot = currentPath;
    }

    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      break;
    }

    currentPath = parentPath;
  }

  return topmostGitRoot;
}

/**
 * Adds one provider skill source after normalizing and de-duplicating its root.
 *
 * Provider skill lookup rules often point at overlapping folders (for example a
 * workspace folder can also be the git root). Use this helper while building a
 * provider's `ProviderSkillSource[]` so the shared skills scanner reads each
 * physical root once and still preserves provider-specific scope/command data.
 */
export function addUniqueProviderSkillSource(
  sources: ProviderSkillSource[],
  seenRootDirs: Set<string>,
  source: ProviderSkillSource,
): void {
  const normalizedRootDir = path.resolve(source.rootDir);
  if (seenRootDirs.has(normalizedRootDir)) {
    return;
  }

  seenRootDirs.add(normalizedRootDir);
  sources.push({ ...source, rootDir: normalizedRootDir });
}

// ---------------------------
//----------------- PROVIDER SKILL MARKDOWN UTILITIES ------------
const PROVIDER_SKILL_READ_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_PROVIDER_SKILL_READ_BYTES = 8 * 1024 * 1024;

export type BoundedFileReadOptions = {
  rootDir: string;
  budget: ProviderSkillScanBudget;
  signal?: AbortSignal;
  deadline?: number;
};

const boundedReadFailure = (code: string, message: string): Error => {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
};

const sameFileIdentity = (
  left: { dev: number | bigint; ino: number | bigint },
  right: { dev: number | bigint; ino: number | bigint },
): boolean => left.dev === right.dev && left.ino === right.ino;

const assertBoundedReadControls = (options: BoundedFileReadOptions): void => {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : boundedReadFailure('ABORT_ERR', 'bounded file read aborted');
  }
  if (options.deadline !== undefined && Date.now() >= options.deadline) {
    throw boundedReadFailure('BOUNDED_READ_DEADLINE', 'bounded file read deadline exceeded');
  }
  if (!Number.isSafeInteger(options.budget.maxBytes) || options.budget.maxBytes < 0
    || !Number.isSafeInteger(options.budget.bytesRead) || options.budget.bytesRead < 0
    || options.budget.bytesRead > options.budget.maxBytes) {
    throw boundedReadFailure('BOUNDED_READ_BUDGET', 'bounded file read budget is invalid');
  }
};

const assertCanonicalContainment = (root: string, candidate: string): void => {
  if (candidate === root || !candidate.startsWith(`${root}${path.sep}`)) {
    throw boundedReadFailure('BOUNDED_READ_CONTAINMENT', 'bounded file read escaped its root');
  }
};

export async function validateBoundedReadRoot(
  rootDir: string,
  options: Pick<BoundedFileReadOptions, 'budget' | 'signal' | 'deadline'>,
): Promise<string> {
  const controls = { ...options, rootDir };
  assertBoundedReadControls(controls);
  const before = await lstat(rootDir);
  if (before.isSymbolicLink() || !before.isDirectory()) {
    throw boundedReadFailure('BOUNDED_READ_ROOT', 'bounded file read root must be a real directory');
  }
  const canonicalRoot = await realpath(rootDir);
  const after = await lstat(rootDir);
  if (after.isSymbolicLink() || !after.isDirectory() || !sameFileIdentity(before, after)) {
    throw boundedReadFailure('BOUNDED_READ_IDENTITY', 'bounded file read root changed');
  }
  return canonicalRoot;
}

/** Reads one regular file through an O_NOFOLLOW descriptor and a shared byte cap. */
export async function readBoundedFile(
  filePath: string,
  options: BoundedFileReadOptions,
): Promise<Buffer> {
  requirePlatformCapability('pinned-file-read');
  assertBoundedReadControls(options);
  const canonicalRoot = await validateBoundedReadRoot(options.rootDir, options);
  const before = await lstat(filePath);
  if (before.isSymbolicLink() || !before.isFile()) {
    throw boundedReadFailure('BOUNDED_READ_FILE', 'bounded file target is not a regular file');
  }
  const canonicalPath = await realpath(filePath);
  assertCanonicalContainment(canonicalRoot, canonicalPath);
  const remaining = options.budget.maxBytes - options.budget.bytesRead;
  if (before.size > remaining) {
    throw boundedReadFailure('BOUNDED_READ_BUDGET', 'bounded file exceeds its byte budget');
  }

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = await handle.stat();
    // B-1611: the kernel's name for the descriptor, compared verbatim — never
    // re-resolved by name, which a planted "<name> (deleted)" link would answer (B-1609).
    const descriptorName = await readlink(`/proc/self/fd/${handle.fd}`);
    if (!opened.isFile() || !sameFileIdentity(before, opened) || descriptorName !== canonicalPath) {
      throw boundedReadFailure('BOUNDED_READ_IDENTITY', 'bounded file identity changed');
    }

    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < before.size) {
      assertBoundedReadControls(options);
      const size = Math.min(PROVIDER_SKILL_READ_CHUNK_BYTES, before.size - offset);
      const chunk = Buffer.allocUnsafe(size);
      const result = await handle.read(chunk, 0, size, offset);
      if (result.bytesRead === 0) break;
      chunks.push(chunk.subarray(0, result.bytesRead));
      offset += result.bytesRead;
      options.budget.bytesRead += result.bytesRead;
    }
    const after = await handle.stat();
    if (!sameFileIdentity(before, after) || after.size !== before.size || offset !== before.size) {
      throw boundedReadFailure('BOUNDED_READ_IDENTITY', 'bounded file changed while reading');
    }
    return Buffer.concat(chunks, offset);
  } finally {
    await handle?.close();
  }
}

export async function readBoundedUtf8File(
  filePath: string,
  options: BoundedFileReadOptions,
): Promise<string> {
  return (await readBoundedFile(filePath, options)).toString('utf8');
}

/**
 * Finds direct child skill markdown files under a provider skill root.
 *
 * Skill systems usually store one skill per child directory, so direct mode
 * scans only `<root>/<skill-name>/SKILL.md`. Recursive mode is reserved for
 * provider sources that can nest skills arbitrarily, and it returns every
 * descendant `SKILL.md`. Missing or unreadable roots return an empty list
 * because users may not have every provider installed or configured.
 */
export async function findProviderSkillMarkdownFiles(
  rootDir: string,
  options: {
    recursive?: boolean;
    budget?: ProviderSkillScanBudget;
    signal?: AbortSignal;
    deadline?: number;
    onIncomplete?: (reason: 'unreadable' | 'bytes') => void;
  } = {},
): Promise<string[]> {
  const skillFiles: string[] = [];
  const budget = options.budget ?? { maxBytes: Number.MAX_SAFE_INTEGER, bytesRead: 0 };
  try {
    await validateBoundedReadRoot(rootDir, { budget, signal: options.signal, deadline: options.deadline });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Optional provider roots are absent on ordinary installations: absence is
    // an empty source, not a failed command-board action.
    if (code === 'ENOENT') return [];
    options.onIncomplete?.(code === 'BOUNDED_READ_BUDGET' ? 'bytes' : 'unreadable');
    return [];
  }

  const collectRecursive = async (dirPath: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    try {
      const skillPath = path.join(dirPath, 'SKILL.md');
      const skillStats = await stat(skillPath);
      if (skillStats.isFile()) {
        skillFiles.push(skillPath);
      }
    } catch {
      // Directories without SKILL.md are expected while walking plugin trees.
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        await collectRecursive(path.join(dirPath, entry.name));
      }
    }
  };

  if (options.recursive) {
    await collectRecursive(rootDir);
    return skillFiles.sort((left, right) => left.localeCompare(right));
  }

  try {
    const entries = await readdir(rootDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const skillPath = path.join(rootDir, entry.name, 'SKILL.md');
      try {
        const skillStats = await stat(skillPath);
        if (skillStats.isFile()) {
          skillFiles.push(skillPath);
        }
      } catch {
        // A partial skill directory should not block discovery of sibling skills.
      }
    }

    return skillFiles.sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

/**
 * Reads the `name` and `description` fields from a provider skill markdown file.
 *
 * The metadata is expected in markdown front matter. If a skill omits `name`, the
 * parent directory name is used as a stable fallback so providers can still
 * expose the skill. Missing descriptions are normalized to an empty string.
 */
export async function readProviderSkillMarkdownDefinition(
  skillPath: string,
  options: {
    rootDir?: string;
    budget?: ProviderSkillScanBudget;
    signal?: AbortSignal;
    deadline?: number;
    maxBytes?: number;
  } = {},
): Promise<{ name: string; description: string; disableModelInvocation?: boolean }> {
  const content = await readBoundedUtf8File(skillPath, {
    rootDir: options.rootDir ?? path.dirname(skillPath),
    budget: options.budget ?? { maxBytes: options.maxBytes ?? Number.MAX_SAFE_INTEGER, bytesRead: 0 },
    signal: options.signal,
    deadline: options.deadline,
  });
  return readProviderSkillMarkdownDefinitionFromContent(
    content,
    path.basename(path.dirname(skillPath)),
  );
}

/**
 * Reads the `name` and `description` fields from raw skill markdown content.
 *
 * This keeps filesystem discovery and newly uploaded skill creation aligned on
 * the same front matter parsing rules. `fallbackName` is used when the markdown
 * omits a `name` field so callers still get a stable, non-empty skill id.
 */
export function readProviderSkillMarkdownDefinitionFromContent(
  content: string,
  fallbackName: string,
): { name: string; description: string; disableModelInvocation?: boolean } {
  const parsed = parseFrontMatter(content);
  const data = readObjectRecord(parsed.data) ?? {};

  return {
    name: readOptionalString(data.name) ?? fallbackName,
    description: readOptionalString(data.description) ?? '',
    ...(typeof data['disable-model-invocation'] === 'boolean'
      ? { disableModelInvocation: data['disable-model-invocation'] } : {}),
  };
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER TITLE HELPERS ------------
/**
 * Produces a compact session title suitable for UI rendering and DB storage.
 *
 * Use this when converting provider-native names into a consistent title value.
 * The helper collapses repeated whitespace, trims the result, and bounds the
 * length to 120 (Unicode) characters so every provider writes stable metadata.
 * When truncation is needed it breaks on a word boundary (the last space before
 * the 117th character) and appends an ellipsis "…" so the cut is never mid-word
 * and is visibly marked. Length is measured in code points (`Array.from`) so
 * emoji and composed Arabic glyphs are counted as single characters.
 * If the normalized input is empty, it returns the supplied fallback title.
 */
export function normalizeSessionName(rawValue: string | undefined, fallback: string): string {
  const normalized = (rawValue ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return fallback;
  }

  const codePoints = Array.from(normalized);
  if (codePoints.length <= 120) {
    return normalized;
  }

  // Reserve room for the ellipsis: keep at most 117 code points, then prefer
  // cutting at the last whitespace inside that window so we never split a word.
  const window = codePoints.slice(0, 117);
  const lastSpace = window.lastIndexOf(' ');
  const kept = lastSpace > 0 ? window.slice(0, lastSpace) : window;

  return `${kept.join('').trimEnd()}…`;
}

// ---------------------------
//----------------- PROVIDER SESSION VALUE NORMALIZATION UTILITIES ------------
/**
 * Converts provider-native timestamps into ISO strings.
 *
 * Provider CLIs commonly persist epoch timestamps as milliseconds, seconds, or
 * already-formatted date strings. Use this helper when normalizing session
 * metadata or transcript events so every provider writes the same ISO timestamp
 * shape to API responses and database rows.
 */
export function normalizeProviderTimestamp(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const millis = value < 1_000_000_000_000 ? value * 1000 : value;
    return new Date(millis).toISOString();
  }

  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return normalizeProviderTimestamp(parsed);
    }

    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }

  return new Date().toISOString();
}

/**
 * Parses a JSON string or narrows an existing object into a plain record.
 *
 * Use this when provider databases store structured JSON inside text columns.
 * Invalid JSON, arrays, and primitive values return `null` so callers can skip
 * malformed optional metadata without hiding the rest of a session transcript.
 */
export function readJsonRecord(value: unknown): AnyRecord | null {
  if (typeof value !== 'string') {
    return readObjectRecord(value);
  }

  try {
    return readObjectRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

// ---------------------------
//----------------- OPENCODE SESSION STORAGE UTILITIES ------------
/**
 * Resolves the OpenCode SQLite session database path.
 *
 * OpenCode stores session, message, part, and project metadata in one shared
 * `opencode.db` file under its XDG data directory. Provider readers and
 * synchronizers should use this path for read-only access and should never store
 * it as a deletable transcript path for an individual app session row.
 */
export function getOpenCodeDatabasePath(): string {
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
}

/**
 * Resolves the OpenCode CLI binary to spawn through the harness registry
 * (T-1873: `OPENCODE_PATH` server override, else `~/.opencode/bin/opencode`;
 * no PATH fallback). Throws HarnessBinaryUnresolvedError when not installed.
 *
 * SL-7 / M-4 (OCC-15, ADR-062): the FINAL resolved path is passed through
 * `verifyVendorBinaryDigest` so the sha256 pin cannot be routed around by an
 * env var. The guard is a strict no-op unless `NASSAJ_VENDOR_BINARY_PIN` is
 * armed (default off); when armed a deviation is warned and audited
 * (`vendor_binary_unpinned`) and the path is still returned (ADR-269 G5).
 */
export function resolveOpenCodeBinaryPath(): string {
  return verifyVendorBinaryDigest('opencode', resolveHarnessBinary('opencode'));
}

// ---------------------------
//----------------- SAFE DIRECTORY NAME UTILITIES ------------
/**
 * Validates that a user or provider supplied identifier can safely be treated
 * as one leaf directory name under an existing root folder.
 *
 * Use this before composing paths like `<root>/<session-id>/file.db>` to block
 * path traversal and accidental nested paths. The returned string is trimmed but
 * otherwise unchanged so callers can still match the provider's on-disk naming.
 */
export function sanitizeLeafDirectoryName(inputName: string, label = 'directory name'): string {
  const normalized = inputName.trim();
  if (!normalized) {
    throw new Error(`${label} is required.`);
  }

  if (
    normalized.includes('..')
    || normalized.includes(path.posix.sep)
    || normalized.includes(path.win32.sep)
    || normalized !== path.basename(normalized)
  ) {
    throw new Error(`Invalid ${label} "${inputName}".`);
  }

  return normalized;
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER FILESYSTEM HELPERS ------------
/**
 * Recursively discovers files that match one extension, with optional incremental filtering.
 *
 * Provider synchronizers call this to find transcript artifacts under provider
 * home directories. Pass `lastScanAt` to include only files created after the
 * previous scan, or pass `null` to perform a full rescan. Missing directories
 * are treated as empty because not every provider exists on every machine.
 */
export async function findFilesRecursivelyCreatedAfter(
  rootDir: string,
  extension: string,
  lastScanAt: Date | null,
  fileList: string[] = []
): Promise<string[]> {
  try {
    const entries = await readdir(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(rootDir, entry.name);

      if (entry.isDirectory()) {
        await findFilesRecursivelyCreatedAfter(fullPath, extension, lastScanAt, fileList);
        continue;
      }

      if (!entry.isFile() || !entry.name.endsWith(extension)) {
        continue;
      }

      if (!lastScanAt) {
        fileList.push(fullPath);
        continue;
      }

      const fileStat = await stat(fullPath);
      if (fileStat.birthtime > lastScanAt) {
        fileList.push(fullPath);
      }
    }
  } catch {
    // Missing provider folders are expected in first-run or partial setups.
  }

  return fileList;
}

/**
 * Reads at most the last `maxBytes` of a UTF-8 text file as complete lines.
 *
 * Session synchronizers scan transcripts from the end to find the latest title or
 * agent message; reading the whole file for that turned a 96 MB Codex rollout into
 * hundreds of megabytes of transient strings per change event and exhausted the
 * heap twice on 2026-09-06 (B-954). When the file is longer than the window, the
 * first (possibly partial) line of the window is dropped. Returns '' when the file
 * cannot be read.
 */
export async function readUtf8Tail(filePath: string, maxBytes = 1024 * 1024): Promise<string> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    if (length <= 0) return '';
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    if (size <= maxBytes) return text;
    const firstBreak = text.indexOf('\n');
    return firstBreak === -1 ? '' : text.slice(firstBreak + 1);
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Reads file creation/update timestamps and maps them to DB-friendly ISO strings.
 *
 * Session indexers use this to persist `created_at` and `updated_at` metadata
 * when upserting sessions. If the file cannot be read, an empty object is
 * returned so indexing can continue for other files.
 */
export async function readFileTimestamps(
  filePath: string
): Promise<{ createdAt?: string; updatedAt?: string }> {
  try {
    const fileStat = await stat(filePath);
    return {
      createdAt: fileStat.birthtime.toISOString(),
      updatedAt: fileStat.mtime.toISOString(),
    };
  } catch {
    return {};
  }
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER JSONL PARSING HELPERS ------------
/**
 * Builds a first-seen key/value lookup map from a JSONL file.
 *
 * Use this for provider index files where session id -> display name metadata
 * is stored line-by-line. The first value for each key wins, preserving the
 * earliest known label while avoiding repeated map overwrites.
 */
export async function buildLookupMap(
  filePath: string,
  keyField: string,
  valueField: string
): Promise<Map<string, string>> {
  const lookup = new Map<string, string>();

  try {
    const fileStream = fs.createReadStream(filePath);
    const lineReader = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

    for await (const line of lineReader) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const key = parsed[keyField];
      const value = parsed[valueField];

      if (typeof key === 'string' && typeof value === 'string' && !lookup.has(key)) {
        lookup.set(key, value);
      }
    }
  } catch {
    // Missing or unreadable lookup files should not block session sync.
  }

  return lookup;
}

/**
 * Reads a JSONL file and returns the first extracted payload that matches caller criteria.
 *
 * The caller supplies an `extractor` that validates provider-specific row
 * shapes. This helper centralizes line-by-line parsing and lets indexers stop
 * scanning as soon as one valid row is found.
 */
export async function extractFirstValidJsonlData<T>(
  filePath: string,
  extractor: (parsedJson: unknown) => T | null | undefined
): Promise<T | null> {
  try {
    const fileStream = fs.createReadStream(filePath);
    const lineReader = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

    for await (const line of lineReader) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const parsed = JSON.parse(trimmed);
      const extracted = extractor(parsed);
      if (extracted) {
        lineReader.close();
        fileStream.close();
        return extracted;
      }
    }
  } catch {
    // Ignore malformed or missing artifacts so full scans keep progressing.
  }

  return null;
}

// ---------------------------
//----------------- CLI INSTALLATION DETECTION UTILITIES ------------
/**
 * Shared CLI installation detector (B-56 follow-up).
 *
 * THE BUG THIS FIXES: `spawn.sync` (cross-spawn) does NOT throw when the binary
 * is missing — it returns an object with `error.code === 'ENOENT'` and
 * `status === null`. The previous per-provider pattern was:
 *
 *   try { spawn.sync('codex', ['--version'], {...}); return true; }
 *   catch { return false; }
 *
 * The try/catch caught nothing, so EVERY provider reported installed=true even
 * when the binary was absent. The frontend trusts `installed` and shows
 * uninstalled providers as disabled rows instead of hiding them.
 *
 * CORRECT DETECTION: a `--version` probe is "installed" only when the spawn
 * itself succeeded (`error == null`) AND the process exited cleanly
 * (`status === 0`).
 *
 * TIMEOUT NUANCE: a missing binary fails INSTANTLY with ENOENT. A `--version`
 * call that runs long enough to hit the timeout almost certainly means the
 * binary EXISTS but was slow to respond. Because the frontend treats
 * `installed === false` as a hard hide, we deliberately DO NOT report a slow
 * (ETIMEDOUT) probe as uninstalled — that would hide a real, runnable provider
 * on a transient hiccup. Only a genuine spawn failure (ENOENT and friends)
 * yields `false`.
 *
 * PATH NOTE (B-1138): a bare command is first resolved through
 * resolveCliExecutablePath — the SAME resolver every provider spawn site uses —
 * because a pm2/systemd PATH omits `~/.local/bin` where native installers put
 * the binary. Probing the bare name reported "not installed" next to a live
 * login ("Connected") on fleet nodes.
 */
const DEFAULT_VERSION_PROBE_TIMEOUT_MS = 5000;

export type CliInstalledCheckDependencies = {
  /** Injectable spawn.sync for tests. Defaults to cross-spawn's sync. */
  spawnSync?: typeof spawn.sync;
};

export type CliInstalledCheckOptions = {
  /** Probe arguments. Defaults to ['--version']. */
  args?: string[];
  /** Per-probe timeout in ms. Defaults to 5000. */
  timeoutMs?: number;
};

/**
 * Detects whether a spawn.sync result represents a timeout kill rather than a
 * normal exit or a missing binary. Node sets error.code === 'ETIMEDOUT' and
 * terminates the child with SIGTERM when `timeout` elapses.
 */
function isTimeoutResult(result: ReturnType<typeof spawn.sync>): boolean {
  const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return errCode === 'ETIMEDOUT' || result.signal === 'SIGTERM';
}

/**
 * Returns true when `command` is present and runnable on this host.
 *
 * @param command  The CLI command or absolute path to probe.
 * @param options  Probe args / timeout overrides.
 * @param deps     Injectable dependencies (test seam for spawnSync).
 */
export function isCliInstalled(
  command: string,
  options: CliInstalledCheckOptions = {},
  deps: CliInstalledCheckDependencies = {},
): boolean {
  const spawnSync = deps.spawnSync ?? spawn.sync;
  const args = options.args ?? ['--version'];
  const timeout = options.timeoutMs ?? DEFAULT_VERSION_PROBE_TIMEOUT_MS;

  let result: ReturnType<typeof spawn.sync>;
  try {
    result = spawnSync(resolveCliExecutablePath(command), args, { stdio: 'ignore', timeout });
  } catch {
    // spawn.sync normally signals failure via the returned object rather than
    // throwing, but guard anyway: an unexpected throw means we could not run it.
    return false;
  }

  // A slow probe that hit the timeout (SIGTERM/ETIMEDOUT) means the binary
  // exists but was slow — treat as installed to avoid hiding a real provider.
  if (isTimeoutResult(result)) {
    return true;
  }

  // Any other spawn error (ENOENT = not found, EACCES, etc.) = not runnable.
  if (result.error) {
    return false;
  }

  // No error: installed only when the version command exited cleanly.
  return result.status === 0;
}

/**
 * Whether a harness CLI is installed and runnable: resolved by the harness
 * registry (the SAME path every launch site spawns, T-1873) and then probed like
 * isCliInstalled. An unresolved harness is not installed.
 */
export function isHarnessCliInstalled(
  idOrAlias: string,
  options: CliInstalledCheckOptions = {},
  deps: CliInstalledCheckDependencies = {},
): boolean {
  const binary = tryResolveHarnessBinary(idOrAlias);
  return binary !== null && isCliInstalled(binary, options, deps);
}

export type CodexUserProof = { version: 'codex_user_v1'; userMessageId: string; turnId: string; payloadSha256: string };
const completionProofs = new WeakMap<object, CodexUserProof>();

/** Invocation-private completion evidence survives neither JSON serialization nor generic object spreading. */
export function attachCodexCompletionProof<T extends object>(event: T, proof: CodexUserProof | null): T {
  if (proof) completionProofs.set(event, proof);
  return event;
}

/** Only the server-owned persistence writer consumes the non-serializable completion sidecar. */
export function readCodexCompletionProof(event: object): CodexUserProof | undefined {
  return completionProofs.get(event);
}
