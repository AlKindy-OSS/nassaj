/* eslint-disable boundaries/dependencies -- PTY composition uses dependency-light leaf seams directly. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import pty, { type IPty } from 'node-pty';
import { WebSocket, type RawData } from 'ws';

// eslint-disable-next-line boundaries/no-unknown -- Shared HTTP/PTY middleware, outside the module inventory (ADR-273 S10).
import { credentialWriteBudget } from '@/middleware/keyed-limiter.js';
import { assertRealtimePrincipalCurrent } from '@/modules/account-wallet/index.js';
import {
  isChatContinuableByUser,
  isProjectPathWritableByUser,
  projectWriteRefusal,
  readRequestUserId,
} from '@/modules/websocket/services/chat-websocket.service.js';
import { registerLaunchFolder } from '@/modules/projects/services/project-path-write.service.js';
import { sessionsDb, shellOneShotRunsDb, userDb } from '@/modules/database/index.js';
import {
  findOwningProject,
  isProjectMembershipEnforced,
  resolveWorkspaceProjectAdmission,
} from '@/modules/database/repositories/project-access.js';
import { codexRedactionArgs } from '@/services/permission-parity/codex-redaction-flags.js';
import { syncAgyPluginForLaunch } from '@/services/isolation/agy-member-plugin.js';
import { resolveProviderEnv } from '@/services/isolation/resolve-provider-env.js';
import { assertLinkModeRunAllowed } from '@/services/isolation/link-mode-run-gate.js';
import { localEngineSpawnRefusal } from '@/services/isolation/local-engine-pin.js';
import { installManagedClaudeTerminalEnv } from '@/services/isolation/managed-claude-terminal-env.js';
import {
  HarnessBinaryUnresolvedError,
  quotedHarnessBinary,
  type HarnessBinaryId,
} from '@/shared/harness-binaries.js';
import {
  bindManagedClaudeTerminal,
  registerManagedClaudeTerminal,
  revokeManagedClaudeTerminal,
} from '@/services/isolation/managed-claude-launch-broker.js';
import { holdClaudeHome } from '@/services/isolation/claude-homes-in-use.js';
import { usesWindowsTerminal, windowsTerminalLaunch } from '@/services/isolation/windows-terminal.js';
import { resolveCagedLaunch } from '@/services/isolation/provider-cage-wiring.js';
import { buildShellErrorFrame, sanitizeTerminalText } from '@/modules/websocket/services/shell-error-frame.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';
import { parseIncomingJsonObject } from '@/shared/utils.js';
import { beginHarnessLaunch } from '@/modules/providers/harness-update/spawn-admission.js';
import { resolveDefaultHarness } from '@/modules/harness-availability/index.js';
import {
  acquireCodexLaunchIdentity,
  assertCodexIdentityUnchanged,
  codexLaunchOptions,
  codexShellCommand,
  CODEX_MACHINE_CLI_MISSING_MESSAGE,
  isCodexMachineCliMissing,
} from '@/shared/codex-executable.js';
import { assertCodexRuntimeCompatible, isCodexRuntimeIncompatible } from '@/shared/codex-runtime-compat.js';

import { usesCodexDeviceAuth } from '../../../../shared/harness-capabilities.contract.js';
import {
  PROVIDER_REMOVED_CODE,
  PROVIDER_REMOVED_MESSAGE,
  isRetiredProvider,
} from '../../../../shared/retiredProviders.js';
import { reportWriterLeaseRefusal, withLocalUpdateWriterLease } from '../../../services/update-writer-lease.js';
import {
  createOneShotLimiter,
  evaluateFreeFormShellAdmission,
  evaluateOneShotAttach,
  FREE_SHELL_ALLOWED_ROLES as ONESHOT_ALLOWED_ROLES,
  isValidRunId,
  oneShotBrakeFor,
  oneShotLifetimeMs,
// eslint-disable-next-line boundaries/no-unknown -- T-2037: the raw-exec gate is a leaf service shared with the command board.
} from '../../../services/free-form-shell-gate.js';
// eslint-disable-next-line boundaries/no-unknown -- T-2037: the raw-exec audit sink is shared with the command board.
import { actorFromRequest, auditRawExec, auditRawExecStrict } from '../../../services/raw-exec-audit.js';
// eslint-disable-next-line boundaries/no-unknown -- T-2037: one-shot captures reuse the ADR-210 masking leaf.
import { createOneShotCaptureStore, maskClippedCaptureText } from '../../../services/oneshot-capture-store.js';

/** Providers with a per-user credential knob in resolveProviderEnv. */
type IsolationProvider =
  | 'claude'
  | 'codex'
  | 'agy'
  | 'opencode';

/** What brings the member's own home up to date before a terminal of that harness starts (ADR-278); never throws. */
const TERMINAL_HOME_SYNC: Partial<Record<IsolationProvider, (userId: unknown) => unknown>> = {
  agy: (userId) => syncAgyPluginForLaunch(userId),
};

type ShellIncomingMessage = {
  type?: string;
  data?: string;
  cols?: number;
  rows?: number;
  projectPath?: string;
  sessionId?: string;
  hasSession?: boolean;
  provider?: string;
  initialCommand?: string;
  credentialId?: unknown;
  isPlainShell?: boolean;
  forceRestart?: boolean;
  /** T-2037: client-generated UUID of a composer shell one-shot. */
  runId?: string;
  /** T-2037: client-declared origin of a one-shot (audit label only). */
  origin?: string;
  /** T-2037: reattach to / report a run, never spawn (reconnect, remount, restore). */
  attachOnly?: boolean;
};

export function isProviderLoginCommand(
  initialCommand: string,
  provider: string,
  hasSession: boolean,
  isPlainShell: boolean
): boolean {
  const isAgyProvider = provider === 'agy' || provider === 'antigravity';
  // T-2037 (qa critical-1): EXACT match against the fixed login commands. The
  // old substring test made any free-form command containing `auth login` a
  // "login", and a login kills and respawns its PTY on every init — i.e. a
  // reconnect would silently re-run an arbitrary command. `codex login
  // --device-auth` is a device-code flow whose code expires, so a stale
  // reattached PTY would show a dead code: it forces a fresh PTY.
  return FRESH_PTY_LOGIN_COMMANDS.has(initialCommand.trim())
    || (isAgyProvider && !hasSession && !isPlainShell);
}

// ---------------------------------------------------------------------------
// SEC-SHELL-ROLE — arbitrary command execution over /shell
// ---------------------------------------------------------------------------
//
// `buildShellCommand` returns `initialCommand` VERBATIM on several branches
// (isPlainShell, and the agy/opencode/claude branches when the payload
// carries one), and the caller runs it as `bash -c <command>` on the HOST as the
// `nassaj` user. This file contained ZERO references to `role`, so a member with
// the plain `user` role could open ws://…/shell and execute anything.
//
// That contradicts the project's own stated policy: the standalone terminal is
// gated to owner/admin on BOTH transports — `requireRole('owner','admin')` on
// /api/terminals (index.js) and a 4403 close in terminal-websocket.service.ts,
// whose comment says the host shell "must never be reachable by a regular user".
//
// The gate is deliberately NARROW. It keys on the ONLY dangerous input — a
// caller-supplied `initialCommand` — and NOT on the provider PTY sessions, which
// stay open to every role exactly as before. Legitimate clients never send a
// free-form command: the project Shell tab sends `initialCommand: null`
// (MainContent → StandaloneShell with no `command`), and the only components
// that DO send one are the provider-login modals, whose commands are fixed
// strings enumerated below. Those remain available to every role so a regular
// member can still authenticate their own isolated provider credentials.
const FREE_SHELL_ALLOWED_ROLES: readonly string[] = ['owner', 'admin'];

/**
 * The exact commands the UI legitimately issues as `initialCommand`
 * (ProviderLoginModal.getProviderCommand + AgySetupModal). EXACT matches only —
 * a prefix/substring test would let `codex login --device-auth; curl … | sh`
 * through, which is the very bypass class this gate exists to stop.
 */
const PROVIDER_LOGIN_COMMAND_ALLOWLIST: ReadonlySet<string> = new Set([
  'agy',
  'claude setup-token',
  'codex login',
  'codex login --device-auth',
  'opencode auth login',
  // B-1260: FULL OAuth is now the default Claude link (access + refresh + full
  // scopes), replacing the inference-only `claude setup-token`. `claude auth
  // login` prints an authorize URL and a "Paste code here if prompted >" prompt
  // (verified in the bundled CLI 2.1.273), so it completes headless with no
  // localhost callback. `claude setup-token` stays allowlisted as the API-panel
  // fallback (B-1075). Must match ProviderLoginModal.getProviderCommand exactly.
  'claude auth login',
]);

/**
 * B-1260 — SERVER-SIDE COMMAND↔PROVIDER BINDING. The client declares BOTH a
 * `provider` and an `initialCommand`; nothing before this map stopped a payload
 * from pairing `provider: 'claude'` with `initialCommand: 'codex login
 * --device-auth'`. Both strings are individually allowlisted, so the free-shell
 * role gate passes them, and buildShellCommand's claude branch would then run
 * the codex login INSIDE the claude-isolated env (CLAUDE_CONFIG_DIR) — a login
 * whose token lands in the wrong provider's tree. This map pins each provider to
 * the exact login command(s) it may issue, so a mismatched pair is refused
 * before any spawn. A provider may legitimately have more than one (claude keeps
 * `setup-token` as the API-panel fallback; codex the bare and --device-auth
 * forms). Providers absent here issue no fixed login command.
 */
const PROVIDER_CANONICAL_LOGIN_COMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['claude', new Set(['claude auth login', 'claude setup-token'])],
  ['codex', new Set(['codex login', 'codex login --device-auth'])],
  ['opencode', new Set(['opencode auth login'])],
  ['agy', new Set(['agy'])],
  ['antigravity', new Set(['agy'])],
]);

/** Every fixed provider-login command, across all providers. */
const ALL_PROVIDER_LOGIN_COMMANDS: ReadonlySet<string> = new Set(
  [...PROVIDER_CANONICAL_LOGIN_COMMANDS.values()].flatMap((set) => [...set]),
);

/**
 * ADR-282: an account link (one of the exact login commands above, never a session and never a
 * free-form command). It concerns the member's own account, so it needs no project.
 */
function isAccountLink(initialCommand: string, hasSession: boolean): boolean {
  return !hasSession && ALL_PROVIDER_LOGIN_COMMANDS.has(initialCommand.trim());
}

/**
 * The empty private folder an account link runs in when the caller has no writable project folder.
 * Private (0700), so nobody can plant a `node_modules/.bin` there for the login to pick up.
 */
function accountLinkFolder(): string {
  const folder = path.join(os.homedir(), '.nassaj-account-link');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  return fs.realpathSync(folder);
}

type ShellFolder = { folder: string; neutral: boolean } | { refusedFolder: string };

/**
 * ADR-282: the folder a `/shell` PTY opens in, or the folder that refused it. The named folder must
 * pass the launch gate, and a resumed session is also judged by its OWN recorded project. An account
 * link that fails either, or names no folder, runs in the neutral folder instead.
 */
