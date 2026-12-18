/**
 * claude-drain-hold-registry.ts — B-1132: the process-wide side of the drain hold proof.
 *
 * Each Claude run held on `background-idle-cap` keeps one probe here (same shape as the
 * wake-up hold registry). A drain calls `startBackgroundHoldProofForDrain()` from its
 * `onDrainStart` steps: it only starts an unref'd 15 s interval that ticks every probe; it
 * closes nothing itself. No drain, no interval: every close plan stays as it was.
 * Kill switch: `NASSAJ_DRAIN_HOLD_PROOF=off` makes the step a no-op.
 *
 * Baseline (coordinator decision 2026-12-18, replaces the design's N3 fallback): the
 * CLI's direct children seen when the run's ledger row is first written, and only if no
 * tool call is outstanding and no task has started in the run at that moment. Otherwise
 * the baseline stays empty and every child counts as live.
 */
import type { RunLivenessKey, RunLivenessRow } from '@/modules/database/index.js';
import { readRunRow } from '@/modules/providers/services/run-liveness-ledger.service.js';
// eslint-disable-next-line boundaries/no-unknown -- the run's ledger key lives in the root process monitor.
import { getRunLedgerKey, onRunLedgerRecorded } from '@/services/session-process-monitor.js';

import { captureCliBaseline, createStrictProcReader, sampleCliTree, type ProcFs } from './claude-drain-hold-proc.js';
import {
  createDrainHoldProbe, createDrainHoldSlot, DRAIN_HOLD_TICK_MS,
  type CliSample, type DrainHoldProbe, type HoldRunSnapshot, type ProcIdentity,
} from './claude-drain-hold-proof.js';

/** An exact ledger key (opaque here; the monitor and the ledger agree on it). */
type LedgerKey = object;
type DrainHoldPorts = {
  procFs?: ProcFs;
  ledgerKey: (sessionId: string, runTag: string) => LedgerKey | null;
  ledgerRow: (key: LedgerKey) => RunLivenessRow | null;
  /** Starts the repeating tick; returns its stop function. */
  schedule: (tick: () => void, ms: number) => () => void;
  /** Runs `confirm` once the stream had time to deliver what the CLI already wrote. */
  settleBaseline: (confirm: () => void) => void;
};

/** qa-critic I1: a tool_use still unread in the pipe arrives within this after the capture. */
const BASELINE_SETTLE_MS = 1000;

const defaultPorts = (): DrainHoldPorts => ({
  ledgerKey: (sessionId, runTag) => getRunLedgerKey(sessionId, runTag),
  ledgerRow: (key) => readRunRow(key as RunLivenessKey),
  schedule: (tick, ms) => {
    const timer = setInterval(tick, ms);
    timer.unref?.();
    return () => clearInterval(timer);
  },
  settleBaseline: (confirm) => {
    setImmediate(() => { setTimeout(confirm, BASELINE_SETTLE_MS).unref?.(); });
  },
});

const probes = new Map<object, DrainHoldProbe>();
const baselineTakers = new Map<string, (key: LedgerKey) => void>();
let ports = defaultPorts();
let reader = createStrictProcReader();
let stopTicks: (() => void) | null = null;
let stopLedgerWatch: (() => void) | null = null;

/** True when the operator turned the proof off (`NASSAJ_DRAIN_HOLD_PROOF=off`). */
const proofDisabled = () => String(process.env.NASSAJ_DRAIN_HOLD_PROOF ?? '').trim().toLowerCase() === 'off';

function tickAll(): void {
  for (const probe of [...probes.values()]) {
    try { probe.tick(); } catch { /* one run must never stop the others */ }
  }
}

/**
 * Drain-start step: starts the proof ticks. Returns false when switched off or already
 * running. Never closes a channel by itself.
 */
export function startBackgroundHoldProofForDrain(): boolean {
  if (proofDisabled() || stopTicks) return false;
  stopTicks = ports.schedule(tickAll, DRAIN_HOLD_TICK_MS);
  return true;
}

function sampleRun(sessionId: string | null, runTag: string): CliSample {
  const key = sessionId ? ports.ledgerKey(sessionId, runTag) : null;
  const row = key ? ports.ledgerRow(key) : null;
  return row ? sampleCliTree(reader, row, runTag) : { ok: false, why: 'no-ledger-row' };
}

