/**
 * ADR-241 D4 step 4 — "is this session still running?" before a hard delete.
 *
 * Sources, any one is enough to refuse with 409 SESSION_BUSY:
 *  - the per-provider in-process registries (`getActive*Sessions`, the same sources as
 *    `/health.activeSessions`), registered at boot by server/index.js;
 *  - a non-terminal `turn_supervisor_turns` row, or an active resource lease on one of
 *    the session's turns.
 *
 * Known blind spot (backlog L-a): a CLI started in a tmux pane outside this server
 * (e.g. `claude` typed in a terminal) is in no registry and holds no turn row, so it
 * is invisible here. Its process may re-create a transcript after the delete; the
 * owner is told to stop terminal sessions first.
 */
import { getConnection } from '@/modules/database/index.js';

type ActiveSessionSource = () => readonly string[] | Iterable<string>;
const sources = new Map<string, ActiveSessionSource>();

/** Registers one provider's live-session getter. Returns the unregister function. */
export function registerActiveSessionSource(name: string, getter: ActiveSessionSource): () => void {
  sources.set(name, getter);
  return () => {
    if (sources.get(name) === getter) sources.delete(name);
  };
}

/** Every id any registry reports live; `null` when a registry failed (cannot prove idle). */
function registryActiveIds(): Set<string> | null {
  const active = new Set<string>();
  for (const [name, getter] of sources) {
    try {
      for (const id of getter()) active.add(id);
    } catch (error) {
      console.error('[ADR-241] active-session registry failed; hard delete refused', {
        source: name, error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
  return active;
}

function turnsBusy(sessionIds: readonly string[]): Set<string> {
  const db = getConnection();
  const json = JSON.stringify(sessionIds);
  const rows = db.prepare(`SELECT DISTINCT t.session_id FROM turn_supervisor_turns t
    WHERE t.session_id IN (SELECT value FROM json_each(?))
      AND (t.state <> 'terminal' OR EXISTS (
        SELECT 1 FROM turn_resource_leases l WHERE l.turn_id = t.turn_id AND l.status = 'active'))`)
    .all(json) as Array<{ session_id: string }>;
  return new Set(rows.map((row) => row.session_id));
}

/** The ids of `sessionIds` that are running now (registry, open turn or active lease). */
export function findBusySessions(sessionIds: readonly string[]): string[] {
  if (sessionIds.length === 0) return [];
  const byTurns = turnsBusy(sessionIds);
  const live = registryActiveIds();
  return sessionIds.filter((id) => live === null || byTurns.has(id) || live.has(id));
}
