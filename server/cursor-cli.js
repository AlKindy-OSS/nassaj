import { spawn } from 'child_process';

import crossSpawn from 'cross-spawn';

import { withRuntimeInstructions as withCoordinationDirective } from './services/runtime-instructions.js';

import { notifyRunFailed, notifyRunStopped } from './services/notification-orchestrator.js';
import { sessionsService } from './modules/providers/services/sessions.service.js';
import { createTurnTimer, settleTurnTiming } from './modules/providers/services/turn-timing.service.js';
import { providerAuthService } from './modules/providers/services/provider-auth.service.js';
import { providerModelsService } from './modules/providers/services/provider-models.service.js';
import { createNormalizedMessage, stampCoordinatorId } from './shared/utils.js';
import { resolveHarnessBinary } from './shared/harness-binaries.js';
import { checkCwdExists, buildCwdMissingPayload } from './shared/cwd-check.js';
import { resolveProviderEnv } from './services/isolation/resolve-provider-env.js';
import { withAssistantImageDir } from './services/assistant-image-dir.js';
import { withDesignSkill } from './services/design-skill.js';
import { assertModelRunActor } from './services/isolation/credential-actor.js';
import { mapSpawnError } from './shared/spawn-error.js';
import { beginProviderRun } from './services/provider-run-presence.js';
import { resolveCagedLaunch } from './services/isolation/provider-cage-wiring.js';
import { beginHarnessLaunch, refuseSpawnIfHarnessUpdating } from './modules/providers/harness-update/spawn-admission.js';
import { participantsDb } from './modules/database/index.js';

// Use cross-spawn on Windows for better command execution
const spawnFunction = process.platform === 'win32' ? crossSpawn : spawn;

let activeCursorProcesses = new Map(); // Track active processes by session ID

const WORKSPACE_TRUST_PATTERNS = [
  /workspace trust required/i,
  /do you trust the contents of this directory/i,
  /working with untrusted contents/i,
  /pass --trust,\s*--yolo,\s*or -f/i
];

function isWorkspaceTrustPrompt(text = '') {
  if (!text || typeof text !== 'string') {
    return false;
  }

  return WORKSPACE_TRUST_PATTERNS.some((pattern) => pattern.test(text));
}

