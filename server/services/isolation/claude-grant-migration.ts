/**
 * claude-grant-migration — ADR-248 Decision 13: move a grantee's legacy Claude
 * state out of a grantor's tree, into the grantee's own.
 *
 * M0 (`inventoryClaudeGrantTrees`, `planClaudeGrantMigration`) is READ-ONLY: it
 * takes a read-only DB handle and only lists, stats and hashes files. It reports
 * counts and paths, never file content.
 *
 *   - attribution is Nassaj's launch record `credential_grant_used` (T-2159:
 *     grantee, grantor, session id). `session_participants` is not attribution;
 *   - transcripts are listed only in a grantor tree whose `projects/` is a real
 *     directory (M7 drift); a linked one already writes to the shared store;
 *   - `history.jsonl` lines are counted, never moved: their record shape (F12)
 *     is not pinned by a probe for any CLI version yet, so they are ambiguous;
 *   - `todos/`, `file-history/`, `session-env/`, `shell-snapshots/` entries are
 *     listed when their name carries an attributed session id.
 *
 * M1 (`applyClaudeGrantMigration`) is production data (separate owner permission
 * per node). It refuses unless `approvedNode` names THIS node, and on any
 * destination name collision. It then takes a launch lease on every touched tree
 * (claude-migration-lease.js: no Claude spawn starts there until it is released)
 * and only then refuses while any Claude process is live on them (qa r1 M5).
 * Attribution must be unambiguous (one grantee, who is the session's recorded
 * owner, qa r1 M4); a source is re-hashed right before it moves, and a destination
 * that is not the recorded copy is never deleted or overwritten (qa r1 H3). It writes a 0600 journal inside the grantor tree's quarantine dir
 * before touching anything (the jsonl_path map lives there, outside the DB), then
 * runs the batch phase by phase: copy, verify sha256, update `sessions.jsonl_path`
 * (one transaction), move the original to quarantine, mark done. An interrupted
 * run resumes (`resumeClaudeGrantMigration`) or rolls back
 * (`rollbackClaudeGrantMigration`) from the journal alone. Originals stay in
 * quarantine; deleting them needs a second owner confirmation and is not here.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type Database from 'better-sqlite3';

import { assertSchemaGroup } from '../../modules/database/index.js';

import { acquireMigrationLeases, releaseMigrationLeases } from './claude-migration-lease.js';
import { hasLiveClaudeSession } from './live-claude-sessions.js';

export const QUARANTINE_DIR = '.nassaj-migration-quarantine';
export const MIGRATION_STEPS = ['copied', 'verified', 'db_updated', 'quarantined', 'done'] as const;
type Step = (typeof MIGRATION_STEPS)[number];
type ItemState = 'planned' | Step;

const SESSION_DIRS = ['todos', 'file-history', 'session-env', 'shell-snapshots'] as const;
const SID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

type Attribution = Map<string, number>; // sessionId → grantee
export type InventoryItem = { kind: string; sessionId: string; granteeUserId: number; source: string; rel: string };
export type TreeInventory = {
  ownerUserId: number;
  configDir: string;
  projectsIsRealDir: boolean;
  transcripts: InventoryItem[];
  unattributedTranscripts: number;
  /** Recorded sessions not moved: several grantees, or an owner other than the grantee (qa r1 M4). */
  ambiguousSessions: number;
  history: { lines: number; attributable: number; moved: 0; reason: 'record_shape_not_pinned' };
  sessionFiles: InventoryItem[];
};
export type PlanItem = InventoryItem & { id: string; ownerUserId: number; destination: string };
export type MigrationPlan = { items: PlanItem[]; collisions: string[] };
type JournalItem = PlanItem & {
  quarantine: string; sha256: string; oldJsonlPath: string | null; state: ItemState;
  /** Destination ancestors that did not exist when the journal was written (rollback removes them). */
  createdDirs: string[];
};
type Journal = { runId: string; node: string; ownerUserId: number; createdAt: string; status: string; items: JournalItem[] };
export type ApplyDeps = {
  db: Database.Database;
  usersRoot: string;
  node: string;
  approvedNode?: string;
  isLive?: (configDir: string) => boolean;
  failAfter?: Step;
  onJournal?: (journalPath: string) => void;
  runId?: string;
};

const claudeDirOf = (usersRoot: string, id: number) => path.join(usersRoot, String(id), '.claude');

