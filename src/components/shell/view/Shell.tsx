// design-ok-file: سطح الطرفية داكن في الوضعين — لوحة xterm لها ثيمها الخاص، وتلوينها بأصناف السطح يفصلها عن محتواها.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { Project, ProjectSession } from '../../../types/app';
import type { OneShotFrame, ShellErrorInfo } from '../types/types';
import { registerOneShotCaptureSender } from '../oneShot/oneShotRunsStore';
import { isOneShotRefusalCode } from '../utils/reconnect';
import {
  PROMPT_BUFFER_SCAN_LINES,
  PROMPT_DEBOUNCE_MS,
  PROMPT_MAX_OPTIONS,
  PROMPT_MIN_OPTIONS,
  PROMPT_OPTION_SCAN_LINES,
  SHELL_RESTART_DELAY_MS,
} from '../constants/constants';
import { useShellRuntime } from '../hooks/useShellRuntime';
import { useTerminalTheme } from '../hooks/useTerminalTheme';
import { sendSocketMessage } from '../utils/socket';
import { getSessionDisplayName } from '../utils/auth';

import ShellConnectionOverlay from './subcomponents/ShellConnectionOverlay';
import ShellEmptyState from './subcomponents/ShellEmptyState';
import ShellHeader from './subcomponents/ShellHeader';
import ShellMinimalView from './subcomponents/ShellMinimalView';
import SecretsNotHiddenNotice from './subcomponents/SecretsNotHiddenNotice';
import TerminalShortcutsPanel from './subcomponents/TerminalShortcutsPanel';

type CliPromptOption = { number: string; label: string };

type ShellProps = {
  selectedProject?: Project | null;
  selectedSession?: ProjectSession | null;
  initialCommand?: string | null;
  isPlainShell?: boolean;
  /** Explicit provider for the PTY init message (e.g. 'agy'), forwarded so the
   *  backend applies per-user credential isolation for the terminal process. */
  provider?: string | null;
  credentialId?: string;
  onDeviceCode?: (code: string | null) => void;
  onProcessComplete?: ((exitCode: number) => void) | null;
  /** Server refusal frames (`type: 'error'`), and `null` when one is
   *  superseded. Not a process exit. */
  onShellError?: ((error: ShellErrorInfo | null) => void) | null;
  minimal?: boolean;
  autoConnect?: boolean;
  isActive?: boolean;
  /**
   * T-2037: binds this shell to one composer one-shot run. Every connect —
   * auto, reconnect, remount, the Connect button — re-attaches to this runId;
   * Restart is not offered, so only a fresh composer submit starts a command.
   */
  oneShotRunId?: string | null;
  onOneShotFrame?: ((frame: OneShotFrame) => void) | null;
  /** True once per run: only that init may carry the command (T-2037). */
  claimOneShotLaunch?: ((runId: string) => boolean) | null;
};

