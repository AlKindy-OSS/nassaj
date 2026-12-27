/** ADR-280 T-2279. An unrestricted SDK turn never gets the App Server's bearer or member tools. */
import { attachRelayToRun, openRelayProcess, type RelayRunInput, type RelayRunAttachment } from '@/modules/peer-relay/index.js';

import type { CodexTurnThread } from './codex-app-server-run.js';
import { codexSdkRelayLaunch } from './codex-launch-config.js';

type Launch = ReturnType<typeof codexSdkRelayLaunch>;
type Input = {
  run: Omit<RelayRunInput, 'memberTools' | 'process'>;
  create: (launch?: Launch) => CodexTurnThread;
  unavailable: () => void;
  verify: () => void;
  active: (retry: boolean) => boolean;
};

let draining = false;

/** Drain keeps an existing turn alive but cannot start a replacement CLI. */
export function stopCodexSdkRetries(): void { draining = true; }

/** The pinned SDK emits this only after stdout EOF and the child's exit. Unknown diagnostics fail closed. */
function failedStartup(error: unknown, name: string) {
  return error instanceof Error && /^Codex Exec exited with code [1-9]\d*:/u.test(error.message)
    && error.message.includes('required MCP servers failed to initialize: ' + name + ':');
}

/** Own both the process enrolment and its run, including abort while attachment is pending. */
async function open(input: Input) {
  const { signal } = input.run;
  signal.throwIfAborted();
  const credential = openRelayProcess();
  let attachment: RelayRunAttachment | null = null;
  let ready = false;
  let closed = false;
  function close() {
    signal.removeEventListener('abort', close);
    credential.close();
    attachment?.end();
    closed = true;
  }
  const lost = () => {
    if (closed) return;
    close();
    input.unavailable();
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    attachment = await attachRelayToRun({ ...input.run, memberTools: undefined, process: credential,
      onReady: () => { ready = true; }, onLost: lost });
    signal.throwIfAborted();
    if (!attachment) lost();
    const launch = attachment && !closed ? codexSdkRelayLaunch(attachment, credential.enrolmentSecret) : undefined;
    return { launch, ready: () => ready, close, lost, started(id: unknown) {
      if (!ready || typeof id !== 'string' || !id) lost();
      else attachment?.bindSession(id);
    } };
  } catch (error) {
    close();
    throw error;
  }
}

/** Lazy thread so an App Server failure can hand off after revoking its own grant.
 * A retry reuses the same permission record, turn input and abort signal. */
export function codexSdkRelayThread(input: Input): CodexTurnThread {
  let sdk: CodexTurnThread | undefined;
  const { signal } = input.run;
  async function* events(prompt: unknown) {
    const relay = await open(input);
    let launch = relay.launch;
    let emitted = false;
    try {
      for (;;) {
        signal.throwIfAborted();
        if (!input.active(Boolean(relay.launch && !launch))) throw new Error('CODEX_RUN_REVOKED');
        input.verify();
        sdk = input.create(launch);
        const stream = await sdk.runStreamed(prompt, { signal });
        try {
          for await (const event of stream.events) {
            emitted = true;
            if (event.type === 'thread.started') relay.started(event.thread_id ?? event.id);
            yield event;
          }
          return;
        } catch (error) {
          if (!launch || emitted || relay.ready() || !failedStartup(error, launch.name)
            || signal.aborted || draining || !input.active(true)) throw error;
          relay.lost();
          launch = undefined;
        }
      }
    } finally {
      relay.close();
    }
  }
  return {
    get id() { return sdk?.id ?? input.run.sessionId; },
    async runStreamed(prompt) { return { events: events(prompt) }; },
  };
}
