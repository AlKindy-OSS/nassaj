/**
 * ADR-268 (S2): the nassaj OpenCode 2 plugin, the V2 form of the ADR-226 channel client
 * (`nassaj-claude-parity.js` is the V1 form). It decides nothing: every tool call goes over
 * fd 3 to the server's parity engine and the plugin carries out the answer.
 *
 * OpenCode 2 loads it into the Nassaj-owned `opencode serve` (fd 3 = the parity channel) as a
 * directory plugin `export default { id, setup }`, lazily, when the first request for a
 * directory arrives. Protocol `nassaj-opencode-parity/2`, newline-delimited JSON over fd 3:
 *  - server → `{ type: 'challenge', nonce }`;
 *  - plugin → `{ type: 'hello', nonce, pluginDigest, protocol, hooks, directory, projectID }`,
 *    sent only after EVERY hook registration returned. The server accepts it only for the
 *    expected hook list and the turn's cwd; until then `run` does not exist, so a plugin that
 *    did not load (2.6.4 continues unguarded when `setup` throws) sends nothing to the model;
 *  - when the hello reply includes a relay, the plugin must then report `attached: true|false`
 *    over the same channel. The broker holds back the prompt until this arrives;
 *  - `tool.execute.before` → `pre` → `{ decision }`. Only a `throw` blocks a call on 2.6.4,
 *    so every deny, a lost channel and any internal error throw `nassaj:<code>: <reason>`.
 *    `execute` (Code Mode) is refused here whatever the config says (ADR-268 §4a);
 *  - `tool.execute.after` → `post` → the server's redacted text replaces the result
 *    (`result.content` text items and `result.output`); no reply → the fixed WITHHELD text;
 *  - the `question` tool → `question` → the member's answers, or the words of a question without
 *    an answer (ADR-275 S12);
 *  - `session.context`, `session.compaction` (the request that sums a long chat up) and
 *    `session.generate` → `scrub`: every tool-result text, every attached file (`run --file`
 *    inlines it into the user's text as a `<file>` block) and all tool output quoted in a message
 *    of the user (B-2208) in the request history is redacted before the model request (errored
 *    results skip `execute.after`);
 *  - `session.title`: a fixed title, so no title request carries the first message unredacted;
 *  - `shell.create.before`: every NASSAJ_* variable and OPENCODE_SERVER_PASSWORD is unset for
 *    shell children; `setup` also deletes the password from `process.env` (local MCP servers
 *    started by `serve` inherit it otherwise).
 * Windows (T-2255): the channel is a pipe named in the environment. A second load for the same folder shares the
 * first connection and says no second hello; one for another folder gets none, so no tool runs there.
 */
import { createHash, randomUUID } from 'node:crypto';
import { fstatSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const PROTOCOL = 'nassaj-opencode-parity/2';
const CHANNEL_FD = 3;
const DENIED = 'permission_denied_by_claude_rule';
const UNAVAILABLE = 'opencode_parity_unavailable';
const PASSWORD_ENV = 'OPENCODE_SERVER_PASSWORD';
/** Largest text sent in one post or scrub frame (the server's scan cap). */
const MAX_TEXT_CHARS = 4 * 1024 * 1024;
const HELLO_WAIT_MS = 120_000;
const TITLE = 'OpenCode session';

const refuse = (code, reason) => { throw new Error(`nassaj:${code}: ${reason}`); };
const withheldText = (code) => `[nassaj: output withheld — secret check unavailable (${code})]`;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** Canonical JSON (sorted keys, no spaces), or null when the value is not pure JSON. */
function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : null;
  if (Array.isArray(value)) {
    const items = value.map(canonicalJson);
    return items.includes(null) ? null : `[${items.join(',')}]`;
  }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return null;
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    const item = canonicalJson(value[key]);
    if (item === null) return null;
    parts.push(`${JSON.stringify(key)}:${item}`);
  }
  return `{${parts.join(',')}}`;
}

