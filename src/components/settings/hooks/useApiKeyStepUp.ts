/**
 * API-key step-up orchestration (ADR-240 D6, T-2144).
 *
 * `run(action)` tries the create / re-enable once without evidence; the
 * server's `step_up_required` / `sso_step_up_required` refusal opens the
 * step-up dialog with the methods it offered, and every other refusal becomes
 * `actionError`. The dialog's evidence goes only into the retried request
 * body. On mount, an action resumed after a SSO round trip is completed with
 * its one-time grant (or its refusal is shown).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  asPasskeyResult,
  collectPasskeyStepUp,
  type ConnectorStepUpResult,
} from '../view/tabs/connectorStepUpClient';
import {
  consumeApiKeyStepUpReturn,
  runApiKeyAction,
  startApiKeyOidcStepUp,
  STEP_UP_PROMPT_CODES,
  type ApiKeyAction,
  type ApiKeyActionResult,
} from '../view/tabs/api-settings/apiKeyStepUp';
import type { StepUpDialogAdapter } from '../view/tabs/StepUpDialog';

export type ApiKeyStepUpPrompt = {
  action: ApiKeyAction;
  methods: readonly string[] | null;
  initialErrorCode: string | null;
};
export type ApiKeyActionError = { code: string; retryAfterSeconds?: number };
type Succeeded = (action: ApiKeyAction, result: Extract<ApiKeyActionResult, { ok: true }>) => Promise<void> | void;

const promptMethods = (result: Extract<ApiKeyActionResult, { ok: false }>): readonly string[] | null =>
  result.methods ?? (result.code === 'sso_step_up_required' ? ['oidc_grant'] : null);

export function useApiKeyStepUp(onSucceeded: Succeeded) {
  const [prompt, setPrompt] = useState<ApiKeyStepUpPrompt | null>(null);
  const [actionError, setActionError] = useState<ApiKeyActionError | null>(null);
  const succeeded = useRef(onSucceeded);
  useEffect(() => { succeeded.current = onSucceeded; });

  const refuse = useCallback((result: Extract<ApiKeyActionResult, { ok: false }>) => {
    setActionError(result.retryAfterSeconds
      ? { code: result.code, retryAfterSeconds: result.retryAfterSeconds }
      : { code: result.code });
  }, []);

  const run = useCallback(async (action: ApiKeyAction) => {
    setActionError(null);
    const result = await runApiKeyAction(action);
    if (result.ok) { await succeeded.current(action, result); return; }
    if (STEP_UP_PROMPT_CODES.has(result.code)) {
      setPrompt({ action, methods: promptMethods(result), initialErrorCode: null });
      return;
    }
    refuse(result);
  }, [refuse]);

  const action = prompt?.action ?? null;
  const adapter = useMemo<StepUpDialogAdapter | null>(() => {
    if (!action) return null;
    const finish = async (pending: Promise<ApiKeyActionResult>): Promise<ConnectorStepUpResult> => {
      const result = await pending;
      if (!result.ok) return result;
      // Close here, not only from the dialog: the tab's reload after success
      // remounts the dialog, which would then drop its own onVerified.
      setPrompt(null);
      await succeeded.current(action, result);
      return { ok: true };
    };
    return {
      submitPassword: password => finish(runApiKeyAction(action, { method: 'password', password })),
      submitPasskey: async () => {
        const collected = await collectPasskeyStepUp('api_key_mint');
        if (!collected.ok) return collected;
        return asPasskeyResult(await finish(runApiKeyAction(action, collected.evidence)));
      },
      startSso: signal => startApiKeyOidcStepUp(action, { signal }),
    };
  }, [action]);

  // Back from the IdP: finish the action with the grant, or show the refusal.
  useEffect(() => {
    const returned = consumeApiKeyStepUpReturn();
    if (!returned) return;
    if ('errorCode' in returned) {
      setPrompt({ action: returned.action, methods: ['oidc_grant'], initialErrorCode: returned.errorCode });
      return;
    }
    void runApiKeyAction(returned.action, { method: 'oidc_grant', grant: returned.grant }).then(async result => {
      if (result.ok) { await succeeded.current(returned.action, result); return; }
      // A refused grant (expired, replayed, other browser) is not a wrong password.
      const code = result.code === 'step_up_failed' ? 'sso_grant_failed' : result.code;
      setPrompt({ action: returned.action, methods: result.methods ?? ['oidc_grant'], initialErrorCode: code });
    });
  }, []);

  const closePrompt = useCallback(() => setPrompt(null), []);
  const clearActionError = useCallback(() => setActionError(null), []);

  return { prompt, adapter, actionError, run, closePrompt, clearActionError };
}
