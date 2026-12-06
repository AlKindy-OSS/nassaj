/**
 * Standalone supervisor entrypoint (ADR-053 §ج, architecture decision (ب)).
 *
 * A SEPARATE PROCESS, on the nassaj-ops pattern — NOT a module inside the
 * critical path. It is meant to run as its own systemd user unit
 * (workflow-supervisor.service, see workflow-supervisor.service.template) so a
 * launched workflow survives the exit of ANY coordinator (terminal/ssh/the
 * nassaj-dev app itself). nassaj-dev only ever WRITES intents; THIS process owns
 * identity validation and the privileged systemd-run.
 *
 * MASTER NO-OP: refuses to start when WORKFLOW_SUPERVISOR is off, so deploying
 * this file changes nothing until the flag is set.
 *
 * REBOOT SEMANTICS (§ج-4, decided): transient scopes do NOT survive reboot and
 * are NOT auto-resumed. After a reboot the supervisor simply resumes polling for
 * NEW intents; any pre-reboot scope is gone and its workflow is surfaced as a
 * visible ORPHAN by the liveness source (is-active → inactive) — visibility, not
 * silent revival, consistent with the rejected resumeFromRunId auto-resume.
 *
 * B-1843: this entry imports only leaves (the flag reader, the .env loader, the
 * database path check). The cycle and its large import graph (database, providers,
 * credential gate) load through a dynamic import after loadAppEnv, so no
 * module-level env read anywhere in that graph runs before the app .env applies.
 */

// B-1838: the app .env loader the server uses (load-env.js calls it), called only past
// the dormant check. The database opens lazily, so loading at boot is early enough.
// eslint-disable-next-line boundaries/no-unknown -- the server's .env loader; opens no database.
import { loadAppEnv } from '@/app-env.js';

import { isSupervisorEnabled } from './config.js';
import { resolveSupervisorDatabase } from './supervisor-env.js';

/**
 * B-1838 fail-closed preflight: without the app database every ownership check
 * fails, so refuse to start (exit 1, unit shows failed) instead of polling.
 */
function assertDatabaseResolvable(): void {
  const db = resolveSupervisorDatabase();
  if (db.ok) {
    console.info(JSON.stringify({ level: 'info', msg: 'workflow supervisor database resolved', path: db.path }));
    return;
  }
  console.error(
    JSON.stringify({
      level: 'error',
      msg: 'workflow supervisor: application database unresolvable — refusing to start (B-1838)',
      reason: db.reason,
      fix: 'run the unit with WorkingDirectory=<app root> and ExecStart from that root '
        + 'so loadAppEnv (app-env.js) reads <app root>/.env, or set DATABASE_PATH',
    }),
  );
  process.exit(1);
}

/**
 * Start the full supervisor cycle. No-op (never loops) when the flag is off.
 * Only an ENABLED supervisor reads the app .env (B-1838), so a dormant unit can
 * never be killed by a .env read error; the flag itself comes from the unit env.
 * The cycle (supervisor-cycle.ts runSupervisorCycle) is imported after that
 * (B-1843).
 */
export async function runSupervisor(): Promise<void> {
  if (!isSupervisorEnabled()) {
    console.info(JSON.stringify({ level: 'info', msg: 'WORKFLOW_SUPERVISOR off — supervisor is a no-op, exiting' }));
    return;
  }
  loadAppEnv();
  assertDatabaseResolvable();
  const { runSupervisorCycle } = await import('./supervisor-cycle.js');
  await runSupervisorCycle();
}

// Direct-exec entrypoint (node dist-server/.../supervisor.js). Guarded so an
// import for tests does not start the loop.
const isMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  /workflow-supervisor[/\\]supervisor(\.[cm]?js|\.ts)?$/.test(process.argv[1] ?? '');
if (isMain) {
  runSupervisor().catch((error) => {
    console.error(JSON.stringify({ level: 'error', msg: 'supervisor fatal', error: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  });
}
