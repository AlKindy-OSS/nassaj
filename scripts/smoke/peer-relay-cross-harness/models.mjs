/**
 * The scripted models of the cross-harness round trip: the Responses API for the real Codex CLI,
 * the Messages API for the real Claude CLI, Chat Completions for the real OpenCode and the Gemini API for the
 * real Antigravity. Each decides from the text of the
 * conversation it is sent, never from call order, so extra requests of a CLI change nothing.
 */
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

export const PEER_OPEN = '<nassaj-peer-message';
const shortId = () => randomUUID().replaceAll('-', '').slice(0, 12);

async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  try { return JSON.parse(body); } catch { return {}; }
}

function sse(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  return (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

/**
 * What a turn asks for. A member's `TELL <session id> <text>` sends that text once; a relayed
 * message is answered in plain words, except that one starting `ANSWER WITH TOOL` is answered
 * with the tool, to the session the message names, and one holding `RUN COMMAND <command>` runs it first.
 * `NATIVE LIST` and `NATIVE TELL <name> <text>` use
 * Claude's own session tools, whatever nassaj offers.
 */
export function decide(text) {
  if (/\bNATIVE LIST\b/u.test(text)) return { list: true, after: 'LISTED' };
  const native = /\bNATIVE TELL (\S+) (.+)/u.exec(text);
  if (native) return { send: { to: native[1], message: native[2].trim() }, native: true, after: 'TOLD THEM' };
  const tell = /\bTELL (\S+) ([^"\n]+)/u.exec(text);
  if (tell && !text.includes(PEER_OPEN)) return { send: { to: `nassaj:${tell[1]}`, message: tell[2].trim() }, after: 'TOLD THEM' };
  const from = /<nassaj-peer-message[^>]* from="([^"]+)"/u.exec(text)?.[1];
  const task = /QUESTION (\w+)/u.exec(text)?.[1];
  if (from && text.includes('ANSWER WITH TOOL')) return { send: { to: `nassaj:${from}`, message: `TOOL ANSWER ${task}` }, after: 'ANSWERED' };
  const command = /RUN COMMAND ([^\n]+)/u.exec(text)?.[1];
  if (from && command) return { command, after: `RAN IT ${task}` };
  if (from && task) return { say: `PLAIN ANSWER ${task}` };
  return { say: from ? 'NOTED' : 'HELLO' };
}

const textOf = (content) => (typeof content === 'string' ? content
  : (content ?? []).map((part) => part.text ?? '').join('\n'));

/** Codex: the last user message, and whether a tool already answered after it. */
function readCodexTurn(input) {
  const lastUser = input.findLastIndex((item) => item.type === 'message' && item.role === 'user');
  return { text: textOf(input[lastUser]?.content), toolDone: input.slice(lastUser + 1).some((item) => /_output$/u.test(item.type)) };
}

const codexSay = (text) => ({ type: 'message', id: `msg_${shortId()}`, role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }] });
const codexSend = (input) => ({ type: 'custom_tool_call', id: `ct_${shortId()}`, call_id: `call_${shortId()}`, status: 'completed', name: 'exec',
  input: `const r = await tools.mcp__nassaj_relay__send_message(${JSON.stringify(input)}); text(r.content[0].text);` });

/** Refuse only B's synthetic login on a direct quota probe or a relayed question, never the initial TELL. */
function quotaRefusal(entry, res) {
  const { text, account, model } = entry;
  const relayed = text.includes(PEER_OPEN) && text.includes(`QUESTION exhausted_${model}`);
  if (!relayed && !text.includes(`DIRECT ${model} exhausted`)) return false;
  if (account !== (model === 'claude' ? 'Bearer made-up-token-2' : 'Bearer made-up-key-2')) return false;
  entry.status = 429;
  const message = 'You have hit your limit';
  const error = model === 'claude' ? { type: 'error', error: { type: 'rate_limit_error', message } }
    : { error: { type: 'insufficient_quota', code: 'insufficient_quota', message } };
  res.writeHead(429, { 'Content-Type': 'application/json', 'x-should-retry': 'false' }).end(JSON.stringify(error));
  return true;
}

