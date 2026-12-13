/**
 * B-1955: retention for update leftovers that live OUTSIDE `candidates/`
 * (those are B-1626's, source-update-candidate-retention.js):
 *
 * 1. Legacy updater trees beside the live root or in the service user's home,
 *    left by flows that predate the git-checkout-v2 layout (e.g. a cancelled
 *    2.3.1.2 attempt): `nassaj-build-<ver>`, `nassaj-candidate-<ver>` and
 *    `nassaj-<ver>-staging`. No current code creates these names; they are a
 *    fixed allowlist. A match is removed only when it is a real directory (no
 *    symlink, canonical path), owned by this uid, neither holds nor sits inside
 *    the live root or a protected path, is not a running process's cwd/exe,
 *    holds no `.git` (dir or file, at any depth: a checkout is a person's work,
 *    never a leftover), carries a `package.json` named `nassaj` at its top or
 *    one level down, and NOTHING in it (bounded walk, no symlink follow, stops
 *    at the first hit) was modified within the grace period. Anything else is
 *    kept and reported. Under the lease every match is inspected again (with a
 *    fresh /proc scan) right before it is renamed to a `.retired-<name>-<hex>`
 *    sibling; only those retired names are deleted after the lease, and a
 *    crash-left `.retired-<legacy name>-<hex>` is picked up by the next sweep.
 * 2. Pre-update database snapshots (`<db dir>/nassaj-update-db-snapshots/<tx>`):
 *    the newest N always stay, and so does anything newer than the max age and
 *    every transaction the candidate sweep protects (journal, handoff,
 *    non-terminal jobs, the last activation = the rollback point, safe-command
 *    rows). The rest is renamed to `.retired-*` under the writer lease, then
 *    deleted after it with every crash-left `.retired-*`.
 *
 * OID-pair snapshots (oid-control-capsule `captureOidPairSnapshot`) share the
 * snapshot root under their transaction nonce and carry no job row, so this
 * module protects them only through the newest-N / max-age rules. That is
 * enough for rollback: the capsule reads its snapshot only while the
 * maintenance journal holds an oid-pair identity, and the candidate sweep
 * refuses outright in that state (`journalRefusal`: not OPEN, or
 * `oid_pair_identity`), so nothing here runs while one may still be needed.
 *
 * It runs only inside the candidate sweep after that sweep proved the journal
 * plainly OPEN and the protected set complete; it never throws: every failure
 * becomes `{ status: 'error' }` and deletes nothing more.
 *
 * Kill switch `NASSAJ_UPDATE_LEFTOVER_RETENTION=0`; `NASSAJ_UPDATE_DB_SNAPSHOT_KEEP`
 * (2..50, default 5) and `NASSAJ_UPDATE_DB_SNAPSHOT_MAX_AGE_DAYS` (1..365, default 14).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LEFTOVER_RETENTION_KILL_SWITCH = 'NASSAJ_UPDATE_LEFTOVER_RETENTION';
const DAY_MS = 24 * 60 * 60 * 1000;
export const LEFTOVER_RETENTION_DEFAULTS = Object.freeze({
    snapshotKeep: 5,
    snapshotMaxAgeDays: 14,
    legacyGraceMs: DAY_MS,
});
const BOUNDS = Object.freeze({ snapshotKeep: [2, 50], snapshotMaxAgeDays: [1, 365] });
const ENV_KEYS = Object.freeze({
    snapshotKeep: 'NASSAJ_UPDATE_DB_SNAPSHOT_KEEP',
    snapshotMaxAgeDays: 'NASSAJ_UPDATE_DB_SNAPSHOT_MAX_AGE_DAYS',
});
export const LEGACY_LEFTOVER_PATTERNS = Object.freeze([
    Object.freeze({ kind: 'legacy_build', pattern: /^nassaj-build-\d+(?:\.\d+){1,3}$/ }),
    Object.freeze({ kind: 'legacy_candidate', pattern: /^nassaj-candidate-\d+(?:\.\d+){1,3}$/ }),
    Object.freeze({ kind: 'legacy_staging', pattern: /^nassaj-\d+(?:\.\d+){1,3}-staging$/ }),
]);
const TX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const RETIRED_PREFIX = '.retired-';
const RETIRED_LEGACY = /^\.retired-(.+)-[a-f0-9]{12}$/;
const WALK_ENTRY_LIMIT = 500_000;
const PACKAGE_NAME = 'nassaj';
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const LOG_TAG = '[update-leftover-retention]';

function boundedInteger(env, key) {
    const raw = env[ENV_KEYS[key]];
    const fallback = LEFTOVER_RETENTION_DEFAULTS[key];
    if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return fallback;
    const [min, max] = BOUNDS[key];
    return Math.min(max, Math.max(min, Number(raw.trim())));
}

/** Retention settings from the environment, clamped to sane bounds. */
export function resolveLeftoverSettings(env = process.env) {
    return {
        enabled: env[LEFTOVER_RETENTION_KILL_SWITCH] !== '0',
        snapshotKeep: boundedInteger(env, 'snapshotKeep'),
        snapshotMaxAgeMs: boundedInteger(env, 'snapshotMaxAgeDays') * DAY_MS,
        legacyGraceMs: LEFTOVER_RETENTION_DEFAULTS.legacyGraceMs,
    };
}

