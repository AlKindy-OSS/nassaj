// export-allow-paths.mjs — the SINGLE SOURCE of the public-export PATH allow-list.
//
// Two surfaces must agree on EXACTLY which tracked paths ship in the public tree:
//   1. scripts/export-public.sh (the builder) — pipes its `git ls-files`/`ls-tree`
//      list through this module (`--filter`) and copies only what it returns.
//   2. the SHIPPED scripts/public-operations-boundary.test.mjs — scans only the
//      paths this module admits, so the leak gate it enforces matches what ships
//      (before, it scanned the whole tracked tree, including never-exported paths
//      like alkindy/decisions/*, and was permanently red — qa finding 3a).
//
// This file NAMES ONLY path prefixes, never an operator secret, so it is
// leak-clean and ships itself (export-public.sh carries a narrow allow exception
// for it, exactly as for export-allow.mjs, and the leak gate still scans it).
//
// The rules are a WHITELIST: a path is public only if it matches an ALLOW rule.
// A new private directory added tomorrow is therefore excluded BY DEFAULT.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Operator-coupled files that must never ship even though they live under an
// allowed prefix. Each reads or embeds our private layout / identity:
//   - the deletion-writer inventory test reads the private governance inventory;
//   - android-wrapper.yml needs the excluded android-wrapper/ tree;
//   - release.yml runs an excluded tests/integration step and pins the operator's
//     /usr/bin/node;
//   - the release orchestrator and its internals push to OUR private+public repos
//     and carry the private repo owner literally;
//   - the orchestrator's own tests carry that owner and the operator's name/email
//     as fixtures, so they leak exactly like their subjects and are private CI only;
//   - the runner's release-gate test imports the excluded orchestrator phases, and
//     its hang fixture has no other reader, so both stay private with their subject;
//   - the export builder, its test and the content linker describe OUR layout;
//   - prepare-release-version.test.mjs asserts on the excluded release.yml, so its
//     subject is absent in the public tree;
//   - dependabot.yml, docker.yml, discord-release.yml and windows-desktop.yml are not part of the public
//     workflow set, which is exactly ci.yml + release-generation.yml (ADR-174 §9.3).
const DENY_EXACT = new Set([
    'server/modules/database/deletion-writer-inventory.test.ts',
    '.github/dependabot.yml',
    '.github/workflows/android-wrapper.yml',
    '.github/workflows/discord-release.yml',
    '.github/workflows/docker.yml',
    '.github/workflows/release.yml',
    '.github/workflows/windows-desktop.yml',
    'scripts/export-public.sh',
    'scripts/export-public.test.mjs',
    'scripts/link-content.sh',
    'scripts/release.mjs',
    'scripts/release.test.mjs',
    'scripts/lib/public-release-provenance.mjs',
    'scripts/public-release-provenance.test.mjs',
    'scripts/lib/release-orchestrator-journal.mjs',
    'scripts/lib/release-orchestrator-phases.mjs',
    'scripts/lib/public-export-identity.mjs',
    'scripts/release-orchestrator-journal.test.mjs',
    'scripts/release-orchestrator-phases.test.mjs',
    'scripts/release-orchestrator-sandbox.test.mjs',
    'scripts/lib/release-suite-runner.mjs',
    'scripts/release-suite-runner.test.mjs',
    'scripts/lib/spawn-status.mjs',
    'scripts/lib/spawn-status.test.mjs',
    'scripts/release-readiness.mjs',
    'scripts/release-readiness.test.mjs',
    'scripts/lib/release-readiness.mjs',
    'scripts/lib/release-readiness-format.mjs',
    'scripts/lib/release-frozen-build.mjs',
    'scripts/release-frozen-build.test.mjs',
    'scripts/run-isolated-node-tests.release-gate.test.mjs',
    'scripts/fixtures/runner-hang-probe.mjs',
    'scripts/prepare-release-version.test.mjs',
    // T-2197: the green worker and record import the excluded orchestrator internals.
    'scripts/release-green-worker.mjs',
    'scripts/release-green-worker.test.mjs',
    'scripts/release-green-record.test.mjs',
    'scripts/lib/release-green-worker.mjs',
    'scripts/lib/project-readiness.mjs',
    'scripts/lib/release-green-record.mjs',
    'scripts/lib/release-green-record.fixture.mjs',
    // T-2213: auto-start imports the excluded worker; the release target imports the record.
    'scripts/release-green-autostart.mjs',
    'scripts/release-green-autostart.test.mjs',
    'scripts/lib/release-green-autostart.mjs',
    'scripts/lib/release-target.mjs',
    'scripts/release-target.test.mjs',
    // T-2232: fedora mode names our private repo and host alias and imports the orchestrator.
    'scripts/release-remote.mjs',
    'scripts/release-remote.test.mjs',
    'scripts/lib/release-remote.mjs',
    'scripts/lib/release-remote-marker.mjs',
    // ADR-265 A1.1: the release-Node test drives the excluded fedora wrapper's local fallback.
    'scripts/release-node.test.mjs',
    // T-2244: the fast checks runner calls the excluded orchestrator's fastChecks on OUR main.
    'scripts/release-fast-checks.mjs',
    'scripts/lib/release-open-next-commit.mjs',
    // T-2267: the installer builder imports the private leak rules; what it ships is public.
    'scripts/build-public-installer.mjs',
    'scripts/build-public-installer.test.mjs',
    'scripts/lib/release-public-assets.mjs',
    'scripts/release-public-assets.test.mjs',
    'scripts/lib/public-git-env.mjs',
    // T-2255: the Windows files of a release; every importer of these is private too.
    'scripts/lib/release-windows-files.mjs',
    'scripts/release-windows-files.test.mjs',
    'scripts/fixtures/public-release-fixture.mjs',
    // T-2286: the armed-release slots belong to the excluded orchestrator.
    'scripts/lib/release-slots.mjs',
    'scripts/release-armed.test.mjs',
]);

