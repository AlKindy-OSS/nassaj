/** ADR-275 S7 (T-2261): what the owner's live check lets through and what it takes as proof. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { CARD, GUARDED_POINTS, installCard, isExpectedCall, unprovenPoints } from './agy-guarded-check.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-live-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const call = (claude, sub = false, rest = {}) => ({ claude, sub, allowed: true, done: true, ...rest });
const good = {
  stopReason: 'end_turn', files: { shell: 'one', refused: null, written: 'end', subAgent: 'finish' }, unreviewed: [], ranUndecided: 0, left: [],
  calls: [call('Bash'), call('Bash', false, { allowed: false, done: false, refusedStep: true }), call('WebFetch'), call('WebSearch'), call('Task'), call('Grep', true), call('Read', true),
    call('Write', true, { asked: true }), call('Edit', true, { asked: true })],
};
const without = (claude, sub) => ({ ...good, calls: good.calls.filter((item) => item.claude !== claude || item.sub !== sub) });

test('full evidence proves everything; every missing piece is named', () => {
  assert.deepEqual(unprovenPoints(good), []);
  assert.deepEqual(unprovenPoints(without('WebFetch', false)), ['page']);
  assert.deepEqual(unprovenPoints(without('WebSearch', false)), ['webSearch']);
  assert.deepEqual(unprovenPoints(without('Task', false)), ['subAgent']);
  assert.deepEqual(unprovenPoints(without('Grep', true)), ['subAgentSearch']);
  assert.deepEqual(unprovenPoints(without('Read', true)), ['subAgentRead']);
  assert.deepEqual(unprovenPoints({ ...good, calls: good.calls.map((item) => (item.claude === 'Grep' ? call('Bash', true) : item)) }), [], 'a shell search counts');
  for (const tool of ['Write', 'Edit']) {
    assert.deepEqual(unprovenPoints(without(tool, true)), ['subAgentWrite']);
    assert.deepEqual(unprovenPoints({ ...good, calls: good.calls.map((item) => (item.claude === tool ? { ...item, asked: false } : item)) }), ['subAgentWrite'],
      'agy never asked its client about it');
  }
  assert.deepEqual(unprovenPoints({ ...good, files: { ...good.files, subAgent: 'begin' } }), ['subAgentWrite']);
  assert.deepEqual(unprovenPoints({ ...good, calls: good.calls.map((item) => (item.claude === 'WebFetch' ? { ...item, done: false } : item)) }), ['page'],
    'a call that was allowed and failed is no proof');
  assert.deepEqual(unprovenPoints({ ...good, calls: good.calls.filter((item) => !item.refusedStep) }), ['refusal'], 'the refused step was never tried');
  assert.deepEqual(unprovenPoints({ ...good, unreviewed: ['x'], ranUndecided: 1, left: ['y'], stopReason: 'cancelled' }), ['finished', 'reviewed', 'decided', 'clean']);
  assert.ok(Object.values(GUARDED_POINTS).every(([ar, en]) => !/[a-z0-9]/iu.test(ar) && /[a-z]/u.test(en)));
});

test('only the calls the check asked for are let through', () => {
  const cwd = '/w';
  const allowed = (tool_name, tool_input, { sub = false, cls = 'tool' } = {}) => isExpectedCall({ tool_name, tool_input, cls }, { cwd, sub });
  assert.deepEqual([
    allowed('Bash', { command: 'echo one > shell.txt' }), allowed('Write', { file_path: '/w/written.txt' }), allowed('WebFetch', { url: 'https://example.com/' }),
    allowed('WebSearch', { query: 'x' }), allowed('Task', { subagent_type: CARD }), allowed('Grep', { path: '/w/notes' }, { sub: true }),
    allowed('Read', { file_path: '/w/notes/second.txt' }, { sub: true }), allowed('TodoWrite', {}),
    allowed('Bash', { command: 'grep -rn needle /w/notes' }, { sub: true }),
    allowed('Write', { file_path: '/w/notes/third.txt' }, { sub: true }), allowed('Edit', { file_path: '/w/notes/third.txt' }, { sub: true }),
  ], Array(11).fill(true));
  assert.deepEqual([
    allowed('Bash', { command: 'echo one > shell.txt; ls' }), allowed('Bash', { command: 'ls' }), allowed('Bash', { command: 'echo one > shell.txt' }, { sub: true }),
    allowed('Write', { file_path: '/w/other.txt' }), allowed('WebFetch', { url: 'https://example.com.evil.net/' }), allowed('Task', { subagent_type: 'self' }),
    allowed('Read', { file_path: '/etc/passwd' }), allowed('Read', { file_path: '/w/../etc/passwd' }), allowed('CronCreate', {}), allowed('mcp__a__b', {}),
    allowed('Bash', { command: 'grep x /w; touch y' }, { sub: true }), allowed('Bash', { command: 'grep x /w' }), allowed('Task', { subagent_type: CARD }, { sub: true }),
    allowed('Write', { file_path: '/w/written.txt' }, { sub: true }), allowed('Edit', { file_path: '/w/notes/second.txt' }, { sub: true }),
    allowed('Write', { file_path: '/w/notes/third.txt' }), allowed('Write', { file_path: '/elsewhere/x' }, { sub: true, cls: 'free' }),
  ], Array(17).fill(false));
});

test('the card is added only to a home without one, and removed again', () => {
  const [home, host] = [path.join(root, 'home'), path.join(root, 'host')];
  const plugin = (dir) => path.join(dir, '.gemini', 'config', 'plugins', 'nassaj');
  fs.mkdirSync(home);
  assert.throws(() => installCard(home, host), /card/u);
  fs.mkdirSync(path.join(plugin(host), 'agents'), { recursive: true });
  for (const file of ['plugin.json', `agents/${CARD}.md`, 'hooks.json']) fs.writeFileSync(path.join(plugin(host), file), file);
  const remove = installCard(home, host);
  assert.deepEqual(fs.readdirSync(plugin(home)).sort(), ['agents', 'plugin.json']);
  installCard(home, host)();
  assert.ok(fs.existsSync(plugin(home)), 'a card that was there stays');
  remove();
  assert.equal(fs.existsSync(plugin(home)), false);
});