async function spawnCursor(command, options = {}, ws) {
  if (refuseSpawnIfHarnessUpdating('cursor', ws, {
    sessionId: options.sessionId,
    clientMsgId: options.clientMsgId,
  })) return;
  // B-31: verify the project directory exists before spawning Cursor.
  const cwdToCheck = options.cwd || options.projectPath;
  if (cwdToCheck) {
    const cwdCheck = await checkCwdExists(cwdToCheck);
    if (!cwdCheck.ok) {
      if (ws) {
        ws.send(createNormalizedMessage(
          buildCwdMissingPayload(cwdCheck.error, { sessionId: options.sessionId || null, provider: 'cursor' })
        ));
      }
      return;
    }
  }

  return new Promise(async (resolve, reject) => {
    const { sessionId, projectPath, cwd, resume, toolsSettings, skipPermissions, model, sessionSummary } = options;
    const resolvedModel = await providerModelsService.resolveResumeModel('cursor', sessionId, model);
    let capturedSessionId = sessionId; // Track session ID throughout the process
    // B-822: Cursor normalizes its assistant frames, so both the first sign of
    // model work and the final assistant id are observable. Cursor emits its
    // terminal frame twice (the `result` event and process close), so the
    // settled flag keeps the measurement to one write per run.
    const turnTimer = createTurnTimer();
    let lastAssistantMessageId = null;
    let timingSettled = false;
    let sessionCreatedSent = false; // Track if we've already sent session-created event
    let hasRetriedWithTrust = false;
    let settled = false;
    let participantRecorded = false;

    // Record the authenticated human who spawned this run once a session id is
    // known. Idempotent; skipped for unauthenticated runs (no ws.userId).
    const recordParticipant = (sid) => {
      if (participantRecorded || !sid || !ws?.userId) {
        return;
      }
      participantRecorded = true;
      participantsDb.recordSpawn(sid, ws.userId, {
        provider: 'cursor',
        projectPath: cwd || projectPath || process.cwd(),
      });
    };

    // Resumed sessions carry their id at spawn time.
    recordParticipant(capturedSessionId);

    // Use tools settings passed from frontend, or defaults
    const settings = toolsSettings || {
      allowedShellCommands: [],
      skipPermissions: false
    };

    // Build Cursor CLI command
    const baseArgs = [];

    // Build flags allowing both resume and prompt together (reply in existing session)
    // Treat presence of sessionId as intention to resume, regardless of resume flag
    if (sessionId) {
      baseArgs.push('--resume=' + sessionId);
    }

    if (command && command.trim()) {
      // Provide a prompt (works for both new and resumed sessions).
      // T-1315: مستوى تنسيق الجولة يركب هذه المطالبة — قناة cursor الوحيدة.
      // الإنفاذ نصّي؛ لا مفتاح عمقٍ موثَّقاً في cursor-agent.
      baseArgs.push('-p', withCoordinationDirective(command, options.coordinationLevel));

      // Model overrides are applied to both new and resumed sessions so a
      // session-scoped change request can take effect on the next turn.
      if (resolvedModel) {
        baseArgs.push('--model', resolvedModel);
      }

      // Request streaming JSON when we are providing a prompt
      baseArgs.push('--output-format', 'stream-json');
    }

    // Add skip permissions flag if enabled
    if (skipPermissions || settings.skipPermissions) {
      baseArgs.push('-f');
      console.log('Using -f flag (skip permissions)');
    }

    // Use cwd (actual project directory) instead of projectPath
    const workingDir = cwd || projectPath || process.cwd();

    // Store process reference for potential abort
    const processKey = capturedSessionId || Date.now().toString();

    const settleOnce = (callback) => {
      if (settled) {
        return;
      }
      settled = true;
      callback();
    };

    const runCursorProcess = (args, runReason = 'initial') => {
      const isTrustRetry = runReason === 'trust-retry';
      let runSawWorkspaceTrustPrompt = false;
      let stdoutLineBuffer = '';
      let terminalNotificationSent = false;

      const notifyTerminalState = ({ code = null, error = null } = {}) => {
        if (terminalNotificationSent) {
          return;
        }

        terminalNotificationSent = true;

        const finalSessionId = capturedSessionId || sessionId || processKey;
        if (code === 0 && !error) {
          notifyRunStopped({
            userId: ws?.userId || null,
            provider: 'cursor',
            sessionId: finalSessionId,
            sessionName: sessionSummary,
            stopReason: 'completed'
          });
          return;
        }

        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'cursor',
          sessionId: finalSessionId,
          sessionName: sessionSummary,
          error: error || `Cursor CLI exited with code ${code}`
        });
      };

      if (isTrustRetry) {
        console.log('Retrying Cursor CLI with --trust after workspace trust prompt');
      }

      const cursorBinary = resolveHarnessBinary('cursor');
      console.log('Spawning Cursor CLI:', cursorBinary, args.join(' '));
      console.log('Working directory:', workingDir);
      console.log('Session info - Input sessionId:', sessionId, 'Resume:', resume);

      // T-897: cage the cursor spawn behind NASSAJ_PROVIDER_CAGE (default OFF ⇒
      // launch returned unchanged; byte-identical to the previous spawn).
      const cursorLaunch = resolveCagedLaunch({
        userId: ws?.userId ?? null,
        provider: 'cursor',
        cmd: cursorBinary,
        args,
        cwd: workingDir,
      });
      // ADR-105 — cursor is the ONE provider whose spawn never passed through
      // resolveProviderEnv: it took `process.env` raw, so every member's turn ran
      // on the operator's cursor login with no policy able to see it, let alone
      // stop it. It has no isolation case to add today either (no per-user env
      // knob exists, and the CLI is not installed here), so the honest state is
      // refusal. The refusal lives at the SPAWN rather than in the UI, because
      // hiding a button leaves every other caller — a resumed session, an API
      // client — spawning exactly as before.
      const releaseHarnessLaunch = beginHarnessLaunch('cursor');
      let cursorProcess;
      try {
        cursorProcess = spawnFunction(cursorLaunch.cmd, cursorLaunch.args, {
          cwd: workingDir, stdio: ['pipe', 'pipe', 'pipe'],
          // T-2175: the same servable image dir a Claude spawn gets (B-1930).
          // T-2179: plus the pinned design skill folder.
          env: withDesignSkill(withAssistantImageDir(resolveProviderEnv(assertModelRunActor(ws?.userId), 'cursor', { ...process.env }), workingDir)),
        });
      } catch (error) {
        releaseHarnessLaunch();
        throw error;
      }

      activeCursorProcesses.set(processKey, cursorProcess);

      // B-395: register with the process monitor so a Cursor turn shows the same
      // "Running" badge / busy dot / active-conversations entry a Claude turn
      // does. Scoped to THIS spawn — the workspace-trust retry below re-enters
      // runCursorProcess and gets its own handle after this one is ended.
      const runPresence = beginProviderRun({
        provider: 'cursor',
        writer: ws,
        sessionId: capturedSessionId || sessionId || null,
        projectPath: workingDir,
        pid: cursorProcess.pid,
        launchReservation: releaseHarnessLaunch,
      });

      const shouldSuppressForTrustRetry = (text) => {
        if (hasRetriedWithTrust || args.includes('--trust')) {
          return false;
        }
        if (!isWorkspaceTrustPrompt(text)) {
          return false;
        }

        runSawWorkspaceTrustPrompt = true;
        return true;
      };

      /** One measurement per run, whichever terminal frame arrives first. */
      const settleCursorTurnTiming = (settleSessionId) => {
        if (timingSettled) return {};
        timingSettled = true;
        return settleTurnTiming({
          sessionId: settleSessionId,
          assistantMessageId: lastAssistantMessageId,
          startedAt: turnTimer.startedAt(),
          completedAt: new Date().toISOString(),
        });
      };

      const processCursorOutputLine = (line) => {
        if (ws?.isRunOutputRevoked?.()) return;
        if (!line || !line.trim()) {
          return;
        }

        try {
          const response = JSON.parse(line);

          // Handle different message types
          switch (response.type) {
            case 'system':
              if (response.subtype === 'init') {
                // Capture session ID
                if (response.session_id && !capturedSessionId) {
                  capturedSessionId = response.session_id;
                  recordParticipant(capturedSessionId);

                  // Update process key with captured session ID
                  if (processKey !== capturedSessionId) {
                    activeCursorProcesses.delete(processKey);
                    activeCursorProcesses.set(capturedSessionId, cursorProcess);
                  }
                  // B-395: move the badge off the temporary key.
                  runPresence.rekey(capturedSessionId);

                  // Set session ID on writer (for API endpoint compatibility)
                  if (ws.setSessionId && typeof ws.setSessionId === 'function') {
                    ws.setSessionId(capturedSessionId);
                  }

                  // Send session-created event only once for new sessions
                  if (!sessionId && !sessionCreatedSent) {
                    sessionCreatedSent = true;
                    ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, model: response.model, cwd: response.cwd, sessionId: capturedSessionId, provider: 'cursor' }));
                  }
                }

                // System info — no longer needed by the frontend (session-lifecycle 'created' handles nav).
              }
              break;

            case 'user':
              // User messages are not displayed in the UI — skip.
              break;

            case 'assistant':
              // Accumulate assistant message chunks
              if (response.message && response.message.content && response.message.content.length > 0) {
                turnTimer.markModelActivity();
                const normalized = sessionsService.normalizeMessage('cursor', response, capturedSessionId || sessionId || null);
                // Coordinator attribution (B-MU-UX-FIX-ASSISTANT-AUTHOR).
                for (const msg of normalized) {
                  if (msg.kind === 'text' && msg.role === 'assistant' && msg.content?.trim()) {
                    lastAssistantMessageId = msg.id;
                  }
                  ws.send(stampCoordinatorId(msg, ws?.userId));
                }
              }
              break;

            case 'result': {
              // Session complete — send stream end + lifecycle complete with result payload
              const resultText = typeof response.result === 'string' ? response.result : '';
              const durableTiming = response.subtype === 'success'
                ? settleCursorTurnTiming(capturedSessionId || sessionId)
                : {};
              ws.send(createNormalizedMessage({
                kind: 'complete',
                exitCode: response.subtype === 'success' ? 0 : 1,
                resultText,
                isError: response.subtype !== 'success',
                sessionId: capturedSessionId || sessionId, provider: 'cursor',
                ...durableTiming,
              }));
              break;
            }

            default:
              // Unknown message types — ignore.
          }
        } catch (parseError) {
          if (shouldSuppressForTrustRetry(line)) {
            return;
          }

          // If not JSON, send as stream delta via adapter
          const normalized = sessionsService.normalizeMessage('cursor', line, capturedSessionId || sessionId || null);
          // Coordinator attribution (B-MU-UX-FIX-ASSISTANT-AUTHOR).
          for (const msg of normalized) ws.send(stampCoordinatorId(msg, ws?.userId));
        }
      };

      // Handle stdout (streaming JSON responses)
      cursorProcess.stdout.on('data', (data) => {
        const rawOutput = data.toString();

        // Stream chunks can split JSON objects across packets; keep trailing partial line.
        stdoutLineBuffer += rawOutput;
        const completeLines = stdoutLineBuffer.split(/\r?\n/);
        stdoutLineBuffer = completeLines.pop() || '';

        completeLines.forEach((line) => {
          processCursorOutputLine(line.trim());
        });
      });

      // Handle stderr
      cursorProcess.stderr.on('data', (data) => {
        const stderrText = data.toString();
        console.error('Cursor CLI stderr:', stderrText);

        if (shouldSuppressForTrustRetry(stderrText)) {
          return;
        }

        ws.send(createNormalizedMessage({ kind: 'error', content: stderrText, sessionId: capturedSessionId || sessionId || null, provider: 'cursor' }));
      });

      // Handle process completion
      cursorProcess.on('close', async (code) => {
        if (cursorProcess.__aborted && code === 0) code = 1;
        // B-395: the child is gone — clear the badge here rather than in
        // notifyTerminalState, because the workspace-trust retry below returns
        // early without notifying and would otherwise strand it.
        runPresence.end();
        const finalSessionId = capturedSessionId || sessionId || processKey;
        activeCursorProcesses.delete(finalSessionId);

        // Flush any final unterminated stdout line before completion handling.
        if (stdoutLineBuffer.trim() && !ws?.isRunOutputRevoked?.()) {
          processCursorOutputLine(stdoutLineBuffer.trim());
          stdoutLineBuffer = '';
        }

        if (
          runSawWorkspaceTrustPrompt &&
          code !== 0 &&
          !hasRetriedWithTrust &&
          !ws?.runFenceRevoked &&
          !args.includes('--trust')
        ) {
          hasRetriedWithTrust = true;
          runCursorProcess([...args, '--trust'], 'trust-retry');
          return;
        }

        const durableTiming = code === 0 ? settleCursorTurnTiming(finalSessionId) : {};
        ws.send(createNormalizedMessage({ kind: 'complete', exitCode: code, isNewSession: !sessionId && !!command, sessionId: finalSessionId, provider: 'cursor', ...durableTiming }));

        if (code === 0) {
          notifyTerminalState({ code });
          settleOnce(() => resolve());
        } else {
          notifyTerminalState({ code });
          settleOnce(() => reject(new Error(`Cursor CLI exited with code ${code}`)));
        }
      });

      // Handle process errors
      cursorProcess.on('error', async (error) => {
        runPresence.end(); // B-395 (idempotent; 'close' may not follow a spawn error)
        if (cursorProcess.__aborted) return;
        console.error('Cursor CLI process error:', error);

        // Clean up process reference on error
        const finalSessionId = capturedSessionId || sessionId || processKey;
        activeCursorProcesses.delete(finalSessionId);

        // B-32: map spawn errors to structured codes.
        const installed = await providerAuthService.isProviderInstalled('cursor');
        let errorCode;
        let errorContent;
        if (!installed) {
          errorCode = 'cli_not_installed';
          errorContent = 'Cursor CLI is not installed. Please install it from https://cursor.com';
        } else {
          const mapped = mapSpawnError(error);
          errorCode = mapped.code;
          errorContent = mapped.fallbackMessage;
        }

        ws.send(createNormalizedMessage({
          kind: 'error',
          code: errorCode,
          content: errorContent,
          sessionId: capturedSessionId || sessionId || null,
          provider: 'cursor',
        }));
        notifyTerminalState({ error });

        settleOnce(() => reject(error));
      });

      // Close stdin since Cursor doesn't need interactive input
      cursorProcess.stdin.end();
    };

    // T-1854 (qa H1b): the only await is above; spawn follows synchronously.
    if (ws?.runFenceRevoked) {
      settleOnce(() => resolve());
      return;
    }
    runCursorProcess(baseArgs, 'initial');
  });
}

function abortCursorSession(sessionId) {
  const process = activeCursorProcesses.get(sessionId);
  if (process) {
    console.log(`Aborting Cursor session: ${sessionId}`);
    // B-40d: mark as aborted so close/error handlers skip redundant work.
    process.__aborted = true;
    process.kill('SIGTERM');
    activeCursorProcesses.delete(sessionId);
    return true;
  }
  return false;
}

function isCursorSessionActive(sessionId) {
  return activeCursorProcesses.has(sessionId);
}

function getActiveCursorSessions() {
  return Array.from(activeCursorProcesses.keys());
}

export {
  spawnCursor,
  abortCursorSession,
  isCursorSessionActive,
  getActiveCursorSessions
};
