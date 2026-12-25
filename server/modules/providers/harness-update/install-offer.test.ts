/** T-2255 H1 (ADR-276 D10 points 1, 2, 8 and 12): what the card may offer on each system. */
// FIRST import: HOME becomes a sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  HARNESS_INSTALL_INFO,
  type HarnessInstallOffer,
  type InstallableHarnessId,
} from '../../../../shared/harness-install.contract.js';

import { assertInstallOffered, installOfferFor, installOffers, type InstallHost } from './install-offer.js';

const IDS = Object.keys(HARNESS_INSTALL_INFO) as InstallableHarnessId[];
const host = (platform: NodeJS.Platform, arch = 'x64'): InstallHost => ({ platform, arch });
const short = (offer: HarnessInstallOffer): string => (offer.state === 'button' ? 'button' : offer.reason);
const row = (on: InstallHost) => Object.fromEntries(IDS.map((id) => [id, short(installOfferFor(id, on))]));

test('Linux: every button and every command stay as they are', () => {
  const { system, harnesses } = installOffers(host('linux'));
  assert.equal(system, 'linux');
  for (const id of IDS) {
    const { command, note } = HARNESS_INSTALL_INFO[id];
    assert.deepEqual(harnesses[id], { install: { state: 'button', command, note, pathCommand: null }, update: { state: 'button' } }, id);
  }
});

test('Linux arm64 keeps OpenCode and says that dsh has no build', () => {
  assert.deepEqual(row(host('linux', 'arm64')),
    { codex: 'button', opencode: 'button', antigravity: 'button', claude: 'button', dsh: 'no_build_for_processor' });
});

test('Windows: Claude and OpenCode have a button, the others wait for their proof', () => {
  const { system, harnesses } = installOffers(host('win32'));
  assert.equal(system, 'windows');
  assert.deepEqual(row(host('win32')), { codex: 'not_ready_on_windows', opencode: 'button',
    antigravity: 'not_ready_on_windows', claude: 'button', dsh: 'not_ready_on_windows' });
  const { install, update } = harnesses.claude;
  assert.ok(install.state === 'button');
  assert.equal(install.command, 'irm https://claude.ai/install.ps1 | iex');
  assert.match(install.pathCommand ?? '', /SetEnvironmentVariable\('PATH'.*\\\.local\\bin.*'User'\)$/u);
  assert.deepEqual(update, { state: 'terminal', command: 'claude update' });
  const { opencode } = harnesses;
  assert.ok(opencode.install.state === 'button');
  assert.equal(opencode.install.command, 'npm install -g @opencode/cli');
  assert.match(opencode.install.pathCommand ?? '', /\\\.opencode\\bin/u);
  assert.deepEqual(opencode.update, { state: 'unavailable' }, '`opencode upgrade` does not work there');
  for (const id of ['codex', 'antigravity', 'dsh'] as const) {
    assert.deepEqual(harnesses[id], { install: { state: 'unavailable', reason: 'not_ready_on_windows' }, update: { state: 'unavailable' } });
  }
});

test('Windows on another processor names the processor', () => {
  assert.equal(short(installOfferFor('claude', host('win32', 'arm64'))), 'no_build_for_processor');
});

test('macOS: the manual command of Claude and OpenCode stays visible, Codex and agy keep their button', () => {
  const { system, harnesses } = installOffers(host('darwin', 'arm64'));
  assert.equal(system, 'macos');
  for (const id of ['claude', 'opencode'] as const) {
    assert.deepEqual(harnesses[id].install,
      { state: 'unavailable', reason: 'not_supported_on_macos', command: HARNESS_INSTALL_INFO[id].command });
  }
  assert.deepEqual(harnesses.dsh.install, { state: 'unavailable', reason: 'not_supported_on_macos' });
  assert.deepEqual([short(harnesses.codex.install), short(harnesses.antigravity.install)], ['button', 'button']);
});

test('what is not offered is refused with 409 and its reason', () => {
  assertInstallOffered('claude', host('win32'));
  assertInstallOffered('opencode', host('win32'));
  assert.throws(() => assertInstallOffered('codex', host('win32')),
    { code: 'HARNESS_INSTALL_UNAVAILABLE', statusCode: 409, details: { reason: 'not_ready_on_windows' } });
});
