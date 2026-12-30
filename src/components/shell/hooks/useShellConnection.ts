import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
// The app's configured singleton (src/i18n/config.js); importing the config here
// would initialise react-i18next inside every consumer's module graph.
import i18n from 'i18next';

import { sanitizeTerminalText } from '../../../../shared/terminalText';
import type { Project, ProjectSession } from '../../../types/app';
import { isIdentityRevocationClose } from '../../auth/accountIdentityBarrier';
import { handleIdentityRevocation } from '../../auth/bearerRevocation';
import type { OneShotFrame, ShellErrorInfo } from '../types/types';
import { createCodexDeviceCodeReader } from '../utils/auth';
import { TERMINAL_INIT_DELAY_MS } from '../constants/constants';
import { getShellWebSocketUrl, parseShellMessage, sendSocketMessage } from '../utils/socket';
import { resolveHarness } from '../../../stores/harnessAvailabilityStore';
import {
  MAX_RECONNECT_ATTEMPTS,
  computeBackoffDelay,
  isFinalShellRefusalClose,
  isIntentionalShellClose,
  isOneShotRefusalCode,
  ONESHOT_CAPTURE_UNAVAILABLE_CODE,
  shouldRetryReconnect,
  UPDATE_TERMINALS_CLOSED_REASON,
} from '../utils/reconnect';

