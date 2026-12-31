import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach } from 'node:test';

import type { FetchHistoryResult, LLMProvider, NormalizedMessage } from '@/shared/types.js';

import {
  isLightHistoryEnabled,
  loadStableHistorySnapshot,
  projectLightHistory,
  resetHistorySnapshotCacheForTests,
} from './session-history-light.service.js';

const baseResult = (messages: NormalizedMessage[]): FetchHistoryResult => ({
  messages, total: messages.length, hasMore: true, offset: 4, limit: 2, nextCursor: 'older-1',
});

afterEach(() => resetHistorySnapshotCacheForTests());

test('light projector preserves order, ids, text, status, paging and tool pair links', () => {
  const input = baseResult([
    {
      id: 'm1', sessionId: 's1', timestamp: '2026-09-04T00:00:00Z', provider: 'claude',
      kind: 'tool_use', role: 'assistant', content: 'safe prose', toolName: 'Read', toolId: 'tool-1',
      status: 'complete', toolInput: { file: '/x', providerEnvelope: 'x'.repeat(100_000) },
      toolResult: { content: 'result text', isError: false, toolUseResult: { raw: 'secret-heavy' } },
      images: [{ source: { data: 'data:image/png;base64,AAAA' } }],
    },
    {
      id: 'm2', sessionId: 's1', timestamp: '2026-09-04T00:00:01Z', provider: 'claude',
      kind: 'text', role: 'user', content: 'An innocent sentence mentions data:image/png;base64, but is prose.',
    },
  ]);
  const projected = projectLightHistory(input);
  assert.deepEqual(projected.messages.map((message) => message.id), ['m1', 'm2']);
  assert.equal(projected.messages[0].toolId, 'tool-1');
  assert.equal(projected.messages[0].toolResult?.content, 'result text');
  assert.equal(projected.messages[0].status, 'complete');
  assert.equal(projected.messages[1].content, input.messages[1].content);
  assert.equal(projected.hasMore, true);
  assert.equal(projected.nextCursor, 'older-1');
  assert.equal(projected.messages[0].toolInput, undefined);
  assert.equal(projected.messages[0].images, undefined);
  assert.deepEqual(
    (projected.messages[0] as NormalizedMessage & { deferredPayload: { fields: string[] } }).deferredPayload.fields,
    ['images', 'toolInput', 'toolResult.toolUseResult'],
  );
});

test('light projector preserves display-critical scalar and local-command fields', () => {
  const projected = projectLightHistory(baseResult([{
    id: 'local-1', sessionId: 's1', timestamp: '2026-09-04T00:00:00Z', provider: 'claude',
    kind: 'text', role: 'assistant', content: '', displayText: '/compact completed',
    commandName: 'compact', commandMessage: 'completed', commandArgs: '--keep',
    isLocalCommand: true, isLocalCommandStdout: false, isCompactSummary: true,
    model: 'claude-opus-5', transcriptMessageId: 'transcript-1', isFinalAnswer: true,
    taskStatus: 'completed', imagesOmitted: 2, code: 'safe-code', staleSessionId: 'old-1',
  }]));
  assert.deepEqual(projected.messages[0], {
    id: 'local-1', sessionId: 's1', timestamp: '2026-09-04T00:00:00Z', provider: 'claude',
    kind: 'text', role: 'assistant', content: '', displayText: '/compact completed',
    commandName: 'compact', commandMessage: 'completed', commandArgs: '--keep',
    isLocalCommand: true, isLocalCommandStdout: false, isCompactSummary: true,
    model: 'claude-opus-5', transcriptMessageId: 'transcript-1', isFinalAnswer: true,
    taskStatus: 'completed', imagesOmitted: 2, code: 'safe-code', staleSessionId: 'old-1',
  });
});

test('B-2314: relay attribution is available immediately without deferring to full history', () => {
  const row: NormalizedMessage = {
    id: 'peer', sessionId: 's1', timestamp: '2026-12-31T00:00:00Z', provider: 'codex',
    kind: 'text', role: 'user', content: 'report', isSynthetic: true, peerDeliveryId: 'pm_1',
  };
  assert.deepEqual(projectLightHistory(baseResult([row])).messages, [row]);
});

test('light projector keeps the B-1078 displayClientMsgId render pairing next to clientMsgId', () => {
  const row = (extra: Partial<NormalizedMessage>): NormalizedMessage => ({
    id: 'u1', sessionId: 's1', timestamp: '2026-09-11T00:00:00Z', provider: 'claude',
    kind: 'text', role: 'user', content: 'hello ', ...extra,
  });
  assert.equal(projectLightHistory(baseResult([row({ displayClientMsgId: 'cmid_a' })])).messages[0].displayClientMsgId, 'cmid_a');
  const both = projectLightHistory(baseResult([row({ displayClientMsgId: 'cmid_a', clientMsgId: 'cmid_a' })])).messages[0];
  assert.equal(both.displayClientMsgId, 'cmid_a'); assert.equal(both.clientMsgId, 'cmid_a');
  assert.equal('displayClientMsgId' in projectLightHistory(baseResult([row({})])).messages[0], false);
});