function codexHandler(log, gate) {
  return async (req, res) => {
    const { input = [] } = await readJson(req);
    const { text, toolDone } = readCodexTurn(input);
    const plan = decide(text);
    log.push({ model: 'codex', account: req.headers.authorization, text, toolDone, tail: JSON.stringify(input.slice(-2)) });
    if (quotaRefusal(log.at(-1), res)) return;
    await gate(text);
    const item = plan.send && !toolDone ? codexSend(plan.send) : codexSay(plan.send ? plan.after : plan.say);
    const event = sse(res);
    const response = { id: `resp_${shortId()}`, status: 'in_progress', output: [] };
    event('response.created', { response });
    event('response.output_item.added', { output_index: 0, item });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response: { ...response, status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } });
    res.end();
  };
}

/** Claude: everything the user side said since the last assistant text, and the tools already used for it. */
function readClaudeTurn(messages) {
  const isPlainUser = (m) => m.role === 'user' && !(Array.isArray(m.content) && m.content.some((part) => part.type === 'tool_result'));
  const lastUser = messages.findLastIndex(isPlainUser);
  const used = messages.slice(lastUser + 1).flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((part) => part.type === 'tool_use').map((part) => part.name);
  return { text: textOf(messages[lastUser]?.content), used };
}

/** The tool of a plan: Claude's own in a woken turn or when asked for, else the one this node gives Claude. */
function claudeTool(plan, text, sendTool) {
  if (plan.list) return 'ListAgents';
  return plan.native || text.includes(PEER_OPEN) ? 'SendMessage' : sendTool;
}

function claudeBlock(plan, { text, used }, tools, sendTool) {
  if (plan.command && !used.includes('Bash')) return { type: 'tool_use', id: `toolu_${shortId()}`, name: 'Bash', input: { command: plan.command, description: 'relay smoke' } };
  const name = claudeTool(plan, text, sendTool);
  if (!(plan.send || plan.list) || used.includes(name)) return { type: 'text', text: plan.after ?? plan.say };
  const offered = (tools ?? []).some((tool) => tool.name === name && tool.defer_loading !== true);
  if (!offered && !used.includes('ToolSearch')) {
    return { type: 'tool_use', id: `toolu_${shortId()}`, name: 'ToolSearch', input: { query: `select:${name}`, max_results: 1 } };
  }
  return { type: 'tool_use', id: `toolu_${shortId()}`, name, input: plan.list ? {} : { ...plan.send, summary: 'relay smoke' } };
}

function claudeHandler(log, sendTool, gate, outputTokens) {
  return async (req, res) => {
    const body = await readJson(req);
    if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(req.url.includes('count_tokens') ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(req.url.includes('count_tokens') ? '{"input_tokens":10}' : '{"type":"error","error":{"type":"not_found_error","message":"scripted"}}');
      return;
    }
    const { text, used } = readClaudeTurn(body.messages ?? []);
    const block = claudeBlock(decide(text), { text, used }, body.tools, sendTool);
    log.push({ model: 'claude', account: req.headers.authorization, text, used, answered: block.name ?? block.text,
      questions: JSON.stringify(body.messages ?? []).match(/QUESTION \w+/gu) ?? [],
      told: JSON.stringify(body).includes('The other nassaj sessions, of every harness'), tail: JSON.stringify(body.messages?.slice(-2)) });
    if (quotaRefusal(log.at(-1), res)) return;
    await gate(text);
    const message = { id: `msg_${shortId()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null,
      stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
    const stop = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
    if (body.stream !== true) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
      return;
    }
    const event = sse(res);
    event('message_start', { message });
    event('content_block_start', { index: 0, content_block: block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } });
    event('content_block_delta', { index: 0, delta: block.type === 'text' ? { type: 'text_delta', text: block.text }
      : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: outputTokens } });
    event('message_stop', {});
    res.end();
  };
}

/** OpenCode: the last user message, and whether a tool already answered after it. */
function openCodeHandler(log, gate) {
  return async (req, res) => {
    const { messages = [], tools = [] } = await readJson(req);
    const lastUser = messages.findLastIndex((message) => message.role === 'user');
    const text = textOf(messages[lastUser]?.content);
    const plan = decide(text);
    const name = tools.map((tool) => tool.function.name).find((tool) => tool.endsWith('_send_message'));
    const send = plan.send && name && !messages.slice(lastUser + 1).some((message) => message.role === 'tool');
    log.push({ model: 'opencode', text, tool: name, tail: JSON.stringify(messages.slice(-2)) });
    await gate(text);
    const delta = send ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${shortId()}`, type: 'function',
      function: { name, arguments: JSON.stringify(plan.send) } }] } : { role: 'assistant', content: plan.send ? plan.after : plan.say };
    const chunk = (choice, usage) => `data: ${JSON.stringify({ id: `c_${shortId()}`, object: 'chat.completion.chunk', created: 1, model: 'm1',
      choices: [{ index: 0, ...choice }], ...usage })}\n\n`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(chunk({ delta, finish_reason: null }) + chunk({ delta: {}, finish_reason: send ? 'tool_calls' : 'stop' },
      { usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }) + 'data: [DONE]\n\n');
  };
}

