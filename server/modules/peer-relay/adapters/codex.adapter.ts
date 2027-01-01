/**
 * ADR-280 §3, §5 — Codex's row of the adapter table. Everything is read from the session's
 * rollout: the delivery proof (the wrapper as a user message), the turn's final answer, and
 * the sandbox and approval values it last ran with. The name of a mode is never trusted:
 * Codex's `default` runs most commands without asking when full access is on.
 */

// eslint-disable-next-line boundaries/dependencies -- ADR-280: the one reading of Codex's sandbox and approval values, a pure leaf.
import { codexEffectivePermissionMode } from '@/modules/providers/list/codex/codex-launch-config.js';
import { mayBeSteer } from '@/modules/session-steer/index.js';
import { scanJsonlAfterProof, scanJsonlForProofFrom, transcriptByteSize } from '@/modules/workflow-supervisor/index.js';

import { createHarnessReachabilityProbe } from '../peer-harness-probe.js';
import { modeCategory, type PeerModeCategory } from '../peer-policy.js';
import type { PeerSteerTarget } from '../peer-steer.js';
import { isAttributeId, readPeerWrapperRef } from '../peer-wire.js';
import type { RelayAdapter, RelayFinalAnswer } from '../relay-adapters.js';

export type CodexAdapterSeams = {
  steer?: (sessionId: string) => PeerSteerTarget | null;
  isLive: (sessionId: string) => boolean;
  abort: (sessionId: string, turnKey?: string) => Promise<unknown> | unknown;
  isUnsupportedPath: () => boolean;
  /** The machine Codex release (probed with `--version`), or `reachable` itself in tests. */
  resolveBinary?: () => string;
  reachable?: () => Promise<boolean>;
};

/** How far back the last turn's settings are looked for; further back reads as unknown (the asking mode). */
const SETTINGS_TAIL_BYTES = 8 * 1024 * 1024;

type RolloutRow = { type?: unknown; payload?: Record<string, unknown> | null } | null;

const payloadOf = (line: unknown, type: string): Record<string, unknown> | null => {
  const row = line as RolloutRow;
  return row?.type === type && row.payload && typeof row.payload === 'object' ? row.payload : null;
};

/** The honest label of those values: full access that asks on request runs most commands without asking. */
export function codexModeCategory(sandbox: string, approval: string): PeerModeCategory {
  if (sandbox === 'danger-full-access' && approval !== 'never') return 'asks_sometimes';
  return modeCategory(codexEffectivePermissionMode(sandbox, approval));
}

/**
 * The mode an older chat is woken in (ADR-280 §5). Never bypass: with full access on, an
 * `acceptEdits` turn writes the same pair as a bypass one, and the two cannot be told apart.
 */
function modeOfRollout({ sandbox, approval }: CodexSettings): string {
  return sandbox === 'danger-full-access' ? 'default' : codexEffectivePermissionMode(sandbox, approval);
}

type CodexSettings = { sandbox: string; approval: string };

/** The sandbox and approval values of the last turn recorded in the rollout, or null. */
function lastSettings(jsonlPath: string): CodexSettings | null {
  let settings: CodexSettings | null = null;
  scanJsonlForProofFrom(jsonlPath, Math.max(0, (transcriptByteSize(jsonlPath) ?? 0) - SETTINGS_TAIL_BYTES), (line) => {
    const context = payloadOf(line, 'turn_context');
    const sandbox = context?.sandbox_policy as { type?: unknown } | null | undefined;
    if (context) settings = { sandbox: String(sandbox?.type), approval: String(context.approval_policy) };
    return false; // read to the end: the last one counts
  });
  return settings;
}

/** The text parts of a recorded message of `role`, or null when the line is not one. */
function messageParts(line: unknown, role: 'user' | 'assistant'): string[] | null {
  const payload = payloadOf(line, 'response_item');
  if (payload?.type !== 'message' || payload.role !== role || !Array.isArray(payload.content)) return null;
  const texts = (payload.content as Array<{ text?: unknown } | null>).map((part) => part?.text);
  return texts.filter((text): text is string => typeof text === 'string');
}

const messageText = (line: unknown, role: 'user' | 'assistant'): string | null => messageParts(line, role)?.join('\n') ?? null;

const isProof = (line: unknown, ref: string): boolean => isAttributeId(ref) && readPeerWrapperRef(messageText(line, 'user')) === ref;

/**
 * What the turn that took `ref` answered: the lines after the proof up to that turn's own end.
 * A later turn of the member is never read as the answer.
 */
export function readCodexFinalAnswer(jsonlPath: string, fromOffset: number | null, ref: string): RelayFinalAnswer {
  let text: string | null = null;
  let finished = false;
  let personJoined = false;
  scanJsonlAfterProof(jsonlPath, fromOffset, (line) => isProof(line, ref), (line) => {
    const event = payloadOf(line, 'event_msg');
    if (event?.type === 'task_started' || event?.type === 'turn_aborted') return true;
    if (event?.type === 'task_complete') {
      finished = true;
      if (typeof event.last_agent_message === 'string') text = event.last_agent_message;
      return true;
    }
    // B-2323: a second relay input in this very turn also proves a person joined.
    // After a restart the rollout may retain that input without the member's own frame.
    const parts = messageParts(line, 'user');
    const joinedRef = parts && readPeerWrapperRef(parts.join('\n'));
    personJoined ||= !!parts?.some(mayBeSteer) || (joinedRef !== null && joinedRef !== ref);
    text = messageText(line, 'assistant') || text;
    return false;
  });
  return { text, finished, personJoined };
}

/** Codex: woken when idle, its record is the rollout, and its final answer goes back when it did not reply. */
export function createCodexAdapter(seams: CodexAdapterSeams): RelayAdapter {
  return {
    label: 'Codex',
    replyTool: 'the nassaj relay tool send_message',
    commandType: 'codex-command',
    isLive: seams.isLive,
    abort: seams.abort,
    steer: seams.steer ?? null,
    steerProof: 'witnessed',
    reachable: seams.reachable ?? createHarnessReachabilityProbe(() => {
      if (!seams.resolveBinary) throw new Error('codex_binary_unknown');
      return seams.resolveBinary();
    }),
    isUnsupportedPath: seams.isUnsupportedPath,
    isProof,
    account: null,
    store: null,
    modeFromRecord: (jsonlPath) => {
      const settings = lastSettings(jsonlPath);
      return settings && modeOfRollout(settings);
    },
    // The recorded mode is Claude's own for the last run (ADR-275); only an older chat has the rollout alone.
    modeCategory: (jsonlPath, recordedMode) => {
      const settings = recordedMode === null && jsonlPath !== null ? lastSettings(jsonlPath) : null;
      return settings?.sandbox === 'danger-full-access' ? 'asks_sometimes'
        : modeCategory(settings ? modeOfRollout(settings) : recordedMode);
    },
    finalAnswer: readCodexFinalAnswer,
  };
}
