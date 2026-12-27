/**
 * ADR-280 R1b — what a harness adapter gets for one run: where the relay tools are, the
 * run's own token, and the two moments it must report (session known, turn over).
 *
 * Nothing is attached until the relay runtime armed it, while
 * `NASSAJ_PEER_RELAY_CROSS_HARNESS=0`, or for a run with no member. How many members the node has
 * decides nothing here (slice R5); only Claude, which has its own tools, gets these by that number.
 */

import fs from 'node:fs';
import path from 'node:path';

import { REMINDER_INSTRUCTIONS } from '@/modules/reminders/index.js';

import type { PeerModeCategory } from './peer-policy.js';
import { createPeerRunState, markPeerRunEnded, type PeerDeliveryTurn, type PeerRunState } from './peer-run.js';
import { readActiveMemberCount } from './peer-relay.service.js';
import { RELAY_TOOL_NAMES, relayMcpServer, relayMcpListener, REMINDER_TOOL_NAMES } from './relay-mcp.js';
import { issueRelayRunToken, type RelayProcess, type RelayRunGrant } from './relay-run-token.js';
import { RELAY_LIST_TOOL, RELAY_SEND_TOOL } from './relay-tools.service.js';

export type RelayRunInput = {
  userId: number | null;
  /** The conversation the run resumes; null for a new one (see `bindSession`). */
  sessionId: string | null;
  /** The mode the harness really runs in, in Claude's words. */
  permissionMode: string;
  /** What other sessions are told about that mode; needed where its name does not tell it. */
  modeCategory?: PeerModeCategory;
  cwd: string | null;
  /** The relayed message that woke this run, or null; it sets the run's hop. */
  delivery: PeerDeliveryTurn | null;
  /** Every other member whose steer joined the run, the latest last. */
  foreignSenders: () => readonly number[];
  /** Aborted when the run is stopped: its token ends with it. */
  signal: AbortSignal;
  /** The harness process that reaches the relay with a credential of its own; the attachment's `token` is then empty. */
  process?: RelayProcess;
  memberTools?: RelayRunGrant['memberTools'];
  /** Called once on the first authenticated tools/list. */
  onReady?: () => void;
  /** The offered relay failed to attach or its listener stopped during this run. */
  onLost?: () => void;
  /** See `RelayRunGrant.beforeCall`. */
  beforeCall?: RelayRunGrant['beforeCall'];
};

export type RelayRunAttachment = {
  /** The very grant consulted by MCP calls. Revocation also withdraws live admission. */
  peerRun: () => PeerRunState | null;
  readonly url: string;
  readonly token: string;
  readonly toolNames: readonly string[];
  readonly memberToolNames?: readonly string[];
  /** The run's session, once; a later, different id is ignored. */
  bindSession: (sessionId: string | null) => void;
  /** The turn is over: the token is refused from now on. Idempotent. */
  end: () => void;
};

const RELAY_TOOLS = { list: RELAY_LIST_TOOL, send: RELAY_SEND_TOOL };
const CLAUDE_SERVER_NAMES = ['nassaj_relay', 'nassaj-relay', 'nassaj-relay-2'];
/** On a one-member node Claude's own two tools stay beside these, and an empty list of theirs reads as "no other session". */
const CLAUDE_SESSION_INSTRUCTIONS = `The other nassaj sessions, of every harness, running or not, are the ones ${RELAY_LIST_TOOL} shows; `
  + `write to them, and to any "nassaj:<id>" address, with ${RELAY_SEND_TOOL}. `
  + 'ListAgents and SendMessage reach only Claude processes running on this machine.';

let armedEnv: NodeJS.ProcessEnv | null = null;

/** Turns the cross-harness side on for this process (the relay runtime at boot); null turns it off. */
export function armCrossHarnessRelay(env: NodeJS.ProcessEnv | null): void {
  armedEnv = env;
}

/** Whether a member should receive the cross-harness tools on this node. */
export const isRelayOffered = (userId: number | null): boolean =>
  armedEnv !== null && armedEnv.NASSAJ_PEER_RELAY_CROSS_HARNESS !== '0' && userId !== null;

function logAttachFailure(error: unknown): void {
  console.warn(JSON.stringify({ level: 'warn', msg: 'relay_attach_failed', component: 'peer-relay',
    error: error instanceof Error ? error.name : 'unknown' }));
}