// Directory trees that must not ship even though they sit under an allowed prefix.
//   - the Office-preview Arabic fixtures are ZIP containers (docx/xlsx/pptx/odt/ods)
//     the export leak gate cannot decode, so it refuses them rather than ship
//     unscanned compressed content; their only reader is the private
//     tests/e2e/office-preview-egress.browser.mjs (tests/ is not exported), and
//     generate.py beside them only regenerates them;
//   - the Office testing/fixtures/ docx/xlsx are the same undecodable ZIP class; the
//     two shipped vitest cases that read them skip when the file is absent;
//   - scripts/proofs/ holds operator-run experiment proofs (probe/contract scripts
//     plus their captured JSON evidence with our home paths and real session ids);
//     nothing shipped imports them and their write-up lives in the private
//     docs/evidence/, so the whole tree stays private like that write-up;
//   - the public installer's builder modules and acceptance harness follow their private
//     builder; the script, its Node half and the PM2 lockfile beside them ship (T-2267).
const DENY_PREFIXES = [
    'desktop/windows-vm/', // T-2255: runs the private windows-desktop.yml on one of our computers.
    'scripts/lib/public-installer/',
    'scripts/public-installer/acceptance/',
    'scripts/proofs/',
    'src/components/code-editor/utils/office/__fixtures__/ar/',
    'src/components/code-editor/utils/office/testing/fixtures/',
];

// The operator-gate helpers carry the exact forbidden tokens they hunt for and
// are private CI only — EXCEPT the two neutral, leak-clean modules the shipped
// boundary test imports (the allow-list values and this path allow-list itself).
const OPERATOR_GATE_ALLOW = new Set([
    'scripts/operator-gate/export-allow.mjs',
    'scripts/operator-gate/export-allow-paths.mjs',
]);

