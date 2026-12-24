/**
 * ADR-275 §4 (S4b): the model stand-in of the OpenCode 2 self-test. A loopback OpenAI-compatible
 * endpoint that asks once for one shell command, then ends the turn, and keeps what the harness
 * reported back about that command. No model, no account, no network.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

type ChatBody = { tools?: unknown[]; messages?: Array<{ role?: string; content?: unknown }> };

/** The endpoint of one self-test. */
export type SelfTestEndpoint = {
  /** The member config that points OpenCode 2 at it, and the model to run. */
  config: { providers: Record<string, unknown>; model: string };
  /** What the harness answered for the command (one text per tool result). */
  toolResults: () => string[];
  close: () => Promise<void>;
};

const CHUNK = { id: 'selftest', object: 'chat.completion.chunk', created: 1, model: 'selftest' };
const USAGE = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

function writeStream(res: http.ServerResponse, delta: object, finish: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ ...CHUNK, choices: [{ index: 0, delta: { role: 'assistant', ...delta } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...CHUNK, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: USAGE })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function parseBody(raw: string): ChatBody {
  try { return (JSON.parse(raw) ?? {}) as ChatBody; } catch { return {}; }
}

/** Starts the endpoint; the first request that offers tools is answered with `command`. */
export async function startSelfTestEndpoint(command: string): Promise<SelfTestEndpoint> {
  let asked = false;
  let results: string[] = [];
  const answer = (body: ChatBody, res: http.ServerResponse): void => {
    const reported = (body.messages ?? []).filter((message) => message.role === 'tool').map((message) => JSON.stringify(message.content));
    if (reported.length > 0) results = reported;
    if (asked || !body.tools?.length) { writeStream(res, { content: 'done' }, 'stop'); return; }
    asked = true;
    const call = { index: 0, id: 'call_selftest', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command }) } };
    writeStream(res, { tool_calls: [call] }, 'tool_calls');
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => answer(parseBody(raw), res));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return {
    config: { model: 'selftest/m1', providers: { selftest: { package: '@ai-sdk/openai-compatible',
      settings: { baseURL, apiKey: 'selftest' }, models: { m1: { name: 'm1' } } } } },
    toolResults: () => results,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