test('light projector never returns standalone data URIs or oversized unknown nested payloads', () => {
  const projected = projectLightHistory(baseResult([{
    id: 'm', sessionId: 's', timestamp: 'now', provider: 'cursor', kind: 'text', role: 'assistant',
    content: 'data:image/png;base64,AAAA', providerPayload: { blob: 'x'.repeat(100_000) },
  }]));
  assert.equal(projected.messages[0].content, undefined);
  assert.equal(projected.messages[0].providerPayload, undefined);
  const fields = (projected.messages[0] as NormalizedMessage & { deferredPayload: { fields: string[] } })
    .deferredPayload.fields;
  assert.deepEqual(fields, ['content', 'providerPayload']);
});

test('ADR-199: plan and subagent round-trip inline without a deferredPayload entry', () => {
  const plan = { source: 'tool' as const, items: [
    { id: '0', label: 'Say hello', status: 'completed' as const },
    { id: '1', label: 'Say bye', status: 'in_progress' as const },
  ] };
  const subagent = { id: 'toolu_1', parentId: null, label: 'Reply OK', state: 'running' as const };
  const projected = projectLightHistory(baseResult([
    { id: 'p', sessionId: 's', timestamp: 'now', provider: 'claude', kind: 'tool_use', toolId: 't', plan },
    { id: 'a', sessionId: 's', timestamp: 'now', provider: 'claude', kind: 'tool_result', toolId: 'toolu_1', subagent },
  ]));
  const [planRow, agentRow] = projected.messages as Array<NormalizedMessage & { deferredPayload?: { fields: string[] } }>;
  assert.deepEqual(planRow.plan, { ...plan, counts: { done: 1, total: 2 } }, 'counts derived when absent');
  assert.deepEqual(agentRow.subagent, subagent);
  assert.equal(planRow.deferredPayload, undefined);
  assert.equal(agentRow.deferredPayload, undefined);
});

test('ADR-199: malformed or oversized progress fields are re-bounded or deferred, never copied raw', () => {
  const items = Array.from({ length: 80 }, (_, i) => ({ id: `x${i}`, label: 'l'.repeat(500), status: 'done', note: 'n' }));
  const projected = projectLightHistory(baseResult([
    { id: 'p', sessionId: 's', timestamp: 'now', provider: 'codex', kind: 'status', plan: { source: 'tool', items } as never },
    { id: 'b', sessionId: 's', timestamp: 'now', provider: 'codex', kind: 'status', subagent: { id: 1 } as never },
  ]));
  const [planRow, badRow] = projected.messages as Array<NormalizedMessage & { deferredPayload?: { fields: string[] } }>;
  assert.equal(planRow.plan?.items.length, 50);
  assert.equal(planRow.plan?.items[49].id, 'x49');
  assert.ok(planRow.plan?.items.every((item) => Array.from(item.label).length <= 200 && !('note' in item)));
  assert.equal(badRow.subagent, undefined);
  assert.deepEqual(badRow.deferredPayload?.fields, ['subagent']);
});

test('projector contract is provider-neutral across the registered history matrix', () => {
  const providers: LLMProvider[] = [
    'claude', 'codex', 'cursor', 'antigravity', 'opencode', 'hermes',
    'kimi', 'deepseek', 'glm', 'qwen',
  ];
  for (const provider of providers) {
    const projected = projectLightHistory(baseResult([{
      id: `${provider}-1`, sessionId: 's', timestamp: 'now', provider, kind: 'text', content: provider,
    }]));
    assert.equal(projected.messages[0].provider, provider);
    assert.equal(projected.messages[0].content, provider);
  }
});

test('snapshot loader coalesces inflight reads, caches by fingerprint and changes revision after mutation', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'light-history-cache-'));
  const transcript = path.join(dir, 'history.jsonl');
  await fsp.writeFile(transcript, 'one\n');
  let reads = 0;
  const load = async () => {
    reads += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return baseResult([]);
  };
  const input = {
    sessionId: 's', requesterUserId: 7,
    source: { provider: 'claude' as const, projectPath: '/p', jsonlPath: transcript, updatedAt: 'now' },
    pageKey: '[20,0,null]', load,
  };
  try {
    const [first, second] = await Promise.all([
      loadStableHistorySnapshot(input), loadStableHistorySnapshot(input),
    ]);
    assert.equal(reads, 1);
    assert.equal(first.revision, second.revision);
    await loadStableHistorySnapshot(input);
    assert.equal(reads, 1, 'stable source uses the bounded TTL cache');

    await new Promise((resolve) => setTimeout(resolve, 2));
    await fsp.appendFile(transcript, 'two\n');
    const changed = await loadStableHistorySnapshot(input);
    assert.equal(reads, 2);
    assert.notEqual(changed.revision, first.revision);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('snapshot loader retries one torn read then fails closed with 409', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'light-history-torn-'));
  const transcript = path.join(dir, 'history.jsonl');
  await fsp.writeFile(transcript, 'zero\n');
  let reads = 0;
  try {
    await assert.rejects(
      loadStableHistorySnapshot({
        sessionId: 'torn', requesterUserId: 7,
        source: { provider: 'claude', projectPath: '/p', jsonlPath: transcript, updatedAt: 'now' },
        pageKey: 'page',
        load: async () => {
          reads += 1;
          await fsp.appendFile(transcript, `${reads}\n`);
          return baseResult([]);
        },
      }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'HISTORY_REVISION_CHANGED');
        assert.equal((error as { statusCode?: number }).statusCode, 409);
        return true;
      },
    );
    assert.equal(reads, 2);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('feature flag is strict and defaults off', () => {
  assert.equal(isLightHistoryEnabled({}), false);
  assert.equal(isLightHistoryEnabled({ NASSAJ_LIGHT_HISTORY_ENABLED: 'true' }), false);
  assert.equal(isLightHistoryEnabled({ NASSAJ_LIGHT_HISTORY_ENABLED: '1' }), true);
});