function watchLedger(runTag: string, take: (key: LedgerKey) => void): () => void {
  stopLedgerWatch ??= onRunLedgerRecorded((event: { runTag: string | null; key: LedgerKey }) => {
    if (event.runTag) baselineTakers.get(event.runTag)?.(event.key);
  });
  baselineTakers.set(runTag, take);
  return () => { if (baselineTakers.get(runTag) === take) baselineTakers.delete(runTag); };
}

/**
 * Tracks what the baseline rule needs from the stream: tool calls without their result,
 * whether any task has started in this run, and a count of tool_use / task_started
 * messages (`marks`), so a capture can be voided by one that was still in the pipe.
 */
export function createBaselineGate() {
  const open = new Set<string>();
  let taskStarted = false;
  let marks = 0;
  return {
    observe(message: unknown): void {
      const m = message as { type?: string; subtype?: string; message?: { content?: unknown } } | null;
      if (m?.type === 'system' && m.subtype === 'task_started') { taskStarted = true; marks += 1; }
      const blocks = Array.isArray(m?.message?.content) ? m.message.content as Array<Record<string, unknown>> : [];
      for (const block of blocks) {
        if (m?.type === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string') {
          open.add(block.id);
          marks += 1;
        }
        if (m?.type === 'user' && block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          open.delete(block.tool_use_id);
        }
      }
    },
    eligible: (): boolean => open.size === 0 && !taskStarted,
    marks: (): number => marks,
  };
}

export type RunDrainHoldDeps = {
  runTag: string;
  sessionId: () => string | null;
  snapshot: () => HoldRunSnapshot;
  reinitialize: () => Promise<unknown>;
  release: () => void;
  baselineEligible: () => boolean;
  /** Tool_use and task_started messages seen so far (createBaselineGate().marks). */
  baselineMarks: () => number;
};

/** One run's registration: its slot in the registry and its baseline watch. */
export function createRunDrainHold(run: RunDrainHoldDeps) {
  let baseline: ProcIdentity[] = [];
  let disposed = false;
  const stopWatch = watchLedger(run.runTag, (key) => {
    // qa-critic L3: no /proc read at all when the proof is switched off.
    if (proofDisabled() || !run.baselineEligible()) return;
    const row = ports.ledgerRow(key);
    const captured = (row && captureCliBaseline(reader, row, run.runTag)) ?? [];
    const marksAtCapture = run.baselineMarks();
    // qa-critic I1: the CLI may have spawned a child for a tool_use still unread in the pipe.
    // The capture counts only if no tool_use or task_started arrives in the settle window;
    // until then the baseline stays empty (every child live).
    ports.settleBaseline(() => {
      if (!disposed && run.baselineMarks() === marksAtCapture) baseline = captured;
    });
  });
  const slot = createDrainHoldSlot(probes, (anchor) => createDrainHoldProbe({
    sessionId: () => run.sessionId() ?? 'NEW',
    windowAnchor: anchor,
    snapshot: run.snapshot,
    sample: () => sampleRun(run.sessionId(), run.runTag),
    baseline: () => baseline,
    reinitialize: run.reinitialize,
    release: run.release,
    log: (line) => { console.log(line); },
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    },
    clearTimer: (timer) => { clearTimeout(timer as ReturnType<typeof setTimeout>); },
  }));
  return {
    sync: slot.sync,
    onMessage: slot.onMessage,
    dispose(): void { disposed = true; slot.drop(); stopWatch(); },
  };
}

/** Test seam: replaces the /proc, ledger and timer ports. */
export function setDrainHoldProofPortsForTests(next: Partial<DrainHoldPorts>): void {
  ports = { ...defaultPorts(), ...next };
  reader = createStrictProcReader(next.procFs);
}

/** Test seam: the drain flag and ports are process-wide and otherwise stay set. */
export function resetDrainHoldProofForTests(): void {
  stopTicks?.();
  stopTicks = null;
  for (const probe of probes.values()) probe.cancel();
  probes.clear();
  ports = defaultPorts();
  reader = createStrictProcReader();
}
