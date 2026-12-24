/**
 * The member's Claude turn hooks over an OpenCode turn (ADR-275 S13b): SessionStart and
 * UserPromptSubmit before the prompt is released, Stop after each reply, StopFailure and
 * SessionEnd at the end; SubagentStop when a sub-agent's call returns, which cannot send it back. The hook logic is Claude's (claude-turn-hooks.js); this module reads
 * the reply's last text and failure from OpenCode's events and shows hook lines to the member.
 */
import { createClaudeTurnHooks, sayHookLine } from '@/services/permission-parity/claude-turn-hooks.js';
import { subagentNotHeldText, subagentStopNotRunText } from '@/services/permission-parity/member-hook-events.js';

export type PromptGate = { blocked: boolean; reason?: string; additionalContext?: string[]; notices?: string[] };

/** The member's Claude hooks (claude-hook-runner.js). */
export type ClaudeHooks = Parameters<typeof createClaudeTurnHooks>[0]['hooks'];

type Engine = { hooks?: ClaudeHooks; userPromptSubmit: (input: { prompt: string }) => Promise<PromptGate> };
type Input = { resumed: boolean; writer: { send?: (frame: unknown) => void } | null | undefined; sessionId: () => string | null };

/** The hooks of one turn; a `run` that continues the turn gets the same object. */
export type OpenCodeMemberHooks = {
  open: (userText: string) => Promise<PromptGate>;
  /** One parsed stdout event. */
  observe: (event: Record<string, any>) => void;
  /** A sub-agent call returned `text`; `stopped` tells whether a tool hook had ended that sub-agent. */
  agentEnded: (call: SubagentCall, stopped: (agentId: string) => boolean) => Promise<void>;
  /** One line for the member. */
  say: (text: string) => void;
  /** The turn was stopped: hooks still running are killed. */
  abort: () => void;
  /** Stop hooks after a reply: what the model must be sent, or null. */
  stop: () => Promise<string | null>;
  /** The error OpenCode reported, or null. */
  failure: () => string | null;
  /** The end of the turn, once; `failure` is why it failed, or null. */
  end: (failure: string | null) => Promise<void>;
};

export type SubagentCall = { callId: string; input: { subagent_type?: string }; text: string };

/** What OpenCode returns for a sub-agent that ended; any other text means it goes on in the background. */
const ENDED = /^<task id="([^"]+)" state="completed">\s*<task_result>\n?([\s\S]*?)(?:\n<\/task_result>[\s\S]*)?$/u;

export function createOpenCodeMemberHooks(engine: Engine, input: Input): OpenCodeMemberHooks {
  const log = (event: string, notice: string) => console.warn(`[OpenCode] ${event} hook error`, { notice: String(notice).slice(0, 200) });
  const say = (text: string) => sayHookLine(input.writer, { provider: 'opencode', sessionId: input.sessionId() }, text);
  const turn = engine.hooks ? createClaudeTurnHooks({ hooks: engine.hooks, resumed: input.resumed, say, log }) : null;
  let reply = '';
  let failure: string | null = null;
  const told = new Set<string>();
  const sayOnce = (text: string) => { if (!told.has(text)) say(text); told.add(text); };
  return {
    open: (prompt) => (turn ? turn.open(prompt) : engine.userPromptSubmit({ prompt })),
    observe: (event) => {
      if (event?.type === 'text' && typeof event.part?.text === 'string') reply += event.part.text;
      else if (event?.type === 'tool_use') reply = '';
      else if (event?.type === 'error') failure = String(event.error?.data?.message ?? event.error?.message ?? 'OpenCode error');
    },
    agentEnded: async ({ callId, input: { subagent_type: type }, text }, stopped) => {
      if (!turn || !engine.hooks?.watches('SubagentStop')) return;
      const [, id, last] = ENDED.exec(text) ?? [];
      if (id === undefined) { sayOnce(subagentStopNotRunText('OpenCode')); return; }
      if (stopped(id)) return;
      const agent = { id, type: type === 'general' ? 'general-purpose' : type };
      if (await turn.stopAgent(agent, last, callId) !== null) sayOnce(subagentNotHeldText('OpenCode'));
    },
    say,
    abort: () => turn?.abort(),
    stop: async () => {
      if (!turn || failure !== null) return null;
      const next = await turn.stop(reply);
      reply = '';
      return next;
    },
    failure: () => failure,
    end: async (failed) => turn?.finish(failed),
  };
}
