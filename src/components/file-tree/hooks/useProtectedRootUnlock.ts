/**
 * Read-only unlock of a protected project root (ADR-244, T-2162), modelled
 * on useApiKeyStepUp.
 *
 * `start()` asks once without evidence; the server's `step_up_required` /
 * `sso_step_up_required` refusal opens the step-up dialog with the methods it
 * offered, and every other refusal becomes `error`. On success the unlock
 * lasts until `unlockedUntil` (absolute, never renewed); at that moment, on
 * `lock()`, or when the server refuses the root again (`markLocked()`), the
 * panel returns to the locked message. `onChange` reloads the tree.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  asPasskeyResult,
  collectPasskeyStepUp,
  type ConnectorStepUpEvidence,
  type ConnectorStepUpResult,
} from '../../settings/view/tabs/connectorStepUpClient';
import { STEP_UP_PROMPT_CODES } from '../../settings/view/tabs/api-settings/apiKeyStepUp';
import type { StepUpDialogAdapter } from '../../settings/view/tabs/StepUpDialog';
import {
  PROTECTED_ROOT_AUDIENCE,
  consumeProtectedRootStepUpReturn,
  lockProtectedRoot,
  requestProtectedRootUnlock,
  startProtectedRootOidcStepUp,
  type ProtectedRootUnlockResult,
} from '../utils/protectedRootUnlock';

export type ProtectedRootPrompt = { methods: readonly string[] | null; initialErrorCode: string | null };
export type ProtectedRootUnlockError = { code: string; retryAfterSeconds?: number };
type Refusal = Extract<ProtectedRootUnlockResult, { ok: false }>;

const promptMethods = (result: Refusal): readonly string[] | null =>
  result.methods ?? (result.code === 'sso_step_up_required' ? ['oidc_grant'] : null);

const asError = (result: Refusal): ProtectedRootUnlockError =>
  (result.retryAfterSeconds ? { code: result.code, retryAfterSeconds: result.retryAfterSeconds } : { code: result.code });

export function useProtectedRootUnlock(projectId: string | null | undefined, onChange: () => void) {
  const [prompt, setPrompt] = useState<ProtectedRootPrompt | null>(null);
  const [error, setError] = useState<ProtectedRootUnlockError | null>(null);
  const [unlockedUntil, setUnlockedUntil] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const changed = useRef(onChange);
  useEffect(() => { changed.current = onChange; });

  // A different project starts locked, with no prompt or error left over.
  useEffect(() => {
    setPrompt(null); setError(null); setUnlockedUntil(null); setBusy(false);
  }, [projectId]);

  const unlocked = useCallback((expiresAt: number) => {
    setPrompt(null);
    setError(null);
    setUnlockedUntil(expiresAt);
    changed.current();
  }, []);

  /** Presents `evidence`; a success unlocks, a refusal goes back to the dialog. */
  const present = useCallback(async (evidence: ConnectorStepUpEvidence): Promise<ConnectorStepUpResult> => {
    if (!projectId) return { ok: false, code: 'protected_root_unlock_unavailable' };
    const result = await requestProtectedRootUnlock(projectId, evidence);
    if (!result.ok) return result;
    unlocked(result.expiresAt);
    return { ok: true };
  }, [projectId, unlocked]);

  const start = useCallback(async () => {
    if (!projectId) return;
    setError(null);
    setBusy(true);
    const result = await requestProtectedRootUnlock(projectId);
    setBusy(false);
    if (result.ok) { unlocked(result.expiresAt); return; }
    if (STEP_UP_PROMPT_CODES.has(result.code)) {
      setPrompt({ methods: promptMethods(result), initialErrorCode: null });
      return;
    }
    setError(asError(result));
  }, [projectId, unlocked]);

  const adapter = useMemo<StepUpDialogAdapter | null>(() => {
    if (!projectId || !prompt) return null;
    return {
      submitPassword: password => present({ method: 'password', password }),
      submitPasskey: async () => {
        const collected = await collectPasskeyStepUp(PROTECTED_ROOT_AUDIENCE);
        if (!collected.ok) return collected;
        return asPasskeyResult(await present(collected.evidence));
      },
      startSso: signal => startProtectedRootOidcStepUp(projectId, { signal }),
    };
  }, [present, projectId, prompt]);

  const markLocked = useCallback(() => setUnlockedUntil(null), []);

  // The unlock is absolute: relock at its expiry, never renew it.
  useEffect(() => {
    if (unlockedUntil === null) return undefined;
    const timer = setTimeout(() => {
      setUnlockedUntil(null);
      changed.current();
    }, Math.max(0, unlockedUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [unlockedUntil]);

  const lock = useCallback(async () => {
    if (!projectId) return;
    setBusy(true);
    const locked = await lockProtectedRoot(projectId);
    setBusy(false);
    if (!locked) { setError({ code: 'protected_root_lock_failed' }); return; }
    setError(null);
    setUnlockedUntil(null);
    changed.current();
  }, [projectId]);

  // Back from the IdP: finish the unlock with the grant, or show the refusal.
  useEffect(() => {
    if (!projectId) return;
    const returned = consumeProtectedRootStepUpReturn(projectId);
    if (!returned) return;
    if ('errorCode' in returned) {
      setPrompt({ methods: ['oidc_grant'], initialErrorCode: returned.errorCode });
      return;
    }
    void requestProtectedRootUnlock(projectId, { method: 'oidc_grant', grant: returned.grant }).then((result) => {
      if (result.ok) { unlocked(result.expiresAt); return; }
      // A refused grant (expired, replayed, other browser) is not a wrong password.
      const code = result.code === 'step_up_failed' ? 'sso_grant_failed' : result.code;
      setPrompt({ methods: result.methods ?? ['oidc_grant'], initialErrorCode: code });
    });
  }, [projectId, unlocked]);

  const closePrompt = useCallback(() => setPrompt(null), []);

  return { prompt, adapter, error, unlockedUntil, busy, start, lock, markLocked, closePrompt };
}