test('projector enforces a final serialized byte budget', () => {
  const messages = Array.from({ length: 500 }, (_, index) => ({
    id: `${index}-${'i'.repeat(16_000)}`,
    sessionId: 's', timestamp: 'now', provider: 'claude' as const, kind: 'status' as const,
    status: 's'.repeat(16_000),
  }));
  assert.throws(
    () => projectLightHistory(baseResult(messages)),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'LIGHT_HISTORY_PAYLOAD_TOO_LARGE');
      assert.equal((error as { statusCode?: number }).statusCode, 413);
      return true;
    },
  );
});

/** A stable transcript file for cache-key fingerprints, removed after `run`. */
async function withTranscript(run: (jsonlPath: string) => Promise<void>): Promise<void> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'light-history-guest-'));
  const transcript = path.join(dir, 'history.jsonl');
  await fsp.writeFile(transcript, 'one\n');
  try { await run(transcript); } finally { await fsp.rm(dir, { recursive: true, force: true }); }
}

const guestInput = (jsonlPath: string, load: () => Promise<FetchHistoryResult>, snapshotCache?: 'coalesce-only') => ({
  sessionId: 'g', requesterUserId: 7, pageKey: '[null,0,null]', load, snapshotCache,
  source: { provider: 'claude' as const, projectPath: '/p', jsonlPath, updatedAt: 'now' },
});

test('ADR-205: coalesce-only loads never enter the cache, so member entries are never written by guests', async () => {
  await withTranscript(async (jsonlPath) => {
    let reads = 0;
    const load = async () => { reads += 1; return baseResult([]); };
    for (let i = 0; i < 5; i += 1) await loadStableHistorySnapshot(guestInput(jsonlPath, load, 'coalesce-only'));
    assert.equal(reads, 5, 'every guest load re-reads: nothing was cached');
    await loadStableHistorySnapshot(guestInput(jsonlPath, load));
    await loadStableHistorySnapshot(guestInput(jsonlPath, load));
    assert.equal(reads, 6, 'a member load is cached as before');
    await loadStableHistorySnapshot(guestInput(jsonlPath, load, 'coalesce-only'));
    assert.equal(reads, 6, 'a guest may read a member cache entry');
    for (let i = 0; i < 60; i += 1) {
      await loadStableHistorySnapshot({ ...guestInput(jsonlPath, load, 'coalesce-only'), sessionId: `burst-${i}` });
    }
    await loadStableHistorySnapshot(guestInput(jsonlPath, load));
    assert.equal(reads, 66, 'the member entry survived a burst of guest loads over the 48-entry cache');
  });
});

test('ADR-205 condition 5: a member coalescing onto an in-flight guest load caches its own clone', async () => {
  await withTranscript(async (jsonlPath) => {
    let reads = 0;
    const message = { id: 'm', sessionId: 'g', timestamp: 't', provider: 'claude', kind: 'text', content: 'x' } as NormalizedMessage;
    const load = async () => {
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return baseResult([message]);
    };
    const [guest, member] = await Promise.all([
      loadStableHistorySnapshot(guestInput(jsonlPath, load, 'coalesce-only')),
      loadStableHistorySnapshot(guestInput(jsonlPath, load)),
    ]);
    assert.equal(reads, 1, 'coalesced');
    assert.notEqual(member.result, guest.result, 'member result is a clone, not the guest object');
    assert.notEqual(member.result.messages[0], guest.result.messages[0]);
    const again = await loadStableHistorySnapshot(guestInput(jsonlPath, load));
    assert.equal(reads, 1, 'the member stored its result');
    assert.notEqual(again.result, member.result);
  });
});

test('ADR-205: a readFailed result is never cached', async () => {
  await withTranscript(async (jsonlPath) => {
    let reads = 0;
    const load = async () => { reads += 1; return { ...baseResult([]), readFailed: true as const }; };
    await loadStableHistorySnapshot(guestInput(jsonlPath, load));
    await loadStableHistorySnapshot(guestInput(jsonlPath, load));
    assert.equal(reads, 2);
  });
});