function admitShellFolder(input: {
  named: string;
  sessionId: string | null;
  initialCommand: string;
  userId: string | number | null | undefined;
}): ShellFolder {
  const { named, sessionId, initialCommand } = input;
  const userId = input.userId ?? null;
  const folder = named || process.cwd();
  const folderOpen = isProjectPathWritableByUser(folder, userId);
  if (isAccountLink(initialCommand, sessionId !== null) && !(named && folderOpen)) {
    return { folder: accountLinkFolder(), neutral: true };
  }
  if (!folderOpen) return { refusedFolder: folder };
  if (sessionId && !isChatContinuableByUser(sessionId, userId)) {
    return { refusedFolder: sessionsDb.getSessionById(sessionId)?.project_path ?? '' };
  }
  return { folder, neutral: false };
}

/**
 * Login commands that always get a fresh PTY (isProviderLoginCommand). Bare
 * `agy` is excluded: as a plain-shell command it never forced a restart under
 * the old substring test, and the agy provider PTY is covered by its own clause.
 */
const FRESH_PTY_LOGIN_COMMANDS: ReadonlySet<string> = new Set(
  [...ALL_PROVIDER_LOGIN_COMMANDS].filter((command) => command !== 'agy'),
);

/**
 * B-1260 — true when a caller-declared (provider, initialCommand) pair is a
 * provider-login command bound to the WRONG provider. An empty command, or a
 * command that is not a provider-login command at all (a resume template, the
 * echo fallback, a free-form admin command already gated elsewhere), is NOT a
 * mismatch here — this guard speaks only to login-command↔provider binding.
 *
 * Exported for the SEC-SHELL-ROLE / B-1260 regression suite.
 */
export function isProviderLoginCommandMismatch(
  provider: string,
  initialCommand: string,
): boolean {
  const command = initialCommand.trim();
  if (command.length === 0 || !ALL_PROVIDER_LOGIN_COMMANDS.has(command)) {
    return false;
  }
  const allowedForProvider = PROVIDER_CANONICAL_LOGIN_COMMANDS.get(provider);
  return !allowedForProvider || !allowedForProvider.has(command);
}

/**
 * The UI's fallback for a provider with no configured login command:
 * `echo "No login command configured for <provider>"`. Matched by an anchored
 * pattern with a restricted provider charset so no shell metacharacter fits.
 */
const PROVIDER_NO_LOGIN_ECHO_PATTERN =
  /^echo "No login command configured for [A-Za-z0-9_-]{1,32}"$/;

/**
 * True when `initialCommand` is a fixed, UI-issued provider command that any
 * role may run. An empty/absent command is also "safe": the PTY then follows a
 * provider template (`claude`, `codex resume …`, …) that contains no
 * caller-controlled text.
 *
 * Exported for the SEC-SHELL-ROLE regression suite.
 */
export function isAllowlistedShellCommand(initialCommand: string): boolean {
  const command = initialCommand.trim();
  if (command.length === 0) {
    return true;
  }
  if (PROVIDER_LOGIN_COMMAND_ALLOWLIST.has(command)) {
    return true;
  }
  return PROVIDER_NO_LOGIN_ECHO_PATTERN.test(command);
}

/**
 * The authorization decision for a shell init payload. Pure, so the regression
 * suite asserts the exact policy without a live socket.
 *
 * @returns true when this role may run this `initialCommand`.
 * Exported for the SEC-SHELL-ROLE regression suite.
 */
export function isShellCommandPermittedForRole(
  initialCommand: string,
  role: string | null | undefined
): boolean {
  if (isAllowlistedShellCommand(initialCommand)) {
    return true;
  }
  return typeof role === 'string' && FREE_SHELL_ALLOWED_ROLES.includes(role);
}

type PtySessionEntry = {
  pty: IPty;
  ws: WebSocket | null;
  buffer: string[];
  timeoutId: NodeJS.Timeout | null;
  projectPath: string;
  /** Owning registered project resolved at open (realpath-aware), ADR-172 qa م2. */
  projectId?: string | null;
  sessionId: string | null;
  writerLease: ShellWriterLease;
  releaseHarnessLaunch?: () => void;
  managedClaudeSelector?: string;
  codexLogin?: boolean;
  /** T-2037: present only on a composer shell one-shot PTY. */
  oneShot?: OneShotState;
};

/** A one-shot whose slot is reserved and runId consumed, not yet spawned. */
type PendingOneShot = { userKey: string; runId: string; releaseSlot: () => void };

/**
 * Settles a one-shot that never reached pty.spawn: frees its slot, records the
 * consumed runId as ended without an exit code (so a reconnect spawns nothing)
 * and closes the socket with the final refusal code if no refusal did yet.
 */
function abortPendingOneShot(ws: WebSocket, pending: PendingOneShot, code = 'oneshot_start_failed'): void {
  pending.releaseSlot();
  pendingRunIds.delete(pendingRunKey(pending.userKey, pending.runId));
  endRunInLedger(pending.userKey, pending.runId, 'refused', null);
  if (ws.readyState === WebSocket.OPEN) refuseOneShot(ws, code, pending.runId);
}

/** Book-keeping of one live composer shell one-shot (T-2037). */
type OneShotState = {
  runId: string;
  userKey: string;
  digest: string;
  actor: ReturnType<typeof actorFromRequest>;
  startedAt: number;
  releaseSlot: () => void;
  lifetimeTimer: NodeJS.Timeout | null;
  lifetimeExceeded: boolean;
  finalized: boolean;
};

// T-2037 one-shot state, all in memory: per-user caps, the consumed-runId
// ledger (no second spawn for a runId) and the output captures.
const oneShotLimiter = createOneShotLimiter();
/** `${user}:${runId}` of runs reserved by THIS process and not yet spawned. */
const pendingRunIds = new Set<string>();
const pendingRunKey = (userKey: string, runId: string): string => `${userKey}:${runId}`;

/**
 * Records how a run ended in the durable ledger. Best-effort: a write failure
 * leaves the row 'started', which a later init reads as interrupted — never as
 * permission to spawn again.
 */
function endRunInLedger(userKey: string, runId: string, state: 'finished' | 'refused', exitCode: number | null): void {
  try {
    shellOneShotRunsDb.end(Number(userKey), runId, state, exitCode, Date.now());
  } catch (error) {
    console.error('[ERROR] One-shot ledger end not recorded:', (error as Error).message);
  }
}

/**
 * qa high-3: the owner's role NOW, from the database — never the role the
 * socket opened with. A missing, disabled or unreadable user has no role.
 */
function currentRoleOf(userKey: string): string | null {
  try {
    return userDb.getUserById(Number(userKey))?.role ?? null;
  } catch {
    return null;
  }
}

/**
 * The frame answering an init for a runId that will not spawn: how the run
 * ended, or that it was interrupted (started before a restart, never seen
 * ending), refused, or is unknown to this server.
 */
function oneShotFinishedFrame(runId: string, row: { state: string; exit_code: number | null } | undefined) {
  if (!row) return { type: 'oneshot_finished', runId, exitCode: null, unknown: true };
  if (row.state === 'started') return { type: 'oneshot_finished', runId, exitCode: null, interrupted: true };
  if (row.state === 'refused') return { type: 'oneshot_finished', runId, exitCode: null, refused: true };
  return { type: 'oneshot_finished', runId, exitCode: row.exit_code };
}
const oneShotCaptures = createOneShotCaptureStore();
/** How often live one-shots re-check the raw-exec brakes (flag off, tier revoked). */
const ONESHOT_BRAKE_SWEEP_MS = 5_000;
let oneShotBrakeSweeper: NodeJS.Timeout | null = null;

/** Final close code of every one-shot refusal (the client never auto-reconnects on it). */
const ONESHOT_REFUSAL_CLOSE_CODE = 4403;

/** Sends a one-shot refusal frame and closes the socket with the final code. */
function refuseOneShot(ws: WebSocket, code: string, runId: string | null = null): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: 'error',
      code,
      ...(runId ? { runId } : {}),
      message: 'This shell command was not run.',
    }));
  }
  ws.close(ONESHOT_REFUSAL_CLOSE_CODE, 'Forbidden');
}

/** A pre-spawn one-shot refusal raised inside the spawn block. */
class OneShotRefusal extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/**
 * Ends a one-shot's book-keeping exactly once: frees its live slot, stops the
 * lifetime timer, seals the capture and the consumed-runId record with the exit
 * code, and writes the best-effort completion audit row.
 */
function finalizeOneShot(entry: PtySessionEntry, exitCode: number | null, reason: string): void {
  const state = entry.oneShot;
  if (!state || state.finalized) return;
  state.finalized = true;
  if (state.lifetimeTimer) clearTimeout(state.lifetimeTimer);
  state.releaseSlot();
  oneShotCaptures.finish(state.userKey, state.runId, exitCode);
  endRunInLedger(state.userKey, state.runId, 'finished', exitCode);
  try {
    auditRawExec(state.actor, 'shell_exec_end', {
      runId: state.runId,
      digest: state.digest,
      exitCode,
      durationMs: Date.now() - state.startedAt,
      truncated: oneShotCaptures.get(state.userKey, state.runId)?.truncated ?? false,
      reason: state.lifetimeExceeded ? 'lifetime_cap' : reason,
    });
  } catch { /* completion audit is best-effort; the start row is the strict one */ }
  stopOneShotSweeperIfIdle();
}

/** True while any one-shot PTY is live. */
function hasLiveOneShot(): boolean {
  for (const entry of ptySessionsMap.values()) {
    if (entry.oneShot && !entry.oneShot.finalized) return true;
  }
  return false;
}

function stopOneShotSweeperIfIdle(): void {
  if (oneShotBrakeSweeper && !hasLiveOneShot()) {
    clearInterval(oneShotBrakeSweeper);
    oneShotBrakeSweeper = null;
  }
}

/**
 * Ends every live one-shot whose owner may no longer run raw commands (the
 * owner turned raw exec off, revoked the role's raw tier, or an environment
 * blocker appeared). Returns the number ended. Exported for the test suite.
 */
export function sweepOneShotBrakes(): number {
  let ended = 0;
  for (const [key, entry] of [...ptySessionsMap]) {
    const state = entry.oneShot;
    if (!state || state.finalized) continue;
    const brake = oneShotBrakeFor(currentRoleOf(state.userKey));
    if (!brake) continue;
    if (entry.ws && entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.send(JSON.stringify({ type: 'error', code: brake, runId: state.runId }));
    }
    endShellSession(key, entry, ONESHOT_REFUSAL_CLOSE_CODE, brake);
    ended += 1;
  }
  return ended;
}

function ensureOneShotSweeper(): void {
  if (oneShotBrakeSweeper) return;
  oneShotBrakeSweeper = setInterval(sweepOneShotBrakes, ONESHOT_BRAKE_SWEEP_MS);
  oneShotBrakeSweeper.unref?.();
}

