#!/usr/bin/env node
/**
 * claude-grant-migration — ADR-248 Decision 13 operator tool.
 *
 *   npx tsx --tsconfig server/tsconfig.json scripts/claude-grant-migration.mjs <command> --db <path> [options]
 *
 * Commands:
 *   inventory   M0, READ-ONLY: grantor trees, recorded grantee sessions, counts.
 *   dry-run     M0, READ-ONLY: every planned move, collisions and live trees.
 *   apply       M1: moves the planned items. PRODUCTION DATA — needs the owner's
 *               permission for THIS node, given as --approve-node <this hostname>.
 *   resume      M1: continues an interrupted run (--journal <path>, --approve-node).
 *   rollback    M1: undoes a run from its journal (--journal <path>, --approve-node).
 *
 * Options: --db <path> (required; the database is opened read-only for M0),
 * --users-root <dir> (default ~/.nassaj-users), --verbose (list items, not only counts).
 * Output is JSON: ids, counts and paths, never file content or tokens.
 * Exit codes: 0 done, 1 refused or failed, 2 usage.
 */

import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import Database from 'better-sqlite3';

import {
  applyClaudeGrantMigration,
  inventoryClaudeGrantTrees,
  planClaudeGrantMigration,
  resumeClaudeGrantMigration,
  rollbackClaudeGrantMigration,
} from '../server/services/isolation/claude-grant-migration.js';
import { hasLiveClaudeSession } from '../server/services/isolation/live-claude-sessions.js';

const COMMANDS = new Set(['inventory', 'dry-run', 'apply', 'resume', 'rollback']);
const WRITES = new Set(['apply', 'resume', 'rollback']);

function usage(message) {
  console.error(`claude-grant-migration: ${message}`);
  process.exit(2);
}

function readOptions() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      'users-root': { type: 'string' },
      'approve-node': { type: 'string' },
      journal: { type: 'string' },
      verbose: { type: 'boolean', default: false },
    },
  });
  const command = positionals[0] ?? 'inventory';
  if (!COMMANDS.has(command)) usage(`unknown command "${command}"`);
  if (!values.db) usage('--db <path> is required');
  if ((command === 'resume' || command === 'rollback') && !values.journal) usage('--journal <path> is required');
  return { command, values };
}

/** M0 summary: counts per grantor tree; items only with --verbose. */
function summarize(inventory, plan, verbose) {
  const trees = inventory.trees.map((tree) => ({
    ownerUserId: tree.ownerUserId,
    projectsIsRealDir: tree.projectsIsRealDir,
    transcripts: tree.transcripts.length,
    unattributedTranscripts: tree.unattributedTranscripts,
    history: tree.history,
    sessionFiles: tree.sessionFiles.length,
    liveClaudeSession: hasLiveClaudeSession(tree.configDir),
  }));
  const items = verbose
    ? plan.items.map(({ kind, sessionId, granteeUserId, source, destination }) => ({ kind, sessionId, granteeUserId, source, destination }))
    : undefined;
  return { trees, plannedItems: plan.items.length, collisions: plan.collisions.length, ...(items ? { items } : {}) };
}

function main() {
  const { command, values } = readOptions();
  const usersRoot = values['users-root'] ?? path.join(os.homedir(), '.nassaj-users');
  const db = new Database(values.db, { readonly: !WRITES.has(command), fileMustExist: true });
  const deps = { db, usersRoot, node: os.hostname(), approvedNode: values['approve-node'] };
  try {
    if (command === 'resume') return console.log(JSON.stringify(resumeClaudeGrantMigration(values.journal, deps).status));
    if (command === 'rollback') return console.log(JSON.stringify(rollbackClaudeGrantMigration(values.journal, deps).status));
    const inventory = inventoryClaudeGrantTrees({ db, usersRoot });
    const plan = planClaudeGrantMigration(inventory, { usersRoot });
    if (command === 'apply') return console.log(JSON.stringify(applyClaudeGrantMigration(plan, deps), null, 2));
    console.log(JSON.stringify({ command, readOnly: true, ...summarize(inventory, plan, values.verbose || command === 'dry-run') }, null, 2));
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error(JSON.stringify({ refused: error?.code ?? 'failed', message: error?.message ?? String(error) }));
  process.exit(1);
}
