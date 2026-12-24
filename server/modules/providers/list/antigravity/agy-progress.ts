/**
 * ADR-199 P5: agy plan and subagent progress, computed once per turn end.
 *
 * - Plan: `brain/<uuid>/task.md`, a markdown checklist (`[ ]` pending, `[/]` in
 *   progress, `[x]` done; also seen wrapped in backticks). There is one file per
 *   brain and agy overwrites it, so it only describes the conversation's LAST
 *   turn and is never stamped on an earlier one.
 * - Subagents: `invoke_subagent` tool calls in the transcript. Before 1.6.3
 *   `args.Subagents` was JSON text of `[{Role, TypeName, Prompt}]`; 1.6.3 makes
 *   one call per child, each argument its own JSON text. Each call is answered by a
 *   later MODEL step: a GENERIC step lists the child `conversationId`s, or has a
 *   failed status when no child was started. A SYSTEM_MESSAGE from the child
 *   (`sender=<conversationId>`), or in 1.6.3 from agy (gone idle, or an error), or
 *   a kill settles it. Labels are the role only, never the prompt.
 *
 * Both live (agy-cli.js close handler) and history (fetchHistory) call
 * `buildAgyTurnProgressRows` with the same step summaries, so ids match and the
 * client keeps one copy.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

import { openFileNoFollow, PinnedOpenError, type PinnedHandle } from '@/modules/providers/shared/pinned-fd.js';
import {
  buildProgressPlan,
  buildProgressSubagent,
  type ProgressPlan,
} from '@/shared/progress-normalize.js';
import type { NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

import { AGY_TRANSCRIPT_FILE, agyLogFile } from './agy-brain-layout.js';

type AnyRecord = Record<string, any>;

const BRAIN_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TASK_FILE = 'task.md';
const TASK_FILE_MAX_BYTES = 256 * 1024;
const MAX_SUBAGENTS_PER_TURN = 50;
const CHILD_TRANSCRIPT_MAX_BYTES = 1024 * 1024;
const MAX_CHILD_TOOLS = 100;
const CHECKBOX_LINE = /^\s*(?:[-*+]|\d+[.)])\s+`?\[(.)\]`?\s+(.+?)\s*$/;
const CHECKBOX_STATUS: Readonly<Record<string, string>> = Object.freeze({
  ' ': 'pending', x: 'completed', X: 'completed', '/': 'in_progress',
});
const CONVERSATION_ID = /"conversationId"\s*:\s*"([0-9a-f-]{36})"/gi;
const MESSAGE_SENDER = /\bsender=([0-9a-f-]{36})\b/i;
/**
 * What agy 1.6.3 tells the parent: a child went idle, with or without a report, or stopped on an error.
 * Matched from the message's own header on: a child's reply can quote the same words further down.
 */
const MESSAGE_HEADER = '\n[Message] ';
const SUBAGENT_IDLE = /^\n\[Message\] timestamp=\S+ sender=system priority=\S+ content=Subagent ([0-9a-f-]{36}) (?:has gone|went) idle\b/i;
const SUBAGENT_ERROR = /^\n\[Message\] timestamp=\S+ sender=system priority=\S+ content=The subagent [^]*? with id "([0-9a-f-]{36})" encountered an error\b/i;
/** The header of a message one conversation sends to another. */
const MESSAGE_FROM_CONVERSATION = /\[Message\] timestamp=\S+ sender=[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12} /;
const KILLED_ROLES = /^Successfully killed \d+ subagent.*\nKilled roles: ([^]*)/m;
/** Statuses of a call that did not run: the first two recorded, the others named in the 1.6.3 binary. */
const FAILED_STATUSES = new Set(['ERROR', 'INVALID', 'CANCELED', 'INTERRUPTED', 'HALTED']);
const CUT_REST = /\n<truncated \d+ bytes>[^]*$/;

/** One child an `invoke_subagent` call asks for: the call's place on its step and the child's in the call. */
type AgyInvokedSubagent = { label: string; call: number; child: number };
type SettledState = 'completed' | 'failed';
type TurnSubagent = { label: string; state: 'running' | SettledState; conversationId?: string };

