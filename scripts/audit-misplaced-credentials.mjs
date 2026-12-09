#!/usr/bin/env node
/**
 * audit-misplaced-credentials — B-1255: find, and on request quarantine, a
 * credential a grantee wrote into a GRANTOR's tree before the B-1251 fix.
 *
 * Before 2.2.0.0 the claude, codex and opencode credential writers resolved the
 * caller's tree with credential grants honoured, so member B holding a grant
 * from A wrote B's own credential into A's files, overwriting A's:
 *   claude   ~/.nassaj-users/<A>/.claude/settings.json        env.ANTHROPIC_API_KEY | env.CLAUDE_CODE_OAUTH_TOKEN
 *   codex    ~/.nassaj-users/<A>/.codex/auth.json             OPENAI_API_KEY (written by `codex login --with-api-key`)
 *   opencode ~/.nassaj-users/<A>/.local/share/opencode/auth.json  <target>.key ({ type: 'api' } entries)
 *
 * None of these files names the account a secret belongs to, so ownership is
 * decided by evidence, never by guess. Per credential slot in user U's tree:
 *   clean               U never granted that provider before the fix (or, with
 *                       no --fixed-at, ever): no grantee could have written there.
 *   owner_resaved       U granted the provider before the fix, but U's own
 *                       post-fix save (audit `vendor_key_saved`, slot `linked`)
 *                       rewrote this exact slot. After the fix only U writes U's
 *                       tree, so the value is U's. Needs --fixed-at.
 *   misplaced           the same secret sits in the OWN tree of exactly one other
 *                       user G; G held a pre-fix grant from U for that provider;
 *                       and G's own copy is `clean` or `owner_resaved` (no one
 *                       could have written G's copy for G). The only verdict
 *                       --apply can act on, and only with a per-slot --confirm.
 *   shared_unproven     the secret also sits in other trees, but not as the
 *                       single clean copy of one pre-fix grantee: more than one
 *                       holder, a holder who is not U's grantee, or a holder
 *                       whose own copy is exposed too (mutual pre-fix grants U↔G
 *                       land here on both sides). Manual review.
 *   exposed_unverified  U granted the provider before the fix and the secret is
 *                       found nowhere else: whose it is cannot be told from local
 *                       data. Manual review (ask U and the listed grantees).
 *   unreadable          the file exists but cannot be read (`error: unreadable`)
 *                       or does not parse (`error: unparseable`).
 *
 * What local data cannot decide: U pasting U's own key into G's tree by hand
 * (a manual share) looks exactly like G's key written into U's tree, so it also
 * reads `misplaced`. That is why --apply never acts on a verdict alone: each
 * slot must be named with `--confirm <userId>:<provider>:<slot>` after a human
 * has checked with U and G whose key it is.
 *
 * Secrets are compared by an in-memory SHA-256 digest and are never printed,
 * logged or written anywhere but the backup copy of the original file.
 *
 *   node scripts/audit-misplaced-credentials.mjs [--users-root DIR] [--db FILE]
 *        [--fixed-at ISO] [--backup-dir DIR] [--json]
 *        [--apply --confirm <userId>:<provider>:<slot> [--confirm …]]
 *
 * Read-only unless --apply: the database is always opened read-only. With
 * --apply, each confirmed `misplaced` slot is re-verified on disk, the file is
 * copied to <backup-dir>/<run>/files/ (0600, rollback = copy it back), the slot
 * alone is removed (a codex/opencode file left with no credential is removed;
 * a codex ChatGPT login is handed its mode back, as withoutCodexApiKey does),
 * and one JSON line per action is appended to <backup-dir>/<run>/audit.jsonl.
 * The backup copies hold the removed secrets: once the owners have confirmed
 * their logins work, DELETE the run directory (rm -rf <backup-dir>/<run>).
 *
 * --fixed-at is when the fixed release went live on the node, not the commit
 * date; when in doubt pass a later time (more grants count as exposure, and an
 * own save counts only if it is later still). Canonical value for the Alkindy
 * host: 2026-10-09T19:20:24+03:00 — `vendor_key_saved` first appears in
 * 919bff58d, so every such audit row was emitted by post-fix code.
 * Exit: 0 nothing to review, 2 findings need review or were acted on, 1 error.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLAUDE_ENV_KEYS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
const REVIEW_VERDICTS = new Set(['misplaced', 'shared_unproven', 'exposed_unverified', 'unreadable']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isSecret = (value) => typeof value === 'string' && value.trim() !== '';

/**
 * Per provider: the file the pre-fix writer touched, how to list its credential
 * slots, and how to drop one slot. `removeSlot` returns the next JSON object, or
 * null when the file would hold no credential at all and should be removed.
 */