/**
 * Test seam: a server restart as the one-shot code sees it — every PTY entry is
 * gone WITHOUT any exit/finalize bookkeeping (the process died), and all
 * in-memory one-shot state is lost. Only the durable ledger remains.
 */
export function __simulateRestartForTests(): void {
  for (const entry of ptySessionsMap.values()) {
    if (entry.timeoutId) clearTimeout(entry.timeoutId);
    if (entry.oneShot?.lifetimeTimer) clearTimeout(entry.oneShot.lifetimeTimer);
  }
  ptySessionsMap.clear();
  __resetOneShotStateForTests();
}

/** Test seam: clears every in-memory one-shot cap, pending run and capture. */
export function __resetOneShotStateForTests(): void {
  oneShotLimiter.reset();
  pendingRunIds.clear();
  oneShotCaptures.reset();
  if (oneShotBrakeSweeper) clearInterval(oneShotBrakeSweeper);
  oneShotBrakeSweeper = null;
}

/** Owning project id of a PTY cwd, or null (unregistered / lookup failure). */
function resolveOwningProjectId(projectPath: string): string | null {
  try {
    return findOwningProject(projectPath)?.project_id ?? null;
  } catch {
    return null;
  }
}

const ptySessionsMap = new Map<string, PtySessionEntry>();

/** A live /shell PTY as the ADR-233 visibility sweep sees it. */
export type LiveShellSession = { userId: number; projectPath: string; projectId: string | null };

/**
 * ADR-233: ends every /shell PTY for which `shouldEnd` answers true, with the
 * same teardown and 4404 close as a membership removal. The user id comes from
 * the JWT-derived key prefix. Returns the PTYs ended.
 */
export function terminateShellSessionsWhere(
  shouldEnd: (session: LiveShellSession) => boolean,
): LiveShellSession[] {
  const ended: LiveShellSession[] = [];
  for (const [key, entry] of [...ptySessionsMap]) {
    const userId = Number(key.slice(0, key.indexOf('_')));
    if (!Number.isInteger(userId)) continue;
    const session = { userId, projectPath: entry.projectPath, projectId: entry.projectId ?? null };
    let end = true;
    try {
      end = shouldEnd(session);
    } catch {
      end = true; // fail closed: an unverifiable PTY is ended
    }
    if (!end) continue;
    endShellSession(key, entry, 4404, 'Project access revoked');
    ended.push(session);
  }
  return ended;
}

/**
 * B-1327: ends EVERY /shell PTY a user holds, in any project — used when an
 * account is disabled, deleted or loses the free-shell role. Same teardown as
 * the per-project path; the socket closes with 4401 so the client reconciles
 * its identity instead of reconnecting. Returns PTYs ended.
 */
export function terminateShellSessionsForUser(userId: string | number): number {
  const prefix = `${String(userId)}_`;
  let ended = 0;
  // Requests still waiting for their writer lease must not spawn after revocation.
  for (const key of startingCodexLogins.keys()) if (key.startsWith(prefix)) startingCodexLogins.delete(key);
  for (const [key, entry] of ptySessionsMap) {
    if (!key.startsWith(prefix)) continue;
    endShellSession(key, entry, 4401, 'identity_revoked');
    ended += 1;
  }
  // T-2037: a revoked identity also loses its one-shot output captures.
  oneShotCaptures.dropUser(userId);
  return ended;
}

/**
 * B-1448 slice 2: ends EVERY /shell PTY of every user, attached or in its
 * detached 30-minute tail, because the owner confirmed "close terminals and
 * update". An attached socket first gets an error frame naming the reason; 4404
 * is a final close for the shell client, so the tab does not auto-reconnect
 * a fresh PTY that would hold the update back again. Returns PTYs ended.
 */
export function terminateAllShellSessionsForUpdate(): number {
  let ended = 0;
  for (const [key, entry] of [...ptySessionsMap]) {
    if (entry.ws && entry.ws.readyState === WebSocket.OPEN) {
      try {
        entry.ws.send(JSON.stringify({
          type: 'error',
          code: 'update_terminals_closed',
          message: 'The owner closed this terminal to install an update.',
        }));
      } catch { /* the close below still happens */ }
    }
    endShellSession(key, entry, 4404, 'update_terminals_closed');
    ended += 1;
  }
  return ended;
}

// The retired PTY's late exit is ignored, so invalidate its device code now.
// A second init on the same socket already owns the new login UI.
function notifyReplacedCodexLogin(entry: PtySessionEntry, nextSocket: WebSocket): void {
  if (!entry.codexLogin || entry.ws === nextSocket || entry.ws?.readyState !== WebSocket.OPEN) return;
  try {
    entry.ws.send(JSON.stringify({
      type: 'error',
      code: 'CREDENTIAL_LOGIN_REPLACED',
      message: 'A newer login attempt replaced this one.',
    }));
  } catch { /* A disconnected old client must not block the new login. */ }
}

/** Closes the socket, kills the PTY and releases everything it held. */
function endShellSession(key: string, entry: PtySessionEntry, code: number, reason: string): void {
  ptySessionsMap.delete(key);
  if (entry.timeoutId) clearTimeout(entry.timeoutId);
  try { entry.ws?.close(code, reason); } catch { /* already closed */ }
  try { entry.pty.kill(); } catch { /* already exited */ }
  finalizeOneShot(entry, null, `terminated:${reason}`);
  // B-1448 M2: the ended entry leaves the map here, so its onExit finds no
  // session and could not release the harness-launch reservation itself.
  entry.releaseHarnessLaunch?.();
  revokeManagedClaudeTerminal(entry.managedClaudeSelector);
  entry.writerLease.release();
}

/** Test seam: registers a PTY entry under `key` (never used by production code). */
export function __registerShellSessionForTests(key: string, entry: PtySessionEntry): void {
  ptySessionsMap.set(key, entry);
}
const PTY_SESSION_TIMEOUT = 30 * 60 * 1000;
const SHELL_URL_PARSE_BUFFER_LIMIT = 32768;
/**
 * UTF-8 locale used by project/chat PTYs. A plain `C` locale makes readline
 * count Arabic input as individual bytes, which breaks cursor movement and
 * deletion even though the websocket payload itself is valid Unicode.
 */
const TERMINAL_UTF8_LOCALE = 'C.UTF-8';

/**
 * Whether an authenticated userId is mandatory before spawning a PTY.
 *
 * verifyWebSocketClient (websocket-auth.service.ts) populates request.user in
 * BOTH platform mode (first DB user) and OSS mode (verified JWT), and refuses
 * the upgrade otherwise — so authentication is enforced for every PTY upgrade
 * regardless of mode. This flag therefore stays `true` unconditionally: it
 * exists to make the fail-closed gate explicit and locally auditable (rather
 * than relying on the remote verifyClient invariant), and to give a single,
 * documented switch should a legitimate no-auth PTY mode ever be introduced.
 */
const REQUIRE_PTY_USER = true;

/**
 * A PTY writer lease. `annotate` (B-1448) labels it for the updater's
 * open-terminal count: who holds it and, once the socket closed, when the
 * detached shell auto-closes. Optional so test fakes stay minimal.
 */
type ShellWriterLease = {
  release(): void;
  annotate?(patch: { detachedUntil?: number | null }): void;
};

type ShellWebSocketDependencies = {
  acquireWriterLease: (
    kind: string,
    holder?: { username: string | null },
  ) => ShellWriterLease | Promise<ShellWriterLease>;
  getSessionById: (sessionId: string) => { cliSessionId?: string } | null | undefined;
  stripAnsiSequences: (content: string) => string;
  normalizeDetectedUrl: (url: string) => string | null;
  extractUrlsFromText: (content: string) => string[];
  shouldAutoOpenUrlFromOutput: (content: string) => boolean;
};

/**
 * Reads a string field from untyped payloads and falls back when absent.
 */
function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * ADR-258 M2: the harness of a shell payload that names none is the node default
 * from the one server resolver. While the setting is unreadable this is '' (no
 * harness): the PTY takes the Claude branch below, whose spawn admission then
 * refuses it retryably; a plain shell is unaffected.
 */
function defaultShellProvider(): string {
  try {
    return resolveDefaultHarness() ?? '';
  } catch {
    return '';
  }
}

/**
 * Reads a boolean field from untyped payloads and falls back when absent.
 */
function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Reads a finite number field from untyped payloads and falls back when absent.
 */
function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Upper bound for a terminal dimension (same bound as the standalone registry). */
const MAX_TERMINAL_DIMENSION = 1024;

/**
 * Reads a terminal dimension for a reattach resize: a finite number >= 1,
 * floored and clamped to MAX_TERMINAL_DIMENSION; anything else is null.
 */
function readTerminalDimension(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return null;
  }
  return Math.min(MAX_TERMINAL_DIMENSION, Math.floor(value));
}

/**
 * T-2045: on reattach the PTY keeps the size of the client that spawned it
 * (a phone stays phone-width on desktop). Applies the init frame's cols/rows
 * when both are valid; a PTY that already exited may throw, which is logged
 * and otherwise ignored so the reattach still completes.
 */
function resizeReattachedPty(pty: { resize(cols: number, rows: number): void }, data: ShellIncomingMessage): void {
  const cols = readTerminalDimension(data.cols);
  const rows = readTerminalDimension(data.rows);
  if (cols === null || rows === null) {
    return;
  }
  try {
    pty.resize(cols, rows);
  } catch (error) {
    console.error('[ERROR] Reattached PTY resize failed:', (error as Error).message);
  }
}

// A synchronous reservation spans provider loading and writer-lease acquisition.
const startingCodexLogins = new Map<string, symbol>();

type CodexLogin = ReturnType<typeof import('@/modules/providers/index.js').namedCredentialsService.codexLogin>;

/** An extra id cannot be attached to any other command, existing session or reconnect. */
async function extraCodexLogin(data: ShellIncomingMessage, userId: number): Promise<CodexLogin | null> {
  if (!usesCodexDeviceAuth(data.provider) || data.initialCommand !== 'codex login --device-auth'
      || data.sessionId != null || data.hasSession !== false || data.attachOnly || data.runId != null
      || data.isPlainShell !== true) return null;
  try {
    const { namedCredentialsService } = await import('@/modules/providers/index.js');
    return namedCredentialsService.codexLogin({ userId, ipAddress: null }, data.credentialId);
  } catch {
    return null;
  }
}

/** Never let a failed login or failed cleanup interrupt PTY lease release. */
function settleCodexLogin(staged: ReturnType<CodexLogin['begin']>, success: boolean): boolean {
  try {
    return staged.finish(success);
  } catch {
    console.error('[shell] Failed to finish a Codex subscription login');
    return false;
  }
}

/**
 * Parses incoming websocket shell messages and keeps processing safe when
 * malformed payloads are received.
 */
function parseShellMessage(rawMessage: RawData): ShellIncomingMessage | null {
  const payload = parseIncomingJsonObject(rawMessage);
  if (!payload) {
    return null;
  }

  return payload as ShellIncomingMessage;
}

/**
 * Prefix of the error a PTY raises when a harness CLI is not installed; matched
 * by shell-error-frame.ts (the probed path in the tail is never published).
 */