/** The part of one transcript step that progress needs; large text is dropped. */
export type AgyProgressStep = {
  stepIndex: number;
  type: string;
  createdAt?: string;
  /** How many tool calls it makes. */
  calls?: number;
  /** The sub-agents its `invoke_subagent` calls ask for, in order. */
  invoked?: AgyInvokedSubagent[];
  /** Set on a step that answers a tool call. */
  answer?: 'given' | 'failed';
  /** Child conversation ids listed by a GENERIC step, in order. */
  conversationIds?: string[];
  /** The sub-agent whose report or end a SYSTEM_MESSAGE tells. */
  ended?: { id: string; state: SettledState };
  /** The sub-agents its `manage_subagents` calls want killed. */
  kills?: string[] | 'all';
  /** The roles agy says it killed, joined by commas. */
  killedRoles?: string;
};

/**
 * Reduces one parsed transcript line to a progress step.
 * @returns the step, or null for a line without a usable step index.
 */
export function summarizeAgyProgressStep(line: unknown): AgyProgressStep | null {
  if (!line || typeof line !== 'object') return null;
  const record = line as AnyRecord;
  if (!Number.isSafeInteger(record.step_index) || record.step_index < 0) return null;
  const step: AgyProgressStep = { stepIndex: record.step_index, type: typeof record.type === 'string' ? record.type : '' };
  if (typeof record.created_at === 'string') step.createdAt = record.created_at;
  if (Array.isArray(record.tool_calls)) Object.assign(step, summarizeToolCalls(record.tool_calls));
  const content = typeof record.content === 'string' ? record.content : '';
  if (record.source === 'MODEL' && step.type !== 'PLANNER_RESPONSE') {
    step.answer = FAILED_STATUSES.has(record.status) ? 'failed' : 'given';
    const killed = KILLED_ROLES.exec(content);
    if (killed) step.killedRoles = killed[1].trimEnd();
  }
  if (step.type === 'GENERIC' && content.includes('conversationId')) {
    step.conversationIds = [...content.matchAll(CONVERSATION_ID)].map((match) => match[1].toLowerCase());
  }
  if (step.type === 'SYSTEM_MESSAGE') step.ended = endedSubagent(content.slice(0, 4096));
  return step;
}

/** True for the first record of a sub-agent's conversation: the message of the one that started it, not a user's (agy 1.6.3). */
export function opensAsSubagent({ type, content }: Record<string, unknown>): boolean {
  return type === 'SYSTEM_MESSAGE' && typeof content === 'string' && MESSAGE_FROM_CONVERSATION.test(content);
}

/** The sub-agent a SYSTEM_MESSAGE is about, and how it ended. */
function endedSubagent(message: string): AgyProgressStep['ended'] {
  const own = message.slice(Math.max(0, message.indexOf(MESSAGE_HEADER)));
  const failed = SUBAGENT_ERROR.exec(own);
  if (failed) return { id: failed[1].toLowerCase(), state: 'failed' };
  const ended = SUBAGENT_IDLE.exec(own) ?? MESSAGE_SENDER.exec(own);
  return ended ? { id: ended[1].toLowerCase(), state: 'completed' } : undefined;
}

/** What the tool calls of one step mean for its sub-agents. */
function summarizeToolCalls(toolCalls: unknown[]): Pick<AgyProgressStep, 'calls' | 'invoked' | 'kills'> {
  const invoked = readInvokedSubagents(toolCalls);
  const kills = readKills(toolCalls);
  return { calls: toolCalls.length, ...(invoked.length > 0 ? { invoked } : {}), ...(kills ? { kills } : {}) };
}