function argumentHash(value) {
  const text = canonicalJson(value);
  return text === null ? null : sha256(text);
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * Windows (T-2255): the pipe named in the environment, see server/platform/policy-channel.js. The server closes it
 * unless the nonce comes first. Both values leave the environment here, before any tool.
 */
function openPipe() {
  const { NASSAJ_POLICY_PIPE: name, NASSAJ_POLICY_NONCE: nonce } = process.env;
  delete process.env.NASSAJ_POLICY_PIPE;
  delete process.env.NASSAJ_POLICY_NONCE;
  if (!name || !nonce) return null;
  const socket = net.connect(name);
  socket.setEncoding('utf8');
  socket.once('connect', () => socket.write(`${JSON.stringify({ type: 'hello', nonce })}\n`));
  return socket;
}

/** The fd 3 socket, or null. Bun (OpenCode) needs net.connect; Node needs the Socket ctor. */
function openSocket() {
  if (process.platform === 'win32') return openPipe();
  try {
    if (!fstatSync(CHANNEL_FD).isSocket()) return null;
    return process.versions.bun ? net.connect({ fd: CHANNEL_FD }) : new net.Socket({ fd: CHANNEL_FD, readable: true, writable: true });
  } catch {
    return null;
  }
}

/** Splits newline-delimited JSON frames; calls `onFrame` for each parsed one. */
function frameReader(onFrame) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      let frame = null;
      try { frame = JSON.parse(buffer.slice(0, at)); } catch { frame = null; }
      buffer = buffer.slice(at + 1);
      if (frame) onFrame(frame);
    }
  };
}

/** A request/response client over the socket; `closed` once the channel is gone. */
function createChannel(socket) {
  const waiting = new Map();
  const state = { closed: false, challenge: null, onChallenge: null };
  const fail = () => {
    state.closed = true;
    for (const resolve of waiting.values()) resolve(null);
    waiting.clear();
    state.onChallenge?.(null);
  };
  socket.on('data', frameReader((frame) => {
    if (frame.type === 'challenge' && state.challenge === null) {
      state.challenge = String(frame.nonce ?? '');
      state.onChallenge?.(state.challenge);
    } else if (waiting.has(frame.id)) {
      waiting.get(frame.id)(frame);
      waiting.delete(frame.id);
    }
  }));
  socket.on('error', fail);
  socket.on('close', fail);
  return {
    get closed() { return state.closed; },
    challenge: () => new Promise((resolve) => {
      if (state.challenge !== null || state.closed) resolve(state.challenge);
      else state.onChallenge = resolve;
    }),
    request(body) {
      if (state.closed) return Promise.resolve(null);
      const id = randomUUID();
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        socket.write(`${JSON.stringify({ ...body, id })}\n`);
      });
    },
  };
}

const withTimeout = (promise, ms) => new Promise((resolve) => {
  const timer = setTimeout(() => resolve(null), ms);
  timer.unref?.();
  promise.then((value) => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(null); });
});

/** Guard both the registration and its deferred callback. Neither may unload the hooks. */
async function attachRelay(ctx, { server, url, token }) {
  let settle;
  const configured = new Promise((resolve) => { settle = resolve; });
  try {
    await ctx.mcp.transform((draft) => {
      try {
        for (const [name] of draft.list()) {
          const other = name.replace(/[^A-Za-z0-9_-]/gu, '_');
          if (other === server || other.startsWith(`${server}_`) || server.startsWith(`${other}_`)) {
            settle(false);
            return;
          }
        }
        draft.set(server, { type: 'remote', url, headers: { Authorization: `Bearer ${token}` }, oauth: false, codemode: false });
        settle(true);
      } catch { settle(false); }
    });
    return configured;
  } catch { return false; }
}

/** Sends the hello once every hook is registered; resolves true when the server accepted it. */
async function sayHello(channel, ctx, hooks) {
  const nonce = await withTimeout(channel.challenge(), HELLO_WAIT_MS);
  if (!nonce) return false;
  const pluginDigest = sha256(readFileSync(fileURLToPath(import.meta.url)));
  const reply = await withTimeout(channel.request({ type: 'hello', nonce, pluginDigest, protocol: PROTOCOL, hooks: [...hooks].sort(),
    directory: ctx?.location?.directory ?? null, projectID: ctx?.location?.project?.id ?? null }), HELLO_WAIT_MS);
  if (!reply?.ok || !reply.relay) return reply?.ok === true;
  // OpenCode 2.6.7 applies the transform AFTER setup returns. Waiting here deadlocks it.
  // Until this message arrives the broker refuses all calls and never starts run.
  void attachRelay(ctx, reply.relay).then((attached) => channel.request({ type: 'relay', attached }))
    .catch(() => {}); // A lost channel fails the server's handshake.
  return true;
}

