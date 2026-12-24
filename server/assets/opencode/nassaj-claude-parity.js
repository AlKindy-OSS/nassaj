/**
 * ADR-226 (B-1759..B-1763): the nassaj OpenCode plugin is a channel client. It decides
 * nothing itself: every tool call goes over fd 3 to the server's parity engine (Claude's
 * hooks, rules and mode), and the plugin only carries out the answer.
 *
 * Protocol `nassaj-opencode-parity/1`, newline-delimited JSON over fd 3 (a socketpair the
 * server created for this child; opencode marks it CLOEXEC, so tool children never hold it):
 *  - server → `{ type: 'challenge', nonce }` (a per-turn nonce, never in env);
 *  - plugin → `{ type: 'hello', id, nonce, pluginDigest, protocol }`; the server writes the
 *    prompt to stdin only after it accepted this hello (`{ id, ok: true }`), so a turn whose
 *    plugin did not load sends nothing to the model;
 *    The reply may carry `relay: { server, url, token }` (ADR-280): the `config` hook adds it as one
 *    MCP server in memory, so its token is in no file, argument or environment. A server the member
 *    already has under that name is left alone;
 *  - `tool.execute.before` → `{ type: 'pre', id, sessionID, callID, tool, args, hash, agent? }` →
 *    `{ id, decision, reason }`. Allow: the args are deep-frozen and `output.args` locked, so
 *    a later plugin cannot change what runs. Anything else throws `nassaj:<code>: <reason>`;
 *  - `tool.execute.after` → `{ type: 'post', …, output | content, exit }` → `{ id, block, reason,
 *    additionalContext, replacedOutput | replacedContent }` (Claude's PostToolUse hooks, then
 *    the server's secret redaction, T-1801 M3 / ADR-236 §5). The plugin REPLACES the result
 *    with the server's text: `output.output` for built-ins, the text items of
 *    `output.content` for MCP results (B-1852). No channel, no reply or no replacement →
 *    the fixed WITHHELD text (ADR-236 §4), never the raw output. MCP `resource.text` items are
 *    text too. A result above 4 MiB is withheld here, unsent;
 *  - `experimental.chat.messages.transform` → `{ type: 'scrub', items }` → `{ texts }`: before
 *    every model request, every tool part's output or error text and every synthetic text part
 *    (`--file` attachments, MCP resources, data URLs) is redacted (errored tools never reach
 *    `tool.execute.after`, S0 O-8c/O-8d). A cache keyed by the sha256 of the RAW text holds the
 *    redacted text, so a stored raw part is scanned once, not on every request; it is cleared
 *    when the server's known-set generation changes. Frames are batched to ≤ 4 MiB;
 *  - `shell.env`: every NASSAJ_* variable is unset for bash children (assigning `undefined`;
 *    `delete` does not remove an inherited variable, stage 0 item 5).
 * No fd 3 at load (a nested opencode started from bash inherits the plugin entry but not fd
 * 3), a refused hello, a lost channel or a server error: every tool call is refused.
 *
 * This plugin must be FIRST in the plugin list (a plugin before it could show it decoy
 * args). Only the plugin function is exported: opencode loads every export as a plugin.
 */
