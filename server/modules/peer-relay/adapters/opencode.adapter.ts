/**
 * ADR-280 §3, §5 — OpenCode's row of the adapter table. A conversation is rows of the
 * `opencode.db` in the member's own data folder, not a transcript file: the delivery proof is
 * a user message of this conversation that ends with the wrapper (nassaj may add the text of the
 * member's prompt hooks after it, as a marked block), and the answer is the last
 * text the model wrote before the next message of a member.
 *
 * The scan offset of a row is a time here: the newest message when it was claimed.
 */

// eslint-disable-next-line boundaries/dependencies -- ADR-280: which store a member's turns use has one answer, a leaf of the provider.
import { openCodeAccountStore, type OpenCodeAccountStore } from '@/modules/providers/list/opencode/opencode-home.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-268 §5: the one reader of both store generations, a leaf.
import { withOpenCodeStore, type OpenCodeStoreHandle } from '@/modules/providers/list/opencode/opencode-store.js';
// eslint-disable-next-line boundaries/dependencies -- the exact inverse of OpenCode's own argument quoting, a pure leaf.
import { unwrapOpenCodeRunArgument } from '@/modules/providers/list/opencode/opencode-run-argument.js';
import type { ProofState } from '@/modules/workflow-supervisor/index.js';

import { isHookContinuation, stripHookContext } from '../../../../shared/hookContext.js';
import { createHarnessReachabilityProbe } from '../peer-harness-probe.js';
import { modeCategory } from '../peer-policy.js';
import { isAttributeId, readTrailingPeerWrapperRef } from '../peer-wire.js';
import type { RelayAdapter, RelayFinalAnswer } from '../relay-adapters.js';

export type OpenCodeAdapterSeams = {
  isLive: (sessionId: string) => boolean;
  abort: (sessionId: string) => Promise<unknown> | unknown;
  isUnsupportedPath: () => boolean;
  resolveBinary?: () => string;
  /** Tests: the probe, and the member's store. */
  reachable?: () => Promise<boolean>;
  accountStore?: (sessionId: string, userId: number) => OpenCodeAccountStore;
};

type Json = Record<string, unknown>;
type StoredMessage = { info: Json; parts: Json[] };

const parse = (value: string): Json => {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed as Json : {};
  } catch {
    return {};
  }
};

/** The conversation's messages from `since` on, oldest first, each with its parts in order. */
function messagesSince({ db, relations }: OpenCodeStoreHandle, sessionId: string, since: number): StoredMessage[] {
  const messages = db.prepare(`SELECT id, data FROM ${relations.messages} AS m WHERE session_id = ? AND time_created >= ?
    ORDER BY time_created, id`).all(sessionId, since) as Array<{ id: string; data: string }>;
  const parts = db.prepare(`SELECT data FROM ${relations.parts} AS p WHERE session_id = ? AND message_id = ? ORDER BY time_created, id`);
  return messages.map(({ id, data }) => ({ info: parse(data),
    parts: (parts.all(sessionId, id) as Array<{ data: string }>).map((part) => parse(part.data)) }));
}

/** The texts someone wrote in a message; what OpenCode generated itself (`synthetic`) is not one. */
const writtenTexts = ({ parts }: StoredMessage): string[] => parts
  .filter((part) => part.type === 'text' && part.synthetic !== true && typeof part.text === 'string')
  .map((part) => part.text as string);

/** What a Stop hook sends the model back with is stored as a user message, yet it goes on with the same turn (ADR-275 S13). */
const fromMember = (message: StoredMessage): boolean => message.info.role === 'user'
  && writtenTexts(message).some((text) => !isHookContinuation(text));

const isDelivery = (message: StoredMessage, ref: string): boolean => message.info.role === 'user'
  && writtenTexts(message).some((text) => readTrailingPeerWrapperRef(stripHookContext(unwrapOpenCodeRunArgument(text))) === ref);

/** OpenCode's own summary of a long conversation: written for the model, not an answer. */
const isSummary = ({ info }: StoredMessage): boolean => info.mode === 'compaction' || info.agent === 'compaction';

/** A store that is refused (null) cannot be read now, whatever is in it. */
function findProof(dbPath: string, sessionId: string, since: number, ref: string): ProofState {
  if (!isAttributeId(ref)) return 'absent';
  const found = withOpenCodeStore(dbPath, (store) => messagesSince(store, sessionId, since).some((message) => isDelivery(message, ref)));
  if (found === null) return 'unknown';
  return found ? 'proven' : 'absent';
}

function newestMessageTime(dbPath: string, sessionId: string): number | null {
  try {
    return withOpenCodeStore(dbPath, ({ db, relations }) => (db.prepare(
      `SELECT MAX(time_created) AS at FROM ${relations.messages} AS m WHERE session_id = ?`).get(sessionId) as { at: number | null }).at ?? 0);
  } catch {
    return null;
  }
}

/** What the turn that took `ref` answered, up to the next message of a member. */
export function readOpenCodeFinalAnswer(dbPath: string, since: number | null, ref: string, sessionId: string): RelayFinalAnswer {
  const messages = withOpenCodeStore(dbPath, (store) => messagesSince(store, sessionId, since ?? 0)) ?? [];
  const start = messages.findIndex((message) => isDelivery(message, ref));
  if (start < 0) return { text: null, finished: false };
  const later = messages.slice(start + 1);
  const next = later.findIndex(fromMember);
  const replies = later.slice(0, next < 0 ? undefined : next).filter((message) => message.info.role === 'assistant' && !isSummary(message));
  const last = replies.at(-1)?.info;
  const text = replies.map((message) => writtenTexts(message).join('\n')).filter((value) => value.trim()).at(-1) ?? null;
  return { text, finished: Boolean(last?.finish) && last?.finish !== 'tool-calls' && !last?.error };
}

/** OpenCode: woken when idle, on the member's own store; its final answer goes back when it did not reply. */
export function createOpenCodeAdapter(seams: OpenCodeAdapterSeams): RelayAdapter {
  const accountStore = seams.accountStore ?? openCodeAccountStore;
  return {
    label: 'OpenCode',
    replyTool: 'the nassaj relay tool send_message',
    commandType: 'opencode-command',
    isLive: seams.isLive,
    abort: seams.abort,
    steer: null,
    reachable: seams.reachable ?? createHarnessReachabilityProbe(() => {
      if (!seams.resolveBinary) throw new Error('opencode_binary_unknown');
      return seams.resolveBinary();
    }),
    isUnsupportedPath: seams.isUnsupportedPath,
    isProof: () => false,
    account: (sessionId, userId) => {
      const found = accountStore(sessionId, userId);
      return found.state === 'held' ? { state: 'held', recordPath: found.dbPath, ownAccount: found.ownAccount } : found;
    },
    store: { position: newestMessageTime, findProof },
    modeFromRecord: () => null,
    modeCategory: (_record, recordedMode) => modeCategory(recordedMode),
    finalAnswer: readOpenCodeFinalAnswer,
  };
}