/** cwd and exe of every process this uid may inspect (Linux /proc); throws when /proc is unreadable. */
export function readProcessPaths(procRoot = '/proc') {
    const paths = [];
    for (const pid of fs.readdirSync(procRoot)) {
        if (!/^\d+$/.test(pid)) continue;
        for (const link of ['cwd', 'exe']) {
            try { paths.push(fs.readlinkSync(path.join(procRoot, pid, link)).replace(/ \(deleted\)$/, '')); } catch { /* not ours or gone */ }
        }
    }
    return paths;
}

function within(parent, child) {
    const relative = path.relative(parent, child);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function isNassajPackage(file) {
    const metadata = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!metadata?.isFile() || metadata.size > MAX_PACKAGE_JSON_BYTES) return false;
    try { return JSON.parse(fs.readFileSync(file, 'utf8'))?.name === PACKAGE_NAME; } catch { return false; }
}

function hasNassajMarker(directory) {
    if (isNassajPackage(path.join(directory, 'package.json'))) return true;
    return fs.readdirSync(directory, { withFileTypes: true })
        .some((entry) => entry.isDirectory() && isNassajPackage(path.join(directory, entry.name, 'package.json')));
}

function holdsGitCheckout(directory) {
    if (fs.lstatSync(path.join(directory, '.git'), { throwIfNoEntry: false })) return true;
    return fs.readdirSync(directory, { withFileTypes: true }).some((entry) => entry.isDirectory()
        && fs.lstatSync(path.join(directory, entry.name, '.git'), { throwIfNoEntry: false }));
}

/** Why the tree may not go yet: an entry modified after `thresholdMs`, a nested `.git`, or a walk too large/unreadable. */
async function deepRefusal(root, thresholdMs, limit = WALK_ENTRY_LIMIT) {
    const stack = [root];
    let seen = 0;
    try {
        while (stack.length) {
            const current = stack.pop();
            for (const entry of await fs.promises.readdir(current, { withFileTypes: true })) {
                if (++seen > limit) return 'walk_limit';
                if (entry.name === '.git') return 'git_checkout';
                const full = path.join(current, entry.name);
                if ((await fs.promises.lstat(full)).mtimeMs > thresholdMs) return 'too_recent';
                if (entry.isDirectory()) stack.push(full);
            }
        }
    } catch {
        return 'unreadable';
    }
    return null;
}

function shallowRefusal(full, metadata, { guards, roots, nowMs, graceMs, uid }) {
    if (!metadata) return 'vanished';
    if (metadata.isSymbolicLink()) return 'symlink';
    if (!metadata.isDirectory()) return 'not_directory';
    if (uid !== null && metadata.uid !== uid) return 'foreign_owner';
    if (nowMs - metadata.mtimeMs < graceMs) return 'too_recent';
    if (fs.realpathSync(full) !== full) return 'not_canonical';
    if (guards.some((guard) => within(full, guard)) || roots.some((root) => within(root, full))) return 'in_use';
    if (holdsGitCheckout(full)) return 'git_checkout';
    if (!hasNassajMarker(full)) return 'no_marker';
    return null;
}

