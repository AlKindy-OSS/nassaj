/** T-2255: an uploaded skill file cannot reach SKILL.md or the install marker under another Windows name. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveSkillSupportingFilePath } from '@/modules/providers/shared/skills/skills.provider.js';

import { simulateWindows } from '../../../shared/tests/windows-paths.fixture.js';

const FOLDER = 'C:\\Users\\me\\.claude\\skills\\demo';
const NAMES = ['SKILL.md.', 'SKILL.md::$DATA', '.nassaj-skill.json.', 'scripts./run.sh', '.nassaj-skill.json:a\nb'];

test('Windows: other spellings of a reserved name are refused, ordinary files are not', (t) => {
  simulateWindows(t, { files: [] });
  for (const name of NAMES) assert.throws(() => resolveSkillSupportingFilePath(FOLDER, name, 0), { code: 'PROVIDER_SKILL_FILE_PATH_INVALID' }, name);
  assert.equal(resolveSkillSupportingFilePath(FOLDER, 'scripts/run.sh', 0), `${FOLDER}\\scripts\\run.sh`);
});

test('Linux: these are ordinary names, as before', () => {
  assert.equal(resolveSkillSupportingFilePath('/skills/demo', 'SKILL.md.', 0), '/skills/demo/SKILL.md.');
});
