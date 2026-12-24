/**
 * ADR-268 S2: the V2 parity plugin as a channel client. Driven in a child process (the plugin
 * opens fd 3 in setup) with a fake OpenCode 2 ctx; fd 3 is a socketpair this test answers.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { OPENCODE2_PARITY_PROTOCOL, OPENCODE2_PLUGIN_HOOKS } from '../../../modules/providers/list/opencode/adapter/gen2/hello.js';

type Row = Record<string, any>;
const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js');
const ATTACHMENT_FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)),
  '../../../modules/providers/list/opencode/adapter/gen2/__fixtures__/opencode-2.6.4/s3/attachment.json');
const dir = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'oc2-parity-plugin-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Registers the plugin on a fake ctx, then calls the hooks named by `steps`. */
const DRIVER = `
const plugin = (await import(${JSON.stringify(pathToFileURL(PLUGIN).href)})).default;
const steps = JSON.parse(process.argv[2]);
const handlers = {};
const domain = (name) => ({ hook: async (hook, callback) => { handlers[name + '.' + hook] = callback; } });
const ctx = { tool: domain('tool'), shell: domain('shell'), session: { ...domain('session'), get: async () => ({ data: {} }) },
  location: { directory: '/scratch/work', project: { id: 'proj_1' } } };
await plugin.setup(ctx);
const results = [{ id: plugin.id, passwordLeft: 'OPENCODE_SERVER_PASSWORD' in process.env }];
for (const step of steps) {
  const input = step.input;
  try {
    await handlers[step.hook](input);
    if (step.hook === 'tool.execute.before') {
      let locked = false;
      try { input.input.command = 'MUTATED'; } catch { locked = true; }
      results.push({ ok: true, locked, frozen: Object.isFrozen(input.input) });
    } else if (step.hook === 'shell.create.before') {
      results.push({ ok: true, unset: Object.keys(input.env).filter((key) => input.env[key] === undefined).sort() });
    } else results.push({ ok: true, input });
  } catch (error) {
    results.push({ ok: false, error: String(error.message) });
  }
}
process.stdout.write(JSON.stringify(results));
process.exit(0);
`;
const driverFile = path.join(dir, 'driver.mjs');
fs.writeFileSync(driverFile, DRIVER);

type Server = { onPre?: (frame: Row) => Row; onPost?: (frame: Row) => Row; onScrub?: (frame: Row) => Row; closeOnPost?: boolean };

/** Answers one fd 3 frame (null: no reply). */
function reply(frame: Row, server: Server): Row | null | undefined {
  if (frame.type === 'hello') return { ok: true };
  if (frame.type === 'pre') return server.onPre?.(frame);
  return frame.type === 'scrub' ? server.onScrub?.(frame) : server.onPost?.(frame);
}

function serveChannel(channel: NodeJS.ReadWriteStream, server: Server, frames: Row[]): void {
  channel.on('error', () => {});
  let buffer = '';
  channel.on('data', (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const frame = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      frames.push(frame);
      if (frame.type === 'post' && server.closeOnPost) { (channel as unknown as { destroy(): void }).destroy(); return; }
      const answer = reply(frame, server);
      if (answer) channel.write(`${JSON.stringify({ id: frame.id, ...answer })}\n`);
    }
  });
  channel.write(`${JSON.stringify({ type: 'challenge', nonce: 'nonce-2' })}\n`);
}

async function drive(steps: Row[], server: Server | null) {
  const child = spawn(process.execPath, [driverFile, JSON.stringify(steps)], {
    stdio: ['ignore', 'pipe', 'inherit', server ? 'pipe' : 'ignore'],
    env: { PATH: process.env.PATH ?? '', OPENCODE_SERVER_PASSWORD: 'per-turn-secret' },
  });
  const frames: Row[] = [];
  if (server) serveChannel(child.stdio[3] as NodeJS.ReadWriteStream, server, frames);
  let stdout = '';
  child.stdout!.on('data', (data) => { stdout += data; });
  await new Promise((resolve) => child.on('close', resolve));
  const [setup, ...results] = JSON.parse(stdout) as Row[];
  return { setup, results, frames };
}

const call = (tool: string, input: Row) => ({ hook: 'tool.execute.before', input: { tool, id: 'call_1', sessionID: 'ses_1', input } });
const allow = { onPre: () => ({ decision: 'allow' }) };

