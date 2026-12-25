import { useCallback, useEffect, useRef, useState } from 'react';

import {
  HARNESS_INSTALL_INFO,
  type HarnessInstallOffers,
  type InstallableHarnessId,
} from '../../shared/harness-install.contract';
import { authenticatedFetch } from '../utils/api';

/** What this computer can install and update, or that we do not know it (yet). Never a guess. */
export type HarnessOffersState =
  | { status: 'loading'; offers: null }
  | { status: 'ready'; offers: HarnessInstallOffers }
  | { status: 'failed'; offers: null };

const LOADING: HarnessOffersState = { status: 'loading', offers: null };
const FAILED: HarnessOffersState = { status: 'failed', offers: null };
const SYSTEMS: ReadonlySet<unknown> = new Set(['linux', 'windows', 'macos']);
const HARNESS_IDS = Object.keys(HARNESS_INSTALL_INFO) as InstallableHarnessId[];

function isOffers(body: unknown): body is HarnessInstallOffers {
  const { system, harnesses } = (body ?? {}) as Partial<HarnessInstallOffers>;
  return SYSTEMS.has(system) && Boolean(harnesses)
    && HARNESS_IDS.every((id) => Boolean(harnesses?.[id]?.install?.state && harnesses[id].update?.state));
}

/**
 * Reads `GET /api/providers/install-offers` (ADR-276 D10): the server decides
 * what this computer can do, the page never guesses the system. Reads nothing
 * while `enabled` is false and keeps the last answer when it turns false.
 */
export function useHarnessInstallOffers(enabled: boolean): HarnessOffersState & { reload: () => void } {
  const [state, setState] = useState<HarnessOffersState>(LOADING);
  const epoch = useRef(0);

  const reload = useCallback(() => {
    const request = ++epoch.current;
    const settle = (next: HarnessOffersState) => { if (epoch.current === request) setState(next); };
    setState(LOADING);
    void (async () => {
      try {
        const response = await authenticatedFetch('/api/providers/install-offers');
        const body = response.ok ? await response.json() as unknown : null;
        settle(isOffers(body) ? { status: 'ready', offers: body } : FAILED);
      } catch {
        settle(FAILED);
      }
    })();
  }, []);

  useEffect(() => {
    if (enabled) reload();
  }, [enabled, reload]);
  useEffect(() => () => { epoch.current += 1; }, []);

  return { ...state, reload };
}
