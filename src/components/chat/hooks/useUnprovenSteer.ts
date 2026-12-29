/**
 * B-2278 — settles a steer whose answer outlived the page that sent it.
 *
 * A chat page unmounts, or is reloaded, while its steer waits for the server. The text is
 * then still in the draft, marked as sending. This hook looks for the proof: the result or
 * queue event in the control log, else the server's delivery receipt. Proven → that text
 * leaves the draft. Unproven after a bounded wait → it stays as an ordinary draft. A refusal
 * proves nothing by itself: the server may be refusing a second copy of a steer it took
 * (it checks the reply before the duplicate). Nothing is ever resent from here.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ControlEventLogLike } from '../../session-steer/useSessionSteer';
import { consumeDraft, readDraftSending, setDraftSending } from '../drafts/draftStore';
import { isSameSteerDraft, stripSteerPrefix } from '../utils/steerCommand';

/** Pauses before each receipt lookup; about 40 s in all, plus the time the lookups take. */
const LOOKUP_DELAYS_MS = [300, 2_000, 5_000, 10_000, 20_000];

const LOOKUP_TIMEOUT_MS = 8_000;

type VerifyDelivered = (
  sessionId: string, clientMsgId: string, provider?: string, signal?: AbortSignal,
) => Promise<boolean | 'accepted' | 'unknown'>;

type Args = {
  draftKey: string | null;
  provider?: string;
  controlEvents?: ControlEventLogLike;
  verify?: VerifyDelivered;
  /** True while this page itself still waits for the answer. */
  isOwned: (key: string) => boolean;
  /** It stays in the composer: `code` is the server's refusal, or `timeout` without any answer. */
  onUnproven?: (text: string, code: string) => void;
};

type SteerAnswer = { type?: string; clientMsgId?: string; ok?: boolean; code?: string };

function answersInLog(log: ControlEventLogLike | undefined, clientMsgId: string): SteerAnswer[] {
  return (log?.events ?? []).map(({ frame }) => frame as SteerAnswer | null)
    .filter((event): event is SteerAnswer => event?.clientMsgId === clientMsgId);
}

const isProof = ({ type, ok, code }: SteerAnswer): boolean => type === 'steer-queued' || type === 'steer-delivered'
  || (type === 'session-steer-result' && (ok === true || code === 'duplicate'));

/** Why it was refused, once the receipt lookups found no proof; `timeout` without any answer. */
const refusalInLog = (log: ControlEventLogLike | undefined, clientMsgId: string): string => answersInLog(log, clientMsgId)
  .filter(({ type, ok }) => type === 'session-steer-result' && ok === false).at(-1)?.code ?? 'timeout';

type Lookup = (signal: AbortSignal) => ReturnType<VerifyDelivered>;

/** One lookup; no answer within its time is no proof. */
async function askInTime(ask: Lookup, signal: AbortSignal) {
  const lookup = new AbortController();
  const abort = () => lookup.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, LOOKUP_TIMEOUT_MS);
  const gaveUp = new Promise<'unknown'>((resolve) => {
    lookup.signal.addEventListener('abort', () => resolve('unknown'), { once: true });
  });
  const proof = await Promise.race([ask(lookup.signal).catch(() => 'unknown' as const), gaveUp]);
  clearTimeout(timer);
  signal.removeEventListener('abort', abort);
  return proof;
}

async function lookUpReceipt(verify: VerifyDelivered, key: string, id: string, provider: string | undefined, signal: AbortSignal) {
  for (const delay of LOOKUP_DELAYS_MS) {
    await new Promise((resolve) => { setTimeout(resolve, delay); });
    if (signal.aborted) return false;
    const proof = await askInTime((limit) => verify(key, id, provider, limit), signal);
    if (signal.aborted) return false;
    if (proof === true || proof === 'accepted') return true;
  }
  return false;
}

export function useUnprovenSteer({ draftKey, provider, controlEvents, verify, isOwned, onUnproven }: Args) {
  const [checking, setChecking] = useState<string | null>(null);
  const verifyRef = useRef(verify);
  verifyRef.current = verify;
  const onUnprovenRef = useRef(onUnproven);
  onUnprovenRef.current = onUnproven;
  const sending = draftKey && !isOwned(draftKey) ? readDraftSending(draftKey) : null;
  const clientMsgId = sending?.clientMsgId ?? null;

  const logRef = useRef(controlEvents);
  logRef.current = controlEvents;

  /** `unproven`: the reason to report; null when there is nothing to report. */
  const settle = useCallback((key: string, isDelivered: boolean, unproven: string | null = null) => {
    const open = readDraftSending(key);
    if (open && isDelivered) consumeDraft(key, open);
    else setDraftSending(key, null);
    setChecking(null);
    if (open && unproven) onUnprovenRef.current?.(stripSteerPrefix(open.text).trim(), unproven);
  }, []);

  useEffect(() => {
    if (!draftKey || !sending) return;
    // Without an id it never reached the wire; without a way to ask there is no proof to wait for.
    if (!clientMsgId || !verifyRef.current) settle(draftKey, false);
    else if (answersInLog(controlEvents, clientMsgId).some(isProof)) settle(draftKey, true);
  });

  useEffect(() => {
    if (!draftKey || !clientMsgId || !verifyRef.current) return undefined;
    const lookup = new AbortController();
    setChecking(draftKey);
    void lookUpReceipt(verifyRef.current, draftKey, clientMsgId, provider, lookup.signal).then((delivered) => {
      if (!lookup.signal.aborted) settle(draftKey, delivered, delivered ? null : refusalInLog(logRef.current, clientMsgId));
    });
    return () => { lookup.abort(); setChecking(null); };
  }, [clientMsgId, draftKey, provider, settle]);

  /** The same text is still waiting for proof: sending it again could deliver it twice. */
  const blocks = useCallback((key: string | null, text: string): boolean => {
    const open = key ? readDraftSending(key) : null;
    return Boolean(open?.clientMsgId && isSameSteerDraft(text, open.text));
  }, []);

  return { isChecking: checking !== null && checking === draftKey, blocks };
}