function refusal(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Grantor ids: every Claude grant row and every recorded grant use. Refuses (ADR-242 C-1)
 * when the credential_grants catch-up failed: a missing grant table would hide grantors.
 */
function grantorIds(db: Database.Database): number[] {
  assertSchemaGroup('credential_grants');
  const rows = db.prepare(`SELECT owner_user_id AS id FROM provider_credential_grants WHERE provider = 'claude'
    UNION SELECT CAST(json_extract(metadata, '$.ownerUserId') AS INTEGER) FROM audit_log
    WHERE action = 'credential_grant_used' AND json_extract(metadata, '$.provider') = 'claude'`).all() as Array<{ id: number }>;
  return rows.map((row) => Number(row.id)).filter((id) => Number.isInteger(id) && id > 0).sort((a, b) => a - b);
}

/** The recorded owners of a session (session_participants role 'owner'); empty when unknown. */
function sessionOwners(db: Database.Database, sessionId: string): number[] {
  try {
    const rows = db.prepare("SELECT user_id AS id FROM session_participants WHERE session_id = ? AND role = 'owner'")
      .all(sessionId) as Array<{ id: number }>;
    return rows.map((row) => Number(row.id));
  } catch {
    return [];
  }
}

/**
 * Recorded grantee sessions on one grantor (credential_grant_used). qa r1 M4: a
 * session is attributed only when exactly one grantee used it on this grantor AND
 * its recorded owner is that grantee; anything else is ambiguous and never moved.
 */
function attributionFor(db: Database.Database, ownerUserId: number): { map: Attribution; ambiguous: number } {
  const rows = db.prepare(`SELECT user_id AS grantee, json_extract(metadata, '$.sessionId') AS sid FROM audit_log
    WHERE action = 'credential_grant_used' AND json_extract(metadata, '$.provider') = 'claude'
      AND json_extract(metadata, '$.ownerUserId') = ? AND user_id IS NOT NULL`).all(ownerUserId) as Array<{ grantee: number; sid: string | null }>;
  const grantees = new Map<string, Set<number>>();
  for (const row of rows) {
    if (typeof row.sid !== 'string') continue;
    if (!grantees.has(row.sid)) grantees.set(row.sid, new Set());
    grantees.get(row.sid)?.add(Number(row.grantee));
  }
  const map: Attribution = new Map();
  for (const [sid, set] of grantees) {
    const [only] = [...set];
    const owners = sessionOwners(db, sid);
    if (set.size === 1 && owners.length === 1 && owners[0] === only) map.set(sid, only);
  }
  return { map, ambiguous: grantees.size - map.size };
}

const isRealDir = (dir: string) => {
  try {
    return fs.lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
};

const listDir = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
};

/** Transcripts (`projects/<proj>/<sid>.jsonl` and their `<sid>/` sidecar dir) of a real projects dir. */
function scanTranscripts(configDir: string, attribution: Attribution): { items: InventoryItem[]; unattributed: number } {
  const projects = path.join(configDir, 'projects');
  const items: InventoryItem[] = [];
  let unattributed = 0;
  for (const project of listDir(projects)) {
    for (const name of listDir(path.join(projects, project))) {
      const sessionId = name.replace(/\.jsonl$/, '');
      const grantee = attribution.get(sessionId);
      if (name.endsWith('.jsonl') && grantee === undefined) unattributed += 1;
      if (grantee === undefined) continue;
      const rel = path.join('projects', project, name);
      items.push({ kind: name.endsWith('.jsonl') ? 'transcript' : 'transcript-dir', sessionId, granteeUserId: grantee, source: path.join(configDir, rel), rel });
    }
  }
  return { items, unattributed };
}

/** Session-keyed entries of todos/, file-history/, session-env/, shell-snapshots/. */
function scanSessionFiles(configDir: string, attribution: Attribution): InventoryItem[] {
  const items: InventoryItem[] = [];
  for (const kind of SESSION_DIRS) {
    for (const name of listDir(path.join(configDir, kind))) {
      const sessionId = (name.match(SID) ?? []).find((sid) => attribution.has(sid));
      if (!sessionId) continue;
      const rel = path.join(kind, name);
      items.push({ kind, sessionId, granteeUserId: attribution.get(sessionId) as number, source: path.join(configDir, rel), rel });
    }
  }
  return items;
}

/** history.jsonl, counted only: lines and how many name an attributed session. */
function countHistory(configDir: string, attribution: Attribution): TreeInventory['history'] {
  let lines = 0;
  let attributable = 0;
  let text = '';
  try {
    text = fs.readFileSync(path.join(configDir, 'history.jsonl'), 'utf8');
  } catch { /* no history */ }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    lines += 1;
    try {
      const sid = (JSON.parse(line) as { sessionId?: unknown }).sessionId;
      if (typeof sid === 'string' && attribution.has(sid)) attributable += 1;
    } catch { /* malformed line: ambiguous */ }
  }
  return { lines, attributable, moved: 0, reason: 'record_shape_not_pinned' };
}

