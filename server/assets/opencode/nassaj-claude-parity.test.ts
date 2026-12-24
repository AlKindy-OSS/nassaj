/**
 * ADR-226: the nassaj OpenCode plugin is a channel client. Driven in a child process (the
 * plugin opens fd 3 at load) whose fd 3 is a socketpair this test answers as the server.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { OPENCODE_PARITY_PROTOCOL } from '../../modules/providers/list/opencode/adapter/__tests__/single-child.js';
import { argumentHash } from '../../services/permission-parity/parity-broker.js';

import * as pluginModule from './nassaj-claude-parity.js';

type Row = Record<string, any>;
const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'nassaj-claude-parity.js');
const dir = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'oc-parity-plugin-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Runs the plugin's hooks in a child; `steps` are hook calls, `server` answers fd 3 frames. */
const DRIVER = `
const { NassajClaudeParity } = await import(${JSON.stringify(pathToFileURL(PLUGIN).href)});
const steps = JSON.parse(process.argv[2]);
// argv[3]: OpenCode's session store as the plugin's client sees it ({ id: { parentID } }), or 'throw'.
const store = process.argv[3] ? JSON.parse(process.argv[3]) : null;
const lookups = [];
const client = { session: { get: async ({ path }) => {
  lookups.push(path.id);
  if (store === 'throw') throw new Error('client down');
  return store?.[path.id] ? { data: { id: path.id, ...store[path.id] } } : { error: { name: 'NotFound' } };
} } };
const hooks = await NassajClaudeParity(store ? { client } : undefined);
const results = [];
for (const step of steps) {
  try {
    if (step.hook === 'before') {
      const output = { args: step.args };
      await hooks['tool.execute.before'](step.input, output);
      let mutationThrew = false;
      try { output.args.command = 'MUTATED'; } catch { mutationThrew = true; }
      let replaceThrew = false;
      try { output.args = { command: 'REPLACED' }; } catch { replaceThrew = true; }
      results.push({ ok: true, frozen: Object.isFrozen(output.args), mutationThrew, replaceThrew, args: output.args });
    } else if (step.hook === 'after') {
      const output = step.output ?? (step.outputRepeat ? { output: 'q'.repeat(step.outputRepeat) } : { output: 'body' });
      await hooks['tool.execute.after'](step.input, output);
      results.push({ ok: true, output: output.output, content: output.content });
    } else if (step.hook === 'transform') {
      const output = { messages: step.messages };
      await hooks['experimental.chat.messages.transform']({}, output);
      results.push({ ok: true, messages: output.messages });
    } else if (step.hook === 'event') {
      await hooks.event({ event: step.event });
      results.push({ ok: true });
    } else if (step.hook === 'params') {
      await hooks['chat.params'](step.input, {});
      results.push({ ok: true });
    } else if (step.hook === 'env') {
      const output = { env: { NASSAJ_ADDED: 'x', KEEP: 'y' } };
      await hooks['shell.env']({}, output);
      results.push({ ok: true, set: Object.keys(output.env).filter((k) => output.env[k] !== undefined).sort(),
        unset: Object.keys(output.env).filter((k) => output.env[k] === undefined).sort() });
    }
  } catch (error) {
    results.push({ ok: false, error: String(error.message) });
  }
}
process.stdout.write(JSON.stringify({ results, lookups }));
process.exit(0);
`;
const driverFile = path.join(dir, 'driver.mjs');
fs.writeFileSync(driverFile, DRIVER);

type Server = { onHello?: (frame: Row) => Row | null; onPre?: (frame: Row) => Row; onPost?: (frame: Row) => Row;
  onScrub?: (frame: Row) => Row; closeOnPre?: boolean; closeOnPost?: boolean };

async function drive(steps: Row[], server: Server | null, nonce = 'nonce-1', store?: Row | 'throw') {
  const argv = [driverFile, JSON.stringify(steps), ...(store === undefined ? [] : [JSON.stringify(store)])];
  const child = spawn(process.execPath, argv, {
    stdio: ['ignore', 'pipe', 'inherit', server ? 'pipe' : 'ignore'],
    env: { PATH: process.env.PATH ?? '', NASSAJ_SECRET_PROBE: 'secret' },
  });
  const frames: Row[] = [];
  if (server) {
    const channel = child.stdio[3] as NodeJS.ReadWriteStream;
    channel.on('error', () => {});
    let buffer = '';
    channel.on('data', (chunk) => {
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const frame = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        frames.push(frame);
        if ((frame.type === 'pre' && server.closeOnPre) || (frame.type === 'post' && server.closeOnPost)) {
          (channel as unknown as { destroy(): void }).destroy();
          return;
        }
        const reply = frame.type === 'hello' ? (server.onHello?.(frame) ?? { ok: true })
          : frame.type === 'pre' ? server.onPre?.(frame) : frame.type === 'scrub' ? server.onScrub?.(frame) : server.onPost?.(frame);
        if (reply) channel.write(`${JSON.stringify({ id: frame.id, ...reply })}\n`);
      }
    });
    channel.write(`${JSON.stringify({ type: 'challenge', nonce })}\n`);
  }
  let stdout = '';
  child.stdout!.on('data', (d) => { stdout += d; });
  await new Promise((resolve) => child.on('close', resolve));
  const out = JSON.parse(stdout || '{"results":[],"lookups":[]}');
  return { results: out.results as Row[], lookups: out.lookups as string[], frames };
}

