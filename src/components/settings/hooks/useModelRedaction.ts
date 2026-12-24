import { useCallback, useEffect, useRef, useState } from 'react';

import type { DeclaredGap, RedactionCoverage } from '../../../../shared/model-redaction-coverage';
import { api } from '../../../utils/api';

/** The host-set status part of GET /api/model-redaction (ADR-236 §2). */
export type ModelRedactionStatus = {
  provisioned: boolean;
  stale: boolean;
  macOk: boolean;
  enabled: boolean;
  updatedAt: string | null;
  count: number;
  lastError: string | null;
};

/** The hook's last-24 h counts (M5); values never leave the server. */
export type ModelRedactionEvents = {
  windowHours: number;
  withheld: number;
  deadline: number;
  redacted: number;
  /** Writes refused for carrying a redaction marker (M6 write guard). */
  writeDenied?: number;
  lastAt: string | null;
  /** False when an events file exists but could not be read safely. */
  readable?: boolean;
};

/** The M6 Claude hook check: the worst state over members' latest spawns. */
export type ClaudeHookView = { state: string; problems: string[]; checkedAt: string };

/** GET/PUT /api/model-redaction as seen by the owner. */
export type ModelRedactionView = {
  enabled: boolean;
  switchMacOk: boolean;
  updatedAt: string | null;
  status: ModelRedactionStatus;
  claudeHook?: ClaudeHookView;
  /** T-2273: since when Claude is not started without the check (null: not yet); absent or null when it never applies. */
  claudeStart?: { armedAt: string | null } | null;
  events?: ModelRedactionEvents;
  coverage?: Array<{ harness: string; level: RedactionCoverage }>;
  gaps?: DeclaredGap[];
  /** T-2189: the Codex guards this server's nassaj-core lacks (fleet lag). */
  missingGuards?: string[];
};

export type ModelRedactionFailure = 'forbidden' | 'rate_limited' | 'failed';

function isView(value: unknown): value is ModelRedactionView {
  const view = value as Partial<ModelRedactionView> | null;
  return typeof view?.enabled === 'boolean' && typeof view.status === 'object' && view.status !== null;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function classify(status: number): ModelRedactionFailure {
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  return 'failed';
}

/**
 * Reads and sets the owner switch «إخفاء الأسرار عن نماذج الذكاء» (T-1801 M5).
 * `active` false (a non-owner) makes no request at all. The server re-checks
 * the owner; this hook only reports its answer.
 */
export function useModelRedaction(active: boolean) {
  const [view, setView] = useState<ModelRedactionView | null>(null);
  const [isLoading, setIsLoading] = useState(active);
  const [loadFailed, setLoadFailed] = useState(false);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const response = await api.modelRedaction.get();
      const body = response.ok ? await readJson(response) : null;
      if (!mounted.current) return;
      if (isView(body)) setView(body);
      setLoadFailed(!isView(body));
    } catch {
      if (mounted.current) setLoadFailed(true);
    } finally {
      if (mounted.current) setIsLoading(false);
    }
  }, []);

  const save = useCallback(async (enabled: boolean): Promise<ModelRedactionFailure | null> => {
    try {
      const response = await api.modelRedaction.update({ enabled });
      const body = await readJson(response);
      if (!response.ok) return classify(response.status);
      if (mounted.current && isView(body)) setView(body);
      return null;
    } catch {
      return 'failed';
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    if (active) void refresh();
    return () => {
      mounted.current = false;
    };
  }, [active, refresh]);

  return { view, isLoading, loadFailed, save };
}
