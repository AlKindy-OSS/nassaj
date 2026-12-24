/**
 * ADR-268 S2 test support: a scripted OpenAI-compatible chat endpoint for real-binary runs of
 * OpenCode 2 (no network). Every request is recorded. A request without tools (a title or
 * summary request) gets a short text and consumes no script step. Each tool request takes the
 * first unused step whose `for` text appears in the request's first user message, else the
 * first unused step without `for`, else the last step again. A step with `status` answers that
 * HTTP error instead of a stream (it repeats while it is the last step, so a retry loop sees the
 * same error); `reasoning` streams reasoning text first; `split` streams the text in three deltas;
 * `tokens` is the size of the request that the answer reports.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** One scripted model turn: a tool call, a text answer (optionally with reasoning), or an HTTP error. */
export type FakeStep = {
  for?: string; tool?: string; args?: Record<string, unknown>; text?: string;
  reasoning?: string; split?: boolean; status?: number; tokens?: number;
};

/** One recorded request body. */
export type FakeRequest = { url: string; body: any };

export type FakeProvider = {
  url: string;
  requests: FakeRequest[];
  setScript(steps: FakeStep[]): void;
  close(): Promise<void>;
};

const BASE = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm1' };
const usageOf = ({ tokens = 10 }: FakeStep) => ({ prompt_tokens: tokens, completion_tokens: 5, total_tokens: tokens + 5 });

function chunksOf(step: FakeStep, index: number): object[] {
  if (step.tool) {
    const call = { index: 0, id: `call_${index}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args ?? {}) } };
    return [{ ...BASE, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] } }] },
      { ...BASE, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: usageOf(step) }];
  }
  const delta = (fields: object) => ({ ...BASE, choices: [{ index: 0, delta: { role: 'assistant', ...fields } }] });
  const text = step.text ?? '';
  const pieces = step.split ? [text.slice(0, 3), text.slice(3, 7), text.slice(7)] : [text];
  return [...(step.reasoning ? [delta({ reasoning_content: step.reasoning })] : []),
    ...pieces.map((content) => delta({ content })),
    { ...BASE, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: usageOf(step) }];
}

function writeError(res: http.ServerResponse, status: number): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: `fake provider error ${status}`, type: 'fake_error', code: status } }));
}

function writeStream(res: http.ServerResponse, chunks: object[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.end('data: [DONE]\n\n');
}

function pickStep(script: FakeStep[], used: Set<number>, body: any): number {
  const firstUser = JSON.stringify((body?.messages ?? []).find((m: { role?: string }) => m?.role === 'user') ?? '');
  let at = script.findIndex((step, i) => !used.has(i) && step.for !== undefined && firstUser.includes(step.for));
  if (at < 0) at = script.findIndex((step, i) => !used.has(i) && step.for === undefined);
  return at < 0 ? script.length - 1 : at;
}

/** Starts the endpoint on a loopback port chosen by the kernel. */
export async function startFakeProvider(initial: FakeStep[] = [{ text: 'ok' }]): Promise<FakeProvider> {
  const requests: FakeRequest[] = [];
  let script = initial;
  let used = new Set<number>();
  let calls = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ url: req.url ?? '', body });
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'm1', object: 'model' }] }));
        return;
      }
      if (!Array.isArray(body?.tools) || body.tools.length === 0) { writeStream(res, chunksOf({ text: 'Title' }, 0)); return; }
      const at = pickStep(script, used, body);
      used.add(at);
      calls += 1;
      if (script[at].status) writeError(res, script[at].status as number);
      else writeStream(res, chunksOf(script[at], calls));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    setScript(steps) { script = steps; used = new Set(); },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** The `providers` block that points OpenCode 2 at the fake endpoint, and the model id to use. */
export function fakeProviderConfig(url: string): { providers: Record<string, unknown>; model: string } {
  return {
    providers: { fake: { package: '@ai-sdk/openai-compatible', settings: { baseURL: url, apiKey: 'test-key' }, models: { m1: { name: 'm1' } } } },
    model: 'fake/m1',
  };
}