/** Why a legacy-named directory must stay, or its identity when it may go. */
async function inspectLegacyDir(full, context) {
    const metadata = fs.lstatSync(full, { throwIfNoEntry: false });
    const reason = shallowRefusal(full, metadata, context)
        || await deepRefusal(full, context.nowMs - context.graceMs);
    return reason ? { reason } : { identity: { dev: metadata.dev, ino: metadata.ino } };
}

/** Legacy kind of a name, and whether it is a retired sibling a crash left behind. */
function legacyMatch(name) {
    const retired = RETIRED_LEGACY.exec(name);
    const base = retired ? retired[1] : name;
    const kind = LEGACY_LEFTOVER_PATTERNS.find((entry) => entry.pattern.test(base))?.kind ?? null;
    return kind ? { kind, name: base, retired: Boolean(retired) } : null;
}

function canonicalParents(parentDirs) {
    const parents = new Set();
    for (const parent of parentDirs || []) {
        if (typeof parent !== 'string' || !path.isAbsolute(parent)) continue;
        const metadata = fs.lstatSync(parent, { throwIfNoEntry: false });
        if (metadata?.isDirectory() && !metadata.isSymbolicLink()) parents.add(fs.realpathSync(parent));
    }
    return [...parents];
}

/** A fresh inspection context: every call re-reads the running processes. */
function legacyContext({ liveRoot, protectedPaths, listBusyPaths, nowMs, settings, uid }) {
    const roots = [liveRoot, ...protectedPaths].filter(Boolean).map((entry) => path.resolve(entry));
    const guards = [...roots, process.cwd(), process.execPath, ...listBusyPaths()];
    return { roots, guards, nowMs, graceMs: settings.legacyGraceMs, uid };
}

async function planLegacyDirs(options) {
    const context = legacyContext(options);
    const remove = [];
    const kept = [];
    for (const parent of canonicalParents(options.parentDirs)) {
        for (const entryName of fs.readdirSync(parent).sort()) {
            const match = legacyMatch(entryName);
            if (!match) continue;
            const full = path.join(parent, entryName);
            const verdict = await inspectLegacyDir(full, context);
            if (verdict.reason) kept.push({ kind: match.kind, name: match.name, reason: verdict.reason });
            else remove.push({ ...match, path: full, ...verdict.identity });
        }
    }
    return { remove, kept };
}

function listSnapshotEntries(snapshotRoot, uid) {
    const rootMetadata = fs.lstatSync(snapshotRoot, { throwIfNoEntry: false });
    if (!rootMetadata) return [];
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) throw new Error('snapshot_root_unsafe');
    const entries = [];
    for (const name of fs.readdirSync(snapshotRoot)) {
        if (!TX.test(name)) continue;
        const metadata = fs.lstatSync(path.join(snapshotRoot, name), { throwIfNoEntry: false });
        if (!metadata?.isDirectory() || metadata.isSymbolicLink() || (uid !== null && metadata.uid !== uid)) continue;
        entries.push({ name, mtimeMs: metadata.mtimeMs, dev: metadata.dev, ino: metadata.ino });
    }
    return entries.sort((left, right) => right.mtimeMs - left.mtimeMs || left.name.localeCompare(right.name));
}

function planSnapshots({ snapshotRoot, keepTransactions, nowMs, settings, uid }) {
    if (!snapshotRoot) return { remove: [], kept: 0 };
    const entries = listSnapshotEntries(snapshotRoot, uid);
    const remove = entries.filter((entry, index) => index >= settings.snapshotKeep
        && nowMs - entry.mtimeMs >= settings.snapshotMaxAgeMs && !keepTransactions.has(entry.name))
        .map((entry) => ({ ...entry, path: path.join(snapshotRoot, entry.name) }));
    return { remove, kept: entries.length - remove.length };
}

