import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Skills a Claude subagent receives from its agent card frontmatter
 * (`skills: [a, b]`) are reported as preloaded observations of that subagent.
 */
test('preloaded skills from Claude subagent cards', async (t) => {
  const fixture = await fs.mkdtemp('/var/tmp/skill-preloaded-');
  const originalHome = os.homedir;
  os.homedir = () => fixture;
  const previousDb = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(fixture, 'auth.db');
  await fs.writeFile(process.env.DATABASE_PATH, '');
  const db = await import('@/modules/database/index.js');
  const { readSessionSkills } = await import('./skill-observations.service.js');
  db.closeConnection();
  await db.initializeDatabase();
  try {
    const alice = db.userDb.createUser('preload-alice', 'hash-a', 'user').id;
    const workspace = path.join(fixture, 'workspace');
    await fs.mkdir(workspace);
    const home = path.join(fixture, '.nassaj-users', String(alice), '.claude');
    const projects = path.join(home, 'projects', 'fixture');
    const agents = path.join(home, 'agents');
    await fs.mkdir(projects, { recursive: true });
    await fs.mkdir(agents, { recursive: true });
    const card = (skills: string | null) => ['---', 'name: card', 'model: fable',
      ...(skills === null ? [] : [skills]), 'role: fixture', '---', 'Body text.', ''].join('\n');
    await fs.writeFile(path.join(agents, 'creative-coder.md'), card('skills: [ui-delivery, "creative-coding"]'));
    await fs.writeFile(path.join(agents, 'plain.md'), card(null));
    await fs.writeFile(path.join(agents, 'mixed.md'), card("skills: [good-one, '../bad', 'a b']"));
    await fs.writeFile(path.join(agents, 'block-list.md'), card('skills:\n  - ui-delivery'));
    // A file one level above agents/: an unsafe agentType must never reach it.
    await fs.writeFile(path.join(home, 'escape.md'), card('skills: [leaked]'));

    const call = (session: string, id: string, name = 'Skill', input: unknown = { skill: 'ui-delivery' }) => ({
      type: 'assistant', sessionId: session, timestamp: '2026-12-14T09:00:00Z',
      message: { content: [{ type: 'tool_use', id, name, input }] },
    });
    /** Root session with one Agent spawn and one subagent of the given agentType. */
    const writeSession = async (session: string, agentType: unknown, extraRows: unknown[] = []) => {
      const childRows = [{ type: 'user', sessionId: session, message: { content: 'task' } }, ...extraRows];
      const file = path.join(projects, `${session}.jsonl`);
      await fs.writeFile(file, JSON.stringify(call(session, 'spawn-1', 'Agent', { description: 'x' })) + '\n');
      const children = path.join(projects, session, 'subagents');
      await fs.mkdir(children, { recursive: true });
      await fs.writeFile(path.join(children, 'agent-child.meta.json'), JSON.stringify({ agentType, toolUseId: 'spawn-1' }));
      await fs.writeFile(path.join(children, 'agent-child.jsonl'),
        childRows.map((row) => JSON.stringify(row)).join('\n') + '\n');
      db.sessionsDb.createSession(session, 'claude', workspace, undefined, undefined, undefined, file);
      db.participantsDb.recordSpawn(session, alice);
    };
    const preloaded = (projection: Awaited<ReturnType<typeof readSessionSkills>>) =>
      projection.observations.filter((item) => item.origin === 'preloaded');

    await t.test('card skills appear as preloaded, attributed to the subagent, without tool counters', async () => {
      await writeSession('card-session', 'creative-coder');
      const projection = await readSessionSkills('card-session', 'claude', alice);
      const items = preloaded(projection);
      assert.deepEqual(items.map((item) => item.skillName).sort(), ['creative-coding', 'ui-delivery']);
      for (const item of items) {
        assert.equal(item.actorKind, 'subagent');
        assert.equal(item.actorToolCallId, 'spawn-1');
        assert.equal(item.attribution, 'exact');
      }
      assert.equal(projection.summary.observedDistinct, 2);
      assert.equal(projection.summary.invocationAttempts, 0);
      assert.equal(projection.summary.readSucceeded, 0);
      assert.equal(projection.coverage.state, 'complete');
      assert.ok(!JSON.stringify(projection).includes(fixture));
    });
    await t.test('a skill both preloaded and invoked by the same subagent shares one identity', async () => {
      await writeSession('both-session', 'creative-coder', [call('both-session', 'child-skill')]);
      const projection = await readSessionSkills('both-session', 'claude', alice);
      const ui = projection.observations.filter((item) => item.skillName === 'ui-delivery');
      assert.equal(ui.length, 2);
      assert.equal(new Set(ui.map((item) => item.skillKey)).size, 1);
      assert.deepEqual(ui.map((item) => item.origin ?? 'tool').sort(), ['preloaded', 'tool']);
      assert.equal(projection.summary.observedDistinct, 2);
      assert.equal(projection.summary.invocationAttempts, 1);
    });
    for (const [label, session, agentType] of [
      ['missing card', 'missing-session', 'no-such-agent'],
      ['card without a skills line', 'plain-session', 'plain'],
      ['block-style skills list (unsupported)', 'block-session', 'block-list'],
      ['path-traversing agentType', 'escape-session', '../escape'],
      ['nested agentType', 'nested-session', 'agents/creative-coder'],
      ['non-string agentType', 'number-session', 42],
      ['overlong agentType', 'long-session', 'a'.repeat(200)],
    ] as const) {
      await t.test(`${label} adds nothing and keeps coverage complete`, async () => {
        await writeSession(session, agentType);
        const projection = await readSessionSkills(session, 'claude', alice);
        assert.deepEqual(preloaded(projection), []);
        assert.equal(projection.summary.observedDistinct, 0);
        assert.equal(projection.coverage.state, 'complete');
      });
    }
    await t.test('invalid skill names in the list are dropped, valid ones kept', async () => {
      await writeSession('mixed-session', 'mixed');
      const projection = await readSessionSkills('mixed-session', 'claude', alice);
      assert.deepEqual(preloaded(projection).map((item) => item.skillName), ['good-one']);
    });
  } finally {
    db.closeConnection(); os.homedir = originalHome;
    if (previousDb === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDb;
    await fs.rm(fixture, { recursive: true, force: true });
  }
});