import { createHash, randomUUID } from 'node:crypto';
import { fstatSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const PROTOCOL = 'nassaj-opencode-parity/1';
const CHANNEL_FD = 3;
const DENIED = 'permission_denied_by_claude_rule';
const UNAVAILABLE = 'opencode_parity_unavailable';
/** Cache bound (chars of redacted text held); past it the cache starts over. */
const CACHE_CHARS = 64 * 1024 * 1024;
/** Largest text sent in one post or scrub frame (the server's scan cap). */
const MAX_TEXT_CHARS = 4 * 1024 * 1024;
/** The fixed withheld text (same as server/services/permission-parity/tool-output-redaction.js). */
function withheldText(code, exit) {
  const tail = Number.isInteger(exit) ? `, exit=${exit}` : '';
  return `[nassaj: output withheld — secret check unavailable (${code}); the command ran${tail}]`;
}
/** How long the plugin waits for the server's challenge and its hello answer. */
const HELLO_WAIT_MS = 120_000;
/** How long OpenCode waits for the session relay; it is on loopback. */
const RELAY_TIMEOUT_MS = 5_000;

const refuse = (code, reason) => { throw new Error(`nassaj:${code}: ${reason}`); };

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
  return text === null ? null : createHash('sha256').update(text).digest('hex');
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/** sha256 of this file as loaded: the server compares it with the plugin it shipped. */
function ownDigest() {
  return createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex');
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

/** The fd 3 socket, or null. Bun (opencode) needs net.connect; Node needs the Socket ctor. */
function openSocket() {
  if (process.platform === 'win32') return openPipe();
  try {
    if (!fstatSync(CHANNEL_FD).isSocket()) return null;
    return process.versions.bun
      ? net.connect({ fd: CHANNEL_FD })
      : new net.Socket({ fd: CHANNEL_FD, readable: true, writable: true });
  } catch {
    return null;
  }
}

/** A request/response client over one socket; `closed` once the channel is gone. */
function createChannel(socket) {
  const waiting = new Map();
  const state = { closed: false, challenge: null, onChallenge: null };
  const fail = () => {
    state.closed = true;
    for (const resolve of waiting.values()) resolve(null);
    waiting.clear();
    state.onChallenge?.(null);
  };
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      let frame = null;
      try { frame = JSON.parse(buffer.slice(0, at)); } catch { frame = null; }
      buffer = buffer.slice(at + 1);
      if (frame?.type === 'challenge' && state.challenge === null) {
        state.challenge = String(frame.nonce ?? '');
        state.onChallenge?.(state.challenge);
      } else if (frame && waiting.has(frame.id)) {
        waiting.get(frame.id)(frame);
        waiting.delete(frame.id);
      }
    }
  });
  socket.on('error', fail);
  socket.on('close', fail);
  return {
    get closed() { return state.closed; },
    challenge: () => new Promise((resolve) => {
      if (state.challenge !== null || state.closed) resolve(state.challenge);
      else state.onChallenge = resolve;
    }),
    /** Sends one request; resolves with its reply, or null when the channel is lost. */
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

/** Opens the channel and completes the hello: `{ channel, relay }`; null means deny-all. */
async function connect() {
  const socket = openSocket();
  if (!socket) return null;
  const channel = createChannel(socket);
  const nonce = await withTimeout(channel.challenge(), HELLO_WAIT_MS);
  if (!nonce) return null;
  const reply = await withTimeout(channel.request({ type: 'hello', nonce, pluginDigest: ownDigest(), protocol: PROTOCOL }),
    HELLO_WAIT_MS);
  return reply?.ok === true ? { channel, relay: reply.relay ?? null } : null;
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
/** An MCP result carries `content[]` and no `output` string (S0 O-8b). */
const isMcpResult = (output) => typeof output?.output !== 'string' && Array.isArray(output?.content);
const isResourceText = (item) => item?.type === 'resource' && typeof item.resource?.text === 'string';
/** The text of every MCP item the model reads: `text` items and `resource.text` (qa 6). */
const mcpTexts = (output) => output.content.filter((item) => item?.type === 'text' || isResourceText(item))
  .map((item) => String(item.type === 'text' ? item.text ?? '' : item.resource.text));
const sum = (texts) => texts.reduce((total, text) => total + text.length, 0);

/** MCP content with its text slots replaced in order, extra texts appended; null = withhold. */
function replacedMcp(content, texts) {
  let at = 0;
  const next = () => texts[at++];
  const items = content.map((item) => {
    if (item?.type === 'text') return { ...item, text: next() };
    return isResourceText(item) ? { ...item, resource: { ...item.resource, text: next() } } : item;
  });
  return [...items, ...texts.slice(at).map((text) => ({ type: 'text', text }))];
}

/** Writes the server's texts (or WITHHELD) into the result; returns the texts written. */
function applyReply(output, reply, exit) {
  const withheld = (code) => withheldText(code ?? (reply ? 'no_replacement' : 'channel_unavailable'), exit);
  if (isMcpResult(output)) {
    const slots = mcpTexts(output).length;
    const valid = Array.isArray(reply?.replacedContent) && reply.replacedContent.every((t) => typeof t === 'string')
      && reply.replacedContent.length >= slots && !reply.withheld;
    const texts = valid ? reply.replacedContent : [withheld(reply?.withheld)];
    output.content = valid ? replacedMcp(output.content, texts) : [{ type: 'text', text: texts[0] }];
    return texts;
  }
  const text = typeof reply?.replacedOutput === 'string' && !reply.withheld ? reply.replacedOutput : withheld(reply?.withheld);
  if (output && typeof output === 'object') output.output = text;
  return [text];
}

/** Every text the model reads that no tool hook covered: tool output/error and synthetic text parts. */
function historyTexts(messages) {
  const found = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const part of Array.isArray(message?.parts) ? message.parts : []) {
      if (part?.type === 'text' && part.synthetic === true && typeof part.text === 'string') {
        found.push({ target: part, field: 'text', tool: 'synthetic', args: undefined });
      }
      if (part?.type !== 'tool' || !part.state || typeof part.state !== 'object') continue;
      for (const field of ['output', 'error']) {
        if (typeof part.state[field] === 'string') found.push({ target: part.state, field, tool: part.tool, args: part.state.input });
      }
    }
  }
  return found;
}

