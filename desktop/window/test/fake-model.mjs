/**
 * A model on this computer that Claude Code can talk to. Nassaj shows an answer of Claude block by block, not
 * word by word, so the answer comes in several blocks, slowly enough to see it grow.
 */
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export const MODEL = 'proof-model';
const BLOCKS = 6;
const PAUSE_MS = 900;

const json = (response, body) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

async function answer(response, blocks) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  send({ type: 'message_start', message: { id: `msg_proof_${Date.now()}`, type: 'message', role: 'assistant', model: MODEL,
    content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  for (const [index, text] of blocks.entries()) {
    send({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    send({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
    send({ type: 'content_block_stop', index });
    await delay(PAUSE_MS);
  }
  send({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: blocks.length } });
  send({ type: 'message_stop' });
  response.end();
}

/** The last word is `end<n>` with the number of the answer, so an earlier answer is never taken for a later one. */
export async function startFakeModel() {
  let answers = 0;
  const server = http.createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8').on('data', (chunk) => { raw += chunk; }).on('end', () => {
      if (request.url.startsWith('/v1/models')) return json(response, { data: [{ id: MODEL }] });
      if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return json(response, { input_tokens: 1 });
      // Claude also asks for a title or a summary; those requests have no tools and get a short answer.
      if (!JSON.parse(raw).tools?.length) return answer(response, ['done']);
      answers += 1;
      return answer(response, [...Array.from({ length: BLOCKS }, (_, index) => `word${answers}-${index}`), `end${answers}`]);
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${server.address().port}`, answers: () => answers, close: () => server.close() };
}