/**
 * The dry run: what would be removed and what is kept (with why), deleting nothing.
 * Throws on unreadable inputs; callers inside the update flow use the never-throwing wrappers.
 */
export async function planUpdateLeftovers({
    parentDirs, liveRoot, protectedPaths = [], snapshotRoot = null, keepTransactions = new Set(),
    nowMs = Date.now(), settings = resolveLeftoverSettings(), listBusyPaths = readProcessPaths,
    uid = typeof process.getuid === 'function' ? process.getuid() : null,
}) {
    const legacy = await planLegacyDirs({ parentDirs, liveRoot, protectedPaths, listBusyPaths, nowMs, settings, uid });
    const snapshots = planSnapshots({ snapshotRoot, keepTransactions, nowMs, settings, uid });
    return { legacy: legacy.remove, legacyKept: legacy.kept, snapshots: snapshots.remove, snapshotsKept: snapshots.kept };
}

function sameIdentity(target, entry) {
    const metadata = fs.lstatSync(target, { throwIfNoEntry: false });
    return Boolean(metadata?.isDirectory() && !metadata.isSymbolicLink() && metadata.dev === entry.dev && metadata.ino === entry.ino);
}

/** Re-inspect each planned match with a fresh /proc scan, then rename it to a retired sibling. */
async function retireLegacy(entries, options) {
    const retired = [];
    const kept = [];
    for (const entry of entries) {
        const verdict = await inspectLegacyDir(entry.path, legacyContext(options));
        const changed = !verdict.reason && (verdict.identity.dev !== entry.dev || verdict.identity.ino !== entry.ino);
        if (verdict.reason || changed) {
            kept.push({ kind: entry.kind, name: entry.name, reason: verdict.reason || 'changed' });
            continue;
        }
        if (entry.retired) { retired.push(entry); continue; }
        const target = path.join(path.dirname(entry.path), `${RETIRED_PREFIX}${entry.name}-${crypto.randomBytes(6).toString('hex')}`);
        fs.renameSync(entry.path, target);
        retired.push({ ...entry, path: target, retired: true });
    }
    return { retired, kept };
}

function retireSnapshots(snapshotRoot, entries) {
    const retired = [];
    for (const entry of entries) {
        if (!sameIdentity(entry.path, entry)) continue;
        fs.renameSync(entry.path, path.join(snapshotRoot, `${RETIRED_PREFIX}${entry.name}-${crypto.randomBytes(6).toString('hex')}`));
        retired.push(entry.name);
    }
    return retired;
}

function reasonOf(error) {
    const code = typeof error?.code === 'string' && /^[A-Za-z0-9_]+$/.test(error.code) ? error.code : null;
    const message = typeof error?.message === 'string' && /^[a-z0-9_]+$/.test(error.message) ? error.message : null;
    return code || message || 'leftover_retention_failed';
}

/**
 * Under the writer lease, after the candidate sweep proved its protected set:
 * plan, and (unless dry run) retire the chosen snapshots. Never throws.
 * @returns {{status: string, reason?: string, plan?: object, retiredSnapshots?: string[]}}
 */
export async function prepareUpdateLeftovers(config, { liveRoot, protectedPaths, keepTransactions, nowMs }) {
    const settings = config.settings || resolveLeftoverSettings(config.env);
    if (!settings.enabled) return { status: 'skipped', reason: 'disabled' };
    try {
        const listBusyPaths = config.listBusyPaths || readProcessPaths;
        const plan = await planUpdateLeftovers({
            parentDirs: config.parentDirs, liveRoot, protectedPaths, snapshotRoot: config.snapshotRoot,
            keepTransactions, nowMs, settings, listBusyPaths,
        });
        if (config.dryRun) return { status: 'dry_run', plan };
        const legacy = await retireLegacy(plan.legacy, { liveRoot, protectedPaths, listBusyPaths, nowMs, settings,
            uid: typeof process.getuid === 'function' ? process.getuid() : null });
        const retiredSnapshots = config.snapshotRoot ? retireSnapshots(config.snapshotRoot, plan.snapshots) : [];
        return { status: 'prepared', plan, retiredLegacy: legacy.retired, lateKept: legacy.kept, retiredSnapshots };
    } catch (error) {
        return { status: 'error', reason: reasonOf(error) };
    }
}