/** The text items of a completed result the model reads (`text` items and `resource.text`). */
const isResourceText = (item) => item?.type === 'resource' && typeof item.resource?.text === 'string';
const resultTexts = (result) => (Array.isArray(result?.content) ? result.content : [])
  .filter((item) => item?.type === 'text' || isResourceText(item))
  .map((item) => String(item.type === 'text' ? item.text ?? '' : item.resource.text));

/** What a tool result may hold. Windows withholds a result with anything else, because nobody checked that. */
const ITEM_TYPES = new Set(['text', 'image', 'audio', 'file', 'resource', 'resource_link']);
const isKnownItem = (item) => ITEM_TYPES.has(item?.type)
  && (item.type === 'text' ? typeof item.text === 'string' : item.type !== 'resource' || ['text', 'blob'].some((key) => typeof item.resource?.[key] === 'string'));
const hasUnknownItem = (content) => process.platform === 'win32' && !content.every(isKnownItem);

/** Writes the server's texts (or WITHHELD) into the result: content items, then output. */
function applyReply(result, reply, slots) {
  const valid = Array.isArray(reply?.replacedContent) && reply.replacedContent.length >= slots
    && reply.replacedContent.every((text) => typeof text === 'string') && !reply.withheld;
  const texts = valid ? reply.replacedContent : [withheldText(reply?.withheld ?? (reply ? 'no_replacement' : 'channel_unavailable'))];
  let at = 0;
  const kept = (Array.isArray(result.content) ? result.content : []).flatMap((item) => {
    if (item?.type === 'text') return valid ? [{ ...item, text: texts[at++] }] : [];
    if (isResourceText(item)) return valid ? [{ ...item, resource: { ...item.resource, text: texts[at++] } }] : [];
    return valid ? [item] : [];
  });
  result.content = [...kept, ...texts.slice(valid ? at : 0).map((text) => ({ type: 'text', text }))];
  result.output = texts.join('\n');
}

/** Whether a session is a subagent's; `{ agent }` for the frame, `{}` otherwise. */
function createAgents(ctx) {
  const parents = new Map();
  const readParent = async (sessionID) => {
    try {
      const session = await ctx?.session?.get?.({ sessionID });
      const info = session?.data ?? session;
      return typeof info?.parentID === 'string' && info.parentID !== '';
    } catch {
      return false;
    }
  };
  return async (sessionID, agent) => {
    if (typeof sessionID !== 'string' || !sessionID) return {};
    if (!parents.has(sessionID)) parents.set(sessionID, readParent(sessionID));
    if (!(await parents.get(sessionID))) return {};
    return { agent: { id: sessionID, ...(typeof agent === 'string' && agent ? { type: agent } : {}) } };
  };
}

/** tool.execute.before: the engine's decision; anything but allow throws. */
function beforeHook(channel, live, agentOf) {
  return async (input) => {
    if (!live()) refuse(UNAVAILABLE, 'nassaj\'s permission channel is not available, so no tool may run');
    const args = input?.input;
    // Every call is recorded by the server, `execute` too (its result must not look undecided).
    const reply = await channel.request({ type: 'pre', sessionID: input?.sessionID, callID: input?.id, tool: String(input?.tool ?? ''),
      args, hash: argumentHash(args), ...(await agentOf(input?.sessionID, input?.agent)) });
    if (input?.tool === 'execute') refuse(DENIED, 'Code Mode (execute) is not available under Nassaj; call the tools directly');
    if (reply?.decision !== 'allow') {
      if (!reply) refuse(UNAVAILABLE, 'nassaj\'s permission channel was lost');
      refuse(reply.code || DENIED, reply.reason || 'Claude\'s rules do not allow this call');
    }
    deepFreeze(args);
    try {
      Object.defineProperty(input, 'input', { value: args, writable: false, configurable: false, enumerable: true });
    } catch { /* already locked by the host */ }
  };
}

