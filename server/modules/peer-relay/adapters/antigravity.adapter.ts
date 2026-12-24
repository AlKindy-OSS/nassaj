/**
 * ADR-280 §3, §5 — Antigravity's row of the adapter table. The record is the conversation's
 * transcript in the target member's own home: the delivery proof is a user step whose prompt ends
 * with the wrapper (nassaj may put its instructions before it), the answer is that turn's last text.
 */

// eslint-disable-next-line boundaries/dependencies -- ADR-280: which record a member's turns continue has one answer, a leaf of the provider.
import { agyAccountTranscript, isFullAgyTranscript } from '@/modules/providers/list/antigravity/agy-account-transcript.js';
// eslint-disable-next-line boundaries/dependencies -- the one reading of agy's prompt markup, a pure leaf.
import { agyPromptOf } from '@/modules/providers/list/antigravity/agy-user-request.js';
import { scanJsonlAfterProof } from '@/modules/workflow-supervisor/index.js';

import { createHarnessReachabilityProbe } from '../peer-harness-probe.js';
import { modeCategory } from '../peer-policy.js';
import { isAttributeId, readTrailingPeerWrapperRef } from '../peer-wire.js';
import type { RelayAdapter, RelayFinalAnswer } from '../relay-adapters.js';

export type AntigravityAdapterSeams = {
  isLive: (sessionId: string) => boolean;
  abort: (sessionId: string) => Promise<unknown> | unknown;
  isUnsupportedPath: () => boolean;
  resolveBinary?: () => string;
  /** Tests: the probe. */
  reachable?: () => Promise<boolean>;
};

type AgyStep = { source?: unknown; type?: unknown; status?: unknown; content?: unknown; tool_calls?: unknown } | null;

const isPrompt = (step: AgyStep): boolean => step?.type === 'USER_INPUT' && step.source === 'USER_EXPLICIT';

function isProof(line: unknown, ref: string): boolean {
  const step = line as AgyStep;
  return isAttributeId(ref) && isPrompt(step) && typeof step?.content === 'string'
    && readTrailingPeerWrapperRef(agyPromptOf(step.content)) === ref;
}

/** What the turn that took `ref` answered, up to the next prompt. It finished when its last own step is a text with no tool call. */
export function readAgyFinalAnswer(recordPath: string, fromOffset: number | null, ref: string): RelayFinalAnswer {
  let text: string | null = null;
  let finished = false;
  scanJsonlAfterProof(recordPath, fromOffset, (line) => isProof(line, ref), (line) => {
    const step = line as AgyStep;
    if (isPrompt(step)) return true;
    if (step?.source !== 'MODEL') return false;
    const written = step.type === 'PLANNER_RESPONSE' && typeof step.content === 'string' ? step.content.trim() : '';
    text = written || text;
    finished = written !== '' && step.status === 'DONE' && !(Array.isArray(step.tool_calls) && step.tool_calls.length > 0);
    return false;
  });
  return { text, finished };
}

/** Antigravity: woken when idle, in the member's own home; its final answer goes back when it did not reply. */
export function createAntigravityAdapter(seams: AntigravityAdapterSeams): RelayAdapter {
  return {
    label: 'Antigravity',
    replyTool: 'the nassaj relay tool send_message',
    commandType: 'antigravity-command',
    isLive: seams.isLive,
    abort: seams.abort,
    steer: null,
    reachable: seams.reachable ?? createHarnessReachabilityProbe(() => {
      if (!seams.resolveBinary) throw new Error('antigravity_binary_unknown');
      return seams.resolveBinary();
    }),
    isUnsupportedPath: seams.isUnsupportedPath,
    isProof,
    account: agyAccountTranscript,
    // The turn a message wakes may start the full transcript of an older conversation: an offset in the short one says nothing there.
    scanStart: (recordPath, offset) => (isFullAgyTranscript(recordPath) ? offset : null),
    store: null,
    modeFromRecord: () => null,
    modeCategory: (_record, recordedMode) => modeCategory(recordedMode),
    finalAnswer: readAgyFinalAnswer,
  };
}