// Enumerated ops/ boundary: `ops/*` also holds operator-only material, so only the
// reviewed first-cutover units and their maintenance-order drop-ins ship.
const OPS_ALLOW = new Set([
    'ops/nassaj-first-cutover-recovery.service',
    'ops/nassaj-maintenance.service',
    'ops/nassaj-cutover-gate-restore.service',
    'ops/systemd/cloudflared.service.d/20-nassaj-maintenance-order.conf',
    'ops/systemd/pm2-nassaj.service.d/20-nassaj-maintenance-order.conf',
    'ops/systemd/pm2-nassaj-dev.service.d/20-nassaj-maintenance-order.conf',
    'ops/systemd/nassaj-first-cutover-recovery.service.d/20-nassaj-maintenance-order.conf',
]);

// Repo-root files that ship verbatim (build/lint config, licence, examples).
// Every HTML entry vite.config.js builds (index.html, and share.html for the
// isolated public share viewer) must be listed, or the export cannot build.
const ROOT_ALLOW = new Set([
    'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.preview.json',
    'vite.config.js', 'tailwind.config.js', 'postcss.config.js', 'eslint.config.js',
    'commitlint.config.js', 'index.html', 'share.html', '.nvmrc',
    'eslint-style-lock-plugin.js',
    '.gitignore', 'release.sh', 'install.sh',
    '.env.example', 'ecosystem.config.example.cjs',
    'LICENSE', 'NOTICE', 'CONTRIBUTING.md', 'CHANGELOG.md',
    // Community files (T-2266). A listed file that does not exist yet is simply not selected.
    'README.md', 'README.en.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md',
]);

const APP_PREFIXES = ['src/', 'server/', 'shared/', 'public/', 'plugins/', 'desktop/'];

/**
 * Decide whether a tracked repository path is part of the PUBLIC export.
 * @param {string} relative a POSIX repo-relative path (as `git ls-files` emits)
 * @returns {boolean} true when the path ships in the public tree
 */
export function isPublicExportPath(relative) {
    if (DENY_EXACT.has(relative)) return false;
    if (DENY_PREFIXES.some(prefix => relative.startsWith(prefix))) return false;

    if (APP_PREFIXES.some(prefix => relative.startsWith(prefix))) return true;

    if (relative.startsWith('scripts/')) {
        if (OPERATOR_GATE_ALLOW.has(relative)) return true;
        if (relative.startsWith('scripts/operator-gate/')) return false;
        return true;
    }

    if (relative.startsWith('.github/') || relative.startsWith('.husky/')) return true;

    if (relative.startsWith('ops/')) return OPS_ALLOW.has(relative);

    if (ROOT_ALLOW.has(relative)) return true;
    // The style rules the shipped lint plugin enforces.
    if (relative === 'docs/STYLE_LOCK.md') return true;
    // The team wiki ships as user documentation.
    if (relative.startsWith('docs/team-wiki/')) return true;
    // T-2213 (ADR-256): the release-note fragments of the next version. The client reads
    // them at build time for its "What's new" dialog, so the public build needs them.
    if (relative.startsWith('docs/releases/next/')) return true;

    return false;
}

/** Split a NUL-delimited buffer into non-empty path entries. */
function splitNul(text) {
    return text.split('\0').filter(Boolean);
}

/**
 * CLI: `node export-allow-paths.mjs --filter` reads a NUL-delimited path list on
 * stdin and writes the admitted paths NUL-delimited on stdout, so the bash builder
 * consumes exactly this decision without re-implementing it.
 */
function runFilterCli() {
    const input = readFileSync(0, 'utf8');
    const kept = splitNul(input).filter(isPublicExportPath);
    process.stdout.write(kept.map(entry => `${entry}\0`).join(''));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    if (process.argv.includes('--filter')) runFilterCli();
    else { process.stderr.write('usage: export-allow-paths.mjs --filter  (NUL-delimited stdin/stdout)\n'); process.exitCode = 2; }
}