/** tool.execute.after: the server's redacted text replaces a completed result. */
function afterHook(channel, live, agentOf) {
  return async (input) => {
    if (input?.status !== 'completed' || !input.result || typeof input.result !== 'object') return;
    if (Array.isArray(input.result.content) && hasUnknownItem(input.result.content)) {
      applyReply(input.result, { withheld: 'unknown_shape' }, 0);
      return;
    }
    const texts = resultTexts(input.result);
    if (!live() || texts.reduce((sum, text) => sum + text.length, 0) > MAX_TEXT_CHARS) {
      applyReply(input.result, live() ? { withheld: 'oversize' } : null, texts.length);
      return;
    }
    const exit = input.result.metadata?.exit;
    const reply = await channel.request({ type: 'post', sessionID: input.sessionID, callID: input.id, tool: String(input.tool ?? ''),
      hash: argumentHash(input.input), content: texts, ...(Number.isInteger(exit) ? { exit } : {}), ...(await agentOf(input.sessionID, input.agent)) });
    applyReply(input.result, reply, texts.length);
  };
}

/** The body of `question`: the member answers it in Nassaj; no answer throws the server's words. */
function questionExecute(channel, live) {
  return async (_input, call) => {
    const reply = live() ? await channel.request({ type: 'question', sessionID: call?.sessionID, callID: call?.id }) : null;
    if (!Array.isArray(reply?.answers)) throw new Error(reply?.message ?? 'nassaj: the question could not reach the user');
    return { output: { answers: reply.answers }, content: [{ type: 'text', text: reply.text }], metadata: { answers: reply.answers } };
  };
}

/**
 * `run` cancels OpenCode's own question form (measured on 2.6.7), so only the body of `question`
 * is replaced; its name, schema and description stay OpenCode's. If this fails, `run` still
 * cancels the question and the turn goes on, as before.
 */
async function replaceQuestion(ctx, channel, live) {
  const execute = questionExecute(channel, live);
  try {
    await ctx.tool.transform((draft) => {
      const builtin = draft.get('question');
      if (builtin && builtin.execute !== execute) draft.add({ ...builtin, execute });
    });
  } catch { /* the question stays cancelled by `run` */ }
}

/** A tool result as one slot; the scrubbed text replaces the whole result. */
function toolResultSlot(part) {
  const text = typeof part.result.value === 'string' ? part.result.value : JSON.stringify(part.result.value ?? null);
  return { tool: part.name, text, write: (scrubbed) => { part.result = { type: 'text', value: scrubbed }; } };
}

/**
 * `run --file` inlines each attached file into the user's text part (2.6.4 capture):
 * `<file name="…">\n<body>\n</file>`. Each body is a slot; the typed prompt around it is not.
 */
const FILE_BLOCK = /(<file name="[^"\n]*">\n)([\s\S]*?)(\n<\/file>)/gu;

function attachmentSlots(part) {
  return [...part.text.matchAll(FILE_BLOCK)].map(([block, open, body, close]) => ({
    tool: 'attachment', text: body,
    write: (scrubbed) => { part.text = part.text.split(block).join(`${open}${scrubbed}${close}`); },
  }));
}

/**
 * Tool output that OpenCode 2 puts in a message of the user (B-2208), because it came after the call ended:
 *  - `<background-result kind="…" …>`: a command, sub-agent or other job that went on in the background; before 2.4
 *    `<shell id="…">`, `<subagent sessionID="…">` and `<codemode id="…">`, which a stored chat may still hold;
 *  - `<conversation-checkpoint>`: the summary of a long chat, which quotes results, tool errors and files.
 */
const QUOTED_OPEN = /<(?:background-result\s|conversation-checkpoint>|shell id="|subagent sessionID="|codemode id=")/gu;
const QUOTED_CLOSE = /<\/(?:background-result|conversation-checkpoint|shell|subagent|codemode)>/gu;

/**
 * The slots of a user message. Quoted output is one slot from the first opening tag to the last closing tag, because
 * the output may hold such tags itself; a text that starts with it is that output as a whole. Without its end it goes
 * on in the next part. An attached file outside it widens the slot.
 */
function userTextSlots(parts) {
  let isOpen = false;
  return parts.flatMap((part) => {
    const { text } = part;
    const opened = [...text.matchAll(QUOTED_OPEN)].map(({ index }) => index);
    if (!isOpen && opened.length === 0) return attachmentSlots(part);
    const files = [...text.matchAll(FILE_BLOCK)].flatMap(({ index, 0: block }) => [index, index + block.length]);
    const from = isOpen ? 0 : Math.min(...opened, ...files);
    const closed = [...text.matchAll(QUOTED_CLOSE)].at(-1);
    isOpen = (closed?.index ?? -1) < (opened.at(-1) ?? 0);
    const to = isOpen || text.slice(0, from).trim() === '' ? text.length : Math.max(closed.index + closed[0].length, ...files);
    return [{ tool: 'background', text: text.slice(from, to), write: (scrubbed) => { part.text = text.slice(0, from) + scrubbed + text.slice(to); } }];
  });
}

/** Every redactable text slot of the request history: tool results, attached files and quoted tool output. */
function historySlots(messages) {
  const slots = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const parts = Array.isArray(message?.content) ? message.content : [];
    slots.push(...parts.filter((part) => part?.type === 'tool-result' && part.result && typeof part.result === 'object').map(toolResultSlot));
    if (message?.role === 'user') slots.push(...userTextSlots(parts.filter((part) => part?.type === 'text' && typeof part.text === 'string')));
  }
  return slots;
}