/** raw sha256 → redacted text, bounded, cleared on a new known-set generation (qa C2, 14). */
function createCache() {
  const map = new Map();
  const state = { chars: 0, generation: null };
  return {
    get: (raw) => map.get(sha256(raw)),
    put(raw, redacted) {
      if (state.chars > CACHE_CHARS) { map.clear(); state.chars = 0; }
      map.set(sha256(raw), redacted);
      map.set(sha256(redacted), redacted);
      state.chars += redacted.length;
    },
    generation(value) {
      if (!Number.isInteger(value) || value === state.generation) return;
      if (state.generation !== null) { map.clear(); state.chars = 0; }
      state.generation = value;
    },
  };
}

/** Batches of pending items, each ≤ MAX_TEXT_CHARS in sum; an item alone above it is `oversize`. */
function batchesOf(pending) {
  const batches = [];
  let current = [];
  let size = 0;
  for (const item of pending) {
    const length = item.target[item.field].length;
    if (length > MAX_TEXT_CHARS) { item.oversize = true; continue; }
    if (size + length > MAX_TEXT_CHARS && current.length) { batches.push(current); current = []; size = 0; }
    current.push(item);
    size += length;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** tool.execute.after: the server's redacted final text replaces the result. */
function afterHook(channel, live, cache, agents) {
  return async (input, output) => {
    const exit = Number.isInteger(output?.metadata?.exit) ? output.metadata.exit : undefined;
    const raw = isMcpResult(output) ? mcpTexts(output) : [typeof output?.output === 'string' ? output.output : ''];
    // ADR-236 §4: no channel → the result is withheld, never passed raw; above the cap, unsent.
    if (!live() || sum(raw) > MAX_TEXT_CHARS) {
      applyReply(output, live() ? { withheld: 'oversize' } : null, exit);
      return;
    }
    const body = isMcpResult(output) ? { content: raw } : { output: raw[0] };
    const reply = await channel.request({ type: 'post', sessionID: input?.sessionID, callID: input?.callID,
      tool: String(input?.tool ?? ''), hash: argumentHash(input?.args), ...body, ...(exit === undefined ? {} : { exit }),
      ...(await agents.of(input?.sessionID)) });
    cache.generation(reply?.generation);
    const written = applyReply(output, reply, exit);
    if (!isMcpResult(output)) cache.put(raw[0], written[0]);
    for (const text of written) cache.put(text, text);
  };
}

/** messages.transform: everything not already redacted goes to the server once, in ≤ 4 MiB frames. */
function transformHook(channel, live, cache) {
  return async (_input, output) => {
    const pending = [];
    for (const item of historyTexts(output?.messages)) {
      const hit = cache.get(item.target[item.field]);
      if (hit === undefined) pending.push(item);
      else if (hit !== item.target[item.field]) item.target[item.field] = hit;
    }
    for (const batch of batchesOf(pending)) {
      const reply = live() ? await channel.request({ type: 'scrub',
        items: batch.map(({ target, field, tool, args }) => ({ tool: String(tool ?? ''), args, text: target[field] })) }) : null;
      cache.generation(reply?.generation);
      batch.forEach((item, i) => {
        item.text = typeof reply?.texts?.[i] === 'string' ? reply.texts[i] : withheldText(reply ? 'no_replacement' : 'channel_unavailable');
      });
    }
    for (const item of pending) {
      const text = item.oversize ? withheldText('oversize') : item.text;
      cache.put(item.target[item.field], text);
      item.target[item.field] = text;
    }
  };
}

/**
 * B-1748 (ii): which sessions are subagents. A `task` child session has a `parentID`; its
 * calls carry `agent: { id: sessionID, type? }`, which the server forwards to Claude's hooks
 * as `agent_id` / `agent_type` (the fields Claude's own subagent payloads carry). Learnt from
 * `session.created|updated` events, else read once per session from OpenCode's client. A
 * session that cannot be read is treated as top-level, as tmpfs-guard treats an unknown source.
 */
function createAgents(client) {
  const parents = new Map();
  const names = new Map();
  async function readParent(sessionID) {
    try {
      const res = await client?.session?.get?.({ path: { id: sessionID } });
      return typeof res?.data?.parentID === 'string' && res.data.parentID !== '';
    } catch {
      return false;
    }
  }
  return {
    event(event) {
      const info = event?.properties?.info;
      if (!/^session\.(created|updated)$/.test(String(event?.type)) || typeof info?.id !== 'string') return;
      if (typeof info.parentID === 'string' && info.parentID) parents.set(info.id, Promise.resolve(true));
    },
    name(sessionID, agent) {
      if (typeof sessionID === 'string' && typeof agent === 'string' && agent) names.set(sessionID, agent);
    },
    /** `{ agent }` for a subagent's call, `{}` for a top-level session's. */
    async of(sessionID) {
      if (typeof sessionID !== 'string' || !sessionID) return {};
      if (!parents.has(sessionID)) parents.set(sessionID, readParent(sessionID));
      if (!(await parents.get(sessionID))) return {};
      return { agent: { id: sessionID, ...(names.has(sessionID) ? { type: names.get(sessionID) } : {}) } };
    },
  };
}

/** ADR-280: adds the session relay to OpenCode's merged configuration, in memory only. */
function relayConfigHook(relay) {
  return async (config) => {
    if (!relay || !config || config.mcp?.[relay.server]) return;
    config.mcp = { ...config.mcp, [relay.server]: { type: 'remote', url: relay.url, enabled: true, oauth: false,
      headers: { Authorization: `Bearer ${relay.token}` }, timeout: RELAY_TIMEOUT_MS } };
  };
}

/** The OpenCode plugin. */
export const NassajClaudeParity = async (ctx) => {
  const connected = await connect();
  const channel = connected?.channel ?? null;
  const live = () => channel && !channel.closed;
  const cache = createCache();
  const agents = createAgents(ctx?.client);
  return {
    config: relayConfigHook(connected?.relay),
    event: async ({ event }) => agents.event(event),
    'chat.params': async (input) => agents.name(input?.sessionID, input?.agent),
    'tool.execute.before': async (input, output) => {
      if (!live()) refuse(UNAVAILABLE, 'nassaj\'s permission channel is not available, so no tool may run');
      const args = output?.args;
      const reply = await channel.request({ type: 'pre', sessionID: input?.sessionID, callID: input?.callID,
        tool: String(input?.tool ?? ''), args, hash: argumentHash(args), ...(await agents.of(input?.sessionID)) });
      if (reply?.decision !== 'allow') {
        if (!reply) refuse(UNAVAILABLE, 'nassaj\'s permission channel was lost');
        refuse(reply.code || DENIED, reply.reason || 'Claude\'s rules do not allow this call');
      }
      deepFreeze(args);
      Object.defineProperty(output, 'args', { value: args, writable: false, configurable: false, enumerable: true });
    },
    'tool.execute.after': afterHook(channel, live, cache, agents),
    'experimental.chat.messages.transform': transformHook(channel, live, cache),
    'shell.env': async (_input, output) => {
      if (!output?.env) return;
      for (const key of new Set([...Object.keys(process.env), ...Object.keys(output.env)])) {
        if (key.startsWith('NASSAJ_')) output.env[key] = undefined;
      }
    },
  };
};