export const CREDENTIAL_FILES = Object.freeze([
  {
    provider: 'claude',
    rel: path.join('.claude', 'settings.json'),
    slots: (json) => CLAUDE_ENV_KEYS
      .filter((key) => isObject(json.env) && isSecret(json.env[key]))
      .map((key) => ({ slot: `env.${key}`, value: json.env[key] })),
    removeSlot: (json, slot) => {
      const env = { ...json.env };
      delete env[slot.slice('env.'.length)];
      const next = { ...json, env };
      if (Object.keys(env).length === 0) delete next.env;
      return next; // settings.json also carries operator policy: never removed.
    },
  },
  {
    provider: 'codex',
    rel: path.join('.codex', 'auth.json'),
    slots: (json) => (isSecret(json.OPENAI_API_KEY) ? [{ slot: 'OPENAI_API_KEY', value: json.OPENAI_API_KEY }] : []),
    removeSlot: withoutCodexApiKey,
  },
  {
    provider: 'opencode',
    rel: path.join('.local', 'share', 'opencode', 'auth.json'),
    slots: (json) => Object.entries(json)
      .filter(([, entry]) => isObject(entry) && entry.type === 'api' && isSecret(entry.key))
      .map(([target, entry]) => ({ slot: `${target}.key`, value: entry.key })),
    removeSlot: (json, slot) => {
      const next = { ...json };
      delete next[slot.slice(0, -'.key'.length)];
      return Object.keys(next).length > 0 ? next : null;
    },
  },
]);

/** The `tokens` fields that make a ChatGPT login the Codex CLI can resume (B-1575). */
const CODEX_LOGIN_TOKEN_FIELDS = ['refresh_token', 'id_token', 'access_token'];

/**
 * Mirror of withoutCodexApiKey (server/modules/providers/list/codex/codex-auth-shape.ts;
 * parity pinned by codex-auth-shape.misplaced-audit-parity.test.ts): with login
 * tokens and a recorded mode the mode goes back to `chatgpt`, else the key field
 * (and an `apikey` mode) goes. Null when no credential is left: remove the file.
 */
export function withoutCodexApiKey(json) {
  const tokens = isObject(json.tokens) ? json.tokens : {};
  const hasLogin = CODEX_LOGIN_TOKEN_FIELDS.some((field) => isSecret(tokens[field]));
  if (!hasLogin) return null;
  const next = { ...json };
  if (Object.prototype.hasOwnProperty.call(json, 'auth_mode')) {
    next.auth_mode = 'chatgpt';
    next.OPENAI_API_KEY = null;
    return next;
  }
  delete next.OPENAI_API_KEY;
  return next;
}

const specFor = (provider) => CREDENTIAL_FILES.find((spec) => spec.provider === provider);
const digestOf = (value) => crypto.createHash('sha256').update(value.trim()).digest('hex');