export const SHELL_HARNESS_CLI_MISSING_PREFIX = 'Harness CLI not installed for this terminal';

/**
 * The shell-quoted registry path of a harness CLI for a PTY command line
 * (T-1873): the terminal runs the SAME binary every other launch site runs,
 * never a bare name looked up on the PTY's PATH.
 */
function ptyHarnessCli(id: HarnessBinaryId): string {
  try {
    return quotedHarnessBinary(id);
  } catch (error) {
    if (!(error instanceof HarnessBinaryUnresolvedError)) throw error;
    throw new Error(`${SHELL_HARNESS_CLI_MISSING_PREFIX} (${error.message})`);
  }
}

/**
 * T-2255: OpenCode's background service has one fixed port for the whole computer and outlives its
 * command, so the first member's service stops every other member's sign-in and terminal. With this
 * flag the command has a server of its own, on a free port, that ends with it.
 */
const OPENCODE_OWN_SERVER = '--standalone';

/**
 * Leading command token → registry harness (and the flags its terminal always
 * gets) for the fixed provider-login commands. claude is absent on purpose: a claude PTY's bare `claude` is the
 * managed launcher shim (installManagedClaudeTerminalEnv), which execs the
 * registry-resolved real binary. codex runs its frozen launch identity.
 */
const PTY_LOGIN_COMMAND_HARNESS: ReadonlyMap<string, Readonly<{ harness: HarnessBinaryId; flags: readonly string[] }>> = new Map([
  ['agy', { harness: 'antigravity', flags: [] }],
  ['opencode', { harness: 'opencode', flags: [OPENCODE_OWN_SERVER] }],
]);

type CodexLaunchIdentity = ReturnType<typeof acquireCodexLaunchIdentity>;

/** True for an allowlisted codex login command (`codex login`, `--device-auth`). */
export function isCodexLoginCommand(command: string): boolean {
  return PROVIDER_CANONICAL_LOGIN_COMMANDS.get('codex')?.has(command.trim()) ?? false;
}

/**
 * THE one place a fixed provider-login command (already validated against
 * PROVIDER_LOGIN_COMMAND_ALLOWLIST by the caller) becomes a PTY command line:
 * its leading harness token is replaced by the quoted registry path, or — for
 * codex — by the frozen launch identity's executable (T-1872); opencode gets a
 * server of its own. Any other command is returned unchanged.
 */
export function materializeProviderLoginCommand(
  command: string,
  codexIdentity: CodexLaunchIdentity | null = null,
): string {
  if (!ALL_PROVIDER_LOGIN_COMMANDS.has(command.trim())) return command;
  const [head, ...rest] = command.trim().split(' ');
  if (head === 'codex') return codexShellCommand(codexIdentity, rest);
  const login = PTY_LOGIN_COMMAND_HARNESS.get(head);
  return login ? [ptyHarnessCli(login.harness), ...rest, ...login.flags].join(' ') : command;
}

const LINK_MODE_REFUSAL_CODES = new Set(['LINK_MODE_KEY_MISSING', 'LINK_MODE_RECORD_UNREADABLE']);

/**
 * B-1548: runs the link-mode gate for a Codex model terminal on the caller's
 * OWN tree (`honorGrants: false`, as for Claude terminals). On refusal sends a
 * credential-free error frame and returns false; the caller must not spawn.
 * An unexpected gate failure also refuses (fail closed) with a generic frame.
 */
async function admitCodexTerminalLinkMode(
  ws: WebSocket,
  userId: string | number | null | undefined
): Promise<boolean> {
  try {
    await assertLinkModeRunAllowed(userId, 'codex', { honorGrants: false });
    return true;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const known = typeof code === 'string' && LINK_MODE_REFUSAL_CODES.has(code);
    console.error('[ERROR] Codex terminal refused by the link-mode gate:', known ? code : 'gate_failure');
    ws.send(JSON.stringify({
      type: 'error',
      code: known ? code : 'link_mode_check_failed',
      message: known ? (error as Error).message : 'The link mode for this harness could not be checked.',
    }));
    return false;
  }
}

/**
 * ADR-227 / T-2107: a Codex terminal (`codex resume <id>`) runs the member's own
 * Codex config, so a chat pinned to a local model server cannot be resumed there
 * (it would continue on the cloud account). Sends the typed refusal and returns
 * true when the caller must not spawn.
 */
function refuseLocalCodexTerminal(ws: WebSocket, sessionId: string | null | undefined): boolean {
  const storedEngine = sessionId ? sessionsDb.getSessionEnginePin(sessionId)?.engine ?? null : null;
  const refusal = localEngineSpawnRefusal({ storedEngine, site: 'terminal' });
  if (!refusal) return false;
  ws.send(JSON.stringify({ type: 'error', code: refusal.code, message: refusal.message }));
  return true;
}

/** Runs `fresh` when `resume` fails; the PowerShell of Windows does not know `||`. */
const orElse = (resume: string, fresh: string): string =>
  (usesWindowsTerminal() ? `${resume}; if ($LASTEXITCODE -ne 0) { ${fresh} }` : `${resume} || ${fresh}`);

/**
 * Resolves provider command line for plain shell and agent-backed shell modes.
 */

/** Exported for the T-1873 PTY parity guard (harness-binary-parity.guard.test.ts). */
export function buildShellCommand(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies,
  codexIdentity: CodexLaunchIdentity | null = null,
  codexFlags: string[] = [],
): string {
  const hasSession = readBoolean(message.hasSession);
  const sessionId = readString(message.sessionId);
  const initialCommand = readString(message.initialCommand);
  const provider = readString(message.provider) || defaultShellProvider();
  const safeSessionIdPattern = /^[a-zA-Z0-9_.\-:]+$/;
  const isPlainShell =
    readBoolean(message.isPlainShell) ||
    (!!initialCommand && !hasSession) ||
    provider === 'plain-shell';

  if (isPlainShell) {
    return materializeProviderLoginCommand(initialCommand, codexIdentity);
  }

  if (provider === 'codex') {
    if (hasSession && sessionId) {
      // Nassaj conversations are created through @openai/codex-sdk (`source:
      // exec`), so the native TUI classifies their rollouts as non-interactive.
      // Codex hides that class from `resume` unless this flag is explicit. The
      // old command then fell through to a *new* bare `codex` process on any
      // resume failure, which presented the Welcome/Sign-in screen and silently
      // detached the terminal from the conversation the user opened.
      //
      // Fail closed instead: resume exactly the authenticated user's requested
      // thread from their isolated CODEX_HOME, or let the process error. Never
      // substitute an unrelated fresh conversation.
      return codexShellCommand(codexIdentity, [...codexFlags, 'resume', '--include-non-interactive', sessionId]);
    }
    return codexShellCommand(codexIdentity, codexFlags);
  }

  if (provider === 'opencode') {
    if (initialCommand) {
      return materializeProviderLoginCommand(initialCommand);
    }
    const opencode = `${ptyHarnessCli('opencode')} ${OPENCODE_OWN_SERVER}`;
    if (hasSession && sessionId) {
      return `${opencode} --session "${sessionId}"`;
    }
    return opencode;
  }

  if (provider === 'agy' || provider === 'antigravity') {
    // agy resumes a prior conversation by UUID via --conversation; a fresh launch
    // runs bare `agy` interactively, which triggers its OAuth device/browser flow
    // when no valid token exists under HOME — i.e. an interactive `agy` IS the
    // login command (agy has no `agy login` subcommand). An explicit
    // initialCommand (e.g. a login command from the UI) wins.
    if (initialCommand) {
      return materializeProviderLoginCommand(initialCommand);
    }
    const agy = ptyHarnessCli('antigravity');
    if (hasSession && sessionId) {
      return orElse(`${agy} --conversation "${sessionId}"`, agy);
    }
    return agy;
  }

  // The Claude harness PTY (also any id without a PTY branch of its own).
  if (hasSession && sessionId) {
    return orElse(`claude --resume "${sessionId}"`, 'claude');
  }
  return initialCommand ? initialCommand : 'claude';
}

/**
 * Maps the provider declared by a shell init payload onto a credential-isolation
 * provider key understood by `resolveProviderEnv`. Providers without a per-user
 * credential knob (e.g. plain-shell) fall through to `claude`, whose isolation
 * case points the shell at the caller's own tree (ADR-152 A1).
 */
/**
 * Reads an env value by case-insensitive key. PATH is `PATH` on Linux but the
 * isolated env we extend is ultimately derived from process.env, so we stay
 * tolerant of casing rather than assuming a fixed key.
 */
function readEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const resolvedKey = Object.keys(env).find(
    (envKey) => envKey.toLowerCase() === key.toLowerCase()
  );
  return resolvedKey ? env[resolvedKey] : undefined;
}

/** Resolves the actual PATH key name present in the env (casing-tolerant). */
function getPathEnvKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

/**
 * B-90: surface the *user's* npm-global binaries ahead of bundled/system CLIs in
 * the PTY's PATH (ported, pruned, from upstream #913 `prioritizeUserNpmGlobalBin`).
 *
 * Two deliberate departures from upstream:
 *   1. Linux-only — all Windows/AppData candidates are dropped.
 *   2. Per-user isolation — every candidate is derived from the **isolated env**
 *      (`isolatedEnv` = resolveProviderEnv output), NEVER `os.homedir()`/raw
 *      process.env. So for an isolated provider (e.g. agy, whose HOME is the
 *      per-user tree) the npm-global dir resolves inside *that* user's tree, and
 *      for a shared/claude provider it resolves under the operator home exactly
 *      as before. This makes it structurally impossible for one user's npm path
 *      to leak into another user's terminal: the path can only ever be whatever
 *      the isolation seam already scoped for this spawn.
 *
 * Two classes of candidate, in priority order:
 *
 *   A. User/project-specific dirs — prepended whenever they exist on disk as a
 *      directory (even if absent from the inherited PATH; this is what actually
 *      fixes B-90, since the user npm dir is frequently NOT on the PTY's PATH):
 *        - <isolated HOME>/.npm-global/bin
 *        - <isolated HOME>/.local/bin  (native Claude installer, B-1058)
 *        - <cwd>/node_modules/.bin   (project-local, scoped to the project dir)
 *
 *   B. npm_config_prefix dirs — hoisted to the front ONLY when already present
 *      in the inherited PATH (upstream's reorder-only semantics). They are
 *      deliberately NOT blind-prepended: npm_config_prefix is commonly the
 *      SYSTEM prefix (e.g. `/usr` when the server is launched under an npm
 *      script, which injects npm_config_prefix), and promoting a system dir to
 *      the front of PATH would be both wrong and pointless. A user who set a
 *      personal prefix (e.g. `~/.npm-global`) already has it on PATH, so the
 *      reorder still serves the intended case.
 *        - npm_config_prefix
 *        - npm_config_prefix/bin
 *
 * Existing PATH entries are preserved in order; matched candidates are de-duped
 * and moved to the front. When nothing matches, PATH is returned unchanged.
 */
