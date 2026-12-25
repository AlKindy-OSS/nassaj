/**
 * T-2255 S13: the update scenarios of windows-updates.mjs played through on Linux, with the real launcher, server
 * and pages of a staged package and a real Claude Code over a model on this computer; see windows-updates.fixture.mjs.
 * What needs the real installer must come out as unproven, never as passed.
 *
 *   NASSAJ_WINDOWS_STAGE   the staged win-unpacked folder, before or after the window was put into it
 *   CLAUDE_CLI_PATH        default: the program in ~/.local/bin
 *   NASSAJ_UPDATE_PARTS    default: all, for example damaged,busy
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { sandboxUnavailable } from '../server/platform/__tests__/packaged-desktop.fixture.mjs';

import { MODEL } from './window/test/fake-model.mjs';
import { runParts } from './windows-updates.mjs';
import { createStandIn } from './windows-updates.fixture.mjs';
import { startFeed, startPatientModel } from './windows-updates-network.mjs';
import { EXIT, selectGroups } from './windows-updates-results.mjs';
import { PARTS } from './windows-updates-scenarios.mjs';

const stage = process.env.NASSAJ_WINDOWS_STAGE && path.resolve(process.env.NASSAJ_WINDOWS_STAGE);
const claude = process.env.CLAUDE_CLI_PATH ?? path.join(os.homedir(), '.local', 'bin', 'claude');
/** Checks of what only the real installer does, and of an exit code that nobody can ask for here. */
const ON_WINDOWS_ONLY = ['A8 installer by hand during a turn', 'A9 order after "Restart now"', 'A9 order after closing', ...PARTS.interrupted.checks];
const skip = !stage ? 'set NASSAJ_WINDOWS_STAGE to a staged win-unpacked folder' : sandboxUnavailable() ?? (!fs.existsSync(claude) && 'set CLAUDE_CLI_PATH');

test('the update scenarios play through, and only what needs Windows stays unproven', { skip, timeout: 30 * 60_000 }, async (t) => {
  const scratch = fs.mkdtempSync('/var/tmp/nassaj-desktop-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const secrets = [];
  const [feed, model] = [await startFeed(), await startPatientModel(MODEL)];
  t.after(() => { feed.close(); model.close(); });
  const { computer, close } = await createStandIn(stage, { scratch, claude: fs.realpathSync(claude), secrets });
  t.after(close);
  const parts = selectGroups(PARTS, process.env.NASSAJ_UPDATE_PARTS);
  const lines = [];
  const code = await runParts(parts, computer, { secrets, feed, model, print: (line) => { lines.push(line); console.log(`REHEARSAL ${line.replaceAll('\n', '\nREHEARSAL ')}`); } });

  const rows = lines.join('\n').split('\n').filter((line) => line.startsWith('| '));
  const names = Object.values(parts).flatMap(({ checks }) => checks);
  const expected = names.filter((name) => ON_WINDOWS_ONLY.includes(name));
  assert.deepEqual(names.filter((name) => !rows.some((row) => row.startsWith(`| ${name} | pass |`))), expected);
  assert.equal(code, expected.length ? EXIT.unproven : 0);
});