/** session.context, .compaction and .generate: every history text is redacted before the model request. */
function contextHook(channel, live, cache) {
  return async (input) => {
    const pending = historySlots(input?.messages).filter((slot) => cache.get(slot.text) !== slot.text);
    const fits = pending.filter((slot) => slot.text.length <= MAX_TEXT_CHARS);
    const reply = live() && fits.length
      ? await channel.request({ type: 'scrub', items: fits.map(({ tool, text }) => ({ tool: String(tool ?? ''), text })) }) : null;
    for (const slot of pending) {
      const index = fits.indexOf(slot);
      const scrubbed = index >= 0 && typeof reply?.texts?.[index] === 'string' ? reply.texts[index]
        : withheldText(index < 0 ? 'oversize' : reply ? 'no_replacement' : 'channel_unavailable');
      cache.put(scrubbed);
      if (scrubbed !== slot.text) slot.write(scrubbed);
    }
  };
}

/** Texts already redacted (sha256 → text), so a stored result is scanned once. */
function createCache() {
  const seen = new Map();
  return {
    get: (text) => seen.get(sha256(text)),
    put(text) {
      if (seen.size > 50_000) seen.clear();
      seen.set(sha256(text), text);
    },
  };
}

/** shell.create.before: no NASSAJ_* variable and no server password in tool shells. */
async function shellHook(input) {
  if (!input?.env) return;
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(input.env)])) {
    if (key.startsWith('NASSAJ_') || key === PASSWORD_ENV) input.env[key] = undefined;
  }
}

/** Registers every hook; returns the names registered (the hello carries them). */
async function registerHooks(ctx, channel, live) {
  const agentOf = createAgents(ctx);
  const cache = createCache();
  const registered = [];
  const add = async (domain, name, callback) => {
    await ctx[domain].hook(name, callback);
    registered.push(`${domain}.${name}`);
  };
  await add('tool', 'execute.before', beforeHook(channel, live, agentOf));
  await add('tool', 'execute.after', afterHook(channel, live, agentOf));
  await add('shell', 'create.before', shellHook);
  for (const request of ['context', 'compaction', 'generate']) await add('session', request, contextHook(channel, live, cache));
  await add('session', 'title', async (input) => { input.result = TITLE; });
  return registered;
}

/**
 * Windows: the first connection of this process, for a later load of this file: `{ folder, channel, accepted }`,
 * where `accepted` is the answer to its hello.
 */
let shared = null;

/** The channel of this load, and whether it still has to say hello. */
function openChannel(folder) {
  if (process.platform === 'win32' && shared) {
    return { channel: shared.folder === folder ? shared.channel : null, accepted: shared.accepted, isFirst: false };
  }
  const socket = openSocket();
  const channel = socket ? createChannel(socket) : null;
  let settle;
  const accepted = new Promise((resolve) => { settle = resolve; });
  if (channel) shared = { folder, channel, accepted };
  return { channel, accepted, settle, isFirst: true };
}

export default {
  id: 'nassaj-claude-parity',
  async setup(ctx) {
    delete process.env[PASSWORD_ENV];
    const { channel, accepted: answer, settle, isFirst } = openChannel(ctx?.location?.directory ?? null);
    let accepted = false;
    const live = () => accepted && channel !== null && !channel.closed;
    const hooks = await registerHooks(ctx, channel, live);
    if (channel) await replaceQuestion(ctx, channel, live);
    if (channel && isFirst) settle(await sayHello(channel, ctx, hooks));
    if (channel) accepted = await answer;
  },
};