export function prioritizeUserNpmGlobalBin(
  env: NodeJS.ProcessEnv,
  projectCwd: string
): { key: string; value: string | undefined } {
  const pathKey = getPathEnvKey(env);
  const currentPath = env[pathKey];
  if (!currentPath) {
    return { key: pathKey, value: currentPath };
  }

  const delimiter = path.delimiter;
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const pathEntrySet = new Set(pathEntries);

  // HOME and npm_config_prefix come from the ISOLATED env so the resolved
  // candidates honor whatever home the isolation seam scoped for this user.
  const isolatedHome = readEnvValue(env, 'HOME');
  const npmPrefix = readEnvValue(env, 'npm_config_prefix');

  // Class A: user/project dirs — eligible when they exist on disk.
  const diskCandidates = [
    isolatedHome ? path.join(isolatedHome, '.npm-global', 'bin') : '',
    // B-1058: the native Claude installer lands in ~/.local/bin, which a
    // pm2/systemd-launched server never has on PATH and `--noprofile --norc`
    // never restores. Surface it exactly like the npm-global dir.
    isolatedHome ? path.join(isolatedHome, '.local', 'bin') : '',
    projectCwd ? path.join(projectCwd, 'node_modules', '.bin') : '',
  ].filter(Boolean);

  // Class B: npm_config_prefix dirs — eligible only if already on PATH.
  const pathOnlyCandidates = [
    npmPrefix || '',
    npmPrefix ? path.join(npmPrefix, 'bin') : '',
  ].filter(Boolean);

  const isEligible = (candidate: string, requireOnPath: boolean): boolean => {
    if (requireOnPath) {
      return pathEntrySet.has(candidate);
    }
    try {
      return fs.statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  };

  // Priority order: user npm-global → user ~/.local/bin → project node_modules/.bin → npm prefix.
  const ordered = [
    ...diskCandidates.map((c) => ({ candidate: c, requireOnPath: false })),
    ...pathOnlyCandidates.map((c) => ({ candidate: c, requireOnPath: true })),
  ];

  const seen = new Set<string>();
  const preferredEntries: string[] = [];
  for (const { candidate, requireOnPath } of ordered) {
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (isEligible(candidate, requireOnPath)) {
      preferredEntries.push(candidate);
    }
  }

  if (preferredEntries.length === 0) {
    return { key: pathKey, value: currentPath };
  }

  const preferredSet = new Set(preferredEntries);
  const value = [
    ...preferredEntries,
    ...pathEntries.filter((entry) => !preferredSet.has(entry)),
  ].join(delimiter);

  return { key: pathKey, value };
}

function readIsolationProvider(provider: string): IsolationProvider {
  // agy resolves its credentials via a HOME override in resolveProviderEnv, so a
  // terminal launched in agy context must map to the 'agy' isolation key (NOT
  // fall through to claude) — otherwise a non-owner's `agy` login would write the
  // token under HOME=process home (shared) instead of their isolated tree. The UI
  // labels this provider 'antigravity'; accept both spellings.
  if (provider === 'agy' || provider === 'antigravity') {
    return 'agy';
  }
  // T-866/B5: opencode isolates its credentials via XDG_* redirection in
  // resolveProviderEnv, NOT via CLAUDE_CONFIG_DIR. Falling through to the
  // 'claude' default made a non-owner's `opencode auth login` terminal write
  // auth.json under the SHARED operator tree (XDG untouched) instead of the
  // user's isolated tree — the exact isolation bug this maps out.
  if (
    provider === 'claude'
    || provider === 'codex'
    || provider === 'opencode'
  ) {
    return provider;
  }
  return 'claude';
}

/**
 * Handles websocket connections used by the standalone shell terminal UI.
 *
 * `request` carries the JWT-authenticated user (populated by verifyClient) so the
 * PTY process inherits the per-user isolated credential env via resolveProviderEnv
 * (B-MU-PTY-ENV) and the session key is namespaced per user (B-MU-PTY-KEY).
 *
 * Fail-closed: if no authenticated userId is present at PTY init while auth is
 * enforced (REQUIRE_PTY_USER), the connection is refused (error frame + close)
 * with no spawn and no session-key build — never a shared 'anon' fallback.
 */
export function handleShellConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ShellWebSocketDependencies
): void {
  console.log('[INFO] Shell websocket connected');

  const userId = readRequestUserId(request);
  // SEC-SHELL-ROLE: the JWT-verified role, read the same way the terminal
  // service reads it (verifyWebSocketClient stamps request.user).
  const userRole = (request?.user as { role?: string } | undefined)?.role ?? null;
  // B-1448: labels this shell's writer lease so the updater can name who holds it.
  const userName = (request?.user as { username?: string } | undefined)?.username ?? null;

  let shellProcess: IPty | null = null;
  let ptySessionKey: string | null = null;
  let loginSocket = false;
  // One notice per ADMISSION CYCLE, not one per frame. The outer lease below
  // wraps EVERY inbound frame, `input` included, so an unthrottled refusal
  // turned a single keystroke into a log line plus a client banner — hundreds
  // of both within seconds on any node that happens to be updating.
  //
  // LIMIT, stated precisely: the flag is cleared by the next ADMITTED frame, so
  // the real bound is one notice per deny→admit cycle, not one per socket. The
  // gate takes and releases its lock in short cycles during `transition()`, so
  // a maintenance window can still produce one banner per cycle. That is two
  // orders of magnitude fewer than one per keystroke, not a total suppression.
  let gateDenialAnnounced = false;
  let urlDetectionBuffer = '';
  const announcedAuthUrls = new Set<string>();

  /** True while this socket is the one attached to its PTY session. */
  const isCurrentSessionOwner = (): boolean =>
    ptySessionKey !== null && ptySessionsMap.get(ptySessionKey)?.ws === ws;

  ws.on('message', async (rawMessage) => {
    if (!assertRealtimePrincipalCurrent(request.user)) {
      ws.close(4401, 'identity_revoked');
      return;
    }
    try { await withLocalUpdateWriterLease('shell-websocket-frame', async () => {
    // T-2037: a one-shot reserved but not yet handed to a live PTY entry. Every
    // path that leaves this frame without spawning settles it in `finally`.
    let pendingOneShot: PendingOneShot | null = null;
    let reservedLogin: string | null = null;
    let reservationToken: symbol | undefined;
    try {
      const data = parseShellMessage(rawMessage);
      if (!data?.type) {
        throw new Error('Invalid websocket payload');
      }

      if (data.type === 'init') {
        let projectPath = readString(data.projectPath, process.cwd());
        // `let`: a free-form one-shot pins these after admission (T-2037).
        let sessionId = readString(data.sessionId) || null;
        let hasSession = readBoolean(data.hasSession);
        let provider = readString(data.provider) || defaultShellProvider();
        // T-2037: an attachOnly init never runs a command, so its command is
        // dropped HERE — before isLoginCommand — or a crafted attachOnly carrying
        // a login command would force-restart (kill) the user's live run.
        const attachOnly = data.attachOnly === true;
        const initialCommand = attachOnly ? '' : readString(data.initialCommand);
        let forceRestart = readBoolean(data.forceRestart);
        let isPlainShell =
          readBoolean(data.isPlainShell) ||
          (!!initialCommand && !hasSession) ||
          provider === 'plain-shell';

        // T-1853/T-1953: a provider retired as a body must never reach command
        // construction or pty.spawn — neither its PTY nor its login command.
        if (isRetiredProvider(provider)) {
          ws.send(JSON.stringify({
            type: 'error',
            code: PROVIDER_REMOVED_CODE,
            message: PROVIDER_REMOVED_MESSAGE,
          }));
          // T-2037: a free-form one-shot refusal is always final.
          if (!isAllowlistedShellCommand(initialCommand)) ws.close(ONESHOT_REFUSAL_CLOSE_CODE, 'Forbidden');
          return;
        }

        urlDetectionBuffer = '';
        announcedAuthUrls.clear();

        // A login must never reattach to stale terminal output. Codex device
        // codes in particular expire, so each modal open needs a fresh PTY.
        const isLoginCommand = isProviderLoginCommand(
          initialCommand,
          provider,
          hasSession,
          isPlainShell
        );

        const commandSuffix =
          isPlainShell && initialCommand
            ? `_cmd_${Buffer.from(initialCommand).toString('base64').slice(0, 16)}`
            : '';

        // B-MU-PTY-KEY (fail-closed): the session key is namespaced per
        // authenticated user so one user can never reattach to (hijack) another
        // user's live PTY. verifyWebSocketClient already rejects any upgrade
        // without request.user in BOTH platform and OSS modes, so a missing
        // userId here is an unexpected/broken state — never a sanctioned
        // anonymous session. Refuse to spawn rather than fall back to a shared
        // 'anon' key that two no-userId connections could collide on and use to
        // hijack each other's terminals. The guard is bound to the same
        // condition that enforces authentication (REQUIRE_PTY_USER): auth is
        // enforced unconditionally for PTY upgrades, so the refusal is too.
        if (REQUIRE_PTY_USER && (userId === null || userId === undefined)) {
          console.error(
            '[ERROR] Shell WebSocket rejected: missing authenticated userId on PTY init'
          );
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'error',
                message: 'Authentication required for terminal session',
              })
            );
          }
          ws.close(4401, 'Authentication required');
          return;
        }

        if (loginSocket || (data.credentialId !== undefined && ptySessionKey !== null)) {
          ws.send(JSON.stringify({ type: 'error', code: 'CREDENTIAL_LOGIN_IN_PROGRESS', message: 'Terminal already in use.' }));
          return;
        }
        if (data.credentialId !== undefined) {
          const limit = credentialWriteBudget.hit(String(userId));
          if (!limit.allowed) {
            ws.send(JSON.stringify({ type: 'error', code: 'CREDENTIAL_RATE_LIMITED', retryAfterSeconds: limit.retryAfterSeconds,
              message: 'Too many credential changes. Try again later.' }));
            return;
          }
          if (typeof data.credentialId !== 'string') {
            ws.send(JSON.stringify({ type: 'error', code: 'CREDENTIAL_NOT_FOUND', message: 'No such credential.' }));
            return;
          }
          // Preserve the user sweep prefix. No absolute project path can start with this namespace.
          const key = `${Number(userId)}_codex-login:${data.credentialId}`;
          if (startingCodexLogins.has(key)) {
            ws.send(JSON.stringify({ type: 'error', code: 'CREDENTIAL_LOGIN_IN_PROGRESS', message: 'Login is starting.' }));
            return;
          }
          reservedLogin = key;
          reservationToken = Symbol();
          startingCodexLogins.set(key, reservationToken);
          loginSocket = true;
        }
        const login = data.credentialId === undefined ? null : await extraCodexLogin(data, Number(userId));
        if (data.credentialId !== undefined && !login) {
          ws.send(JSON.stringify({ type: 'error', code: 'CREDENTIAL_NOT_FOUND', message: 'No such credential.' }));
          ws.close(4404, 'Credential not found');
          return;
        }

        // SEC-SHELL-ROLE: refuse a FREE-FORM initialCommand from a non-admin
        // BEFORE the session key is built, before any reattach, and before any
        // spawn — the same shape and close code (4403) terminal-websocket uses.
        // Provider PTY sessions (no initialCommand) and the fixed provider-login
        // commands are unaffected for every role.
        if (!isShellCommandPermittedForRole(initialCommand, userRole)) {
          console.error(
            `[ERROR] Shell WebSocket rejected: role '${userRole ?? 'none'}' `
            + 'may not run an arbitrary shell command'
          );
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'error',
                message: 'Running arbitrary shell commands is restricted to administrators',
                code: 'forbidden',
              })
            );
          }
          ws.close(4403, 'Forbidden');
          return;
        }

        // T-2037 — every command outside the fixed allowlist is a composer shell
        // ONE-SHOT and passes the raw-exec brakes (free-form-shell-gate.js) before
        // any key build, reattach or spawn. Once admitted, the server — not the
        // payload — decides how it runs: a plain shell, no provider session, no
        // forceRestart, under its own per-run key (never the provider `_default`).
        // `attachOnly` (reconnect, remount, restored run) can never spawn: it
        // reattaches to a live run or reports how the run ended.
        let oneShot: { command: string; digest: string; runId: string } | null = null;
        if (attachOnly) {
          const attach = evaluateOneShotAttach({
            // qa round 3: the role NOW (database), not the one the socket opened with.
            role: currentRoleOf(String(userId)),
            isPlainShell: data.isPlainShell,
            hasSession: data.hasSession,
            runId: data.runId,
          });
          if (!attach.ok) {
            console.error(`[ERROR] Shell WebSocket rejected one-shot attach: ${attach.code}`);
            refuseOneShot(ws, attach.code);
            return;
          }
          oneShot = { command: '', digest: '', runId: attach.value.runId };
          provider = 'plain-shell';
          sessionId = null;
          hasSession = false;
          isPlainShell = true;
          forceRestart = false;
        } else if (!isAllowlistedShellCommand(initialCommand)) {
          const admission = evaluateFreeFormShellAdmission({
            role: userRole,
            command: initialCommand,
            isPlainShell: data.isPlainShell,
            hasSession: data.hasSession,
            runId: data.runId,
          });
          if (!admission.ok) {
            console.error(`[ERROR] Shell WebSocket rejected one-shot: ${admission.code}`);
            if (admission.code !== 'forbidden' && admission.code !== 'oneshot_shape_invalid') {
              auditRawExec(actorFromRequest(request), 'reject', {
                origin: 'composer_shell', reason: admission.code, command: initialCommand,
              });
            }
            refuseOneShot(ws, admission.code);
            return;
          }
          oneShot = admission.value;
          provider = 'plain-shell';
          sessionId = null;
          hasSession = false;
          isPlainShell = true;
          forceRestart = false;
        }

        // B-1260 — command↔provider binding: a fixed provider-login command
        // paired with the wrong provider is refused before any spawn, so a
        // login can never run in a different provider's isolated tree.
        if (isProviderLoginCommandMismatch(provider, initialCommand)) {
          console.error(
            `[ERROR] Shell WebSocket rejected: login command does not match declared `
            + `provider '${provider}'`
          );
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'error',
                message: 'This login command does not match the selected provider.',
                code: 'provider_mismatch',
              })
            );
          }
          ws.close(4403, 'Forbidden');
          return;
        }

        // A login command always writes the CALLER's own tree (the PTY runs with
        // honorGrants:false and every provider is isolated, ADR-152 A1), so every
        // role may link its own account and no role may write another's tree.

        // B-36 / B-1411: same launch gate as chat (404-equivalent), before any
        // reattach or spawn: the containing project's write rule. A UI/API gate,
        // not an OS boundary (one uid).
        const admitted = admitShellFolder({
          named: readString(data.projectPath), sessionId: hasSession ? sessionId : null, initialCommand, userId,
        });
        if ('refusedFolder' in admitted) {
          const refusal = projectWriteRefusal(admitted.refusedFolder, userId ?? null);
          ws.send(JSON.stringify({ type: 'error', code: refusal.code, message: refusal.error }));
          ws.close(4404, 'Project not found');
          return;
        }
        projectPath = admitted.folder;
        const neutralLink = admitted.neutral;

        if (isProjectMembershipEnforced() && !neutralLink) {
          const admission = resolveWorkspaceProjectAdmission(projectPath, Number(userId));
          if (!admission.allowed || !admission.resolvedPath) {
            ws.send(JSON.stringify({ type: 'error', message: 'Project not found' }));
            ws.close(4404, 'Project not found');
            return;
          }
          projectPath = admission.resolvedPath;
        }

        const userKey = userId;
        ptySessionKey = reservedLogin ?? (oneShot
          ? `${userKey}_${projectPath}_oneshot_${oneShot.runId}`
          : `${userKey}_${projectPath}_${sessionId ?? 'default'}${commandSuffix}`);

        // T-2037 (qa critical-1): a runId runs at most once, across restarts —
        // the ledger is durable (shell_oneshot_runs). A live run reattaches; any
        // other known runId, and every attachOnly init, only reports how the run
        // ended. Only a non-attach init with a never-seen runId may spawn.
        if (oneShot) {
          const live = ptySessionsMap.get(ptySessionKey);
          const isLive = !!live?.oneShot && !live.oneShot.finalized;
          if (!isLive) {
            const runKey = pendingRunKey(String(userKey), oneShot.runId);
            if (pendingRunIds.has(runKey)) {
              refuseOneShot(ws, 'oneshot_in_progress', oneShot.runId);
              return;
            }
            let row: ReturnType<typeof shellOneShotRunsDb.get>;
            try {
              row = shellOneShotRunsDb.get(Number(userKey), oneShot.runId);
            } catch (error) {
              console.error('[ERROR] One-shot ledger unreadable:', (error as Error).message);
              refuseOneShot(ws, 'oneshot_ledger_unavailable', oneShot.runId);
              return;
            }
            if (attachOnly || row) {
              ws.send(JSON.stringify(oneShotFinishedFrame(oneShot.runId, row)));
              return;
            }
            // qa high-1: reserved synchronously, before the first await below.
            const reservation = oneShotLimiter.reserve(String(userKey));
            if (!reservation.ok) {
              refuseOneShot(ws, reservation.code, oneShot.runId);
              return;
            }
            let consumed = false;
            try {
              consumed = shellOneShotRunsDb.consume(Number(userKey), oneShot.runId, Date.now());
            } catch (error) {
              console.error('[ERROR] One-shot ledger not written:', (error as Error).message);
            }
            if (!consumed) {
              reservation.release();
              refuseOneShot(ws, 'oneshot_ledger_unavailable', oneShot.runId);
              return;
            }
            pendingRunIds.add(runKey);
            pendingOneShot = { userKey: String(userKey), runId: oneShot.runId, releaseSlot: reservation.release };
          }
        }

        if (isLoginCommand || forceRestart) {
          const oldSession = ptySessionsMap.get(ptySessionKey);
          if (oldSession) {
            if (oldSession.timeoutId) {
              clearTimeout(oldSession.timeoutId);
            }
            oldSession.pty.kill();
            oldSession.releaseHarnessLaunch?.();
            revokeManagedClaudeTerminal(oldSession.managedClaudeSelector);
            oldSession.writerLease.release();
            ptySessionsMap.delete(ptySessionKey);
            notifyReplacedCodexLogin(oldSession, ws);
          }
        }

        if (usesWindowsTerminal()) ws.send(JSON.stringify({ type: 'secrets_not_hidden' }));
        const existingSession =
          isLoginCommand || forceRestart ? null : ptySessionsMap.get(ptySessionKey);
        if (existingSession?.writerLease) {
          shellProcess = existingSession.pty;
          if (existingSession.timeoutId) {
            clearTimeout(existingSession.timeoutId);
          }
          existingSession.writerLease.annotate?.({ detachedUntil: null });

          ws.send(
            JSON.stringify({
              type: 'output',
              data: '\x1b[36m[Reconnected to existing session]\x1b[0m\r\n',
            })
          );

          if (existingSession.buffer.length > 0) {
            existingSession.buffer.forEach((bufferedData) => {
              ws.send(
                JSON.stringify({
                  type: 'output',
                  data: bufferedData,
                })
              );
            });
          }
          resizeReattachedPty(existingSession.pty, data);

          existingSession.ws = ws;
          return;
        }
        if (existingSession) {
          // A pre-gate PTY cannot be admitted during a future update drain.
          existingSession.pty.kill();
          existingSession.releaseHarnessLaunch?.();
          revokeManagedClaudeTerminal(existingSession.managedClaudeSelector);
          ptySessionsMap.delete(ptySessionKey);
        }

        // Defence in depth: a one-shot reaches the spawn path only with a fresh
        // reservation from the ledger block above.
        if (oneShot && !pendingOneShot) {
          refuseOneShot(ws, 'oneshot_start_failed', oneShot.runId);
          return;
        }

        const resolvedProjectPath = path.resolve(projectPath);
        try {
          const stats = fs.statSync(resolvedProjectPath);
          if (!stats.isDirectory()) {
            throw new Error('Not a directory');
          }
        } catch {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid project path' }));
          return;
        }

        const safeSessionIdPattern = /^[a-zA-Z0-9_.\-:]+$/;
        if (sessionId && !safeSessionIdPattern.test(sessionId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid session ID' }));
          return;
        }

        // T-1872: a codex PTY runs the machine release by exact realpath; the
        // identity is acquired once here and re-checked just before pty.spawn.
        let codexIdentity: CodexLaunchIdentity | null = null;
        if (provider === 'codex' && (!isPlainShell || isCodexLoginCommand(initialCommand))) {
          try {
            codexIdentity = acquireCodexLaunchIdentity();
            // T-1872 part 2: a Codex session needs a release inside Nassaj's contract.
            if (!isPlainShell) await assertCodexRuntimeCompatible(codexIdentity);
          } catch (error) {
            const incompatible = isCodexRuntimeIncompatible(error);
            ws.send(JSON.stringify({
              type: 'error',
              code: incompatible ? 'codex_runtime_incompatible' : 'codex_not_installed',
              message: incompatible ? (error as Error).message : isCodexMachineCliMissing(error)
                ? CODEX_MACHINE_CLI_MISSING_MESSAGE
                : 'The Codex installation on this machine is not usable.',
            }));
            return;
          }
        }
        // B-1548 (ADR-200 S4): a Codex model terminal (`codex` / `codex resume`)
        // runs on the member's own tree, so it passes the same link-mode run gate
        // as every other Codex spawn. Plain shells and `codex login` stay ungated.
        if (provider === 'codex' && !isPlainShell && refuseLocalCodexTerminal(ws, sessionId)) return;
        if (provider === 'codex' && !isPlainShell && !(await admitCodexTerminalLinkMode(ws, userId))) {
          return;
        }
        // A fixed login is a managed launch even though the login modal uses a plain PTY.
        const isOpenCode = provider === 'opencode';
        const managedOpenCode = isOpenCode && (!isPlainShell || initialCommand.trim() === 'opencode auth login');
        const openCode = managedOpenCode ? await (await import('@/modules/providers/index.js')).admitOpenCodeTerminal() : null;
        if (openCode?.refusal) {
          ws.send(JSON.stringify({ type: 'error', code: openCode.refusal.code, message: openCode.refusal.message }));
          return;
        }
        // A one-shot is built from the server-pinned shape, never the payload's.
        const launchMessage: ShellIncomingMessage = oneShot
          ? { ...data, provider, sessionId: undefined, hasSession, isPlainShell, initialCommand }
          : data;
        const termCols = readNumber(data.cols, 80);
        const termRows = readNumber(data.rows, 24);

        // B-MU-PTY-ENV: build the PTY environment through the central isolation
        // seam (same resolver as claude-sdk.js:784) so the terminal process runs
        // under the authenticated user's credential dir (CLAUDE_CONFIG_DIR /
        // CODEX_HOME / HOME for the CLIs with no dedicated knob) instead of the
        // operator's raw process.env. When
        // no userId is present, or the provider is marked shared, resolveProviderEnv
        // returns the base env unchanged — preserving single-user behavior.
        const isolationProvider = readIsolationProvider(provider);
        // T-1675: a terminal ALWAYS runs on the member's own credential, never on
        // one delegated to them — the PTY is interactive, so any login typed at
        // the prompt would otherwise land in the grantor's tree.
        const isolatedEnv = resolveProviderEnv(userId, isolationProvider, process.env, 'chat');
        TERMINAL_HOME_SYNC[isolationProvider]?.(userId);
        // B-90: hoist the user's npm-global binaries to the front of PATH,
        // deriving every candidate from the ISOLATED env (HOME/npm_config_prefix
        // as scoped by resolveProviderEnv) so per-user isolation is preserved and
        // no user's npm path can leak into another's terminal.
        const prioritizedPath = prioritizeUserNpmGlobalBin(isolatedEnv, resolvedProjectPath);
        const prioritizedEnv = {
          ...isolatedEnv,
          [prioritizedPath.key]: prioritizedPath.value,
        };
        // Even a general/plain project shell can invoke `claude --resume` after
        // it opens. Put the managed launcher first for every Claude-isolated
        // shell, not only the provider-specific initial command.
        // Verify the exact session hook before acquiring the writer lease. Login commands stay untouched.
        const codexFlags = codexIdentity && !isPlainShell && !usesWindowsTerminal()
          ? await codexRedactionArgs({ identity: codexIdentity, sessionId, userId, detectHome: true, cwd: resolvedProjectPath, env: prioritizedEnv })
          : [];
        const shellCommand = buildShellCommand(launchMessage, dependencies, codexIdentity, codexFlags);
        const windows = usesWindowsTerminal() ? windowsTerminalLaunch(prioritizedEnv, shellCommand) : null;
        const shell = windows?.cmd ?? 'bash';
        const terminalEnv = windows?.env ?? (isolationProvider === 'claude'
          ? installManagedClaudeTerminalEnv(prioritizedEnv, {
            userId: userId!,
            mode: hasSession ? 'session-bound' : 'general',
            // A stale client sessionId alongside hasSession=false is not a
            // binding. Keep the general-terminal contract free of it.
            sessionId: hasSession ? sessionId : null,
          })
          : prioritizedEnv);
        // T-897: cage the interactive terminal behind NASSAJ_PROVIDER_CAGE
        // (default OFF ⇒ launch returned unchanged; byte-identical to the
        // previous pty.spawn). A caged PTY runs bash inside bwrap so a terminal
        // cannot cat another user's ~/.nassaj-users tree or reach docker.sock.
        // codex maps to the exempt path (self-cages) — see resolveCagedLaunch.
        const ptyLaunch = resolveCagedLaunch({
          userId,
          provider: isolationProvider,
          mode: 'chat',
          cmd: shell,
          args: windows?.args ?? ['-c', shellCommand],
          cwd: resolvedProjectPath,
        });
        // Before the broker below: a refused launch (B-2161) must leave nothing registered.
        const actorCandidate = request.user as { authenticationKind?: unknown; authorizationGeneration?: unknown } | undefined;
        const broker = !windows && isolationProvider === 'claude' && actorCandidate
          && typeof actorCandidate.authenticationKind === 'string'
          && Number.isSafeInteger(actorCandidate.authorizationGeneration)
          ? registerManagedClaudeTerminal({
            authenticatedPrincipal: request.user,
            userId: Number(userId), mode: hasSession ? 'session-bound' : 'general',
            sessionId: hasSession ? sessionId : null, cwd: resolvedProjectPath,
            realBinary: terminalEnv.NASSAJ_MANAGED_CLAUDE_REAL_BIN!, baseEnv: prioritizedEnv,
          })
          : null;

        if (openCode) await openCode.checkStore(terminalEnv);
        let writerLease: ShellWriterLease;
        try {
          const acquiredLease = dependencies.acquireWriterLease('managed-pty', { username: userName });
          writerLease = acquiredLease instanceof Promise ? await acquiredLease : acquiredLease;
          // B-1448 T5: the socket closed while the lease was awaited. Its close
          // handler found no session to detach, so a PTY spawned now would have
          // no socket and no kill timer — an orphan holding the update back.
          if (ws.readyState !== WebSocket.OPEN || (reservedLogin && (startingCodexLogins.get(reservedLogin) !== reservationToken
              || !assertRealtimePrincipalCurrent(request.user)))) {
            writerLease.release();
            revokeManagedClaudeTerminal(broker?.selector);
            return;
          }
        } catch (leaseError) {
          // The denial used to be silent on BOTH ends: no server log and an
          // unlabelled frame, so a terminal that stayed blank had no
          // diagnosable cause on any fleet node. Classify FIRST: an ordinary
          // acquisition failure told the user maintenance was active while none
          // was running. The refusal itself is unconditional either way — the
          // PTY is never spawned on this path.
          const refusal = reportWriterLeaseRefusal(
            'Shell WebSocket rejected: PTY writer lease',
            leaseError
          );
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'error',
                code: refusal.code,
                message: refusal.gateDenial
                  ? 'Source update maintenance is active'
                  : 'The terminal could not be started.',
              })
            );
          }
          // No ptySessionsMap entry can leak here: the map is written only
          // after a successful spawn below, and the socket is left OPEN so the
          // client may retry once maintenance clears. NOT a no-op refusal
          // though: on the isLoginCommand/forceRestart path above the previous
          // session was already killed and its lease released, so the user is
          // left with no terminal at all, not with the one they had.
          return;
        }
        let stagedLogin: ReturnType<CodexLogin['begin']> | undefined;
        let releaseHarnessLaunch: (() => void) | undefined;
        try {
          // Atomic provider admission: reserve before the actual spawn and keep
          // the reservation until node-pty reports exit. Plain operator shells
          // do not execute a governed provider harness.
          if (!isPlainShell || managedOpenCode || login) releaseHarnessLaunch = beginHarnessLaunch(isolationProvider);
          if (!neutralLink && !isProjectPathWritableByUser(resolvedProjectPath, userId)) {
            const error = new Error('project access changed before PTY spawn') as NodeJS.ErrnoException;
            error.code = 'SESSION_WORKSPACE_FORBIDDEN';
            throw error;
          }
          if (isProjectMembershipEnforced() && !neutralLink) {
            const finalAdmission = resolveWorkspaceProjectAdmission(resolvedProjectPath, Number(userId));
            if (!finalAdmission.allowed || finalAdmission.resolvedPath !== resolvedProjectPath) {
              const error = new Error('project membership changed before PTY spawn') as NodeJS.ErrnoException;
              error.code = 'SESSION_WORKSPACE_FORBIDDEN';
              throw error;
            }
          }
          if (!isPlainShell && !neutralLink) registerLaunchFolder(resolvedProjectPath, Number(userId ?? NaN));
          if (oneShot) {
            // qa high-2: brakes re-read and the start row written AND verified
            // here, after the lease and the final admission, with no await
            // between this block and pty.spawn.
            const brake = oneShotBrakeFor(currentRoleOf(String(userId)));
            if (brake) throw new OneShotRefusal(brake);
            try {
              auditRawExecStrict(actorFromRequest(request), 'shell_exec_start', {
                origin: readString(data.origin) === 'composer_shell' ? 'composer_shell' : 'unspecified',
                command: oneShot.command,
                digest: oneShot.digest,
                projectId: resolveOwningProjectId(projectPath),
                runId: oneShot.runId,
              });
            } catch {
              throw new OneShotRefusal('audit_unavailable');
            }
          }
          if (openCode && !openCode.current()) throw new Error('OpenCode changed before terminal launch');
          if (codexIdentity) assertCodexIdentityUnchanged(codexIdentity);
          stagedLogin = login?.begin();
          if (stagedLogin) terminalEnv.CODEX_HOME = stagedLogin.home;
          shellProcess = pty.spawn(ptyLaunch.cmd, ptyLaunch.args, {
          name: 'xterm-256color',
          cols: termCols,
          rows: termRows,
          cwd: resolvedProjectPath,
          env: {
            ...(codexIdentity ? codexLaunchOptions(terminalEnv, codexIdentity).env : terminalEnv),
            ...(broker ? {
              NASSAJ_MANAGED_CLAUDE_BROKER_SOCKET: broker.socketPath,
              NASSAJ_MANAGED_CLAUDE_BROKER_SELECTOR: broker.selector,
            } : {}),
            TERM: 'xterm-256color',
            COLORTERM: 'truecolor',
            FORCE_COLOR: '3',
            LANG: TERMINAL_UTF8_LOCALE,
            LC_ALL: TERMINAL_UTF8_LOCALE,
            LC_CTYPE: TERMINAL_UTF8_LOCALE,
          },
          // Pin the PTY ↔ JS boundary to Unicode explicitly so the Arabic-output
          // contract remains stable across supported node-pty releases/platforms.
          encoding: 'utf8',
          });
          if (broker) bindManagedClaudeTerminal(broker.selector, shellProcess.pid);
        } catch (error) {
          if (stagedLogin) settleCodexLogin(stagedLogin, false);
          releaseHarnessLaunch?.();
          revokeManagedClaudeTerminal(broker?.selector);
          writerLease.release();
          if (error instanceof OneShotRefusal && pendingOneShot) {
            console.error(`[ERROR] Shell WebSocket rejected one-shot at spawn: ${error.code}`);
            const pending = pendingOneShot;
            pendingOneShot = null;
            abortPendingOneShot(ws, pending, error.code);
            return;
          }
          throw error;
        }

        const oneShotState: OneShotState | undefined = oneShot && pendingOneShot
          ? {
            runId: oneShot.runId,
            userKey: pendingOneShot.userKey,
            digest: oneShot.digest,
            actor: actorFromRequest(request),
            startedAt: Date.now(),
            releaseSlot: pendingOneShot.releaseSlot,
            lifetimeTimer: null,
            lifetimeExceeded: false,
            finalized: false,
          }
          : undefined;
        if (oneShotState) {
          // Handed to the live entry: from here finalizeOneShot settles it.
          pendingRunIds.delete(pendingRunKey(oneShotState.userKey, oneShotState.runId));
          pendingOneShot = null;
          oneShotCaptures.begin(oneShotState.userKey, oneShotState.runId);
          const lifetimePty = shellProcess;
          // qa high-3: a hard lifetime cap. Killing the PTY ends bash and its
          // process group; a child that detached itself (nohup, setsid, disown)
          // is outside that group and survives — documented, not prevented.
          oneShotState.lifetimeTimer = setTimeout(() => {
            oneShotState.lifetimeExceeded = true;
            try { lifetimePty.kill(); } catch { /* already exited */ }
          }, oneShotLifetimeMs());
          oneShotState.lifetimeTimer.unref?.();
        }

        ptySessionsMap.set(ptySessionKey, {
          pty: shellProcess,
          ws,
          buffer: [],
          timeoutId: null,
          projectPath,
          projectId: resolveOwningProjectId(projectPath),
          sessionId,
          writerLease,
          releaseHarnessLaunch,
          managedClaudeSelector: broker?.selector,
          codexLogin: isCodexLoginCommand(initialCommand),
          oneShot: oneShotState,
        });
        if (oneShotState) ensureOneShotSweeper();

        const exitingPty = shellProcess;
        const launchKey = ptySessionKey;
        shellProcess.onData((chunk) => {
          if (!ptySessionKey) {
            return;
          }

          const session = ptySessionsMap.get(launchKey);
          if (!session || session.pty !== exitingPty) {
            return;
          }

          if (session.buffer.length < 5000) {
            session.buffer.push(chunk);
          } else {
            session.buffer.shift();
            session.buffer.push(chunk);
          }
          if (session.oneShot) {
            oneShotCaptures.append(session.oneShot.userKey, session.oneShot.runId, chunk);
          }

          if (session.ws && session.ws.readyState === WebSocket.OPEN) {
            let outputData = chunk;
            const cleanChunk = dependencies.stripAnsiSequences(chunk);
            urlDetectionBuffer = `${urlDetectionBuffer}${cleanChunk}`.slice(-SHELL_URL_PARSE_BUFFER_LIMIT);

            outputData = outputData.replace(
              /OPEN_URL:\s*(https?:\/\/[^\s\x1b\x07]+)/g,
              '[INFO] Opening in browser: $1'
            );

            const emitAuthUrl = (detectedUrl: string, autoOpen = false) => {
              const normalizedUrl = dependencies.normalizeDetectedUrl(detectedUrl);
              if (!normalizedUrl) {
                return;
              }

              const isNewUrl = !announcedAuthUrls.has(normalizedUrl);
              if (isNewUrl) {
                announcedAuthUrls.add(normalizedUrl);
                session.ws?.send(
                  JSON.stringify({
                    type: 'auth_url',
                    url: normalizedUrl,
                    autoOpen,
                  })
                );
              }
            };

            const normalizedDetectedUrls = dependencies.extractUrlsFromText(urlDetectionBuffer)
              .map((url) => dependencies.normalizeDetectedUrl(url))
              .filter((url): url is string => Boolean(url));

            const dedupedDetectedUrls = Array.from(new Set(normalizedDetectedUrls)).filter(
              (url, _, urls) =>
                !urls.some((otherUrl) => otherUrl !== url && otherUrl.startsWith(url))
            );

            dedupedDetectedUrls.forEach((url) => emitAuthUrl(url, false));

            if (
              dependencies.shouldAutoOpenUrlFromOutput(cleanChunk) &&
              dedupedDetectedUrls.length > 0
            ) {
              const bestUrl = dedupedDetectedUrls.reduce((longest, current) =>
                current.length > longest.length ? current : longest
              );
              emitAuthUrl(bestUrl, true);
            }

            session.ws.send(
              JSON.stringify({
                type: 'output',
                data: outputData,
              })
            );
          }
        });

        // B-1448 M2: compare with THIS pty, not the connection's `shellProcess`,
        // which a later spawn on the same socket reassigns; the old PTY's exit
        // must never release or delete the newer session under the same key.
        const releaseClaudeHome = holdClaudeHome(terminalEnv.CLAUDE_CONFIG_DIR);
        shellProcess.onExit((exitCode) => {
          releaseClaudeHome();
          const success = exitCode.exitCode === 0 && !exitCode.signal;
          const session = ptySessionsMap.get(launchKey);
          const current = session?.pty === exitingPty;
          const failedSave = stagedLogin && !settleCodexLogin(stagedLogin, success && current) && exitCode.exitCode === 0;
          if (!session || session.pty !== exitingPty) {
            if (shellProcess === exitingPty) shellProcess = null;
            return;
          }

          if (session.ws && session.ws.readyState === WebSocket.OPEN) {
            if (failedSave) {
              session.ws.send(JSON.stringify({ type: 'error', code: 'CREDENTIAL_NOT_LINKED', message: 'Login could not be saved.' }));
            }
            session.ws.send(
              JSON.stringify({
                type: 'output',
                data: `\r\n\x1b[33mProcess exited with code ${failedSave ? 1 : exitCode.exitCode}${
                  exitCode.signal != null ? ` (${exitCode.signal})` : ''
                }\x1b[0m\r\n`,
              })
            );
          }

          if (session?.timeoutId) {
            clearTimeout(session.timeoutId);
          }

          session.writerLease.release();
          session.releaseHarnessLaunch?.();
          revokeManagedClaudeTerminal(session.managedClaudeSelector);

          ptySessionsMap.delete(launchKey);
          if (session.oneShot) {
            finalizeOneShot(session, exitCode.exitCode, 'exit');
            if (session.ws && session.ws.readyState === WebSocket.OPEN) {
              session.ws.send(JSON.stringify({
                type: 'oneshot_finished', runId: session.oneShot.runId, exitCode: exitCode.exitCode,
              }));
            }
          }
          if (shellProcess === exitingPty) shellProcess = null;
        });

        // Same rule as the error frame: everything interpolated into a pane
        // frame is stripped of terminal-control bytes first, so a crafted path
        // or session id cannot retitle the window or clear the screen.
        const safeProjectPath = sanitizeTerminalText(projectPath);
        const safeSessionId = sanitizeTerminalText(String(sessionId ?? ''));
        let welcomeMsg = `\x1b[36mStarting terminal in: ${safeProjectPath}\x1b[0m\r\n`;
        if (!isPlainShell) {
          const providerName =
            provider === 'codex'
              ? 'Codex'
              : isOpenCode
                ? 'OpenCode'
                : 'Claude';
          welcomeMsg = hasSession
            ? `\x1b[36mResuming ${providerName} session ${safeSessionId} in: ${safeProjectPath}\x1b[0m\r\n`
            : `\x1b[36mStarting new ${providerName} session in: ${safeProjectPath}\x1b[0m\r\n`;
        }

        ws.send(
          JSON.stringify({
            type: 'output',
            data: welcomeMsg,
          })
        );
        return;
      }

      // T-2037: the owner reads a one-shot's capture (masked unconditionally).
      // Keyed by the JWT user, so another user's runId is simply not found.
      if (data.type === 'oneshot_capture') {
        const runId = isValidRunId(data.runId) ? data.runId.toLowerCase() : null;
        const currentRole = userId === null || userId === undefined ? null : currentRoleOf(String(userId));
        const allowed = typeof currentRole === 'string' && ONESHOT_ALLOWED_ROLES.includes(currentRole);
        const capture = runId && allowed && userId !== null && userId !== undefined
          ? oneShotCaptures.get(String(userId), runId)
          : null;
        ws.send(JSON.stringify(capture
          ? {
            type: 'oneshot_capture',
            runId,
            text: maskClippedCaptureText(capture.text, capture.truncated),
            truncated: capture.truncated,
            exitCode: capture.exitCode,
          }
          : { type: 'error', code: 'oneshot_capture_unavailable', runId }));
        return;
      }

      // T-1895: after another socket reattached, this one is stale; its
      // keystrokes and resizes must not reach the PTY the new owner drives.
      if ((data.type === 'input' || data.type === 'resize') && !isCurrentSessionOwner()) {
        return;
      }

      if (data.type === 'input') {
        if (shellProcess) {
          shellProcess.write(readString(data.data));
        }
        return;
      }

      if (data.type === 'resize') {
        if (shellProcess) {
          shellProcess.resize(readNumber(data.cols, 80), readNumber(data.rows, 24));
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The RAW message stays in the server log only: it can carry paths or
      // command text, and the pane is the least controlled surface we have (it
      // is also copied into screenshots and bug reports). What the pane gets is
      // the publishable text chosen by the declared list in shell-error-frame,
      // which is why a node owner still sees "claude not found" without reading
      // `pm2 logs`, and an unlisted exception still says nothing.
      const frame = buildShellErrorFrame(message);
      console.error(`[ERROR] Shell WebSocket error (${frame.code}):`, message);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'output',
            data: frame.data,
            // B-1832: stable code the client localises; `data` stays the
            // fallback for clients that do not read it.
            errorCode: frame.code,
          })
        );
      }
    } finally {
      if (reservedLogin && startingCodexLogins.get(reservedLogin) === reservationToken) startingCodexLogins.delete(reservedLogin);
      if (pendingOneShot) abortPendingOneShot(ws, pendingOneShot);
    }
    }); gateDenialAnnounced = false; } catch (frameError) {
      // This catch wraps the WHOLE frame handler, so it sees every rejection the
      // handler produces — not just the lease refusal. Classifying first is what
      // stops an ordinary handler fault from being logged and framed as an
      // update-gate denial. Both branches refuse the frame.
      const refusal = reportWriterLeaseRefusal('Shell WebSocket rejected: frame', frameError, {
        gateAlreadyAnnounced: gateDenialAnnounced,
      });
      if (refusal.gateDenial) {
        if (gateDenialAnnounced) return;
        gateDenialAnnounced = true;
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'error',
          code: refusal.code,
          message: refusal.gateDenial
            ? 'Update maintenance is active'
            : 'The terminal request could not be completed.',
        }));
      }
    }
  });

  ws.on('close', () => {
    if (!ptySessionKey) {
      return;
    }

    const session = ptySessionsMap.get(ptySessionKey);
    // T-1895: a newer socket owns the session (reattach or forceRestart); a
    // late close of this stale socket must not detach it or arm the kill timer.
    if (!session || session.ws !== ws) {
      return;
    }

    session.ws = null;
    session.writerLease.annotate?.({ detachedUntil: Date.now() + PTY_SESSION_TIMEOUT });
    session.timeoutId = setTimeout(() => {
      if (ptySessionsMap.get(ptySessionKey as string) !== session) {
        return;
      }

      session.pty.kill();
      session.releaseHarnessLaunch?.();
      session.writerLease.release();
      revokeManagedClaudeTerminal(session.managedClaudeSelector);
      ptySessionsMap.delete(ptySessionKey as string);
      finalizeOneShot(session, null, 'detached_timeout');
    }, PTY_SESSION_TIMEOUT);
  });

  ws.on('error', (error) => {
    console.error('[ERROR] Shell WebSocket error:', error);
  });
}