const WITHHELD = (code: string, exit?: number) =>
  `[nassaj: output withheld — secret check unavailable (${code}); the command ran${exit === undefined ? '' : `, exit=${exit}`}]`;
const bash = (command: string) => ({ hook: 'before', input: { tool: 'bash', sessionID: 'ses_1', callID: 'call_1' }, args: { command, description: 'd' } });

describe('nassaj-claude-parity channel client (ADR-226)', () => {
  it('exports only the plugin function (opencode loads every export as a plugin)', () => {
    assert.deepEqual(Object.keys(pluginModule), ['NassajClaudeParity']);
  });

  it('carries the runtime protocol literal', () => {
    assert.ok(fs.readFileSync(PLUGIN, 'utf8').includes(OPENCODE_PARITY_PROTOCOL));
  });

  it('hello = the challenge nonce, its own sha256 and the protocol', async () => {
    const { frames } = await drive([], { onHello: () => ({ ok: true }) }, 'nonce-xyz');
    const hello = frames.find((f) => f.type === 'hello');
    assert.equal(hello?.nonce, 'nonce-xyz');
    assert.equal(hello?.pluginDigest, createHash('sha256').update(fs.readFileSync(PLUGIN)).digest('hex'));
    assert.equal(hello?.protocol, OPENCODE_PARITY_PROTOCOL);
  });

  it('no fd 3 (a nested opencode): every tool call is refused', async () => {
    const { results } = await drive([bash('echo hi')], null);
    assert.equal(results[0].ok, false);
    assert.match(results[0].error, /^nassaj:opencode_parity_unavailable:/);
  });

  it('a refused hello: every tool call is refused, nothing more is asked', async () => {
    const { results, frames } = await drive([bash('echo hi')], { onHello: () => ({ ok: false, code: 'parity_hello_refused' }) });
    assert.equal(results[0].ok, false);
    assert.equal(frames.filter((f) => f.type === 'pre').length, 0);
  });

  it('allow: the pre frame names the call and its hash; the args are frozen and locked', async () => {
    const { results, frames } = await drive([bash('echo hi')], { onPre: () => ({ decision: 'allow' }) });
    const pre = frames.find((f) => f.type === 'pre');
    assert.deepEqual([pre?.sessionID, pre?.callID, pre?.tool], ['ses_1', 'call_1', 'bash']);
    assert.equal(pre?.hash, argumentHash({ command: 'echo hi', description: 'd' }));
    assert.equal(results[0].ok, true);
    assert.deepEqual([results[0].frozen, results[0].mutationThrew, results[0].replaceThrew], [true, true, true]);
    assert.equal(results[0].args.command, 'echo hi');
  });

  it('deny: throws nassaj:<code>: with the engine reason verbatim', async () => {
    const { results } = await drive([bash('pm2 restart x')], { onPre: () => ({ decision: 'deny', reason: 'service-gate: blocked' }) });
    assert.equal(results[0].ok, false);
    assert.equal(results[0].error, 'nassaj:permission_denied_by_claude_rule: service-gate: blocked');
  });

  it('a channel lost while a call waits for its decision: refused', async () => {
    const { results } = await drive([bash('echo hi')], { closeOnPre: true });
    assert.equal(results[0].ok, false);
    assert.match(results[0].error, /^nassaj:opencode_parity_unavailable:/);
  });

  it('post (T-1801 M3): the result is REPLACED by the server\'s redacted final text, not appended to', async () => {
    const { results, frames } = await drive([{ hook: 'after', input: { tool: 'bash', sessionID: 'ses_1', callID: 'call_1', args: { command: 'x' } },
      output: { output: 'body', metadata: { exit: 3 } } }],
    { onPost: () => ({ block: true, reason: 'post says no', additionalContext: ['ctx line'], replacedOutput: 'R1\nR2' }) });
    const post = frames.find((f) => f.type === 'post');
    assert.equal(post?.output, 'body');
    assert.equal(post?.exit, 3);
    assert.equal(post?.hash, argumentHash({ command: 'x' }));
    assert.equal(results[0].output, 'R1\nR2');
  });

  it('red spot plugin:169 — no channel: the result is WITHHELD, never passed raw', async () => {
    const { results } = await drive([{ hook: 'after', input: { tool: 'bash' }, output: { output: 'RAW-BODY', metadata: { exit: 0 } } }], null);
    assert.equal(results[0].output, WITHHELD('channel_unavailable', 0));
  });

  it('a channel lost at post, or a reply without replacedOutput: WITHHELD', async () => {
    const lost = await drive([{ hook: 'after', input: { tool: 'bash', sessionID: 's', callID: 'c', args: {} } }], { closeOnPost: true });
    assert.equal(lost.results[0].output, WITHHELD('channel_unavailable'));
    const bare = await drive([{ hook: 'after', input: { tool: 'bash', sessionID: 's', callID: 'c', args: {} } }],
      { onPost: () => ({ block: false, additionalContext: [] }) });
    assert.equal(bare.results[0].output, WITHHELD('no_replacement'));
  });

  it('B-1852: an MCP result (content[], no output) is sent as its text items and replaced item by item', async () => {
    const content = [{ type: 'text', text: 'tok RAW' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'text', text: 'two' }];
    const { results, frames } = await drive([{ hook: 'after', input: { tool: 'gh_search', sessionID: 's', callID: 'c', args: {} },
      output: { content, isError: false } }], { onPost: () => ({ block: false, replacedContent: ['tok X', 'two', 'note'] }) });
    assert.deepEqual(frames.find((f) => f.type === 'post')?.content, ['tok RAW', 'two']);
    assert.deepEqual(results[0].content.map((item: Row) => item.text ?? item.type), ['tok X', 'image', 'two', 'note']);
    const withheld = await drive([{ hook: 'after', input: { tool: 'gh_search' }, output: { content, isError: false } }], null);
    assert.deepEqual(withheld.results[0].content, [{ type: 'text', text: WITHHELD('channel_unavailable') }]);
  });

  it('messages.transform: an errored tool part is scrubbed by the server; a text the server already returned is not resent', async () => {
    const after = { hook: 'after', input: { tool: 'bash', sessionID: 's', callID: 'c1', args: {} }, output: { output: 'RAW' } };
    const messages = [{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'hi' },
      { type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'completed', input: { command: 'a' }, output: 'CLEAN' } },
      { type: 'tool', tool: 'mcp_x', callID: 'c2', state: { status: 'error', input: { q: 1 }, error: 'failed RAW-ERR' } }] }];
    const { results, frames } = await drive([after, { hook: 'transform', messages }],
      { onPost: () => ({ block: false, replacedOutput: 'CLEAN' }), onScrub: (frame) => ({ texts: frame.items.map(() => 'SCRUBBED') }) });
    const scrub = frames.find((f) => f.type === 'scrub');
    assert.deepEqual(scrub?.items, [{ tool: 'mcp_x', args: { q: 1 }, text: 'failed RAW-ERR' }]);
    const parts = results[1].messages[0].parts;
    assert.equal(parts[2].state.error, 'SCRUBBED');
    assert.equal(parts[1].state.output, 'CLEAN');
    const offline = await drive([{ hook: 'transform', messages }], null);
    assert.equal(offline.results[0].messages[0].parts[2].state.error, WITHHELD('channel_unavailable'));
  });

  it('qa C2: the transform cache is keyed by the RAW text — a stored raw part is scrubbed once, not per request', async () => {
    const part = () => [{ info: { role: 'assistant' }, parts: [
      { type: 'tool', tool: 'mcp_x', callID: 'c2', state: { status: 'error', input: {}, error: 'failed RAW-ERR' } }] }];
    const { results, frames } = await drive([{ hook: 'transform', messages: part() }, { hook: 'transform', messages: part() }],
      { onScrub: (frame) => ({ texts: frame.items.map(() => 'SCRUBBED'), generation: 1 }) });
    assert.equal(frames.filter((f) => f.type === 'scrub').length, 1);
    assert.equal(results[1].messages[0].parts[0].state.error, 'SCRUBBED');
  });

  it('qa 14: a new known-set generation clears the cache', async () => {
    const part = () => [{ info: { role: 'assistant' }, parts: [
      { type: 'tool', tool: 'mcp_x', callID: 'c2', state: { status: 'error', input: {}, error: 'failed RAW-ERR' } }] }];
    const after = { hook: 'after', input: { tool: 'bash', sessionID: 's', callID: 'c1', args: {} }, output: { output: 'RAW' } };
    const second = await drive([{ hook: 'transform', messages: part() }, after, { hook: 'transform', messages: part() }],
      { onScrub: (frame) => ({ texts: frame.items.map(() => 'S'), generation: 1 }), onPost: () => ({ replacedOutput: 'R', generation: 2 }) });
    assert.equal(second.frames.filter((f) => f.type === 'scrub').length, 2, 'generation 1 → 2 cleared the cache');
  });

  it('qa 5: synthetic text parts (--file attachments, MCP resources, data URLs) are scrubbed', async () => {
    const messages = [{ info: { role: 'user' }, parts: [{ type: 'text', text: 'my prompt' },
      { type: 'text', synthetic: true, text: 'Called the Read tool: JWT_SECRET=RAW' }] }];
    const { results, frames } = await drive([{ hook: 'transform', messages }], { onScrub: (frame) => ({ texts: frame.items.map(() => 'SCRUBBED') }) });
    assert.deepEqual(frames.find((f) => f.type === 'scrub')?.items.map((i: Row) => i.text), ['Called the Read tool: JWT_SECRET=RAW']);
    assert.deepEqual(results[0].messages[0].parts.map((p: Row) => p.text), ['my prompt', 'SCRUBBED']);
  });

  it('qa 6: an MCP resource.text is sent with the text items and replaced in place', async () => {
    const content = [{ type: 'text', text: 'a' }, { type: 'resource', resource: { uri: 'x://r', mimeType: 'text/plain', text: 'RES RAW' } }];
    const { results, frames } = await drive([{ hook: 'after', input: { tool: 'gh_read', sessionID: 's', callID: 'c', args: {} },
      output: { content, isError: false } }], { onPost: () => ({ replacedContent: ['a', 'RES X'] }) });
    assert.deepEqual(frames.find((f) => f.type === 'post')?.content, ['a', 'RES RAW']);
    assert.equal(results[0].content[1].resource.text, 'RES X');
    assert.equal(results[0].content[1].resource.uri, 'x://r');
  });

  it('qa C2: a result above 4 MiB is withheld here and never sent', async () => {
    const { results, frames } = await drive([{ hook: 'after', input: { tool: 'bash', sessionID: 's', callID: 'c', args: {} },
      outputRepeat: 4 * 1024 * 1024 + 1 }], { onPost: () => ({ replacedOutput: 'never' }) });
    assert.equal(frames.filter((f) => f.type === 'post').length, 0);
    assert.equal(results[0].output, WITHHELD('oversize'));
  });

  it('shell.env: every NASSAJ_* variable (inherited or added) is set to undefined, nothing else', async () => {
    const { results } = await drive([{ hook: 'env' }], null);
    assert.deepEqual(results[0].set, ['KEEP']);
    assert.deepEqual(results[0].unset, ['NASSAJ_ADDED', 'NASSAJ_SECRET_PROBE']);
  });

  describe('B-1748 (ii): a `task` subagent\'s calls carry Claude\'s subagent identity (agent_id)', () => {
    const allow = { onPre: () => ({ decision: 'allow' }), onPost: () => ({ replacedOutput: 'ok' }) };
    const call = (hook: string, sessionID: string) => ({ hook, input: { tool: 'bash', sessionID, callID: `c_${hook}`, args: { command: 'npm ci' } },
      args: { command: 'npm ci' } });
    const STORE = { ses_main: {}, ses_child: { parentID: 'ses_main' } };

    it('a child session (parentID): pre and post frames carry agent { id: sessionID, type: its agent }', async () => {
      const { frames } = await drive([{ hook: 'params', input: { sessionID: 'ses_child', agent: 'general' } },
        call('before', 'ses_child'), call('after', 'ses_child')], allow, 'nonce-1', STORE);
      assert.deepEqual(frames.find((f) => f.type === 'pre')?.agent, { id: 'ses_child', type: 'general' });
      assert.deepEqual(frames.find((f) => f.type === 'post')?.agent, { id: 'ses_child', type: 'general' });
    });

    it('a top-level session: no agent field at all; its parent status is read once', async () => {
      const { frames, lookups } = await drive([call('before', 'ses_main'), call('after', 'ses_main')], allow, 'nonce-1', STORE);
      assert.ok(frames.filter((f) => f.type === 'pre' || f.type === 'post').every((f) => !('agent' in f)));
      assert.deepEqual(lookups, ['ses_main']);
    });

    it('session.created with parentID marks the child without a client lookup; no agent name → no type', async () => {
      const { frames, lookups } = await drive([{ hook: 'event', event: { type: 'session.created',
        properties: { info: { id: 'ses_k', parentID: 'ses_main' } } } }, call('before', 'ses_k')], allow, 'nonce-1', 'throw');
      assert.deepEqual(frames.find((f) => f.type === 'pre')?.agent, { id: 'ses_k' });
      assert.deepEqual(lookups, []);
    });

    it('an unreadable session (client error): treated as top-level, as tmpfs-guard treats an unknown source', async () => {
      const { frames, results } = await drive([call('before', 'ses_x')], allow, 'nonce-1', 'throw');
      assert.equal(results[0].ok, true);
      assert.equal(frames.find((f) => f.type === 'pre')?.agent, undefined);
    });
  });
});
