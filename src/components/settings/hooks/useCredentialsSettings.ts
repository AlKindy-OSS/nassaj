/**
 * Hook for Nassaj API key management (api-settings tab).
 *
 * GitHub PAT credentials were extracted into useGithubCredentials (ADR-076
 * Wave-1b, 2026-07-28) so each hook owns a single data domain.
 */
import { useCallback, useEffect, useState } from 'react';
import { authenticatedFetch } from '../../../utils/api';
import type {
  ApiKeyItem,
  ApiKeysResponse,
  CreatedApiKey,
} from '../view/tabs/api-settings/types';
import { copyTextToClipboard } from '../../../utils/clipboard';
import { confirmDialog } from '../../../shared/dialogs/dialogService';
import { disableApiKey, type ApiKeyAction, type ApiKeyActionResult } from '../view/tabs/api-settings/apiKeyStepUp';

import { useApiKeyStepUp } from './useApiKeyStepUp';

type UseCredentialsSettingsArgs = {
  confirmDeleteApiKeyText: string;
};

const getApiError = (payload: { error?: string } | undefined, fallback: string) => (
  payload?.error || fallback
);

export function useCredentialsSettings({
  confirmDeleteApiKeyText,
}: UseCredentialsSettingsArgs) {
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [showNewKeyForm, setShowNewKeyForm] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<CreatedApiKey | null>(null);

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      const response = await authenticatedFetch('/api/settings/api-keys');
      const payload = await response.json() as ApiKeysResponse;
      setApiKeys(payload.apiKeys || []);
    } catch (error) {
      console.error('Error fetching API keys:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  // ADR-240 D6: create and re-enable need step-up; the hook runs the
  // request, the dialog and the SSO resume, and reports success here.
  const onActionSucceeded = useCallback(async (
    action: ApiKeyAction,
    result: Extract<ApiKeyActionResult, { ok: true }>,
  ) => {
    if (action.kind === 'create') {
      if (result.apiKey) setNewlyCreatedKey(result.apiKey);
      setNewKeyName('');
      setShowNewKeyForm(false);
    }
    await fetchData();
  }, [fetchData]);
  const stepUp = useApiKeyStepUp(onActionSucceeded);
  const { run: runAction } = stepUp;

  const createApiKey = useCallback(async () => {
    const keyName = newKeyName.trim();
    if (keyName) await runAction({ kind: 'create', keyName });
  }, [newKeyName, runAction]);

  const deleteApiKey = useCallback(async (keyId: string) => {
    if (!(await confirmDialog({ message: confirmDeleteApiKeyText, tone: 'danger' }))) {
      return;
    }

    try {
      const response = await authenticatedFetch(`/api/settings/api-keys/${keyId}`, {
        method: 'DELETE',
      });

      if (!response.ok) {
        const payload = await response.json() as ApiKeysResponse;
        console.error('Error deleting API key:', getApiError(payload, 'Failed to delete API key'));
        return;
      }

      await fetchData();
    } catch (error) {
      console.error('Error deleting API key:', error);
    }
  }, [confirmDeleteApiKeyText, fetchData]);

  /** Disabling needs no step-up; re-enabling a disabled key does. */
  const toggleApiKey = useCallback(async (keyId: string, isActive: boolean) => {
    if (!isActive) {
      await runAction({ kind: 'reEnable', keyId: String(keyId) });
      return;
    }
    try {
      const response = await disableApiKey(String(keyId));
      if (!response.ok) {
        const payload = await response.json() as ApiKeysResponse;
        console.error('Error toggling API key:', getApiError(payload, 'Failed to toggle API key'));
        return;
      }
      await fetchData();
    } catch (error) {
      console.error('Error toggling API key:', error);
    }
  }, [fetchData, runAction]);

  const copyToClipboard = useCallback(async (text: string, id: string) => {
    try {
      await copyTextToClipboard(text);
      setCopiedKey(id);
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch (error) {
      console.error('Failed to copy to clipboard:', error);
    }
  }, []);

  const dismissNewlyCreatedKey = useCallback(() => {
    setNewlyCreatedKey(null);
  }, []);

  const { clearActionError } = stepUp;
  const cancelNewApiKeyForm = useCallback(() => {
    setShowNewKeyForm(false);
    setNewKeyName('');
    clearActionError();
  }, [clearActionError]);

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  return {
    apiKeys,
    loading,
    showNewKeyForm,
    setShowNewKeyForm,
    newKeyName,
    setNewKeyName,
    copiedKey,
    newlyCreatedKey,
    createApiKey,
    deleteApiKey,
    toggleApiKey,
    copyToClipboard,
    dismissNewlyCreatedKey,
    cancelNewApiKeyForm,
    stepUp,
  };
}
