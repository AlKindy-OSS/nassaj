/**
 * codex-steer-adapter (B-2038 stage 4): Codex mid-turn steer on the App Server
 * transport, registered as the `codex` midTurnInjection adapter.
 *
 * - A run on the App Server transport arms a push steer run: each admitted steer
 *   is written ONCE as `turn/steer` to the running native turn (thread and turn
 *   ids come from the server-side run, never from the client) and is never
 *   retried. The App Server does not dedup, so at most once is ours.
 * - Delivered = the `userMessage` item carrying our clientId (= the row uuid)
 *   whose content is exactly what we wrote. Accepted is not delivered; an item
 *   still unwitnessed when the run ends is `unconfirmed`.
 * - A run on the SDK transport is live but unarmed: `steer_unavailable`.
 * - The payload hash is the canonical form Codex records in the rollout for a
 *   `local_image` input: sha256 of JSON [text, sha256(image bytes)…], the same
 *   function as `codexReceiptPayloadHash` over the image data URLs.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';

import * as databaseModule from '@/modules/database/index.js';
import type { PeerRunState, PeerSteerTarget } from '@/modules/peer-relay/index.js';
import {
  createSteerRun, isSteeringAllowedFor, registerMidTurnInjection, type SteerItem, type SteerRun,
} from '@/modules/session-steer/index.js';
// eslint-disable-next-line boundaries/no-unknown -- steer images reuse the normal prompt's chat-image store.
import { resolveChatImagePath } from '@/services/chat-image-store.js';

import type { SteerEvent, SteerImageRef } from '../../../../../shared/session-steer.contract.js';

import type { CodexAppServerThread } from './codex-app-server-run.js';

/** sessionId → the armed steer run of its live App Server run, or null for a live unarmed (SDK) run. */
const liveRuns = new Map<string, SteerRun | null>();
const peerRuns = new WeakMap<SteerRun, CodexSteerArmInput>();

/** Only this session's active App Server turn with the matching live MCP grant may accept a peer. */
export function findCodexPeerSteerTarget(sessionId: string): Extract<PeerSteerTarget, { deliveryProof: 'witnessed' }> | null {
  const run = liveRuns.get(sessionId);
  if (!run || run.isClosed()) return null;
  const input = peerRuns.get(run);
  const peer = input?.peer;
  const peerRun = peer?.current();
  const turnId = input?.thread.peerTurnId(sessionId);
  if (!peer || !input || !peerRun || !turnId) return null;
  const ready = () => liveRuns.get(sessionId) === run && !run.isClosed() && input.sessionId() === sessionId
    && peer.current() === peerRun && peerRun.hookArmed && peerRun.relayMode === 'relay'
    && peerRun.sessionId === sessionId && peerRun.userId === run.starterUserId && input.thread.peerTurnId(sessionId) === turnId;
  if (!ready()) return null;
  return {
    deliveryProof: 'witnessed', turnId, peerRun, interrupt: peer.interrupt,
    steer: { starterUserId: run.starterUserId, usage: run.usage, isClosed: run.isClosed, injectionArmed: ready,
      enqueue: item => item.peer && peerRun.peerHop > 0 && ready() ? run.enqueue(item) : { ok: false, code: 'turn_not_active' } },
  };
}

/** The stored image files of a steer, in order; null when any ref does not resolve. */
function imagePaths(images: readonly SteerImageRef[] | undefined): string[] | null {
  const paths: string[] = [];
  for (const ref of images ?? []) {
    const resolved = resolveChatImagePath(ref.bucket, ref.name) as { absolutePath: string } | null;
    if (!resolved) return null;
    paths.push(resolved.absolutePath);
  }
  return paths;
}

