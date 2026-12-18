/**
 * run_liveness repository (B-213 Stage 1). Synchronous prepared statements only; the
 * ledger service wraps every call so a database fault never reaches a spawn or a poll.
 */

import { getConnection } from '@/modules/database/connection.js';

/** One live pid-backed provider run (see run-liveness.migration.ts). */
export type RunLivenessRow = {
  sessionId: string;
  provider: string;
  bootId: string;
  cliPid: number;
  cliStartTicks: string;
  runTag: string | null;
  starterUserId: number | null;
  serverPid: number;
  serverStartTicks: string;
  recordedAt: number;
};

/** The exact key of one row (review H2). */
export type RunLivenessKey = Pick<RunLivenessRow, 'sessionId' | 'bootId' | 'cliPid' | 'cliStartTicks'>;

const SELECT_COLUMNS = `session_id AS sessionId, provider, boot_id AS bootId, cli_pid AS cliPid,
  cli_start_ticks AS cliStartTicks, run_tag AS runTag, starter_user_id AS starterUserId,
  server_pid AS serverPid, server_start_ticks AS serverStartTicks, recorded_at AS recordedAt`;

export const runLivenessDb = {
  /** Records a run; the same exact identity replaces its row instead of duplicating it. */
  insert(row: RunLivenessRow): void {
    getConnection().prepare(`INSERT OR REPLACE INTO run_liveness (session_id, provider, boot_id, cli_pid,
      cli_start_ticks, run_tag, starter_user_id, server_pid, server_start_ticks, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.sessionId, row.provider, row.bootId, row.cliPid, row.cliStartTicks, row.runTag,
      row.starterUserId, row.serverPid, row.serverStartTicks, row.recordedAt,
    );
  },

  /** Deletes only the row with this exact key. */
  deleteExact(key: RunLivenessKey): void {
    getConnection().prepare(`DELETE FROM run_liveness
      WHERE session_id = ? AND boot_id = ? AND cli_pid = ? AND cli_start_ticks = ?`)
      .run(key.sessionId, key.bootId, key.cliPid, key.cliStartTicks);
  },

  /** Every row of one session (normally zero or one). */
  listBySession(sessionId: string): RunLivenessRow[] {
    return getConnection().prepare(`SELECT ${SELECT_COLUMNS} FROM run_liveness WHERE session_id = ?`)
      .all(sessionId) as RunLivenessRow[];
  },

  /** Every row; the table holds only live or just-ended runs, so it stays small. */
  listAll(): RunLivenessRow[] {
    return getConnection().prepare(`SELECT ${SELECT_COLUMNS} FROM run_liveness`).all() as RunLivenessRow[];
  },
};
