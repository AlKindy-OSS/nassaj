/**
 * resume-turn-runner — the REAL `claude -p --resume` headless writer behind the
 * injector's `runResumeTurn` dep (agent.js SSE/collector + claude-sdk emptyPrompt
 * pattern, but out-of-process in the supervisor). Kept separate so the injector
 * core is unit-testable with a stub; this file is exercised live by the shadow
 * harness.
 *
 * SAFETY / LEAF-ONLY (الشرط 2):
 *   - parameterized argv (no shell) — a conversationId/prompt can never inject.
 *   - `--disallowed-tools Task Workflow` blocks the background-spawning tools;
 *     placed right before the positional `-p <prompt>` so the variadic stops at
 *     `-p` and never swallows the prompt.
 *   - the env is the caller's STRICT, workflow-stripped run-profile env, and
 *     B-446: it is re-checked here against the iron-rule guard (the same one
 *     the central run profile applies) right before spawn, so a caller handing
 *     a raw or tampered env is refused instead of reaching `claude`.
 * BOUNDED (§ج-4): a hard hold-cap timer SIGTERMs then SIGKILLs the child, so the
 *   injector never holds the per-conversation lock "minutes open".
 * OUTPUT: `--output-format json` → the single result object is parsed for token
 *   usage (§د metering); an unparseable stdout still resolves (raw excerpt).
 */

import { spawn } from 'node:child_process';

import { assertClaudeSpawnEnvAllowed } from '@/services/isolation/claude-spawn-env-guard.js';
import { resolveHarnessBinaryWithOverride } from '@/shared/harness-binaries.js';

/* eslint-disable boundaries/dependencies -- this runner needs the synchronous admission leaf without loading the full providers barrel into workflow boot. */
import {
  beginHarnessLaunch,
  harnessUpdatingMessage,
  isSpawnBlockedForRunProvider,
} from '../providers/harness-update/spawn-admission.js';
/* eslint-enable boundaries/dependencies */
// eslint-disable-next-line boundaries/dependencies -- ADR-219 ح-1: the relay spawn policy leaf (member count only), applied at every Claude spawn.
import { relayCliPolicy } from '../peer-relay/peer-spawn-policy.js';

import type { ResumeTurnParams, ResumeTurnResult } from './handoff-injector.js';
import { INJECTOR_SIGKILL_GRACE_MS } from './config.js';

/** Server-env override of the claude the supervisor's resume turns run (absolute path). */
export const WORKFLOW_CLAUDE_BIN_ENV = 'WORKFLOW_SUPERVISOR_CLAUDE_BIN';

/** Cap the captured stdout so a runaway turn cannot balloon memory. */
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
/** Grace between SIGTERM and the hard SIGKILL at the hold cap. Single source of
 * truth in config so the chat-lock timing invariant (validateChatLockConfig)
 * reasons about the SAME worst-case hold the runner actually enforces. */
const KILL_GRACE_MS = INJECTOR_SIGKILL_GRACE_MS;

/**
 * Runs one bounded `claude -p --resume` turn. The env is refused before spawn
 * unless it passes the iron-rule guard for the profile's engine hosts (B-446).
 */
export async function defaultRunResumeTurn(params: ResumeTurnParams): Promise<ResumeTurnResult> {
  // The one claude the terminal runs, from the harness registry (T-1873); the
  // supervisor's own WORKFLOW_SUPERVISOR_CLAUDE_BIN (server env, absolute) still
  // wins, under the registry's override rules. Resolved at call time, before the
  // async guard, so the binary decision reads the env of the calling moment.
  let claudeBinary: string;
  try {
    claudeBinary = resolveHarnessBinaryWithOverride('claude', WORKFLOW_CLAUDE_BIN_ENV);
  } catch (error) {
    return refusedTurn(error instanceof Error ? error.message : String(error));
  }
  try {
    await assertClaudeSpawnEnvAllowed(params.env, {
      engineHosts: params.engineHosts ?? null,
      engineOrigins: params.engineOrigins ?? null,
      cwd: params.projectPath,
    });
  } catch (error) {
    const code = (error as { code?: string })?.code ?? 'ANTHROPIC_BASE_URL_NOT_ALLOWED';
    return refusedTurn(`refused by the routing guard: ${code}`);
  }
  return spawnResumeTurn(params, claudeBinary);
}

/** A turn that never started a child. */
function refusedTurn(error: string): ResumeTurnResult {
  return { ok: false, exitCode: null, timedOut: false, resultObj: null, error };
}

function spawnResumeTurn(params: ResumeTurnParams, claudeBinary: string): Promise<ResumeTurnResult> {
  return new Promise((resolve) => {
    // T-1749/ADR-159: a headless `claude -p --resume` is a claude harness spawn;
    // refuse (retryably) rather than run against a binary being replaced.
    if (isSpawnBlockedForRunProvider('claude')) {
      resolve({
        ok: false,
        exitCode: null,
        timedOut: false,
        resultObj: null,
        error: harnessUpdatingMessage('claude'),
      });
      return;
    }
    // ADR-219 ح-1: a hookless relay-mode spawn refuses inbound peers and loses the session tools.
    const relay = relayCliPolicy();
    const args: string[] = [
      '-r',
      params.conversationId,
      '--output-format',
      'json',
      '--append-system-prompt',
      params.systemFraming,
      ...(params.model ? ['--model', params.model] : []),
      // T-2071: explicit — the CLI's own default differs between versions.
      '--permission-mode',
      params.permissionMode,
      ...relay.settingsArgs,
      // Variadic — MUST be the last flag before the positional `-p <prompt>`.
      '--disallowed-tools',
      ...params.disallowedTools,
      ...relay.disallowedTools,
      '-p',
      params.prompt,
    ];

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;

    let child: ReturnType<typeof spawn>;
    // T-1749 item 6: this headless claude child never registers in the presence
    // run registry, so the harness-update live-session gate would not see it.
    // Track it explicitly for the child's whole life.
    const releaseLaunch = beginHarnessLaunch('claude');
    try {
      // T-2273: before this disabled launch is turned on, it must call prepareClaudeRedaction() first.
      child = spawn(claudeBinary, args, {
        cwd: params.projectPath,
        env: params.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      releaseLaunch();
      resolve({
        ok: false,
        exitCode: null,
        timedOut: false,
        resultObj: null,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const clearTimers = (): void => {
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
    };

    if (params.maxHoldMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* already gone */
        }
        hardTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }, KILL_GRACE_MS);
      }, params.maxHoldMs);
    }

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
      if (stdout.length > MAX_STDOUT_BYTES) {
        stdout = stdout.slice(-MAX_STDOUT_BYTES);
      }
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 8192) {
        stderr += d.toString('utf8');
      }
    });

    child.on('error', (err) => {
      clearTimers();
      releaseLaunch();
      resolve({ ok: false, exitCode: null, timedOut, resultObj: null, error: err.message });
    });

    child.on('close', (code) => {
      clearTimers();
      releaseLaunch();
      let resultObj: unknown = null;
      try {
        resultObj = JSON.parse(stdout);
      } catch {
        resultObj = { raw: stdout.slice(0, 4096) };
      }
      resolve({
        ok: code === 0 && !timedOut,
        exitCode: code,
        timedOut,
        resultObj,
        error: timedOut
          ? 'hold-cap timeout'
          : code !== 0
            ? stderr.slice(0, 1024) || `exit ${String(code)}`
            : undefined,
      });
    });
  });
}
