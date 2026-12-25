/**
 * T-2255: an ordinary Windows user may make no symbolic link, and GitHub's Windows image hides that.
 * So a new link is a junction (`'junction'` on the line of the call, folders only) or goes through
 * `shared-entry.js`. The calls below never run on Windows; each says why.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SOURCE = /\.(?:js|mjs|cjs|ts)$/;
const TEST_FILE = /\.test\.|\.fixture\.|(?:^|\/)(?:__tests__|tests|__fixtures__|node_modules)\//;
const SYMBOLIC_LINK = /^(?!\s*(?:\*|\/\/)).*\bsymlink(?:Sync)?\((?!.*'junction')/m;

const UPDATES_REFUSED = 'harness-update is unsupported on Windows';
const CODEX_REFUSED = 'Codex is refused on Windows until it is verified';
const NEVER_ON_WINDOWS = {
    // A hard link would make the transcript unreadable (single-link rule), a copy would split it, and a
    // junction would share the creator's memory folder: the turn is refused by name instead.
    'server/modules/providers/list/claude/claude-resume-bridge-turn-check.ts': 'checks a link that the bridge made',
    'server/modules/providers/list/claude/claude-resume-bridge.ts': 'ends as shared_write_transcript_unavailable',
    'server/modules/providers/harness-update/npm-lock/dsh-update-pipeline.js': UPDATES_REFUSED,
    'server/modules/providers/harness-update/npm-lock/npm-lock-install.ts': UPDATES_REFUSED,
    'server/modules/providers/harness-update/snapshot/binary-snapshot.ts': UPDATES_REFUSED,
    'server/modules/providers/list/codex/codex-shared-turn.ts': CODEX_REFUSED,
    'server/modules/providers/shared/session-transcript-reader.ts': CODEX_REFUSED,
    'server/services/isolation/agy-member-plugin.js': 'agy is refused on Windows',
    'server/services/isolation/provision-user-dirs.js': 'shareEntryOnWindows comes first there',
};

test('no new symbolic link on a path that Windows can reach', () => {
    const found = ['server', 'shared', 'desktop']
        .flatMap((folder) => fs.readdirSync(path.join(ROOT, folder), { recursive: true }).map((file) => path.join(folder, file)))
        .filter((file) => SOURCE.test(file) && !TEST_FILE.test(file))
        .filter((file) => SYMBOLIC_LINK.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
    assert.deepEqual(found.sort(), Object.keys(NEVER_ON_WINDOWS).sort());
});