/** Where a run of this member would reach the relay, and its tools; null when it would run without it. Never throws. */
export async function relayAddressFor(userId: number | null): Promise<Pick<RelayRunAttachment, 'url' | 'toolNames'> | null> {
  try {
    return isRelayOffered(userId) ? { url: (await relayMcpListener()).url, toolNames: RELAY_TOOL_NAMES } : null;
  } catch (error) {
    logAttachFailure(error);
    return null;
  }
}

/** Gives one run the relay tools, or null when it runs without them. Never throws. */
export async function attachRelayToRun(input: RelayRunInput): Promise<RelayRunAttachment | null> {
  if (!isRelayOffered(input.userId)) return null;
  try {
    const run = createPeerRunState({ activeMemberCount: readActiveMemberCount(), userId: input.userId,
      sessionId: input.sessionId, permissionMode: input.permissionMode, modeCategory: input.modeCategory,
      tools: RELAY_TOOLS, delivery: input.delivery, mcpRelay: true });
    if (run.userId === null) return null;
    run.foreignSenders = input.foreignSenders;
    const { url, closed } = await relayMcpListener();
    const memberTools = input.delivery ? undefined : input.memberTools;
    let ended = false;
    let ready = false;
    const onReady = () => {
      if (ended || ready) return;
      ready = true;
      input.onReady?.();
    };
    const grant = { run, memberTools, cwd: input.cwd, onReady, onLost: () => lost(), beforeCall: async () => {
      await input.beforeCall?.();
      // The body of a request admitted before revocation may arrive after the turn ends.
      if (ended) throw new Error('relay_run_ended');
    } };
    const { token, revoke } = input.process?.serve(grant) ?? issueRelayRunToken(grant);
    run.hookArmed = true;
    const end = () => {
      if (ended) return;
      ended = true;
      closed.removeEventListener('abort', lost);
      input.signal.removeEventListener('abort', end);
      run.hookArmed = false;
      revoke();
      markPeerRunEnded(run);
    };
    const lost = () => { end(); input.onLost?.(); };
    if (input.onLost) closed.addEventListener('abort', lost, { once: true });
    if (input.signal.aborted) end();
    else if (closed.aborted) lost();
    else input.signal.addEventListener('abort', end, { once: true });
    return { url, token, toolNames: RELAY_TOOL_NAMES, end, peerRun: () => ended ? null : run,
      memberToolNames: memberTools?.map(({ definition }) => definition.name),
      bindSession: (sessionId) => { run.sessionId ??= sessionId; } };
  } catch (error) {
    logAttachFailure(error);
    input.onLost?.();
    return null;
  }
}

/** The servers the CLI itself loads for this folder: every `.mcp.json` from it up to the root. */
function projectServerNames(cwd: string | null): string[] {
  const names: string[] = [];
  for (let dir = cwd ? path.resolve(cwd) : null; dir; dir = path.dirname(dir) === dir ? null : path.dirname(dir)) {
    try {
      names.push(...Object.keys(JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')).mcpServers ?? {}));
    } catch {
      /* no file, or one the CLI cannot read either */
    }
  }
  return names;
}

/**
 * nassaj's tools for a Claude run, as an in-process MCP server beside its other `servers`; null
 * when the run gets none. A run that keeps Claude's own messaging (one-member node) gets them all,
 * and its own tools go on reaching the Claude processes nassaj did not start. With more members
 * its own messaging already is the relay, so it gets the reminder tools alone (ADR-281); a relayed
 * turn, which may not use those, gets nothing.
 */
export function relayServerForNativeRun(run: PeerRunState, input: { cwd: string | null; liveSessionId: () => string | null; servers: object }) {
  if (run.peerWoken || !isRelayOffered(run.userId)) return null;
  const taken = new Set([...Object.keys(input.servers), ...projectServerNames(input.cwd)]);
  const name = CLAUDE_SERVER_NAMES.find((free) => !taken.has(free));
  if (!name) return null;
  const native = run.relayMode === 'native';
  if (native) run.tools = RELAY_TOOLS;
  const toolNames = native ? RELAY_TOOL_NAMES : REMINDER_TOOL_NAMES;
  const instance = relayMcpServer({ run, cwd: input.cwd, beforeCall: async () => { run.sessionId ??= input.liveSessionId(); } },
    { toolNames, instructions: native ? `${CLAUDE_SESSION_INSTRUCTIONS}\n${REMINDER_INSTRUCTIONS}` : REMINDER_INSTRUCTIONS });
  return { servers: { [name]: { type: 'sdk' as const, name, instance } }, toolNames: toolNames.map((tool) => `mcp__${name}__${tool}`) };
}