/** Antigravity: the last prompt, and whether a tool already answered after it. A prompt with `HOLD` waits for `held.release()`. */
function antigravityHandler(log, held) {
  return async (req, res) => {
    const { contents = [], tools = [], ...rest } = await readJson(req);
    const main = JSON.stringify(tools).includes('call_mcp_tool');
    const lastUser = contents.findLastIndex((content) => textOf(content.parts).includes('<USER_REQUEST>'));
    const text = textOf(contents[lastUser]?.parts);
    const plan = main ? decide(text) : { say: 'NOTHING' };
    const server = /nassaj-relay-[0-9a-f]{8}_relay/u.exec(JSON.stringify({ rest, contents }))?.[0];
    const toolDone = contents.slice(lastUser + 1).some((content) => (content.parts ?? []).some((part) => part.functionResponse));
    log.push({ model: 'antigravity', main, text, server, toolDone, tail: JSON.stringify(contents.slice(-2)) });
    if (main && text.includes('HOLD')) await held.wait();
    const part = plan.send && server && !toolDone
      ? { functionCall: { name: 'call_mcp_tool', args: { ServerName: server, ToolName: 'send_message', Arguments: plan.send } } }
      : { text: plan.send ? plan.after : plan.say };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { totalTokenCount: 2 } })}\n\n`);
  };
}

/** A gate the script opens: `reached()` resolves when a held prompt arrives, `release()` lets it go, `reset()` closes it again. */
function createHold() {
  const gate = () => { let open; const promise = new Promise((resolve) => { open = resolve; }); return { promise, open }; };
  let [arrived, released] = [gate(), gate()];
  return { wait: () => { arrived.open(); return released.promise; }, reached: () => arrived.promise, release: () => released.open(),
    reset: () => { [arrived, released] = [gate(), gate()]; } };
}

const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});

/**
 * Starts the models on loopback; every request is appended to `log`. A model asked by a session to
 * answer SLOWLY, or told by a member to HOLD ON, answers only once `letGo()` was called. `sendTool` is what Claude sends with in a member's turn.
 */
export async function startModels({ key, cert, sendTool = 'SendMessage', outputTokens = 3 }) {
  const log = [];
  const waiting = new Map();
  const answeredBefore = new Set();
  const isHeld = (text) => (text.includes(PEER_OPEN) ? text.includes('SLOWLY') : text.includes('HOLD ON'));
  const gate = (text) => (isHeld(text) && !answeredBefore.has(text)
    ? new Promise((resolve) => { waiting.set(text, resolve); }) : undefined);
  const letGo = () => { for (const [text, resolve] of waiting) { answeredBefore.add(text); resolve(); } };
  const onCodex = codexHandler(log, gate);
  const onClaude = claudeHandler(log, sendTool, gate, outputTokens);
  const codex = createHttpServer(onCodex);
  // Port 443 answers for both vendors: a Codex home without a provider of its own asks api.openai.com.
  const claude = createHttpsServer({ key, cert }, (req, res) => {
    if (req.headers.host !== 'api.openai.com') return onClaude(req, res);
    return req.url.endsWith('/responses') && req.method === 'POST' ? onCodex(req, res) : res.writeHead(404).end();
  });
  const openCode = createHttpServer(openCodeHandler(log, gate));
  const held = createHold();
  const antigravity = createHttpServer(antigravityHandler(log, held));
  const antigravityPort = await listen(antigravity, 0);
  const codexPort = await listen(codex, 0);
  const openCodePort = await listen(openCode, 0);
  await listen(claude, 443);
  return { log, held, codexPort, openCodePort, antigravityPort, letGo, close: () => { for (const server of [codex, claude, openCode, antigravity]) { server.closeAllConnections(); server.close(); } } };
}
