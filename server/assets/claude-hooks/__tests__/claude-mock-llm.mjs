/**
 * claude-mock-llm (T-1801 M4): a local Anthropic Messages API mock for driving the real
 * `claude` CLI offline (ADR-236 acceptance, S0 method). It answers every request with SSE,
 * logs every request body (the exact text the model would read), and scripts tool calls
 * per conversation:
 *  - a conversation is keyed by the first `[[case:<id>]]` tag in its first user message;
 *  - step `i` of that conversation is chosen by the number of assistant turns already sent;
 *  - a request with no matching script, or past the last step, gets a short text answer.
 * Nothing leaves 127.0.0.1.
 */
import http from 'node:http';

const TAG = /\[\[case:([a-z0-9-]+)\]\]/;

/** Plain text of a user message's content (string or blocks). */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n');
}

/** The case id of a request: the tag in its first user message, or null. */
export function caseIdOf(body) {
  const first = (body?.messages ?? []).find((message) => message.role === 'user');
  return TAG.exec(textOf(first?.content))?.[1] ?? null;
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}

function frame(n, block, delta, reason) {
  const start = { type: 'message_start', message: { id: `msg_mock_${n}`, type: 'message', role: 'assistant',
    model: 'claude-mock', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } };
  return [start, { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' }];
}

/** SSE events for one step: `{tool, input}` → a tool_use turn; `{text}` → a final text turn. */
export function stepEvents(step, n) {
  if (step?.tool) {
    return frame(n, { type: 'tool_use', id: `toolu_mock_${n}`, name: step.tool, input: {} },
      { type: 'input_json_delta', partial_json: JSON.stringify(step.input ?? {}) }, 'tool_use');
  }
  return frame(n, { type: 'text', text: '' }, { type: 'text_delta', text: step?.text ?? 'done' }, 'end_turn');
}

/**
 * Starts the mock.
 * @param {Record<string, Array<{tool?: string, input?: object, text?: string}>>} scripts by case id
 * @returns {Promise<{url: string, requests: object[], close(): Promise<void>}>}
 */
export async function startMockLlm(scripts) {
  const requests = [];
  let counter = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      counter += 1;
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* logged raw below */ }
      requests.push({ path: req.url, raw, body });
      if (!req.url.startsWith('/v1/messages') || req.url.startsWith('/v1/messages/count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      const script = scripts[caseIdOf(body)] ?? [];
      const turns = (body.messages ?? []).filter((message) => message.role === 'assistant').length;
      sse(res, stepEvents(script[turns] ?? { text: 'done' }, counter));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
