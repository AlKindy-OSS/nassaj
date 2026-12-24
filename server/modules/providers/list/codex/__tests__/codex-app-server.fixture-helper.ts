/**
 * Shared fixture for the B-2038 stage 3 transport tests: a machine Codex release
 * (identity gate), the fake App Server wired through codexAppServerRuntime.spawn,
 * and the frames captured from codex-cli 0.177.4 on 2026-12-17 (loopback model:
 * reasoning + `echo probe-out` + a final answer, then a resumed turn).
 */
import { spawn as realSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCodexMachineFixture } from '@/shared/tests/codex-release-fixture.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_APP_SERVER = path.join(HERE, 'fake-codex-app-server.cjs');

/** What `codex exec --experimental-json` printed for the scripted turn (0.177.4, ids kept). */
export const EXEC_TURN_EVENTS = [
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'thinking about it' } },
  { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'echo probe-out'", aggregated_output: '', exit_code: null, status: 'in_progress' } },
  { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'echo probe-out'", aggregated_output: 'probe-out\n', exit_code: 0, status: 'completed' } },
  { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'DONE_2' } },
  { type: 'turn.completed', usage: { input_tokens: 30, cached_input_tokens: 6, cache_write_input_tokens: 0, output_tokens: 9, reasoning_output_tokens: 0 } },
];

const turnFrame = (method: string, item: Record<string, unknown>) => ({
  notify: { method, params: { threadId: '{{threadId}}', turnId: '{{turnId}}', item } },
});

/** The App Server notifications of the same turn (0.177.4, trimmed to the fields the mapper reads). */
export const APP_SERVER_TURN_STEPS = [
  turnFrame('item/started', { type: 'userMessage', id: 'u1', clientId: null, content: [{ type: 'text', text: 'hello', text_elements: [] }] }),
  turnFrame('item/completed', { type: 'userMessage', id: 'u1', clientId: null, content: [{ type: 'text', text: 'hello', text_elements: [] }] }),
  turnFrame('item/started', { type: 'reasoning', id: 'rs_1', summary: ['thinking about it'], content: [] }),
  turnFrame('item/completed', { type: 'reasoning', id: 'rs_1', summary: ['thinking about it'], content: [] }),
  turnFrame('item/started', { type: 'commandExecution', id: 'call_a0', command: "/bin/bash -lc 'echo probe-out'", cwd: '/w', processId: '1', source: 'unifiedExecStartup', status: 'inProgress', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null }),
  turnFrame('item/completed', { type: 'commandExecution', id: 'call_a0', command: "/bin/bash -lc 'echo probe-out'", cwd: '/w', processId: '1', source: 'unifiedExecStartup', status: 'completed', commandActions: [], aggregatedOutput: 'probe-out\n', exitCode: 0, durationMs: 0 }),
  { notify: { method: 'account/rateLimits/updated', params: { rateLimits: {} } } },
  turnFrame('item/started', { type: 'agentMessage', id: 'msg_1', text: 'DONE_2', phase: null }),
  turnFrame('item/completed', { type: 'agentMessage', id: 'msg_1', text: 'DONE_2', phase: null }),
];

/** Drop ids so two transports' events compare by content. */
export function projectEvents(events: Array<Record<string, any>>) {
  return events.map(({ item, ...rest }) => (item ? { ...rest, item: { ...item, id: undefined } } : rest));
}

export type FakeRun = {
  dir: string;
  identity: { executablePath: string; pathDirs: string[]; version?: string };
  trace(): Array<Record<string, any>>;
  release(): void;
  writeScript(steps: unknown[]): string;
  cleanup(): void;
};

/** A sandbox with a machine release (for the identity gate) and a trace dir for the fake. */
export async function createFakeRun(prefix: string): Promise<FakeRun> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  const machine = createCodexMachineFixture(path.join(root, 'codex-machine'), '0.177.4');
  process.env.CODEX_PATH = machine.launcher;
  const { acquireCodexLaunchIdentity } = await import('@/shared/codex-executable.js');
  const dir = path.join(root, 'fake');
  fs.mkdirSync(dir);
  return {
    dir,
    identity: acquireCodexLaunchIdentity(),
    // A last line without its newline is still being written by the fake: left for the next read.
    trace: () => (fs.existsSync(path.join(dir, 'trace.jsonl'))
      ? fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line)) : []),
    release: () => fs.writeFileSync(path.join(dir, 'release'), ''),
    writeScript: (steps) => {
      const file = path.join(dir, `script-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
      fs.writeFileSync(file, JSON.stringify({ steps }));
      return file;
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** codexAppServerRuntime.spawn replacement: the reserved spawn's argv/options, run on the fake. */
export const fakeSpawn = (command: string, args: string[], options: Record<string, unknown>) => {
  void command;
  return realSpawn(process.execPath, [FAKE_APP_SERVER, ...args], options as never);
};

/** True while `pid` exists (and is not a zombie we can see). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \([^)]*\) Z/u.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

/** Poll until `predicate` holds (default 5 s); throws on timeout. */
export async function waitUntil(predicate: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/** A stand-in SDK thread: records each run and yields `events`. */
export function sdkThreadStub(events: Array<Record<string, any>> = [{ type: 'thread.started', thread_id: 'sdk-thread' }]) {
  const runs: unknown[] = [];
  return {
    runs,
    get id() { return runs.length ? 'sdk-thread' : null; },
    async runStreamed(input: unknown) {
      runs.push(input);
      async function* gen() { for (const event of events) yield event; }
      return { events: gen() };
    },
  };
}
