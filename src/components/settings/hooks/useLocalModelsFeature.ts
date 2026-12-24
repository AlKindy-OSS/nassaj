import { useCallback, useEffect, useRef, useState } from 'react';

import { requestLocalModels, type LocalModelsFeature } from './useLocalModels';

const CHANGED = 'local-models-changed';

/**
 * The local models feature switch without the server list. Re-reads on
 * `local-models-changed`. `feature` stays null until a first good read, and keeps
 * the last good value when a later read fails.
 */
export function useLocalModelsFeature() {
  const [feature, setFeature] = useState<LocalModelsFeature | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++generation.current;
    try {
      const next = await requestLocalModels<LocalModelsFeature>('/settings');
      if (current === generation.current && typeof next.enabled === 'boolean') setFeature(next);
    } catch { /* status stays unknown or last known */ }
  }, []);
  useEffect(() => {
    const onChange = () => { void refresh(); };
    onChange();
    window.addEventListener(CHANGED, onChange);
    return () => {
      generation.current += 1;
      window.removeEventListener(CHANGED, onChange);
    };
  }, [refresh]);
  const setEnabled = async (enabled: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      await requestLocalModels('/settings', 'PUT', { enabled, consentVersion: feature?.requiredConsentVersion });
      await refresh();
      window.dispatchEvent(new CustomEvent(CHANGED));
    } catch {
      setFailed(true);
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  return { feature, busy, failed, setEnabled };
}