async function treeBytes(root) {
    let total = 0;
    const stack = [root];
    while (stack.length) {
        const current = stack.pop();
        let entries;
        try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) { stack.push(full); continue; }
            try { total += (await fs.promises.lstat(full)).size; } catch { /* vanished */ }
        }
    }
    return total;
}

async function removeTree(target, logger, event) {
    const bytes = await treeBytes(target);
    await fs.promises.rm(target, { recursive: true, force: true });
    logger.info(LOG_TAG, JSON.stringify({ event: 'update_leftover_deleted', ...event, bytes }));
    return bytes;
}

async function deleteLegacy(entries, logger) {
    const removed = [];
    let bytes = 0;
    for (const entry of entries) {
        if (!sameIdentity(entry.path, entry)) continue;
        try {
            bytes += await removeTree(entry.path, logger, { kind: entry.kind, name: entry.name });
            removed.push(entry.name);
        } catch (error) {
            logger.warn(LOG_TAG, JSON.stringify({ event: 'update_leftover_delete_failed', kind: entry.kind, name: entry.name, reason: reasonOf(error) }));
        }
    }
    return { removed, bytes };
}

async function deleteRetiredSnapshots(snapshotRoot, logger) {
    let removed = 0;
    let bytes = 0;
    if (!snapshotRoot || !fs.existsSync(snapshotRoot)) return { removed, bytes };
    for (const name of fs.readdirSync(snapshotRoot)) {
        if (!name.startsWith(RETIRED_PREFIX)) continue;
        const target = path.join(snapshotRoot, name);
        if (fs.lstatSync(target).isSymbolicLink()) continue;
        try {
            bytes += await removeTree(target, logger, { kind: 'db_snapshot', name: name.slice(RETIRED_PREFIX.length) });
            removed += 1;
        } catch { /* the next sweep retries */ }
    }
    return { removed, bytes };
}

function summarize(work) {
    const kept = [...work.plan.legacyKept, ...(work.lateKept || [])].map(({ name, reason }) => ({ name, reason }));
    if (work.status === 'dry_run') {
        return { status: 'dry_run', legacyPlanned: work.plan.legacy.map((entry) => entry.name),
            snapshotsPlanned: work.plan.snapshots.map((entry) => entry.name), legacyKept: kept };
    }
    return { legacyKept: kept, snapshotsKept: work.plan.snapshotsKept };
}

/**
 * After the writer lease is released: delete what was prepared, log each
 * deletion and one summary, record one audit row. Never throws.
 */
export async function finishUpdateLeftovers(config, work, logger = console) {
    if (!work || work.status === 'skipped' || work.status === 'error') return work ? { status: work.status, reason: work.reason } : undefined;
    if (work.status === 'dry_run') return summarize(work);
    try {
        const legacy = await deleteLegacy(work.retiredLegacy, logger);
        const snapshots = await deleteRetiredSnapshots(config.snapshotRoot, logger);
        const summary = { status: 'done', legacyRemoved: legacy.removed, snapshotsRemoved: snapshots.removed,
            bytesFreed: legacy.bytes + snapshots.bytes, ...summarize(work) };
        logger.info(LOG_TAG, JSON.stringify({ event: 'update_leftover_retention', ...summary }));
        recordAudit(config, summary, logger);
        return summary;
    } catch (error) {
        return { status: 'error', reason: reasonOf(error) };
    }
}

function recordAudit(config, summary, logger) {
    if (typeof config.audit !== 'function' || (!summary.legacyRemoved.length && !summary.snapshotsRemoved)) return;
    try {
        config.audit('update_leftovers_pruned', { legacyRemoved: summary.legacyRemoved,
            snapshotsRemoved: summary.snapshotsRemoved, bytesFreed: summary.bytesFreed });
    } catch (error) {
        logger.warn(LOG_TAG, JSON.stringify({ event: 'update_leftover_audit_failed', reason: reasonOf(error) }));
    }
}
