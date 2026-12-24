/**
 * useHarnessAvailability — the owner's read and save path for the node-wide
 * harness switch (ADR-258 K3, T-2231). Reads through the one availability
 * store; saves with `PUT /api/harness-availability`.
 *
 * Outcomes the screen shows in words:
 *  - `last_enabled` / `default_disabled`: the server's 400 reasons (D9);
 *  - `conflict`: 409 — someone saved first; the store now holds their state;
 *  - `unavailable`, `forbidden`, `malformed`, `failed`: the rest.
 */
import { useCallback, useEffect, useState } from 'react';

import {
  HARNESS_AVAILABILITY_PATH,
  type BodyAxisId,
  type HarnessAvailabilityInvalidReason,
} from '../../../../shared/harness-availability.contract';
import {
  applyHarnessAvailabilityResponse,
  refreshHarnessAvailability,
  useHarnessAvailabilitySnapshot,
  type HarnessAvailabilitySnapshot,
} from '../../../stores/harnessAvailabilityStore';
import { authenticatedFetch } from '../../../utils/api';

export type HarnessSaveFailure =
  | HarnessAvailabilityInvalidReason
  | 'conflict'
  | 'unavailable'
  | 'forbidden'
  | 'failed';

export type HarnessAvailabilityChange = {
  disabled: BodyAxisId[];
  defaultHarness: BodyAxisId | null;
  /** Also records that the owner chose the default agent (T-2237); needs a named default. */
  confirmDefault?: true;
};

const REASONS = new Set<string>(['malformed', 'last_enabled', 'default_disabled']);

type Body = Record<string, unknown> | null;

async function readBody(response: Response): Promise<Body> {
  try {
    const body = await response.json();
    return body && typeof body === 'object' ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The 400 `reason`, wherever the error envelope put it. */
function refusalReason(body: Body): HarnessSaveFailure {
  const error = body?.error as Record<string, unknown> | undefined;
  const details = (error?.details ?? body?.details) as Record<string, unknown> | undefined;
  const reason = [body?.reason, error?.reason, details?.reason].find((value) => typeof value === 'string');
  return typeof reason === 'string' && REASONS.has(reason) ? reason as HarnessSaveFailure : 'malformed';
}

/** The 409 body is the current state; accept it bare or inside an envelope. */
function applyConflictState(body: Body): boolean {
  const error = body?.error as Record<string, unknown> | undefined;
  return [body, body?.current, body?.data, error?.details, (error?.details as Body)?.current]
    .some((candidate) => applyHarnessAvailabilityResponse(candidate));
}

async function failureOf(response: Response): Promise<HarnessSaveFailure> {
  const body = await readBody(response);
  if (response.status === 409) {
    if (!applyConflictState(body)) await refreshHarnessAvailability();
    return 'conflict';
  }
  if (response.status === 400) return refusalReason(body);
  if (response.status === 403) return 'forbidden';
  if (response.status === 503) return 'unavailable';
  return 'failed';
}

/** The revision to send: 0 repairs an unreadable row (D8). */
const revisionFor = (snapshot: HarnessAvailabilitySnapshot) =>
  snapshot.error === 'harness_availability_unavailable' ? 0 : snapshot.revision;

/** Owner read/save of the switch; refetches the current state on mount. */
export function useHarnessAvailability(refresh = true) {
  const snapshot = useHarnessAvailabilitySnapshot();
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (refresh) void refreshHarnessAvailability();
  }, [refresh]);

  const save = useCallback(async (change: HarnessAvailabilityChange): Promise<HarnessSaveFailure | null> => {
    setSaving(true);
    try {
      const response = await authenticatedFetch(HARNESS_AVAILABILITY_PATH, {
        method: 'PUT',
        body: JSON.stringify({ ...change, revision: revisionFor(snapshot) }),
      });
      if (response.ok && applyHarnessAvailabilityResponse(await readBody(response))) return null;
      if (response.ok) {
        await refreshHarnessAvailability();
        return null;
      }
      return await failureOf(response);
    } catch {
      return 'failed';
    } finally {
      setSaving(false);
    }
  }, [snapshot]);

  return { snapshot, saving, save };
}