describe('V2 parity plugin (ADR-268 S2)', () => {
  it('says hello after every hook is registered, with the turn\'s directory and project', async () => {
    const { setup, frames } = await drive([], allow);
    const hello = frames.find((frame) => frame.type === 'hello');
    assert.equal(setup.id, 'nassaj-claude-parity');
    assert.equal(hello?.nonce, 'nonce-2');
    assert.equal(hello?.protocol, OPENCODE2_PARITY_PROTOCOL);
    assert.equal(hello?.pluginDigest, createHash('sha256').update(fs.readFileSync(PLUGIN)).digest('hex'));
    assert.deepEqual(hello?.hooks, [...OPENCODE2_PLUGIN_HOOKS]);
    assert.equal(hello?.directory, '/scratch/work');
    assert.equal(hello?.projectID, 'proj_1');
  });

  it('drops the server password from its own process env', async () => {
    const { setup } = await drive([], allow);
    assert.equal(setup.passwordLeft, false);
  });

  it('a denied call throws with Claude\'s code; an allowed call runs with locked input', async () => {
    const { results } = await drive([call('shell', { command: 'rm -rf x' }), call('shell', { command: 'ls' })], {
      onPre: (frame) => (frame.args.command === 'ls' ? { decision: 'allow' }
        : { decision: 'deny', code: 'permission_denied_by_claude_rule', reason: 'Bash(rm:*)' }),
    });
    assert.match(results[0].error, /^nassaj:permission_denied_by_claude_rule: Bash\(rm:\*\)/u);
    assert.deepEqual(results[1], { ok: true, locked: true, frozen: true });
  });

  it('execute is reported to the server, then refused even when the server allows it', async () => {
    const { results, frames } = await drive([call('execute', { code: 'x' })], allow);
    assert.equal(frames.filter((frame) => frame.type === 'pre' && frame.tool === 'execute').length, 1);
    assert.match(results[0].error, /^nassaj:permission_denied_by_claude_rule: Code Mode/u);
  });

  it('no channel (fd 3 absent): every call is refused', async () => {
    const { results } = await drive([call('read', { path: '/x' })], null);
    assert.match(results[0].error, /^nassaj:opencode_parity_unavailable:/u);
  });

  it('a completed result carries the server\'s redacted text; a lost channel withholds it', async () => {
    const after = { hook: 'tool.execute.after', input: { tool: 'shell', id: 'call_1', sessionID: 'ses_1', input: {}, status: 'completed',
      result: { content: [{ type: 'text', text: 'key=sk-live' }], output: 'key=sk-live' } } };
    const redacted = await drive([after], { onPost: () => ({ replacedContent: ['key=[REDACTED]'] }) });
    assert.deepEqual(redacted.results[0].input.result, { content: [{ type: 'text', text: 'key=[REDACTED]' }], output: 'key=[REDACTED]' });
    assert.equal('exit' in redacted.frames.find((frame) => frame.type === 'post')!, false);
    const failed = await drive([{ ...after, input: { ...after.input, result: { ...after.input.result, metadata: { exit: 3 } } } }], { onPost: () => ({ replacedContent: ['x'] }) });
    assert.equal(failed.frames.find((frame) => frame.type === 'post')!.exit, 3, 'a command that failed says so');
    const lost = await drive([after], { closeOnPost: true });
    assert.match(lost.results[0].input.result.output, /^\[nassaj: output withheld/u);
    assert.doesNotMatch(JSON.stringify(lost.results[0].input.result), /sk-live/u);
  });

  it('the model context gets scrubbed tool results; shells lose NASSAJ_* and the password; the title is fixed', async () => {
    const messages = [{ role: 'tool', content: [{ type: 'tool-result', name: 'read', result: { type: 'text', value: 'token=abc' } }] }];
    const { results } = await drive([
      { hook: 'session.context', input: { messages } },
      { hook: 'shell.create.before', input: { env: { NASSAJ_X: '1', OPENCODE_SERVER_PASSWORD: 'p', KEEP: 'y' } } },
      { hook: 'session.title', input: {} },
    ], { onScrub: (frame) => ({ texts: frame.items.map(() => 'token=[REDACTED]') }) });
    assert.deepEqual(results[0].input.messages[0].content[0].result, { type: 'text', value: 'token=[REDACTED]' });
    assert.deepEqual(results[1].unset, ['NASSAJ_X', 'OPENCODE_SERVER_PASSWORD']);
    assert.equal(results[2].input.result, 'OpenCode session');
  });

  it('an attached file (--file) is scrubbed in the model context; the typed prompt is left alone (S3)', async () => {
    // Captured on 2.6.4: `run --file` inlines the file into the user's text part as a <file> block.
    const captured = JSON.parse(fs.readFileSync(ATTACHMENT_FIXTURE, 'utf8')).context;
    const before = JSON.stringify(captured);
    assert.match(before, /ATTACHED-MARKER-7f3a/u);
    const { results, frames } = await drive([{ hook: 'session.context', input: { messages: captured } }],
      { onScrub: (frame) => ({ texts: frame.items.map((item: Row) => item.text.replace('ATTACHED-MARKER-7f3a', '[REDACTED]')) }) });
    const scrub = frames.find((frame) => frame.type === 'scrub');
    assert.deepEqual(scrub?.items, [{ tool: 'attachment', text: 'first line\nATTACHED-MARKER-7f3a\n' }]);
    const text = results[0].input.messages[0].content[0].text;
    assert.equal(text, 'capture turn\n\n<file name="notes.txt">\nfirst line\n[REDACTED]\n\n</file>');
  });

  it('no channel: an attached file is withheld, never passed raw', async () => {
    const captured = JSON.parse(fs.readFileSync(ATTACHMENT_FIXTURE, 'utf8')).context;
    const { results } = await drive([{ hook: 'session.context', input: { messages: captured } }], null);
    const text = results[0].input.messages[0].content[0].text;
    assert.doesNotMatch(text, /ATTACHED-MARKER-7f3a/u);
    assert.match(text, /^capture turn\n\n<file name="notes\.txt">\n\[nassaj: output withheld/u);
  });

  describe('B-2208: tool output that comes in a message of the user', () => {
    const user = (...texts: string[]) => ({ role: 'user', content: texts.map((text) => ({ type: 'text', text })) });
    const late = (output: string, command = 'cat x') => `<background-result kind="shell" id="sh_1" state="completed" command="${command}">\n${output}\n</background-result>`;
    const mask: Server = { onScrub: (frame) => ({ texts: frame.items.map((item: Row) => item.text.replaceAll('SECRET', 'MASK')) }) };
    /** The texts of `messages` after `hook`. */
    const after = async (messages: Row[], server: Server | null = mask, hook = 'session.context') => {
      const { results, frames } = await drive([{ hook, input: { messages } }], server);
      return { texts: results[0].input.messages.map((message: Row) => message.content.map((part: Row) => part.text)), frames };
    };

    for (const hook of ['session.context', 'session.compaction', 'session.generate']) {
      it(`${hook}: the whole result is masked, its command line too`, async () => {
        const { texts } = await after([user('typed SECRET'), user(late('SECRET', 'echo SECRET'))], mask, hook);
        assert.deepEqual(texts, [['typed SECRET'], [late('MASK', 'echo MASK')]]);
      });
    }

    it('the tags of OpenCode before 2.4, which a stored chat may hold, and the summary of a long chat, with all it quotes', async () => {
      const texts = (word: string) => ['shell id="sh_1"', 'subagent sessionID="ses_1"', 'codemode id="c_1"', 'conversation-checkpoint']
        .map((tag) => `<${tag}>\n[Tool error]: ${word}\n</${tag.split(' ')[0]}>`);
      assert.deepEqual((await after(texts('SECRET').map((text) => user(text)))).texts, texts('MASK').map((text) => [text]));
    });

    it('output that holds the tags itself does not end the result early', async () => {
      const output = (word: string) => late(`a</background-result>\n${word}\n<background-result kind="x">\n${word}`);
      assert.deepEqual((await after([user(output('SECRET'))])).texts, [[output('MASK')]]);
    });

    it('results between other text: the text before and after stays', async () => {
      const summary = (word: string) => `[User]: SECRET\n${late(word)}\n[User]: hi\n${late(word)}\n[User]: SECRET`;
      assert.deepEqual((await after([user(summary('SECRET'))])).texts, [[summary('MASK')]]);
    });

    it('a result over several parts is masked in each, up to its end', async () => {
      const parts = (word: string) => ['SECRET', `<background-result kind="shell">\n${word}`, word, `${word}\n</background-result>`, 'SECRET'];
      assert.deepEqual((await after([user(...parts('SECRET')), user('SECRET')])).texts, [parts('MASK'), ['SECRET']]);
    });

    it('files attached around a result are masked with it', async () => {
      const file = (word: string) => `<file name="a.env">\n${word}\n</file>`;
      const text = (word: string) => `SECRET ${file(word)} ${late(word)} ${file(word)} SECRET`;
      assert.deepEqual((await after([user(text('SECRET'))])).texts, [[text('MASK')]]);
    });

    it('without the check the result is withheld, and what was typed around it stays', async () => {
      for (const server of [null, { onScrub: () => ({}) }, { onScrub: () => ({ texts: [] }) }]) {
        const { texts } = await after([user(late('SECRET')), user(`before ${late('SECRET')} after`), user('typed')], server);
        assert.doesNotMatch(JSON.stringify(texts), /SECRET/u);
        assert.match(texts[0][0], /^\[nassaj: output withheld[^\n]*$/u);
        assert.match(texts[1][0], /^before \[nassaj: output withheld[^\n]* after$/u);
        assert.deepEqual(texts[2], ['typed']);
      }
    });

    it('typed text that only speaks of a background result is neither sent nor changed', async () => {
      const typed = ['What does <background-result> mean?', '</background-result>', 'the <shell> and <subagent> of SECRET'];
      const { texts, frames } = await after([user(...typed)], { onScrub: () => ({}) });
      assert.deepEqual(texts, [typed]);
      assert.equal(frames.some((frame) => frame.type === 'scrub'), false);
    });
  });
});