export default function Shell({
  selectedProject = null,
  selectedSession = null,
  initialCommand = null,
  isPlainShell = false,
  provider = null,
  credentialId,
  onDeviceCode,
  onProcessComplete = null,
  onShellError = null,
  minimal = false,
  autoConnect = false,
  isActive = true,
  oneShotRunId = null,
  onOneShotFrame = null,
  claimOneShotLaunch = null,
}: ShellProps) {
  const { t } = useTranslation('chat');
  const { t: tTerminals } = useTranslation('terminals');
  const [isRestarting, setIsRestarting] = useState(false);
  const [cliPromptOptions, setCliPromptOptions] = useState<CliPromptOption[] | null>(null);
  const promptCheckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartAfterInitRef = useRef(false);
  const onOutputRef = useRef<(() => void) | null>(null);
  const isOneShot = Boolean(oneShotRunId);
  // A finished or refused one-shot keeps its output on screen without the
  // connect card on top: there is nothing left to (re)connect to.
  const [oneShotSettled, setOneShotSettled] = useState(false);

  const handleOneShotFrame = useCallback(
    (frame: OneShotFrame) => {
      if (frame.type === 'oneshot_finished') setOneShotSettled(true);
      onOneShotFrame?.(frame);
    },
    [onOneShotFrame],
  );

  const handleShellError = useCallback(
    (error: ShellErrorInfo | null) => {
      if (isOneShot && error && isOneShotRefusalCode(error.code ?? '')) setOneShotSettled(true);
      onShellError?.(error);
    },
    [isOneShot, onShellError],
  );

  const {
    terminalContainerRef,
    terminalRef,
    wsRef,
    isConnected,
    isInitialized,
    isConnecting,
    isReconnecting,
    closedForUpdate,
    secretsNotHidden,
    authUrl,
    authUrlVersion,
    connectToShell,
    disconnectFromShell,
    openAuthUrlInBrowser,
    copyAuthUrlToClipboard,
  } = useShellRuntime({
    selectedProject,
    selectedSession,
    initialCommand,
    isPlainShell,
    provider,
    credentialId,
    onDeviceCode,
    onShellError: handleShellError,
    minimal,
    autoConnect,
    isRestarting,
    onProcessComplete,
    onOutputRef,
    oneShotRunId,
    onOneShotFrame: handleOneShotFrame,
    claimOneShotLaunch,
  });

  // T-2037: lets the run strip ask this mounted shell for its run's capture.
  useEffect(() => {
    if (!oneShotRunId) return undefined;
    return registerOneShotCaptureSender(oneShotRunId, () => {
      const socket = wsRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      sendSocketMessage(socket, { type: 'oneshot_capture', runId: oneShotRunId });
      return true;
    });
  }, [oneShotRunId, wsRef]);

  const { themeId: terminalThemeId, setThemeId: setTerminalThemeId } = useTerminalTheme(terminalRef);

  // Codex prints the link and device code in ANSI bright blue, which is
  // otherwise unreadable against the light terminal theme.
  useEffect(() => {
    if (onDeviceCode && isInitialized && terminalRef.current) {
      terminalRef.current.options.minimumContrastRatio = 4.5;
    }
  }, [isInitialized, onDeviceCode, terminalRef]);

  // Check xterm.js buffer for CLI prompt patterns (❯ N. label)
  const checkBufferForPrompt = useCallback(() => {
    const term = terminalRef.current;
    if (!term) return;
    const buf = term.buffer.active;
    const lastContentRow = buf.baseY + buf.cursorY;
    const scanEnd = Math.min(buf.baseY + buf.length - 1, lastContentRow + 10);
    const scanStart = Math.max(0, lastContentRow - PROMPT_BUFFER_SCAN_LINES);
    const lines: string[] = [];
    for (let i = scanStart; i <= scanEnd; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString().trimEnd());
    }

    let footerIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/esc to cancel/i.test(lines[i]) || /enter to select/i.test(lines[i])) {
        footerIdx = i;
        break;
      }
    }

    if (footerIdx === -1) {
      setCliPromptOptions(null);
      return;
    }

    // Scan upward from footer collecting numbered options.
    // Non-matching lines are allowed (multi-line labels, blank separators)
    // because CLI prompts may wrap options across multiple terminal rows.
    const optMap = new Map<string, string>();
    const optScanStart = Math.max(0, footerIdx - PROMPT_OPTION_SCAN_LINES);
    for (let i = footerIdx - 1; i >= optScanStart; i--) {
      const match = lines[i].match(/^\s*[❯›>]?\s*(\d+)\.\s+(.+)/);
      if (match) {
        const num = match[1];
        const label = match[2].trim();
        if (parseInt(num, 10) <= PROMPT_MAX_OPTIONS && label.length > 0 && !optMap.has(num)) {
          optMap.set(num, label);
        }
      }
    }

    const valid: CliPromptOption[] = [];
    for (let i = 1; i <= optMap.size; i++) {
      if (optMap.has(String(i))) valid.push({ number: String(i), label: optMap.get(String(i))! });
      else break;
    }

    setCliPromptOptions(valid.length >= PROMPT_MIN_OPTIONS ? valid : null);
  }, [terminalRef]);

  // Schedule prompt check after terminal output (debounced)
  const schedulePromptCheck = useCallback(() => {
    if (promptCheckTimer.current) clearTimeout(promptCheckTimer.current);
    promptCheckTimer.current = setTimeout(checkBufferForPrompt, PROMPT_DEBOUNCE_MS);
  }, [checkBufferForPrompt]);

  // Wire up the onOutput callback
  useEffect(() => {
    onOutputRef.current = schedulePromptCheck;
  }, [schedulePromptCheck]);

  // Cleanup prompt check timer on unmount
  useEffect(() => {
    return () => {
      if (promptCheckTimer.current) clearTimeout(promptCheckTimer.current);
      if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
    };
  }, []);

  // Clear stale prompt options and cancel pending timer on disconnect
  useEffect(() => {
    if (!isConnected) {
      if (promptCheckTimer.current) {
        clearTimeout(promptCheckTimer.current);
        promptCheckTimer.current = null;
      }
      setCliPromptOptions(null);
    }
  }, [isConnected]);

  useEffect(() => {
    if (!isActive || !isInitialized || !isConnected) {
      return;
    }

    const focusTerminal = () => {
      terminalRef.current?.focus();
    };

    const animationFrameId = window.requestAnimationFrame(focusTerminal);
    const timeoutId = window.setTimeout(focusTerminal, 0);

    return () => {
      window.cancelAnimationFrame(animationFrameId);
      window.clearTimeout(timeoutId);
    };
  }, [isActive, isConnected, isInitialized, terminalRef]);

  const sendInput = useCallback(
    (data: string) => {
      sendSocketMessage(wsRef.current, { type: 'input', data });
    },
    [wsRef],
  );

  const sessionDisplayName = useMemo(() => getSessionDisplayName(selectedSession), [selectedSession]);
  const sessionDisplayNameShort = useMemo(
    () => (sessionDisplayName ? sessionDisplayName.slice(0, 30) : null),
    [sessionDisplayName],
  );
  const sessionDisplayNameLong = useMemo(
    () => (sessionDisplayName ? sessionDisplayName.slice(0, 50) : null),
    [sessionDisplayName],
  );

  // One-shot Connect: re-attach to the same runId, never a forced restart.
  const handleReattachOneShot = useCallback(() => {
    connectToShell();
  }, [connectToShell]);

  const handleRestartShell = useCallback(() => {
    restartAfterInitRef.current = true;
    setIsRestarting(true);
    if (restartTimerRef.current) {
      clearTimeout(restartTimerRef.current);
    }
    restartTimerRef.current = setTimeout(() => {
      setIsRestarting(false);
      restartTimerRef.current = null;
    }, SHELL_RESTART_DELAY_MS);
  }, []);

  const handleDisconnectShell = useCallback(() => {
    restartAfterInitRef.current = false;
    if (restartTimerRef.current) {
      clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    setIsRestarting(false);
    disconnectFromShell({ suppressAutoConnect: true });
  }, [disconnectFromShell]);

  useEffect(() => {
    if (
      !restartAfterInitRef.current ||
      isRestarting ||
      !isInitialized ||
      isConnected ||
      isConnecting
    ) {
      return;
    }

    restartAfterInitRef.current = false;
    connectToShell({ forceRestart: true });
  }, [connectToShell, isConnected, isConnecting, isInitialized, isRestarting]);

  if (!selectedProject) {
    return (
      <ShellEmptyState
        title={t('shell.selectProject.title')}
        description={t('shell.selectProject.description')}
      />
    );
  }

  if (minimal) {
    return (
      <>
        <ShellMinimalView
          terminalContainerRef={terminalContainerRef}
          authUrl={authUrl}
          authUrlVersion={authUrlVersion}
          initialCommand={initialCommand}
          hasDeviceControls={Boolean(onDeviceCode)}
          isConnected={isConnected}
          openAuthUrlInBrowser={openAuthUrlInBrowser}
          copyAuthUrlToClipboard={copyAuthUrlToClipboard}
        />
        {(!onDeviceCode || isActive) && (
          <TerminalShortcutsPanel
            inline={Boolean(onDeviceCode)}
            wsRef={wsRef}
            terminalRef={terminalRef}
            isConnected={isConnected}
            bottomOffset="bottom-0"
          />
        )}
      </>
    );
  }

  const readyDescription = isPlainShell
    ? t('shell.runCommand', {
        command: initialCommand || t('shell.defaultCommand'),
        projectName: selectedProject.displayName,
      })
    : selectedSession
      ? t('shell.resumeSession', { displayName: sessionDisplayNameLong })
      : t('shell.startSession');

  const connectingDescription = isPlainShell
    ? t('shell.runCommand', {
        command: initialCommand || t('shell.defaultCommand'),
        projectName: selectedProject.displayName,
      })
    : t('shell.startCli', { projectName: selectedProject.displayName });

  // `reconnecting` outranks `connect`/`connecting`: an in-flight auto re-attach
  // should show its own affordance, never the manual connect button.
  const overlayMode = isOneShot && oneShotSettled && isInitialized
    ? null
    : !isInitialized
    ? 'loading'
    : isReconnecting
      ? 'reconnecting'
      : isConnecting
        ? 'connecting'
        : !isConnected
          ? 'connect'
          : null;
  // B-1448: after the owner closed this shell for an update, the connect card
  // says why instead of the ordinary "start a session" line.
  const overlayDescription =
    overlayMode === 'connecting' || overlayMode === 'reconnecting'
      ? connectingDescription
      : overlayMode === 'connect' && closedForUpdate
        ? tTerminals('errors.closedForUpdate')
        : readyDescription;

  return (
    <div className="flex h-full w-full flex-col bg-gray-900">
      <ShellHeader
        isConnected={isConnected}
        isInitialized={isInitialized}
        isRestarting={isRestarting}
        hasSession={Boolean(selectedSession)}
        sessionDisplayNameShort={sessionDisplayNameShort}
        onDisconnect={handleDisconnectShell}
        onRestart={handleRestartShell}
        statusNewSessionText={t('shell.status.newSession')}
        statusInitializingText={t('shell.status.initializing')}
        statusRestartingText={t('shell.status.restarting')}
        disconnectLabel={t('shell.actions.disconnect')}
        disconnectTitle={t('shell.actions.disconnectTitle')}
        restartLabel={t('shell.actions.restart')}
        restartTitle={t('shell.actions.restartTitle')}
        disableRestart={isRestarting || !isInitialized}
        showRestart={!isOneShot}
        terminalThemeId={terminalThemeId}
        onTerminalThemeChange={setTerminalThemeId}
      />

      {secretsNotHidden && <SecretsNotHiddenNotice />}

      <div className="relative flex-1 overflow-hidden p-2">
        <div
          ref={terminalContainerRef}
          dir="ltr"
          className="h-full w-full focus:outline-none"
          style={{ outline: 'none' }}
        />

        {overlayMode && (
          <ShellConnectionOverlay
            mode={overlayMode}
            description={overlayDescription}
            loadingLabel={t('shell.loading')}
            connectLabel={t('shell.actions.connect')}
            connectTitle={t('shell.actions.connectTitle')}
            connectingLabel={t('shell.connecting')}
            reconnectingLabel={t('shell.reconnecting')}
            onConnect={isOneShot ? handleReattachOneShot : handleRestartShell}
          />
        )}

        {cliPromptOptions && isConnected && (
          <div
            className="absolute inset-x-0 bottom-0 z-10 border-t border-gray-700/80 bg-gray-800/95 px-3 py-2 backdrop-blur-sm"
            onMouseDown={(e) => e.preventDefault()}
          >
            <div className="flex flex-wrap items-center gap-2">
              {cliPromptOptions.map((opt) => (
                <button
                  type="button"
                  key={opt.number}
                  onClick={() => {
                    sendInput(opt.number);
                    setCliPromptOptions(null);
                  }}
                  className="max-w-36 truncate rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700"
                  title={`${opt.number}. ${opt.label}`}
                >
                  {opt.number}. {opt.label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  sendInput('\x1b');
                  setCliPromptOptions(null);
                }}
                className="rounded bg-gray-700 px-3 py-1.5 text-xs font-medium text-gray-200 transition-colors hover:bg-gray-600"
              >
                Esc
              </button>
            </div>
          </div>
        )}
      </div>

      <TerminalShortcutsPanel
        wsRef={wsRef}
        terminalRef={terminalRef}
        isConnected={isConnected}
      />

    </div>
  );
}
