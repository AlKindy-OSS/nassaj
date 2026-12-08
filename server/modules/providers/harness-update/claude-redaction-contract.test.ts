/**
 * Claude harness-update contract (T-1801 M4, ADR-236 acceptance 9): the redaction hook's
 * exact-shape adapters and replaceable-tool list, re-run against every Claude Code version.
 *
 * Bump checklist: Claude updates only through the owner's update button (DISABLE_AUTOUPDATER=1),
 * which does not run this contract. At runtime the hook logs `redaction_claude_unverified` when the
 * running Claude is not a version in host.fp's verified list (CLAUDE_REDACTION_VERIFIED_VERSIONS,
 * generated from the passing fixtures below). Here, the first test SKIPS with the checklist when the
 * installed claude is none of the recorded versions (so unrelated releases are not blocked); with
 * NASSAJ_TEST_CLAUDE_CONTRACT_STRICT=1 it fails instead. To verify a new version run, on it,
 *   TMPDIR=/var/tmp node server/assets/claude-hooks/__tests__/claude-redaction-live.mjs \
 *     [--claude-bin <path>] --record server/assets/claude-hooks/__tests__/fixtures/claude-hook-shapes.json
 * passes every case (real `claude -p`, local mock model, verdict from the wire, no gap event) and
 * the new shapes pass the offline regression below. Older versions still verified keep a fixture
 * re-recorded with the same cases as fixtures/claude-hook-shapes-<version>.json (T-2158). A shape
 * change needs an adapter change in server/assets/claude-hooks/model-secret-redact/claude-shapes.js,
 * then the bundle re-sync (scripts/claude-redaction-hook-bundle.mjs --write).
 * Set NASSAJ_TEST_CLAUDE_LIVE=1 to run the live contract inside this test file.
 */
// B-1349: sandbox HOME before any other import (harness-binary-parity guard).
import '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { liveCases, passes, runClaudeRedactionLive } from '../../../assets/claude-hooks/__tests__/claude-redaction-live.mjs';
// The hook bundle is a deploy artifact outside the server element map (T-1801 M4).
// eslint-disable-next-line boundaries/no-unknown
import { REPLACEABLE_TOOLS, adapterFor, withoutPersisted } from '../../../assets/claude-hooks/model-secret-redact/claude-shapes.js';
// eslint-disable-next-line boundaries/no-unknown
import { createHookDeps } from '../../../assets/claude-hooks/model-secret-redact/hook.js';
// eslint-disable-next-line boundaries/no-unknown
import { processPostToolUse } from '../../../assets/claude-hooks/model-secret-redact/redact-engine.js';
// eslint-disable-next-line boundaries/no-unknown
import * as hostSet from '../../../services/model-redaction/host-fingerprint-set.js';

import { HARNESS_UPDATE_DESCRIPTORS, parseVersionOutput } from './descriptors.js';

type Row = Record<string, any>;
const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(here, '../../../assets/claude-hooks/__tests__/fixtures');
/** Every live-recorded shape fixture: the newest and the older verified versions (T-2158). */
const fixtures: Row[] = fs.readdirSync(fixtureDir).filter((name) => /^claude-hook-shapes(?:-\d+\.\d+\.\d+)?\.json$/.test(name)).sort()
  .map((name) => JSON.parse(fs.readFileSync(path.join(fixtureDir, name), 'utf8')));
const recordedVersions: string[] = fixtures.map((f) => f.claudeVersion);
const root = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'claude-contract-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** The claude binary the server would launch (registry), else `claude` on PATH (the test HOME is a sandbox). */
function claudeBinary(): string {
  try {
    return HARNESS_UPDATE_DESCRIPTORS.claude.resolveBinary() || 'claude';
  } catch {
    return 'claude';
  }
}

/** The installed claude version, or null when none is installed. */
function installedClaudeVersion(): string | null {
  const r = spawnSync(claudeBinary(), ['--version'], { encoding: 'utf8', timeout: 30000, env: { PATH: process.env.PATH, HOME: root } });
  return r.status === 0 ? parseVersionOutput(r.stdout) : null;
}

function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shapeOf);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shapeOf(v)]));
  return typeof value;
}