/**
 * M0: read-only inventory of every grantor tree.
 * @param deps.db a read-only handle is enough (and recommended)
 */
export function inventoryClaudeGrantTrees(deps: { db: Database.Database; usersRoot: string }): { trees: TreeInventory[] } {
  const trees = grantorIds(deps.db).map((ownerUserId): TreeInventory => {
    const configDir = claudeDirOf(deps.usersRoot, ownerUserId);
    const { map: attribution, ambiguous } = attributionFor(deps.db, ownerUserId);
    const projectsIsRealDir = isRealDir(path.join(configDir, 'projects'));
    const scanned = projectsIsRealDir ? scanTranscripts(configDir, attribution) : { items: [], unattributed: 0 };
    return {
      ownerUserId, configDir, projectsIsRealDir,
      transcripts: scanned.items, unattributedTranscripts: scanned.unattributed, ambiguousSessions: ambiguous,
      history: countHistory(configDir, attribution),
      sessionFiles: scanSessionFiles(configDir, attribution),
    };
  });
  return { trees };
}

const exists = (file: string) => {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
};

/** M0 dry run: every move with its destination, and the collisions that would refuse it. */
export function planClaudeGrantMigration(inventory: { trees: TreeInventory[] }, deps: { usersRoot: string }): MigrationPlan {
  const items: PlanItem[] = [];
  for (const tree of inventory.trees) {
    for (const item of [...tree.transcripts, ...tree.sessionFiles]) {
      const destination = path.join(claudeDirOf(deps.usersRoot, item.granteeUserId), item.rel);
      const id = crypto.createHash('sha256').update(item.source).digest('hex').slice(0, 16);
      items.push({ ...item, id, ownerUserId: tree.ownerUserId, destination });
    }
  }
  return { items, collisions: items.filter((item) => exists(item.destination)).map((item) => item.destination) };
}

/** sha256 of a file, or of a directory tree (sorted relative paths, bytes, link targets). */
export function hashPath(target: string): string {
  const hash = crypto.createHash('sha256');
  const visit = (file: string, rel: string) => {
    const stat = fs.lstatSync(file);
    hash.update(`${rel}\0`);
    if (stat.isSymbolicLink()) hash.update(`->${fs.readlinkSync(file)}`);
    else if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name), path.join(rel, name));
    else hash.update(fs.readFileSync(file));
  };
  visit(target, '');
  return hash.digest('hex');
}

function assertNodeApproved(deps: ApplyDeps): void {
  if (!deps.approvedNode || deps.approvedNode !== deps.node) {
    throw refusal('node_not_authorized', 'The migration needs the owner approval flag for this node.');
  }
}

/** Every Claude config dir a batch touches: its grantor's and its grantees'. */
function treesOf(items: PlanItem[], usersRoot: string): string[] {
  return [...new Set(items.flatMap((item) => [
    claudeDirOf(usersRoot, item.ownerUserId), claudeDirOf(usersRoot, item.granteeUserId),
  ]))];
}

/**
 * qa r1 M5: takes the launch lease of every touched tree, THEN checks for live Claude
 * processes, so none can start between the check and the last move. A refusal gives
 * the leases this call took back; otherwise they are held until `releaseLeases`.
 */
function leaseTrees(items: PlanItem[], runId: string, deps: ApplyDeps): string[] {
  const trees = treesOf(items, deps.usersRoot);
  acquireMigrationLeases(trees, runId);
  const isLive = deps.isLive ?? hasLiveClaudeSession;
  if (trees.some((tree) => isLive(tree))) {
    releaseMigrationLeases(trees, runId);
    throw refusal('live_claude_session', 'A Claude process is live on a tree the migration touches.');
  }
  return trees;
}