const ANSI_ESCAPE_REGEX =
  /(?:\u001B\[[0-?]*[ -/]*[@-~]|\u009B[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u009D[^\u0007\u009C]*(?:\u0007|\u009C)|\u001B[PX^_][^\u001B]*\u001B\\|[\u0090\u0098\u009E\u009F][^\u009C]*\u009C|\u001B[@-Z\\-_])/g;
const PROCESS_EXIT_REGEX = /Process exited with code (\d+)/;

/** Shape of every server shell `errorCode` (B-1839); anything else is never used as an i18n key. */
export const SHELL_ERROR_CODE_PATTERN = /^[a-z0-9_]{1,64}$/;

/**
 * Localised replacement for a server error `output` frame (B-1832).
 *
 * @param errorCode The frame's `errorCode`, if any.
 * @returns The red, sanitised line to write, or `null` to keep the server `data`.
 */
function translateShellErrorFrame(errorCode: unknown): string | null {
  if (typeof errorCode !== 'string' || !SHELL_ERROR_CODE_PATTERN.test(errorCode)) return null;
  const key = `terminals:shellErrors.${errorCode}`;
  if (!i18n.exists(key)) return null;
  const text = sanitizeTerminalText(String(i18n.t(key)));
  return `\r\n\u001b[31m${text} [${errorCode}]\u001b[0m\r\n`;
}
/**
 * Fallback for an `error` frame that carries no text. The server has six of
 * them and any of them used to be swallowed here, leaving a black pane; a
 * generic line is still infinitely more than silence. Kept ASCII: xterm does no
 * bidi shaping, so Arabic belongs in the surrounding React UI, not in the pty
 * pane. The localized copy lives in ProviderLoginTerminal.
 */
const SHELL_ERROR_FALLBACK_TEXT = 'The server refused this shell (no details provided).';

type UseShellConnectionOptions = {
  wsRef: MutableRefObject<WebSocket | null>;
  terminalRef: MutableRefObject<Terminal | null>;
  fitAddonRef: MutableRefObject<FitAddon | null>;
  selectedProjectRef: MutableRefObject<Project | null | undefined>;
  selectedSessionRef: MutableRefObject<ProjectSession | null | undefined>;
  initialCommandRef: MutableRefObject<string | null | undefined>;
  isPlainShellRef: MutableRefObject<boolean>;
  credentialId?: string;
  onDeviceCode?: (code: string | null) => void;
  /**
   * Optional explicit provider for the PTY init message. When set (e.g. 'agy'),
   * it overrides the default provider resolution so a command-driven plain
   * shell still declares its provider to the backend, which uses it to apply
   * per-user credential isolation (resolveProviderEnv → isolated HOME). Without
   * this, a plain-shell command would report provider 'plain-shell' and skip
   * agy isolation entirely.
   */
  providerOverrideRef?: MutableRefObject<string | null | undefined>;
  onProcessCompleteRef: MutableRefObject<((exitCode: number) => void) | null | undefined>;
  /**
   * The single sink for the server refusal state: an `error` frame pushes the
   * refusal, and this hook pushes `null` back the moment the refusal is proven
   * stale (a socket opened, or the PTY produced output after it). Deliberately
   * separate from onProcessCompleteRef: a refusal is not a process exit, and
   * routing it there would make the caller close the run on a bogus exit code.
   */
  onShellErrorRef?: MutableRefObject<
    ((error: ShellErrorInfo | null) => void) | null | undefined
  >;
  /**
   * T-2037: the one-shot run this shell is bound to (null for every other
   * shell). Re-sent unchanged on every init so a reconnect or remount can only
   * re-attach; see ShellInitMessage.runId.
   */
  oneShotRunIdRef?: MutableRefObject<string | null | undefined>;
  onOneShotFrameRef?: MutableRefObject<((frame: OneShotFrame) => void) | null | undefined>;
  /** Grants the single launching init of a run; absent/false → attach-only. */
  claimOneShotLaunchRef?: MutableRefObject<((runId: string) => boolean) | null | undefined>;
  isInitialized: boolean;
  autoConnect: boolean;
  closeSocket: () => void;
  clearTerminalScreen: () => void;
  setAuthUrl: (nextAuthUrl: string) => void;
  onOutputRef?: MutableRefObject<(() => void) | null>;
};

type UseShellConnectionResult = {
  isConnected: boolean;
  isConnecting: boolean;
  /** True while an abnormal drop is being auto re-attached (backoff in flight). */
  isReconnecting: boolean;
  /** True after the owner closed this shell to install an update (B-1448). */
  closedForUpdate: boolean;
  /** True once a server on Windows said that agents typed here see secrets. */
  secretsNotHidden: boolean;
  closeSocket: () => void;
  connectToShell: (options?: { forceRestart?: boolean }) => void;
  disconnectFromShell: (options?: { suppressAutoConnect?: boolean }) => void;
};

export function useShellConnection({
  wsRef,
  terminalRef,
  fitAddonRef,
  selectedProjectRef,
  selectedSessionRef,
  initialCommandRef,
  isPlainShellRef,
  providerOverrideRef,
  credentialId,
  onDeviceCode,
  onProcessCompleteRef,
  onShellErrorRef,
  oneShotRunIdRef,
  onOneShotFrameRef,
  claimOneShotLaunchRef,
  isInitialized,
  autoConnect,
  closeSocket,
  clearTerminalScreen,
  setAuthUrl,
  onOutputRef,
}: UseShellConnectionOptions): UseShellConnectionResult {
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [closedForUpdate, setClosedForUpdate] = useState(false);
  const [secretsNotHidden, setSecretsNotHidden] = useState(false);
  const connectingRef = useRef(false);
  const forceRestartOnInitRef = useRef(false);
  const suppressAutoConnectRef = useRef(false);
  // A replaced login or a failed save is final, even if the CLI exited with zero.
  // Only a deliberate Retry remounts the terminal and starts another login.
  const loginEnded = useRef(false);
  // Identity-barrier transitions dispatch `auth:identity-changing` on EVERY
  // non-stable phase (both 'changing' and 'committed' — accountIdentityBarrier.ts
  // applySnapshot), so ONE revocation cycle fires the event twice. Without this
  // guard `disconnectForIdentityChange` below runs disconnectFromShell() twice,
  // double-clearing the terminal pane for a single 4401 close (B-1344).
  const identityDisconnectedRef = useRef(false);
  // Backoff bookkeeping for auto re-attach after an abnormal drop.
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  // Set for the one connect that follows a drop, so `onopen` knows to wipe the
  // pane before the server replays its buffer (avoids duplicated output).
  const isReconnectAttemptRef = useRef(false);
  // Holds the latest connect fn so the backoff timer never calls a stale closure.
  const connectWebSocketRef = useRef<((locked?: boolean) => void) | null>(null);
  // True between a server `error` frame and the next proof that the shell is
  // actually alive (socket open / PTY output). It drives two decisions: clearing
  // the refusal for the consumer, and refusing to auto-reconnect over the
  // banner that carries the only reason the user will ever see.
  const hasShellErrorRef = useRef(false);
  // T-2037: a one-shot run that finished or was refused is settled for good —
  // no close after that point may re-attach, and no auto-connect may re-init.
  const oneShotSettledRef = useRef(false);

  const clearShellError = useCallback(() => {
    if (!hasShellErrorRef.current) {
      return;
    }
    hasShellErrorRef.current = false;
    onShellErrorRef?.current?.(null);
  }, [onShellErrorRef]);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const handleProcessCompletion = useCallback(
    (output: string) => {
      if (!isPlainShellRef.current || !onProcessCompleteRef.current) {
        return;
      }

      const sanitizedOutput = output.replace(ANSI_ESCAPE_REGEX, '');
      const cleanOutput = sanitizedOutput;
      if (cleanOutput.includes('Process exited with code 0')) {
        onProcessCompleteRef.current(0);
        return;
      }

      const match = cleanOutput.match(PROCESS_EXIT_REGEX);
      if (!match) {
        return;
      }

      const exitCode = Number.parseInt(match[1], 10);
      if (!Number.isNaN(exitCode) && exitCode !== 0) {
        onProcessCompleteRef.current(exitCode);
      }
    },
    [isPlainShellRef, onProcessCompleteRef],
  );

  const handleSocketMessage = useCallback(
    (rawPayload: string, readDeviceCode?: (chunk: string) => void) => {
      const message = parseShellMessage(rawPayload);
      if (!message) {
        console.error('[Shell] Error handling WebSocket message:', rawPayload);
        return;
      }

      if (message.type === 'output') {
        if (loginEnded.current) return;
        // Output after a refusal proves the PTY is alive after all (the update
        // gate reopened, the retry landed): the banner has outlived its truth.
        clearShellError();
        const output = typeof message.data === 'string' ? message.data : '';
        if (!message.errorCode) readDeviceCode?.(output);
        handleProcessCompletion(output);
        terminalRef.current?.write(translateShellErrorFrame(message.errorCode) ?? output);
        onOutputRef?.current?.();
        return;
      }

      // A server refusal. The mirror hook (terminals/useTerminalConnection)
      // surfaces this frame as UI state (without its `code`, and without
      // writing to the pane); this hook used to drop it on the floor entirely,
      // which is exactly how a failed provider login became a silent black
      // pane. Neither a process completion nor a reconnect trigger.
      if (
        message.type === 'error' &&
        message.code === ONESHOT_CAPTURE_UNAVAILABLE_CODE &&
        oneShotRunIdRef?.current
      ) {
        // Only the attach request failed; the run, the pane and the socket
        // are untouched, so this is neither a banner nor a refusal.
        onOneShotFrameRef?.current?.({
          type: 'oneshot_capture_unavailable',
          runId: oneShotRunIdRef.current,
        });
        return;
      }

      if (message.type === 'error') {
        const rawText = typeof message.message === 'string' ? message.message.trim() : '';
        const rawCode = typeof message.code === 'string' ? message.code.trim() : '';
        const text = rawText || SHELL_ERROR_FALLBACK_TEXT;
        const code = rawCode || null;
        // Both halves are server-provided, so both are stripped of anything the
        // pane would execute — today all six server messages are constants, but
        // the first interpolated value would otherwise be an OSC/CSI injection
        // straight into the terminal (B-1253 M-3). The colour codes go on AFTER
        // sanitising, so the only escapes written here are the two this line owns.
        const suffix = code ? ` [${sanitizeTerminalText(code)}]` : '';
        // Bold yellow, on its own lines, so it cannot be mistaken for CLI output.
        terminalRef.current?.write(
          `\r\n\u001b[1;33m${sanitizeTerminalText(text)}${suffix}\u001b[0m\r\n`,
        );
        hasShellErrorRef.current = true;
        if ((credentialId && code === 'CREDENTIAL_NOT_LINKED') ||
            (onDeviceCode && code === 'CREDENTIAL_LOGIN_REPLACED')) {
          loginEnded.current = true;
          suppressAutoConnectRef.current = true;
          clearReconnectTimer();
        }
        if (code === UPDATE_TERMINALS_CLOSED_REASON) {
          setClosedForUpdate(true);
        }
        if (oneShotRunIdRef?.current && isOneShotRefusalCode(rawCode)) {
          // Final for a one-shot (T-2037): disarm every path back to an init
          // before the 4403 close even lands.
          oneShotSettledRef.current = true;
          suppressAutoConnectRef.current = true;
          clearReconnectTimer();
        }
        onShellErrorRef?.current?.({ message: text, code });
        return;
      }

      if (message.type === 'secrets_not_hidden') {
        setSecretsNotHidden(true);
        return;
      }

      if (message.type === 'oneshot_finished' || message.type === 'oneshot_capture') {
        const frame = toOneShotFrame(message, oneShotRunIdRef?.current);
        if (!frame) return;
        if (frame.type === 'oneshot_finished') {
          oneShotSettledRef.current = true;
          suppressAutoConnectRef.current = true;
        }
        onOneShotFrameRef?.current?.(frame);
        return;
      }

      if (message.type === 'auth_url' || message.type === 'url_open') {
        const nextAuthUrl = typeof message.url === 'string' ? message.url : '';
        if (nextAuthUrl) {
          setAuthUrl(nextAuthUrl);
        }
      }
    },
    [
      clearReconnectTimer,
      clearShellError,
      credentialId,
      handleProcessCompletion,
      onDeviceCode,
      onOneShotFrameRef,
      onOutputRef,
      onShellErrorRef,
      oneShotRunIdRef,
      setAuthUrl,
      terminalRef,
    ],
  );

  const scheduleReconnect = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      return;
    }
    if (!shouldRetryReconnect(reconnectAttemptsRef.current, MAX_RECONNECT_ATTEMPTS)) {
      // Give up: drop to the manual connect overlay and stop retrying. Suppress
      // auto-connect so it does not immediately restart the storm; the user's
      // Connect/Restart action re-arms it.
      reconnectAttemptsRef.current = 0;
      suppressAutoConnectRef.current = true;
      isReconnectAttemptRef.current = false;
      setIsReconnecting(false);
      clearTerminalScreen();
      return;
    }

    const attempt = reconnectAttemptsRef.current;
    reconnectAttemptsRef.current = attempt + 1;
    const delay = computeBackoffDelay(attempt);
    setIsReconnecting(true);

    reconnectTimerRef.current = window.setTimeout(() => {
      reconnectTimerRef.current = null;
      // Bail if the view was torn down or a deliberate disconnect landed while
      // we were waiting out the backoff.
      if (suppressAutoConnectRef.current || !terminalRef.current) {
        setIsReconnecting(false);
        return;
      }
      // Re-attach (never forceRestart): we want the live PTY, not a fresh shell.
      isReconnectAttemptRef.current = true;
      forceRestartOnInitRef.current = false;
      connectingRef.current = true;
      setIsConnecting(true);
      connectWebSocketRef.current?.(true);
    }, delay);
  }, [clearTerminalScreen, terminalRef]);

  const connectWebSocket = useCallback(
    (isConnectionLocked = false) => {
      if ((connectingRef.current && !isConnectionLocked) || isConnecting || isConnected) {
        return;
      }

      try {
        const wsUrl = getShellWebSocketUrl();
        if (!wsUrl) {
          connectingRef.current = false;
          setIsConnecting(false);
          return;
        }

        connectingRef.current = true;

        const socket = new WebSocket(wsUrl);
        wsRef.current = socket;

        socket.onopen = () => {
          setIsConnected(true);
          setIsConnecting(false);
          setIsReconnecting(false);
          connectingRef.current = false;
          // A live socket clears the backoff; the next drop starts fresh.
          reconnectAttemptsRef.current = 0;
          clearReconnectTimer();
          setAuthUrl('');
          // A DELIBERATE connect (user pressed Connect/Retry, or the view
          // mounted) supersedes the previous refusal: the user asked for a
          // fresh start. An AUTOMATIC re-attach does not — an open socket
          // proves nothing about the update gate, which answers `init` either
          // with output (it reopened: the banner is stale and the output
          // branch clears it) or with a fresh `error` frame (still closed).
          // Clearing here would blank the only explanation on screen for the
          // round-trip and then flash it back.
          if (!isReconnectAttemptRef.current) {
            clearShellError();
            setClosedForUpdate(false);
          }

          window.setTimeout(() => {
            const currentTerminal = terminalRef.current;
            const currentFitAddon = fitAddonRef.current;
            const currentProject = selectedProjectRef.current;
            if (!currentTerminal || !currentFitAddon || !currentProject) {
              return;
            }

            // On a re-attach the server replays the whole session buffer, so wipe
            // the pane first (only now that the socket is up, never before) to
            // keep the replay from stacking under the stale output.
            if (isReconnectAttemptRef.current) {
              isReconnectAttemptRef.current = false;
              clearTerminalScreen();
            }

            currentFitAddon.fit();
            const forceRestart = forceRestartOnInitRef.current;
            forceRestartOnInitRef.current = false;

            const oneShotRunId = oneShotRunIdRef?.current;
            if (oneShotRunId) {
              // T-2037: the same runId on every init, never forceRestart. Only
              // the first init of a run submitted in this page lifetime carries
              // the command; every other one (reconnect, remount, Connect,
              // restored run) is attach-only — no stale replay is possible.
              const launch = claimOneShotLaunchRef?.current?.(oneShotRunId) === true;
              sendSocketMessage(socket, {
                type: 'init',
                projectPath: currentProject.fullPath || currentProject.path || '',
                sessionId: null,
                hasSession: false,
                provider: 'plain-shell',
                cols: currentTerminal.cols,
                rows: currentTerminal.rows,
                initialCommand: launch ? initialCommandRef.current : undefined,
                isPlainShell: true,
                runId: oneShotRunId,
                origin: 'composer_shell',
                ...(launch ? {} : { attachOnly: true as const }),
              });
              return;
            }

            sendSocketMessage(socket, {
              type: 'init',
              projectPath: currentProject.fullPath || currentProject.path || '',
              sessionId: isPlainShellRef.current ? null : selectedSessionRef.current?.id || null,
              hasSession: isPlainShellRef.current ? false : Boolean(selectedSessionRef.current),
              // An explicit override (e.g. 'agy') always wins, even for a
              // command-driven plain shell: the backend needs the real provider
              // to apply per-user credential isolation. Otherwise: plain-shell,
              // else the session's provider, else the server default (T-2236).
              provider:
                providerOverrideRef?.current ||
                (isPlainShellRef.current
                  ? 'plain-shell'
                  : resolveHarness(selectedSessionRef.current?.__provider)),
              cols: currentTerminal.cols,
              rows: currentTerminal.rows,
              initialCommand: initialCommandRef.current,
              isPlainShell: isPlainShellRef.current,
              ...(credentialId !== undefined ? { credentialId } : {}),
              forceRestart,
            });
          }, TERMINAL_INIT_DELAY_MS);
        };

        // Only the dedicated login UI supplies this sink. A reconnect must
        // never complete a partial prompt from an earlier socket.
        const readDeviceCode = onDeviceCode && createCodexDeviceCodeReader(onDeviceCode);
        socket.onmessage = (event) => {
          if (wsRef.current !== socket) return;
          const rawPayload = typeof event.data === 'string' ? event.data : String(event.data ?? '');
          handleSocketMessage(rawPayload, readDeviceCode);
        };

        socket.onclose = (event) => {
          // Stale close from a socket we already replaced or deliberately tore
          // down: closeSocket() nulls wsRef before closing, and a reconnect
          // swaps in a new socket — either way this one is no longer current, so
          // ignore its teardown entirely (prevents a spurious reconnect).
          if (wsRef.current !== socket) {
            return;
          }
          wsRef.current = null;
          onDeviceCode?.(null);
          setIsConnected(false);
          setIsConnecting(false);
          connectingRef.current = false;

          if (isIdentityRevocationClose(event.code)) {
            suppressAutoConnectRef.current = true;
            clearReconnectTimer();
            handleIdentityRevocation();
            return;
          }

          // An outright refusal (4401 auth / 4403 role / 4404 project): the
          // server states the reason in an `error` frame and closes at once.
          // The generic classifier would read these non-1000 codes as abnormal
          // and re-attach, and the re-attach wipes the pane (server buffer
          // replay) — erasing the only explanation the user gets, once per
          // attempt, ending in the same black pane this fix removes. Retrying
          // cannot fix an auth/role/visibility refusal, so: no reconnect, no
          // wipe, banner stays.
          //
          // The condition is the CLOSE CODE, never "an error frame arrived":
          // the update gate also refuses with an `error` frame but leaves the
          // socket open for a later retry, and a gate closure travels with a
          // server restart — so a 1006 that lands after a gate banner must
          // still re-attach, or the release that fixes the terminal would
          // strand it after every update.
          if (oneShotRunIdRef?.current && oneShotSettledRef.current) {
            // A finished or refused one-shot: keep its output on screen and
            // never re-attach (T-2037 — no unrequested re-execution path).
            setIsReconnecting(false);
            clearReconnectTimer();
            reconnectAttemptsRef.current = 0;
            suppressAutoConnectRef.current = true;
            return;
          }

          if (isFinalShellRefusalClose(event.code)) {
            if (event.reason === UPDATE_TERMINALS_CLOSED_REASON) {
              setClosedForUpdate(true);
            }
            setIsReconnecting(false);
            clearReconnectTimer();
            reconnectAttemptsRef.current = 0;
            // Also disarm auto-connect, or the mount-level effect would re-open
            // the socket the instant the close lands and loop the same refusal
            // forever. The user's explicit Connect/Retry re-arms it.
            suppressAutoConnectRef.current = true;
            return;
          }

          const intentional = isIntentionalShellClose(
            event.code,
            suppressAutoConnectRef.current,
          );
          const terminalAlive = Boolean(terminalRef.current);

          if (intentional || !terminalAlive) {
            // User-driven disconnect / clean close / unmounted view: stop and
            // wipe, matching the original behaviour.
            setIsReconnecting(false);
            clearReconnectTimer();
            reconnectAttemptsRef.current = 0;
            clearTerminalScreen();
            return;
          }

          // Abnormal drop (1006 keepalive / sleep / transient network) while the
          // terminal is still open: re-attach to the same project/session PTY,
          // which the server keeps alive and whose buffer it replays on init.
          scheduleReconnect();
        };

        socket.onerror = () => {
          setIsConnected(false);
          setIsConnecting(false);
          connectingRef.current = false;
        };
      } catch {
        setIsConnected(false);
        setIsConnecting(false);
        connectingRef.current = false;
        forceRestartOnInitRef.current = false;
      }
    },
    [
      clearReconnectTimer,
      clearShellError,
      clearTerminalScreen,
      fitAddonRef,
      handleSocketMessage,
      initialCommandRef,
      isConnected,
      isConnecting,
      isPlainShellRef,
      oneShotRunIdRef,
      claimOneShotLaunchRef,
      providerOverrideRef,
      credentialId,
      onDeviceCode,
      scheduleReconnect,
      selectedProjectRef,
      selectedSessionRef,
      setAuthUrl,
      terminalRef,
      wsRef,
    ],
  );

  // Keep the ref pointing at the latest connect fn so the backoff timer, which
  // is scheduled ahead of time, never fires a stale closure.
  useEffect(() => {
    connectWebSocketRef.current = connectWebSocket;
  }, [connectWebSocket]);

  const connectToShell = useCallback((options?: { forceRestart?: boolean }) => {
    if (loginEnded.current || !isInitialized || isConnected || isConnecting || connectingRef.current) {
      return;
    }
    // A settled one-shot (finished/refused) is never re-initialised from here.
    if (oneShotRunIdRef?.current && oneShotSettledRef.current) {
      return;
    }

    // A deliberate connect supersedes any pending auto re-attach.
    clearReconnectTimer();
    reconnectAttemptsRef.current = 0;
    isReconnectAttemptRef.current = false;
    setIsReconnecting(false);
    // A one-shot never restarts: the init always re-attaches to its runId.
    forceRestartOnInitRef.current = oneShotRunIdRef?.current ? false : Boolean(options?.forceRestart);
    suppressAutoConnectRef.current = false;
    connectingRef.current = true;
    setIsConnecting(true);
    connectWebSocket(true);
  }, [clearReconnectTimer, connectWebSocket, isConnected, isConnecting, isInitialized, oneShotRunIdRef]);

  const disconnectFromShell = useCallback((options?: { suppressAutoConnect?: boolean }) => {
    if (options?.suppressAutoConnect) {
      suppressAutoConnectRef.current = true;
    }

    // A deliberate disconnect cancels any in-flight auto re-attach.
    clearReconnectTimer();
    reconnectAttemptsRef.current = 0;
    isReconnectAttemptRef.current = false;
    setIsReconnecting(false);
    closeSocket();
    onDeviceCode?.(null);
    clearTerminalScreen();
    setIsConnected(false);
    setIsConnecting(false);
    connectingRef.current = false;
    forceRestartOnInitRef.current = false;
    setAuthUrl('');
    // A deliberate teardown wipes the pane, so the banner goes with it.
    clearShellError();
  }, [clearReconnectTimer, clearShellError, clearTerminalScreen, closeSocket, onDeviceCode, setAuthUrl]);

  useEffect(() => {
    const disconnectForIdentityChange = () => {
      if (identityDisconnectedRef.current) return;
      identityDisconnectedRef.current = true;
      disconnectFromShell({ suppressAutoConnect: true });
    };
    const resumeAfterIdentityChange = (event: Event) => {
      const phase = (event as CustomEvent<{ phase?: string }>).detail?.phase;
      if (phase !== 'stable') return;
      identityDisconnectedRef.current = false;
      suppressAutoConnectRef.current = false;
      if (autoConnect) connectToShell();
    };
    window.addEventListener('auth:identity-changing', disconnectForIdentityChange);
    window.addEventListener('auth:identity-barrier', resumeAfterIdentityChange);
    return () => {
      window.removeEventListener('auth:identity-changing', disconnectForIdentityChange);
      window.removeEventListener('auth:identity-barrier', resumeAfterIdentityChange);
    };
  }, [autoConnect, connectToShell, disconnectFromShell]);

  useEffect(() => {
    if (
      !autoConnect ||
      suppressAutoConnectRef.current ||
      !isInitialized ||
      isConnecting ||
      isConnected ||
      // A backoff cycle owns the connection lifecycle; don't race it.
      isReconnecting
    ) {
      return;
    }

    connectToShell();
  }, [autoConnect, connectToShell, isConnected, isConnecting, isInitialized, isReconnecting]);

  // Cancel any pending re-attach when the hook unmounts.
  useEffect(() => clearReconnectTimer, [clearReconnectTimer]);

  return {
    isConnected,
    isConnecting,
    isReconnecting,
    closedForUpdate,
    secretsNotHidden,
    closeSocket,
    connectToShell,
    disconnectFromShell,
  };
}

/**
 * Narrows a raw `oneshot_*` frame to the typed shape, and drops any frame for a
 * run other than the one this shell is bound to (a stale socket's replay).
 */
function toOneShotFrame(
  message: { type: string; [key: string]: unknown },
  boundRunId: string | null | undefined,
): OneShotFrame | null {
  // The server echoes the runId lowercased; ours is a lowercase UUID already.
  if (
    !boundRunId ||
    typeof message.runId !== 'string' ||
    message.runId.toLowerCase() !== boundRunId.toLowerCase()
  ) {
    return null;
  }
  const exitCode = typeof message.exitCode === 'number' ? message.exitCode : null;
  if (message.type === 'oneshot_finished') {
    // Outcome flags are copied only when true, so a plain finish stays plain.
    return {
      type: 'oneshot_finished',
      runId: boundRunId,
      exitCode,
      ...(message.interrupted === true ? { interrupted: true as const } : {}),
      ...(message.unknown === true ? { unknown: true as const } : {}),
      ...(message.refused === true ? { refused: true as const } : {}),
    };
  }
  return {
    type: 'oneshot_capture',
    runId: boundRunId,
    text: typeof message.text === 'string' ? message.text : '',
    truncated: message.truncated === true,
    exitCode,
  };
}
