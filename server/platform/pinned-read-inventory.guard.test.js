/**
 * T-2255 S3 (ADR-276 D3): the files that open with `O_NOFOLLOW` or through `/proc/self/fd` are
 * frozen. Neither exists on Windows: the flag is silently dropped there and `/proc` is missing. A new
 * reader goes through `modules/providers/shared/pinned-fd.ts` or `platform/path-checked-open.js`;
 * a file that stops matching leaves the list.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const LINUX_ONLY_READ = /O_NOFOLLOW|\/proc\/self\/fd/;
const SOURCE = /\.(?:js|mjs|cjs|ts)$/;
const TEST_FILE = /\.test\.|(?:^|\/)(?:__tests__|tests|__fixtures__|node_modules)\//;

const FROZEN = [
    'server/assets/claude-hooks/model-secret-redact/claude-version.js',
    'server/assets/claude-hooks/model-secret-redact/lib/services/model-redaction/bounded-read.js',
    'server/assets/claude-hooks/model-secret-redact/persisted-output.js',
    'server/bootstrap-startup-context.js',
    'server/index.js',
    'server/modules/connectors/connector-auto-setup.ts',
    'server/modules/connectors/connector-npm-package-policy.ts',
    'server/modules/connectors/connector-runtime-authority-root.ts',
    'server/modules/connectors/grant-file.ts',
    'server/modules/database/connection.ts',
    // Only counts leftovers and checks with lstat first; without the flag the result is the same.
    'server/modules/database/unfinished-backups.ts',
    'server/modules/execution-permissions/permission-fence.js',
    'server/modules/projects/services/codebase-stats.service.ts',
    'server/modules/providers/harness-update/snapshot/durable-fs.ts',
    'server/modules/providers/list/antigravity/antigravity-skills.provider.ts',
    'server/modules/providers/list/claude/claude-resume-bridge-turn-check.ts',
    'server/modules/providers/list/claude/claude-transcript-fork.ts',
    'server/modules/providers/list/codex/codex-actor-source.ts',
    'server/modules/providers/list/codex/codex-fork-cutoff.ts',
    'server/modules/providers/list/codex/codex-mcp.provider.ts',
    'server/modules/providers/list/codex/codex-rollout-tail.ts',
    'server/modules/providers/list/codex/codex-shared-turn.ts',
    'server/modules/providers/list/dsh/dsh-local-layer.js',
    'server/modules/providers/services/agent-review-file-reader.ts',
    'server/modules/providers/services/engine-restamp-model-store.service.ts',
    'server/modules/providers/services/history-budget.service.ts',
    'server/modules/providers/services/legacy-mcp-cleanup.ts',
    'server/modules/providers/services/session-conversations-search.service.ts',
    'server/modules/providers/services/session-fork.service.ts',
    'server/modules/providers/services/skill-observations.service.ts',
    'server/modules/providers/services/skill-preloaded-cards.ts',
    'server/modules/providers/shared/pinned-fd.ts',
    'server/modules/providers/shared/session-artifact-removal.ts',
    'server/modules/providers/shared/session-transcript-reader.ts',
    'server/modules/providers/shared/session-transcript-removal.ts',
    'server/modules/providers/shared/transcript-park-sweeper.ts',
    'server/modules/reference-materials/reference-materials.service.ts',
    'server/modules/session-workspaces/session-workspace-overlay.js',
    'server/modules/turn-checkpoints/checkpoint-read.js',
    'server/modules/workflow-supervisor/handoff.ts',
    'server/routes/assistant-images.js',
    'server/routes/commands.js',
    'server/scripts/release-database-migration.ts',
    'server/scripts/release-schema-private-convergence.ts',
    'server/services/client-publication-static.js',
    'server/services/document-share-files.js',
    'server/services/isolation/claude-spawn-settings.js',
    'server/services/isolation/opencode-config-lock.js',
    'server/services/isolation/provider-secrets-key-manager.js',
    'server/services/isolation/read-regular-file-sync.js',
    'server/services/model-redaction/bounded-read.js',
    'server/services/model-redaction/hook-events-summary.ts',
    'server/services/node-overlay-static.js',
    'server/services/project-board-reader.js',
    'server/services/project-release-readiness.js',
    'server/services/public-content-static.js',
    'server/services/public-page-manifest.mjs',
    'server/services/public-page-publisher-lock.mjs',
    'server/services/session-share-live-files.ts',
    'server/services/update-maintenance-gate.js',
    'server/shared/utils.ts',
    'server/utils/path-guard.js',
];

function sources(directory) {
    return fs.readdirSync(path.join(ROOT, directory), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && SOURCE.test(entry.name))
        .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .filter((file) => !TEST_FILE.test(file));
}

test('no new file reads with Linux-only descriptors', () => {
    const found = [...sources('server'), ...sources('shared')]
        .filter((file) => LINUX_ONLY_READ.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
    assert.deepEqual(found.sort(), [...FROZEN].sort());
});