/** Atomic 0600 journal write (tmp + rename + fsync). */
function writeJournal(file: string, journal: Journal): void {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(journal, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

const readJournal = (file: string): Journal => JSON.parse(fs.readFileSync(file, 'utf8')) as Journal;

/** Ancestors of `target` below `stop` that do not exist yet, deepest first. */
function missingAncestors(target: string, stop: string): string[] {
  const out: string[] = [];
  for (let dir = path.dirname(target); dir.startsWith(`${stop}${path.sep}`) && !exists(dir); dir = path.dirname(dir)) out.push(dir);
  return out;
}

/** The journal of one grantor's batch, written before anything moves. */
const newRunId = () => `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}`;

function startJournal(owner: number, items: PlanItem[], runId: string, deps: ApplyDeps): string {
  const runDir = path.join(claudeDirOf(deps.usersRoot, owner), QUARANTINE_DIR, runId);
  fs.mkdirSync(path.join(runDir, 'items'), { recursive: true, mode: 0o700 });
  const oldPath = deps.db.prepare("SELECT jsonl_path FROM sessions WHERE session_id = ? AND provider = 'claude'");
  const journal: Journal = {
    runId, node: deps.node, ownerUserId: owner, createdAt: new Date().toISOString(), status: 'running',
    items: items.map((item) => ({
      ...item, state: 'planned', sha256: hashPath(item.source), quarantine: path.join(runDir, 'items', item.id),
      createdDirs: missingAncestors(item.destination, claudeDirOf(deps.usersRoot, item.granteeUserId)),
      oldJsonlPath: item.kind === 'transcript'
        ? ((oldPath.get(item.sessionId) as { jsonl_path?: string | null } | undefined)?.jsonl_path ?? null) : null,
    })),
  };
  const file = path.join(runDir, 'journal.json');
  writeJournal(file, journal);
  deps.onJournal?.(file);
  return file;
}

const atLeast = (state: ItemState, step: ItemState) => ['planned', ...MIGRATION_STEPS].indexOf(state) >= ['planned', ...MIGRATION_STEPS].indexOf(step);

/** One phase over the batch: run `act` on items below `step`, then journal it. */
function phase(file: string, journal: Journal, step: Step, act: (item: JournalItem) => void, deps: ApplyDeps): void {
  for (const item of journal.items) {
    if (atLeast(item.state, step)) continue;
    act(item);
    item.state = step;
  }
  writeJournal(file, journal);
  if (deps.failAfter === step) throw new Error(`simulated interruption after ${step}`);
}

/** qa r1 H3: a destination is never deleted; one that is not our recorded copy goes aside. */
function setDestinationAside(item: JournalItem): void {
  fs.renameSync(item.destination, `${item.quarantine}.destination-${Date.now()}`);
}

function copyItem(item: JournalItem): void {
  if (exists(item.destination)) {
    if (hashPath(item.destination) === item.sha256) return; // the copy finished before an interruption
    setDestinationAside(item);
  }
  fs.mkdirSync(path.dirname(item.destination), { recursive: true });
  fs.cpSync(item.source, item.destination, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true, preserveTimestamps: true });
}

function verifyItem(item: JournalItem): void {
  if (hashPath(item.destination) !== item.sha256) throw refusal('verify_failed', `Copy of item ${item.id} does not match its source.`);
}

/** Phase 3: every transcript's jsonl_path in one transaction (only rows still on the old path). */
function updateJsonlPaths(db: Database.Database, journal: Journal): void {
  const update = db.prepare("UPDATE sessions SET jsonl_path = ? WHERE session_id = ? AND provider = 'claude' AND jsonl_path IS ?");
  db.transaction(() => {
    for (const item of journal.items) {
      if (item.kind === 'transcript' && !atLeast(item.state, 'db_updated')) update.run(item.destination, item.sessionId, item.oldJsonlPath);
    }
  })();
}

/** qa r1 M5: the source is re-hashed right before it moves; a change refuses the run. */
function quarantineSource(item: JournalItem): void {
  if (!exists(item.source)) return;
  if (hashPath(item.source) !== item.sha256) {
    throw refusal('source_changed', `Item ${item.id} changed after it was copied; nothing more is moved.`);
  }
  fs.renameSync(item.source, item.quarantine);
}

/** Runs (or continues) the five phases of one journal. */
function runJournal(file: string, deps: ApplyDeps): Journal {
  const journal = readJournal(file);
  phase(file, journal, 'copied', copyItem, deps);
  phase(file, journal, 'verified', verifyItem, deps);
  updateJsonlPaths(deps.db, journal);
  phase(file, journal, 'db_updated', () => {}, deps);
  phase(file, journal, 'quarantined', quarantineSource, deps);
  phase(file, journal, 'done', () => {}, deps);
  journal.status = 'done';
  writeJournal(file, journal);
  return journal;
}

/** M1: one grantor's batch, under its leases; an interruption keeps them (fail closed). */
function applyOwnerBatch(owner: number, items: PlanItem[], deps: ApplyDeps): { ownerUserId: number; journalPath: string; items: number } {
  const runId = deps.runId ?? newRunId();
  const trees = leaseTrees(items, runId, deps);
  const file = startJournal(owner, items, runId, deps);
  const journal = runJournal(file, deps);
  releaseMigrationLeases(trees, runId);
  return { ownerUserId: owner, journalPath: file, items: journal.items.length };
}

/** M1: refuses, or moves every planned item, one journal (and lease scope) per grantor tree. */
export function applyClaudeGrantMigration(plan: MigrationPlan, deps: ApplyDeps): Array<{ ownerUserId: number; journalPath: string; items: number }> {
  assertNodeApproved(deps);
  const collisions = plan.items.filter((item) => exists(item.destination));
  if (collisions.length > 0) throw refusal('destination_collision', `${collisions.length} destination name(s) already exist.`);
  const owners = [...new Set(plan.items.map((item) => item.ownerUserId))];
  return owners.map((owner) => applyOwnerBatch(owner, plan.items.filter((item) => item.ownerUserId === owner), deps));
}

/** Continues an interrupted run from its journal alone. */
export function resumeClaudeGrantMigration(journalPath: string, deps: ApplyDeps): Journal {
  assertNodeApproved(deps);
  const { items, runId } = readJournal(journalPath);
  const trees = leaseTrees(items, runId, deps);
  const journal = runJournal(journalPath, { ...deps, failAfter: undefined });
  releaseMigrationLeases(trees, runId);
  return journal;
}

/** Our recorded copy, or something else (a partial copy, or turns the grantee wrote since). */
const destinationIsOurCopy = (item: JournalItem) => !exists(item.destination) || hashPath(item.destination) === item.sha256;

/** Undoes one item, newest step first; a destination that is not our copy is set aside, never deleted. */
function rollbackItem(item: JournalItem, db: Database.Database): void {
  if (exists(item.quarantine) && !exists(item.source)) fs.renameSync(item.quarantine, item.source);
  if (item.kind === 'transcript') {
    db.prepare("UPDATE sessions SET jsonl_path = ? WHERE session_id = ? AND provider = 'claude' AND jsonl_path IS ?")
      .run(item.oldJsonlPath, item.sessionId, item.destination);
  }
  if (exists(item.destination) && exists(item.source)) {
    if (destinationIsOurCopy(item)) fs.rmSync(item.destination, { recursive: true, force: true });
    else setDestinationAside(item);
  }
  for (const dir of item.createdDirs ?? []) {
    if (exists(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  }
  item.state = 'planned';
}

/**
 * Checks, before anything moves, that a rollback loses nothing: a source changed
 * while still in place, or a destination the grantee may have written to (the
 * session already points there), refuses the whole rollback (qa r1 H3).
 */
function assertRollbackSafe(journal: Journal): void {
  for (const item of journal.items) {
    if (exists(item.source) && !exists(item.quarantine) && hashPath(item.source) !== item.sha256) {
      throw refusal('rollback_source_changed', `Item ${item.id} changed since the journal was written.`);
    }
    if (atLeast(item.state, 'db_updated') && !destinationIsOurCopy(item)) {
      throw refusal('rollback_destination_changed', `Item ${item.id} was written to after the move; it is kept.`);
    }
  }
}

/** Rolls an interrupted (or finished) run back to byte-identical files and jsonl_path. */
export function rollbackClaudeGrantMigration(journalPath: string, deps: ApplyDeps): Journal {
  assertNodeApproved(deps);
  const journal = readJournal(journalPath);
  assertRollbackSafe(journal);
  const trees = leaseTrees(journal.items, journal.runId, deps);
  deps.db.transaction(() => { for (const item of [...journal.items].reverse()) rollbackItem(item, deps.db); })();
  journal.status = 'rolled_back';
  writeJournal(journalPath, journal);
  releaseMigrationLeases(trees, journal.runId);
  return journal;
}