describe('Claude harness-update contract: redaction hook shapes (T-1801 M4)', () => {
  it('bump checklist: the installed claude is the version the shapes were verified on live', (t) => {
    const installed = installedClaudeVersion();
    if (!installed) {
      t.skip('no claude binary on this host');
      return;
    }
    const verified = recordedVersions.join('/');
    if (!recordedVersions.includes(installed) && process.env.NASSAJ_TEST_CLAUDE_CONTRACT_STRICT !== '1') {
      t.skip(`claude ${installed} is not a verified ${verified}: redaction shapes unverified on this host; `
        + 'run the bump checklist in this file\'s header (NASSAJ_TEST_CLAUDE_CONTRACT_STRICT=1 makes this fail)');
      return;
    }
    assert.ok(recordedVersions.includes(installed),
      `claude ${installed} vs redaction shapes verified on ${verified}: run the bump checklist in this file's header`);
  });

  it('every recorded live run passed every case on the wire, one fixture per version', () => {
    assert.ok(fixtures.length >= 1);
    assert.equal(new Set(recordedVersions).size, recordedVersions.length, 'one fixture per version');
    const ids = liveCases('/ws').map((c: Row) => c.id).sort();
    for (const fixture of fixtures) {
      assert.deepEqual(fixture.wire.map((row: Row) => row.id).sort(), ids, `${fixture.claudeVersion}: every live case recorded`);
      for (const row of fixture.wire) {
        assert.equal(row.ok, true, `${fixture.claudeVersion}/${row.id}`);
        // The recorded `ok` is re-derived from the recorded wire counts (exit 0 is implied by ok).
        assert.equal(passes(row.expect, row.wire), true, `${fixture.claudeVersion}/${row.id}: wire verdict`);
      }
    }
  });

  it('every tool proven on the wire has an adapter in the replaceable list', () => {
    const tools = new Set(fixtures.flatMap((f) => f.cases.flatMap((c: Row) => c.payloads.map((p: Row) => p.tool_name))));
    for (const tool of tools) {
      assert.ok(adapterFor(tool), tool);
      assert.ok(REPLACEABLE_TOOLS.includes(tool) || (tool.startsWith('mcp__') && REPLACEABLE_TOOLS.includes('mcp__*')), tool);
    }
  });

  it('every recorded payload: the replacement keeps the exact shape and carries no fake secret', () => {
    const gh = `ghp_${crypto.randomBytes(18).toString('hex')}`;
    const known = crypto.randomBytes(30).toString('base64url');
    const dir = path.join(root, '.config', 'nassaj', 'redaction');
    hostSet.writeHostSet(dir, hostSet.buildHostSetDocument({ key: hostSet.ensureHostKey(dir), values: [known] }));
    hostSet.writeProvisionedMarker(dir);
    const deps = createHookDeps({ redactionDir: dir });
    let checked = 0;
    for (const c of fixtures.flatMap((f) => f.cases.map((fc: Row) => ({ ...fc, id: `${f.claudeVersion}/${fc.id}` })))) {
      for (const recorded of c.payloads) {
        const text = JSON.stringify(recorded).split('@@GH@@').join(gh).split('@@KNOWN@@').join(known);
        if (!text.includes(gh) && !text.includes(known)) continue;
        const payload = { hook_event_name: 'PostToolUse', session_id: 's', transcript_path: path.join(root, 's.jsonl'), tool_input: {}, ...JSON.parse(text) };
        const { output } = processPostToolUse(payload, deps);
        assert.ok(output, `${c.id}/${recorded.tool_name}: replaced`);
        const updated = output.hookSpecificOutput.updatedToolOutput;
        const original = typeof payload.tool_response === 'object' && !Array.isArray(payload.tool_response)
          ? withoutPersisted(payload.tool_response) : payload.tool_response;
        assert.deepEqual(shapeOf(updated), shapeOf(original), `${c.id}/${recorded.tool_name}: same shape`);
        const out = JSON.stringify(updated);
        assert.ok(!out.includes(gh) && !out.includes(known), `${c.id}/${recorded.tool_name}: no raw value`);
        checked += 1;
      }
    }
    assert.ok(checked >= 6 * fixtures.length, `checked ${checked}`);
  });

  it('live contract on the installed claude (opt-in: NASSAJ_TEST_CLAUDE_LIVE=1)', { timeout: 600000 }, async (t) => {
    if (process.env.NASSAJ_TEST_CLAUDE_LIVE !== '1') {
      t.skip('set NASSAJ_TEST_CLAUDE_LIVE=1');
      return;
    }
    const live = await runClaudeRedactionLive({ claudeBin: claudeBinary() });
    for (const r of live.results) assert.equal(r.ok, true, `${r.id}: ${JSON.stringify(r.wire)} ${r.stderr}`);
  });
});