/** The value of an argument agy wrote as JSON text, also of one agy cut; the argument itself when it is none. */
function argumentValue(argument: unknown): unknown {
  if (typeof argument !== 'string') return argument;
  const kept = argument.replace(CUT_REST, '');
  try { return JSON.parse(kept === argument ? argument : `${kept}"`); } catch { return kept.replace(/^"/, ''); }
}

/** The sub-agents asked for by every `invoke_subagent` call on one step. */
function readInvokedSubagents(toolCalls: unknown[]): AgyInvokedSubagent[] {
  return toolCalls.flatMap((toolCall, call) => {
    const { name, args } = (toolCall ?? {}) as AnyRecord;
    if (name !== 'invoke_subagent') return [];
    const list = argumentValue(args?.Subagents ?? [{ Role: argumentValue(args?.Role), TypeName: argumentValue(args?.TypeName) }]);
    return Array.isArray(list) ? list.map((asked, child) => ({ label: roleLabel(asked), call, child })) : [];
  });
}

/** The sub-agents the `manage_subagents` calls on one step want killed; undefined when none does. */
function readKills(toolCalls: unknown[]): string[] | 'all' | undefined {
  const calls = toolCalls.map((toolCall) => (toolCall ?? {}) as AnyRecord).filter(({ name }) => name === 'manage_subagents')
    .map(({ args }) => ({ action: argumentValue(args?.Action), ids: argumentValue(args?.ConversationIds) }));
  if (calls.some(({ action }) => action === 'kill_all')) return 'all';
  const ids = calls.flatMap((kill) => (kill.action === 'kill' && Array.isArray(kill.ids) ? kill.ids : []));
  const named = ids.filter((id) => typeof id === 'string').map((id) => id.toLowerCase());
  return named.length > 0 ? named : undefined;
}

/** The role of one asked sub-agent, else its type. */
function roleLabel(asked: AnyRecord | null): string {
  const { Role: role, TypeName: type } = asked ?? {};
  if (typeof role === 'string' && role.trim()) return role;
  return typeof type === 'string' ? type : '';
}

/** Step summaries of a whole transcript text; malformed lines are skipped. */
export function summarizeAgyTranscript(transcript: string): AgyProgressStep[] {
  const steps: AgyProgressStep[] = [];
  for (const line of transcript.split('\n')) {
    if (!line.trim()) continue;
    try {
      const step = summarizeAgyProgressStep(JSON.parse(line));
      if (step) steps.push(step);
    } catch {
      // Skip malformed lines; the transcript is append-only jsonl.
    }
  }
  return steps;
}

/** Step index the last turn starts after: just before its USER_INPUT, else -1. */
export function lastAgyTurnBaseline(steps: readonly AgyProgressStep[]): number {
  let lastUser = -1;
  for (const step of steps) {
    if (step.type === 'USER_INPUT' && step.stepIndex > lastUser) lastUser = step.stepIndex;
  }
  return lastUser > 0 ? lastUser - 1 : -1;
}

/**
 * {@link lastAgyTurnBaseline} for a turn that began at `sinceMs`: an older USER_INPUT is an earlier
 * turn's, so until agy records this one's (its times are whole seconds) no step belongs to the turn.
 */
export function agyTurnBaselineSince(steps: readonly AgyProgressStep[], sinceMs: number): number {
  const since = Math.floor(sinceMs / 1000) * 1000;
  const asked = steps.filter((step) => step.type === 'USER_INPUT' && Date.parse(step.createdAt ?? '') >= since);
  return asked.length > 0 ? lastAgyTurnBaseline(asked) : Infinity;
}

/**
 * Plan from task.md checklist text. Lines that are not checklist items are
 * ignored; an unknown box character counts as pending.
 */
export function agyChecklistPlan(markdown: string): ProgressPlan | null {
  const entries: Array<{ label: string; status: string }> = [];
  for (const line of markdown.split('\n')) {
    const match = CHECKBOX_LINE.exec(line);
    if (!match) continue;
    entries.push({ label: plainMarkdown(match[2]), status: CHECKBOX_STATUS[match[1]] ?? 'pending' });
  }
  return buildProgressPlan('artifact', entries);
}

/** Markdown links keep their text only (no file URLs), code ticks are dropped. */
function plainMarkdown(text: string): string {
  return text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/`/g, '');
}

/**
 * Opens a conversation's own file under `brainRoot`, pinned (ADR-201): the agent's commands write there
 * too, so a FIFO, a link or a second hard link is refused. Throws a refusal; the caller closes the handle.
 */
async function openBrainFile(brainRoot: string, locate: (realRoot: string) => string): Promise<PinnedHandle> {
  const expected = locate(await fsp.realpath(brainRoot));
  const opened = await openFileNoFollow(expected, { pathCheckedFallback: true });
  if (opened.realpath === expected) return opened;
  await opened.handle.close();
  throw new PinnedOpenError('path_mismatch');
}

/**
 * Reads `<brainRoot>/<brainUUID>/task.md` when it is that conversation's own file (see
 * {@link openBrainFile}) and not over the size cap.
 * @returns the text, or null when absent, unsafe or unreadable.
 */
export async function readAgyTaskFile(brainRoot: string, brainUUID: string): Promise<string | null> {
  if (typeof brainRoot !== 'string' || !brainRoot || !BRAIN_UUID.test(brainUUID)) return null;
  let file: PinnedHandle | null = null;
  try {
    file = await openBrainFile(brainRoot, (root) => path.join(root, brainUUID, TASK_FILE));
    return file.stat.size > BigInt(TASK_FILE_MAX_BYTES) ? null : await file.handle.readFile('utf8');
  } catch {
    return null;
  } finally {
    await file?.handle.close().catch(() => {});
  }
}

/**
 * Brain root and uuid of a transcript path laid out as
 * `<root>/<uuid>/.system_generated/logs/transcript.jsonl`, the path history
 * already reads; null for any other layout.
 */
export function agyBrainOfTranscript(transcriptPath: unknown): { brainRoot: string; brainUUID: string } | null {
  if (typeof transcriptPath !== 'string' || !path.isAbsolute(transcriptPath)) return null;
  const normalized = path.normalize(transcriptPath);
  const logs = path.dirname(normalized);
  const system = path.dirname(logs);
  const brain = path.dirname(system);
  if (path.basename(normalized) !== 'transcript.jsonl' || path.basename(logs) !== 'logs'
    || path.basename(system) !== '.system_generated') return null;
  const brainUUID = path.basename(brain);
  if (!BRAIN_UUID.test(brainUUID)) return null;
  return { brainRoot: path.dirname(brain), brainUUID };
}

/** The steps after `afterStepIndex`, in order. */
function turnAfter(steps: readonly AgyProgressStep[], afterStepIndex: number): AgyProgressStep[] {
  return steps.filter((step) => step.stepIndex > afterStepIndex).sort((a, b) => a.stepIndex - b.stepIndex);
}

/**
 * Status rows for the turn after `afterStepIndex`: one with `plan` (when
 * task.md yields one) and one per invoked subagent. Ids are derived from the
 * brain and the turn's first step, so the live and history copies match.
 */
export function buildAgyTurnProgressRows(input: {
  steps: readonly AgyProgressStep[];
  afterStepIndex: number;
  brainUUID: string;
  sessionId: string;
  plan: ProgressPlan | null;
  childTools?: Map<string, Array<{ name: string; status?: string }>>;
}): NormalizedMessage[] {
  const turn = turnAfter(input.steps, input.afterStepIndex);
  if (turn.length === 0) return [];
  const turnKey = turn.find((step) => step.type === 'USER_INPUT')?.stepIndex ?? input.afterStepIndex + 1;
  const timestamp = turn[turn.length - 1].createdAt;
  const idBase = `antigravity_${input.brainUUID}_progress_${turnKey}`;
  const base = { sessionId: input.sessionId, provider: 'antigravity' as const, kind: 'status' as const, timestamp };
  const rows: NormalizedMessage[] = [];
  if (input.plan) rows.push(createNormalizedMessage({ ...base, id: `${idBase}_plan`, plan: input.plan }));
  turnSubagents(turn).forEach((record, index) => {
    // Antigravity's invoke_subagent transcript gives Role/TypeName only; its
    // task listing/report does not expose child model, effort, or tool events.
    const subagent = buildProgressSubagent({
      id: `${idBase}_agent_${index}`,
      parentId: null,
      ...record,
      agentName: record.label,
      ...(record.conversationId && input.childTools?.has(record.conversationId)
        ? { tools: input.childTools.get(record.conversationId) } : {}),
    });
    if (subagent) rows.push(createNormalizedMessage({ ...base, id: `${idBase}_agent_${index}`, subagent }));
  });
  return rows;
}

/**
 * The step that answers each `invoke_subagent` call of the step at `position`, by the call's place. When
 * the step's calls have one answer each, the place decides. Else (an extra or a missing step) the records
 * do: the listings up to the next invoke and the failures, when there is one for each call.
 */
function answersTo(turn: readonly AgyProgressStep[], position: number): Map<number, AgyProgressStep | undefined> {
  const { calls, invoked = [] } = turn[position];
  const places = [...new Set(invoked.map(({ call }) => call))];
  const rest = turn.slice(position + 1);
  const batch = stepsBefore(rest, (step) => step.type === 'PLANNER_RESPONSE').filter((step) => step.answer);
  const byPlace = new Map(places.map((call) => [call, batch[call]]));
  const isTold = (step?: AgyProgressStep) => Boolean(step?.conversationIds) || step?.answer === 'failed';
  if (batch.length === calls && [...byPlace.values()].every(isTold)) return byPlace;
  const following = stepsBefore(rest, (step) => Boolean(step.invoked));
  const listings = following.filter((step) => step.conversationIds);
  const told = listings.length >= places.length ? listings.slice(0, places.length)
    : following.filter((step) => step.conversationIds || (step.answer === 'failed' && batch.includes(step)));
  return told.length === places.length ? new Map(places.map((call, index) => [call, told[index]])) : byPlace;
}

/** The steps before the first one that `ends` them. */
function stepsBefore(steps: readonly AgyProgressStep[], ends: (step: AgyProgressStep) => boolean): AgyProgressStep[] {
  const end = steps.findIndex(ends);
  return steps.slice(0, end < 0 ? steps.length : end);
}

/** Invoked subagents of one turn with their settled state. */
function turnSubagents(turn: readonly AgyProgressStep[]): TurnSubagent[] {
  const agents: TurnSubagent[] = [];
  let kills: AgyProgressStep['kills'];
  turn.forEach((step, position) => {
    if (step.invoked) agents.push(...invokedOn(turn, position));
    if (step.kills) kills = step.kills;
    if (step.killedRoles !== undefined && kills) killAgents(agents, kills, step.killedRoles);
    const ended = agents.find(({ conversationId }) => conversationId && conversationId === step.ended?.id);
    if (ended && step.ended) ended.state = step.ended.state;
  });
  return agents.slice(0, MAX_SUBAGENTS_PER_TURN);
}

/** The sub-agents asked for on the step at `position`, before anything is told of their end. */
function invokedOn(turn: readonly AgyProgressStep[], position: number): TurnSubagent[] {
  const answers = answersTo(turn, position);
  return (turn[position].invoked ?? []).map(({ label, call, child }) => {
    const answer = answers.get(call);
    const conversationId = answer?.conversationIds?.[child];
    if (conversationId) return { label, state: 'running', conversationId };
    return { label, state: answer?.answer === 'failed' ? 'failed' : 'running' };
  });
}

/** Marks the running sub-agents of a kill that agy confirms by role: asked for by id, or all of them. */
function killAgents(agents: TurnSubagent[], kills: string[] | 'all', roles: string): void {
  for (const agent of agents) {
    const isAsked = agent.conversationId && (kills === 'all' || kills.includes(agent.conversationId));
    if (isAsked && agent.state === 'running' && `, ${roles}, `.includes(`, ${agent.label}, `)) agent.state = 'failed';
  }
}

/** Conversation ids of the sub-agents that have a row in the turn after `afterStepIndex`. */
export function shownAgySubagents(steps: readonly AgyProgressStep[], afterStepIndex: number): string[] {
  return turnSubagents(turnAfter(steps, afterStepIndex)).flatMap(({ conversationId }) => conversationId ?? []);
}

/** The whole lines in the last {@link CHILD_TRANSCRIPT_MAX_BYTES} of a transcript. */
async function readTranscriptTail({ handle, stat }: PinnedHandle): Promise<string[]> {
  const start = Math.max(0, Number(stat.size) - CHILD_TRANSCRIPT_MAX_BYTES);
  const buffer = Buffer.alloc(Number(stat.size) - start);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
  const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
  return start > 0 ? lines.slice(1) : lines;
}

/** Names of the tools called on these transcript lines, the last {@link MAX_CHILD_TOOLS} of them. */
function toolNamesOn(lines: readonly string[]): Array<{ name: string }> {
  const calls = lines.flatMap((line) => {
    try {
      const row = JSON.parse(line) as AnyRecord | null;
      return Array.isArray(row?.tool_calls) ? row.tool_calls : [];
    } catch {
      return []; // An empty, cut or half-written line.
    }
  });
  return calls.filter((call) => typeof call?.name === 'string' && call.name)
    .map((call) => ({ name: call.name })).slice(-MAX_CHILD_TOOLS);
}

/** Reads the tool names of these sub-agents (see {@link shownAgySubagents}) from their own transcripts. */
export async function readAgyChildTools(
  brainRoot: string,
  conversationIds: readonly string[],
): Promise<Map<string, Array<{ name: string }>>> {
  const ids = conversationIds.filter((id) => BRAIN_UUID.test(id));
  const tools = new Map<string, Array<{ name: string }>>();
  for (const id of ids) {
    let file: PinnedHandle | null = null;
    try {
      file = await openBrainFile(brainRoot, (root) => agyLogFile(root, id, AGY_TRANSCRIPT_FILE));
      const names = toolNamesOn(await readTranscriptTail(file));
      if (names.length) tools.set(id, names);
    } catch {
      // Missing, linked or unreadable child transcripts do not affect the parent.
    } finally {
      await file?.handle.close().catch(() => {});
    }
  }
  return tools;
}