/** The rollout-canonical payload hash of a steer (text + image bytes); null when an image is unreadable. */
export function codexSteerPayloadHash(wrapped: string, images?: readonly SteerImageRef[]): string | null {
  const paths = imagePaths(images);
  if (!paths) return null;
  try {
    const digests = paths.map(file => createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    return createHash('sha256').update(JSON.stringify([wrapped, digests])).digest('hex');
  } catch {
    return null;
  }
}

/** The App Server input of one steer: the wrapped text, then each stored image as `localImage`. */
export function codexSteerInput(item: Pick<SteerItem, 'wrapped' | 'images'>): unknown[] | null {
  const paths = imagePaths(item.images);
  if (!paths) return null;
  return [{ type: 'text', text: item.wrapped, text_elements: [] }, ...paths.map(path => ({ type: 'localImage', path }))];
}

/** What a witness must match: the text and image paths, in order (other fields ignored). */
export function canonicalSteerContent(content: unknown): string {
  const parts = Array.isArray(content) ? content : [];
  return JSON.stringify(parts.map((part: Record<string, unknown> | null) => {
    if (part?.type === 'text') return ['text', part.text];
    if (part?.type === 'localImage') return ['localImage', part.path];
    return [String(part?.type)];
  }));
}

registerMidTurnInjection('codex', {
  findRun(sessionId) {
    const run = liveRuns.get(sessionId);
    return run && !run.isClosed() ? run : null;
  },
  hasUnarmedRun: sessionId => liveRuns.has(sessionId) && liveRuns.get(sessionId) === null,
  payloadHash: (wrapped, images) => codexSteerPayloadHash(wrapped, images),
});

/** Records the live run of a session: its armed steer run, or null for an unarmed (SDK) run. */
export function bindCodexSteerSession(sessionId: string | null, run: SteerRun | null): void {
  if (sessionId) liveRuns.set(sessionId, run);
}

/** Forgets the live run of a session, only if it is still this run's entry. */
export function unbindCodexSteerSession(sessionId: string | null, run: SteerRun | null): void {
  if (sessionId && liveRuns.has(sessionId) && liveRuns.get(sessionId) === run) liveRuns.delete(sessionId);
}

export type CodexSteerArmInput = {
  thread: Pick<CodexAppServerThread, 'steer' | 'steerReady' | 'setSteerObserver' | 'peerTurnId'>;
  /** Retain the original run's boundary even if its MCP grant is later withdrawn. */
  peerRun?: Pick<PeerRunState, 'autoSteerBoundary'> | null;
  peer?: { current: () => PeerRunState | null; interrupt: () => void };
  starterUserId: unknown;
  permissionMode: string;
  sessionId: () => string | null;
  /** Broadcast to the starter and every mirror (the run's own writer). */
  send: (frame: Record<string, unknown>) => void;
};

/** The steer side of one Codex run (null when the run cannot be steered). */
export type CodexSteerHandle = {
  readonly run: SteerRun;
  /** The run's session id is known: steers to it now reach this run (refused until the turn is bound). */
  bind(sessionId: string | null): void;
  /** The native turn is bound: announce the steerable turn to the starter and every mirror, once. */
  announce(): void;
  /** Payload hashes of every steer this run wrote (the receipt reducer accepts only these). */
  sentHashes(): string[];
  /** The run ended: settle what is in flight, tell the viewers, forget the session. */
  close(reason: 'input_closed' | 'turn_aborted'): void;
};

/**
 * Arms the push steer run of one App Server run, or null (no starter, plan mode).
 * An admitted steer changes no tool permission (ADR-250).
 */
export function armCodexSteerRun(input: CodexSteerArmInput): CodexSteerHandle | null {
  const starterUserId = input.starterUserId;
  if (!Number.isSafeInteger(starterUserId) || (starterUserId as number) <= 0 || input.permissionMode === 'plan') return null;
  const written = new Map<string, { content: string; hash: string | null; peerTurnId: string | null }>();
  let boundSessionId: string | null = null;
  let announced: Record<string, unknown> | null = null;
  const run = createSteerRun({
    peerRun: input.peerRun,
    sessionId: () => boundSessionId ?? input.sessionId(), turnId: randomUUID(), starterUserId: starterUserId as number,
    permissionMode: () => input.permissionMode,
    injectionArmed: () => input.thread.steerReady(),
    broadcast: (event: SteerEvent) => input.send(event as unknown as Record<string, unknown>),
    persistStatus: (item, status) => { databaseModule.messageCoordinationDb.updateSteerStatus(item.clientMsgId, item.senderUserId, status); },
    // The live witness settles a delivered steer at once; at close what is left was not seen.
    confirmDelivery: async () => false,
    dispatch: async (item) => {
      const steerInput = codexSteerInput(item);
      if (!steerInput) return 'rejected';
      const peerTurnId = item.peer && boundSessionId ? input.thread.peerTurnId(boundSessionId) : null;
      if (item.peer && !peerTurnId) return 'rejected';
      written.set(item.uuid, { content: canonicalSteerContent(steerInput), hash: codexSteerPayloadHash(item.wrapped, item.images), peerTurnId });
      return input.thread.steer({ uuid: item.uuid, input: steerInput });
    },
  });
  if (input.peer) peerRuns.set(run, input);
  input.thread.setSteerObserver({
    onWitness(clientId, content, turnId) {
      const sent = written.get(clientId);
      if (!sent || (sent.peerTurnId && sent.peerTurnId !== turnId)) return;
      if (sent.content === canonicalSteerContent(content)) run.witness(clientId);
      else console.warn('[Codex] a steer witness did not match what was written; left unconfirmed', { clientId });
    },
    pending: () => run.hasPendingWork(),
  });
  const frame = (steerable: boolean): Record<string, unknown> => {
    let othersAllowed = false;
    try { othersAllowed = isSteeringAllowedFor(run.starterUserId).allowed; } catch { /* fail-closed */ }
    return {
      type: 'steer-turn-state', sessionId: boundSessionId, turnId: run.turnId, starterUserId: run.starterUserId,
      steerable: steerable && othersAllowed, starterSteerable: steerable, forViewerUserId: null,
      capability: { midTurnInjection: true },
    };
  };
  return {
    run,
    bind(sessionId) {
      if (!sessionId || boundSessionId === sessionId) return;
      unbindCodexSteerSession(boundSessionId, run);
      boundSessionId = sessionId;
      bindCodexSteerSession(sessionId, run);
    },
    announce() {
      if (!boundSessionId || announced || !input.thread.steerReady()) return;
      announced = frame(true);
      input.send(announced);
    },
    sentHashes: () => [...written.values()].flatMap(entry => (entry.hash ? [entry.hash] : [])),
    close(reason) {
      run.close(reason);
      if (announced) input.send(frame(false));
      unbindCodexSteerSession(boundSessionId, run);
    },
  };
}