/** SQLite `YYYY-MM-DD HH:MM:SS` (UTC) or ISO text → ISO string; null when unparseable. */
function toIso(text) {
  if (typeof text !== 'string' || text === '') return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(' ', 'T')}Z` : text;
  const time = Date.parse(normalized);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

const tableExists = (db, name) => Boolean(
  db.prepare("SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name),
);

/** Grant windows from the audit history (created → revoked), oldest first. */
function grantWindowsFromAudit(db) {
  if (!tableExists(db, 'audit_log')) return [];
  const rows = db.prepare(
    `SELECT user_id, action, metadata, created_at FROM audit_log
      WHERE action IN ('credential_grant_created', 'credential_grant_revoked') ORDER BY created_at, id`,
  ).all();
  const windows = [];
  const open = new Map();
  for (const row of rows) {
    let meta;
    try { meta = JSON.parse(row.metadata ?? '{}'); } catch { continue; }
    if (row.user_id == null || meta.granteeUserId == null || typeof meta.provider !== 'string') continue;
    const key = `${row.user_id}|${meta.granteeUserId}|${meta.provider}`;
    if (row.action === 'credential_grant_created' && !open.has(key)) {
      const window = { ownerUserId: String(row.user_id), granteeUserId: String(meta.granteeUserId),
        provider: meta.provider, createdAt: toIso(row.created_at), endedAt: null };
      open.set(key, window);
      windows.push(window);
    } else if (row.action === 'credential_grant_revoked' && open.has(key)) {
      open.get(key).endedAt = toIso(row.created_at);
      open.delete(key);
    }
  }
  return windows;
}

/**
 * Every grant window the node can still evidence: the audit history plus any
 * live provider_credential_grants row the history does not already hold open.
 * @param {import('better-sqlite3').Database} db opened read-only
 */
export function readGrantHistory(db) {
  const windows = grantWindowsFromAudit(db);
  if (!tableExists(db, 'provider_credential_grants')) return windows;
  const rows = db.prepare(
    'SELECT owner_user_id, grantee_user_id, provider, created_at FROM provider_credential_grants',
  ).all();
  for (const row of rows) {
    const owner = String(row.owner_user_id);
    const grantee = String(row.grantee_user_id);
    const covered = windows.some((w) => w.ownerUserId === owner && w.granteeUserId === grantee
      && w.provider === row.provider && w.endedAt === null);
    if (!covered) {
      windows.push({ ownerUserId: owner, granteeUserId: grantee, provider: row.provider,
        createdAt: toIso(row.created_at), endedAt: null });
    }
  }
  return windows;
}

/** The slot a `vendor_key_saved` slot entry rewrote, or null for an unknown provider. */
function resavedSlot(provider, target) {
  if (provider === 'claude') return 'env.ANTHROPIC_API_KEY';
  if (provider === 'codex') return 'OPENAI_API_KEY';
  if (provider === 'opencode' && typeof target === 'string' && target !== '') return `${target}.key`;
  return null;
}

/**
 * Every slot a member rewrote by their own ADR-200 save (`vendor_key_saved`,
 * outcome `linked`): [{ userId, provider, slot, at }].
 * @param {import('better-sqlite3').Database} db opened read-only
 */
export function readOwnerResaves(db) {
  if (!tableExists(db, 'audit_log')) return [];
  const rows = db.prepare(
    "SELECT user_id, metadata, created_at FROM audit_log WHERE action = 'vendor_key_saved' ORDER BY created_at, id",
  ).all();
  const resaves = [];
  for (const row of rows) {
    let meta;
    try { meta = JSON.parse(row.metadata ?? '{}'); } catch { continue; }
    if (row.user_id == null || !Array.isArray(meta.slots)) continue;
    for (const entry of meta.slots) {
      const slot = isObject(entry) && entry.outcome === 'linked' ? resavedSlot(entry.provider, entry.target) : null;
      if (slot) resaves.push({ userId: String(row.user_id), provider: entry.provider, slot, at: toIso(row.created_at) });
    }
  }
  return resaves;
}

/** True when `file` resolves inside `treeRoot` (a symlink into another tree is not the user's own). */
function isOwnFile(file, treeRoot) {
  try {
    const real = fs.realpathSync(file);
    const realRoot = fs.realpathSync(treeRoot);
    return real.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

/** One tree's credential file → scan entry, or null when absent / not the user's own. */
function scanFile(usersRoot, userId, spec) {
  const treeRoot = path.join(usersRoot, userId);
  const file = path.join(treeRoot, spec.rel);
  if (!fs.existsSync(file) || !isOwnFile(file, treeRoot)) return null;
  const entry = { userId, provider: spec.provider, file, mtime: fs.statSync(file).mtime.toISOString(), slots: [] };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { ...entry, error: 'unreadable' };
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { ...entry, error: 'unparseable' };
  }
  if (!isObject(json)) return { ...entry, error: 'unparseable' };
  entry.slots = spec.slots(json).map(({ slot, value }) => ({ slot, digest: digestOf(value) }));
  return entry;
}

/**
 * Every member tree's credential files under `usersRoot` (numeric dirs only, so
 * the credential-less `.system` tree is skipped). Values are reduced to digests.
 */
export function scanTrees(usersRoot) {
  const userIds = fs.readdirSync(usersRoot, { withFileTypes: true })
    .filter((dirent) => dirent.isDirectory() && /^\d+$/.test(dirent.name))
    .map((dirent) => dirent.name)
    .sort((a, b) => Number(a) - Number(b));
  return userIds.flatMap((userId) => CREDENTIAL_FILES
    .map((spec) => scanFile(usersRoot, userId, spec))
    .filter(Boolean));
}

/** Grantees of `ownerUserId` for `provider` whose grant began before `fixedAt` (all, when null). */
function preFixGrantees(grants, ownerUserId, provider, fixedAt) {
  const ids = grants
    .filter((g) => g.ownerUserId === ownerUserId && g.provider === provider)
    .filter((g) => fixedAt === null || g.createdAt === null || Date.parse(g.createdAt) < fixedAt.getTime())
    .map((g) => g.granteeUserId);
  return [...new Set(ids)].sort((a, b) => Number(a) - Number(b));
}

/** Copies whose value no one but their owner could have written (clean or owner_resaved). */
const OWN_BY_CONSTRUCTION = new Set(['clean', 'owner_resaved']);

/**
 * Pass 1: each copy judged on its own tree's history alone — clean (no pre-fix
 * grantee), owner_resaved (own post-fix save of this slot), else exposed.
 */
function judgeCopies(entries, grants, fixedAt, resaves) {
  const resavedAfterFix = (userId, provider, slot) => fixedAt !== null && resaves.some((r) => r.userId === userId
    && r.provider === provider && r.slot === slot && r.at !== null && Date.parse(r.at) >= fixedAt.getTime());
  return entries.flatMap((entry) => {
    const grantees = preFixGrantees(grants, entry.userId, entry.provider, fixedAt);
    return entry.slots.map(({ slot, digest }) => {
      let base = 'exposed';
      if (grantees.length === 0) base = 'clean';
      else if (resavedAfterFix(entry.userId, entry.provider, slot)) base = 'owner_resaved';
      return { entry, slot, digest, grantees, base };
    });
  });
}

/**
 * Pass 2 for an exposed copy: misplaced only when the one other holder is a
 * pre-fix grantee whose every copy of the secret is own-by-construction, so
 * the evidence has a direction (mutual grants never prove each other).
 */
function exposedVerdict(copy, copies) {
  const holderCopies = copies.filter((c) => c.digest === copy.digest && c.entry.userId !== copy.entry.userId);
  const others = [...new Set(holderCopies.map((c) => c.entry.userId))].sort((a, b) => Number(a) - Number(b));
  if (others.length === 0) return { verdict: 'exposed_unverified', others };
  const [only] = others;
  const proof = others.length === 1 && copy.grantees.includes(only)
    && holderCopies.every((c) => OWN_BY_CONSTRUCTION.has(c.base));
  return proof ? { verdict: 'misplaced', others, evidenceUserId: only } : { verdict: 'shared_unproven', others };
}

/**
 * Classifies every credential slot found by scanTrees against the grant history.
 * @param {ReturnType<typeof scanTrees>} entries
 * @param {ReturnType<typeof readGrantHistory>} grants
 * @param {Date|null} fixedAt when the B-1251 fix went live on this node; null = count every grant
 * @param {ReturnType<typeof readOwnerResaves>} [resaves] own post-fix saves (used only with fixedAt)
 */
export function classifyFindings(entries, grants, fixedAt, resaves = []) {
  const copies = judgeCopies(entries, grants, fixedAt, resaves);
  const findings = entries.filter((entry) => entry.error).map((entry) => ({
    userId: entry.userId, provider: entry.provider, file: entry.file, mtime: entry.mtime, slot: null,
    verdict: 'unreadable', error: entry.error,
    preFixGrantees: preFixGrantees(grants, entry.userId, entry.provider, fixedAt),
  }));
  for (const copy of copies) {
    const { entry } = copy;
    const judged = copy.base === 'exposed' ? exposedVerdict(copy, copies) : { verdict: copy.base, others: [] };
    const finding = { userId: entry.userId, provider: entry.provider, file: entry.file, mtime: entry.mtime,
      slot: copy.slot, verdict: judged.verdict, preFixGrantees: copy.grantees, holders: judged.others,
      digest: copy.digest };
    if (judged.evidenceUserId) finding.evidenceUserId = judged.evidenceUserId;
    findings.push(finding);
  }
  return findings.sort((a, b) => Number(a.userId) - Number(b.userId));
}

/** A finding as reported: everything except the in-memory digest. */
const publicFinding = ({ digest: _digest, ...rest }) => rest;

/** Writes `json` to `file` atomically (tmp + rename, 0600). */
function writeJsonAtomic(file, json) {
  const tmp = `${file}.b1255-${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(json, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Copies `file` into the run's backup dir once per run; returns the backup path. */
function backupOnce(file, finding, run) {
  if (run.backups.has(file)) return run.backups.get(file);
  const dir = path.join(run.dir, 'files');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const backup = path.join(dir, `${finding.userId}.${finding.provider}.${path.basename(file)}`);
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(backup, 0o600);
  run.backups.set(file, backup);
  return backup;
}

/** Re-verifies one misplaced slot on disk, backs the file up, removes the slot. */
function quarantine(finding, run) {
  const spec = specFor(finding.provider);
  const json = JSON.parse(fs.readFileSync(finding.file, 'utf8'));
  const current = spec.slots(json).find((s) => s.slot === finding.slot);
  if (!current || digestOf(current.value) !== finding.digest) {
    return { action: 'skipped_changed', backup: null, fileRemoved: false };
  }
  const backup = backupOnce(finding.file, finding, run);
  const next = spec.removeSlot(json, finding.slot);
  if (next === null) fs.unlinkSync(finding.file);
  else writeJsonAtomic(finding.file, next);
  return { action: 'quarantined', backup, fileRemoved: next === null };
}

/** The `<userId>:<provider>:<slot>` name a --confirm uses for a finding. */
export const confirmKey = (finding) => `${finding.userId}:${finding.provider}:${finding.slot}`;

/**
 * Refuses a --confirm that names no `misplaced` slot, before anything is touched.
 * @param {ReturnType<typeof classifyFindings>} findings
 * @param {Set<string>} confirms
 */
export function assertConfirmsMisplaced(findings, confirms) {
  const misplaced = new Set(findings.filter((f) => f.verdict === 'misplaced').map(confirmKey));
  for (const key of confirms) {
    if (!misplaced.has(key)) throw new Error(`--confirm ${key}: not a misplaced slot; nothing was changed`);
  }
}

/** Quarantines one confirmed slot; never throws (a failure is an action too). */
function quarantineSafely(finding, run) {
  try {
    return quarantine(finding, run);
  } catch (error) {
    return { action: 'failed', backup: null, fileRemoved: false, error: error.code ?? 'error' };
  }
}

/**
 * --apply: quarantines each `misplaced` slot named in `confirms` and audits each
 * change. An unconfirmed misplaced slot is reported `skipped_unconfirmed` and
 * left alone (local data cannot tell a misplaced key from a manual share).
 * Nothing else is ever touched. Returns the actions (no secret, no digest).
 */
export function remediate(findings, backupRoot, confirms = new Set(), now = new Date()) {
  const run = { dir: path.join(backupRoot, now.toISOString().replace(/[:.]/g, '-')), backups: new Map() };
  const actions = [];
  for (const finding of findings.filter((f) => f.verdict === 'misplaced')) {
    const where = { userId: finding.userId, provider: finding.provider, file: finding.file,
      slot: finding.slot, evidenceUserId: finding.evidenceUserId };
    if (!confirms.has(confirmKey(finding))) {
      actions.push({ at: new Date().toISOString(), action: 'skipped_unconfirmed', backup: null, ...where });
      continue;
    }
    fs.mkdirSync(run.dir, { recursive: true, mode: 0o700 });
    const action = { at: new Date().toISOString(), ...quarantineSafely(finding, run), ...where };
    fs.appendFileSync(path.join(run.dir, 'audit.jsonl'), `${JSON.stringify(action)}\n`, { mode: 0o600 });
    actions.push(action);
  }
  return actions;
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = {
    usersRoot: path.join(os.homedir(), '.nassaj-users'),
    db: process.env.DATABASE_PATH || path.join(os.homedir(), '.local', 'share', 'nassaj-dev', 'db.sqlite'),
    fixedAt: null, backupDir: null, json: false, apply: false, confirms: new Set(),
  };
  const valued = { '--users-root': 'usersRoot', '--db': 'db', '--fixed-at': 'fixedAt', '--backup-dir': 'backupDir' };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--json') args.json = true;
    else if (flag === '--apply') args.apply = true;
    else if (flag === '--confirm' && argv[i + 1] !== undefined) args.confirms.add(argv[(i += 1)]);
    else if (valued[flag] && argv[i + 1] !== undefined) args[valued[flag]] = argv[(i += 1)];
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (args.confirms.size > 0 && !args.apply) throw new Error('--confirm needs --apply');
  if (args.fixedAt !== null) {
    const time = Date.parse(args.fixedAt);
    if (Number.isNaN(time)) throw new Error(`--fixed-at is not a date: ${args.fixedAt}`);
    args.fixedAt = new Date(time);
  }
  args.backupDir ??= path.join(path.dirname(args.db), 'credential-remediation');
  return args;
}

/** Grant history and own post-fix saves from the database, opened read-only. */
function loadEvidence(dbPath) {
  const Database = createRequire(import.meta.url)('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return { grants: readGrantHistory(db), resaves: readOwnerResaves(db) };
  } finally {
    db.close();
  }
}

function printHuman(report) {
  const lines = [`mode: ${report.mode}; fixed-at: ${report.fixedAt ?? 'not given (every grant counts)'}`];
  for (const f of report.findings.filter((x) => REVIEW_VERDICTS.has(x.verdict) || x.verdict === 'owner_resaved')) {
    lines.push(`${f.verdict}: user ${f.userId} ${f.provider} ${f.slot ?? '-'} (${f.file}, mtime ${f.mtime})`
      + ` pre-fix grantees [${f.preFixGrantees.join(', ')}]`
      + (f.holders?.length ? ` also held by [${f.holders.join(', ')}]` : ''));
  }
  for (const a of report.actions) {
    lines.push(`${a.action}: user ${a.userId} ${a.provider} ${a.slot}`
      + (a.backup ? ` — restore with: cp -p '${a.backup}' '${a.file}'` : ''));
  }
  lines.push(`summary: ${Object.entries(report.summary).map(([k, v]) => `${k}=${v}`).join(' ') || 'no credentials found'}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  let report;
  try {
    const args = parseArgs(process.argv.slice(2));
    const { grants, resaves } = loadEvidence(args.db);
    const findings = classifyFindings(scanTrees(args.usersRoot), grants, args.fixedAt, resaves);
    assertConfirmsMisplaced(findings, args.confirms);
    const actions = args.apply ? remediate(findings, args.backupDir, args.confirms) : [];
    const summary = {};
    for (const f of findings) summary[f.verdict] = (summary[f.verdict] ?? 0) + 1;
    report = { mode: args.apply ? 'apply' : 'dry-run', usersRoot: args.usersRoot, db: args.db,
      fixedAt: args.fixedAt?.toISOString() ?? null, summary, findings: findings.map(publicFinding), actions };
    if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else printHuman(report);
  } catch (error) {
    process.stderr.write(`audit-misplaced-credentials: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = report.findings.some((f) => REVIEW_VERDICTS.has(f.verdict)) ? 2 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
