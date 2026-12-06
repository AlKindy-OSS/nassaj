import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '../../../utils/api';

export type ProjectVisibilityMode = 'all' | 'members';
export type ProjectVisibilitySource = 'env' | 'setting' | 'default' | 'fallback';

export type ProjectVisibilityImpact = {
  /** Members left with no project if nobody is seeded. */
  membersWithZeroProjects: number;
  /** Members left with no project after seeding previous launchers. */
  membersWithZeroProjectsAfterSeed: number;
  /** Previous launchers who would be added as members when seeding. */
  launchersToSeed: number;
  projectsWithoutMembers: number;
  /** Live share links owned by people who will lose access. */
  activeShareLinks: number;
  /** Members who lose at least one project if nobody is seeded (absent on older servers). */
  membersLosingAccess?: number;
  /** Same, after seeding previous launchers (absent on older servers). */
  membersLosingAccessAfterSeed?: number;
};

/** GET /api/project-visibility as seen by an owner/admin (ADR-233). */
export type ProjectVisibilityState = {
  mode: ProjectVisibilityMode;
  source?: ProjectVisibilitySource;
  locked?: boolean;
  /** The env value is present but invalid; it is treated as off (all projects visible). */
  envInvalid?: boolean;
  platform?: boolean;
  canChange?: boolean;
  impact?: ProjectVisibilityImpact;
  planHash?: string;
};

/** PUT body. Seed/revoke flags and planHash belong only to a switch to 'members'. */
export type ProjectVisibilityUpdate = {
  mode: ProjectVisibilityMode;
  seedLaunchers?: boolean;
  revokeShareLinks?: boolean;
  planHash?: string;
};

export type ProjectVisibilityFailure =
  | 'stale'
  | 'locked'
  | 'platform'
  | 'forbidden'
  | 'invalid'
  | 'rate_limited'
  | 'failed';

export type ProjectVisibilitySaveResult =
  | { ok: true }
  | { ok: false; reason: ProjectVisibilityFailure };

/** Window event fired by useProjectsState on a `project_visibility_changed` frame. */
export const PROJECT_VISIBILITY_CHANGED_EVENT = 'project:visibility-changed';

/** Maps a failed PUT (status + `code`) to the failure kind the UI shows. */
export function classifyVisibilityFailure(status: number, code: unknown): ProjectVisibilityFailure {
  if (code === 'PROJECT_VISIBILITY_PLAN_STALE') return 'stale';
  if (code === 'PROJECT_VISIBILITY_LOCKED') return 'locked';
  if (code === 'PROJECT_VISIBILITY_PLATFORM') return 'platform';
  if (status === 403) return 'forbidden';
  if (status === 400) return 'invalid';
  if (status === 429) return 'rate_limited';
  return 'failed';
}

function isState(value: unknown): value is ProjectVisibilityState {
  const mode = (value as { mode?: unknown } | null)?.mode;
  return mode === 'all' || mode === 'members';
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Reads and writes the project-visibility setting (T-2123 / ADR-233).
 *
 * Re-reads on the `project:visibility-changed` window event so an open
 * Settings tab follows a change made elsewhere. Authorization is enforced by
 * the server; this hook only reports its answer.
 */
export function useProjectVisibility() {
  const [state, setState] = useState<ProjectVisibilityState | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const mounted = useRef(true);

  const refresh = useCallback(async (): Promise<ProjectVisibilityState | null> => {
    try {
      const response = await api.projectVisibility.get();
      const body = response.ok ? await readJson(response) : null;
      if (!mounted.current) return null;
      if (!isState(body)) {
        setLoadFailed(true);
        return null;
      }
      setState(body);
      setLoadFailed(false);
      return body;
    } catch {
      if (mounted.current) setLoadFailed(true);
      return null;
    } finally {
      if (mounted.current) setIsLoading(false);
    }
  }, []);

  const save = useCallback(async (update: ProjectVisibilityUpdate): Promise<ProjectVisibilitySaveResult> => {
    try {
      const response = await api.projectVisibility.update(update);
      const body = await readJson(response);
      if (!response.ok) {
        // The global error handler nests the code (`{error:{code}}`); the rate
        // limiter puts it at the top level (`{code}`).
        const failure = body as { code?: unknown; error?: { code?: unknown } } | null;
        const code = failure?.error?.code ?? failure?.code;
        return { ok: false, reason: classifyVisibilityFailure(response.status, code) };
      }
      if (mounted.current && isState(body)) setState(body);
      return { ok: true };
    } catch {
      return { ok: false, reason: 'failed' };
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const onChanged = () => void refresh();
    window.addEventListener(PROJECT_VISIBILITY_CHANGED_EVENT, onChanged);
    return () => {
      mounted.current = false;
      window.removeEventListener(PROJECT_VISIBILITY_CHANGED_EVENT, onChanged);
    };
  }, [refresh]);

  return { state, isLoading, loadFailed, refresh, save };
}
