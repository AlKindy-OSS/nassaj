import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  CONNECTOR_SETTINGS_PATH,
  recordConnectorStepUpOutcome,
  submitConnectorStepUp,
  type ConnectorStepUpOutcomeInput,
  type StepUpReturn,
} from '../../settings/view/tabs/connectorStepUpClient';
import {
  API_KEYS_SETTINGS_PATH,
  apiKeyStepUpIsNewest,
  handOffApiKeyStepUpReturn,
  takePendingApiKeyAction,
} from '../../settings/view/tabs/api-settings/apiKeyStepUp';
import {
  handOffProtectedRootStepUpReturn,
  protectedRootStepUpIsNewest,
  takePendingProtectedRootUnlock,
} from '../../file-tree/utils/protectedRootUnlock';

import AuthScreenLayout from './AuthScreenLayout';

/**
 * SSO step-up return. Connector (T-1939 slice 6C): the grant is scrubbed from
 * the address bar first, redeemed exactly once (StrictMode re-runs effects)
 * and never stored; the outcome code is left for the connectors tab, which
 * reopens where the member started. API key (ADR-240 D6, T-2144): when this
 * tab's newest pending step-up is an API-key action, the action and the grant
 * (or the refusal) are handed in memory to the API-keys tab, which completes
 * the create / re-enable itself so the new key is shown there once.
 * Protected root (ADR-244, T-2162): likewise handed to the file panel of the
 * page the unlock started on, which presents the grant itself.
 */
export default function OidcStepUpReturn({ result, scrubUrl }: { result: StepUpReturn; scrubUrl: () => void }) {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  const started = useRef(false);
  // A pure read, safe to repeat; the marker itself is taken once below.
  const [toProtectedRoot] = useState(() => protectedRootStepUpIsNewest());
  const [toApiKeys] = useState(() => !toProtectedRoot && apiKeyStepUpIsNewest());

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    scrubUrl();
    if (toProtectedRoot) {
      const unlock = takePendingProtectedRootUnlock();
      if (unlock) handOffProtectedRootStepUpReturn({ projectId: unlock.projectId, ...result });
      navigate(unlock?.returnPath ?? '/', { replace: true });
      return;
    }
    if (toApiKeys) {
      const action = takePendingApiKeyAction();
      if (action) handOffApiKeyStepUpReturn({ action, ...result });
      navigate(API_KEYS_SETTINGS_PATH, { replace: true });
      return;
    }
    const finish = (outcome: ConnectorStepUpOutcomeInput) => {
      recordConnectorStepUpOutcome(outcome);
      navigate(CONNECTOR_SETTINGS_PATH, { replace: true });
    };
    // A URL can only ever report a refusal; "verified" needs a 204 below.
    if ('errorCode' in result) { finish({ verified: false, code: result.errorCode }); return; }
    void submitConnectorStepUp({ method: 'oidc_grant', grant: result.grant })
      // A refused grant (expired, other browser) is not a wrong password.
      .then(outcome => finish(outcome.ok ? { verified: true } : {
        verified: false, code: outcome.code === 'step_up_failed' ? 'sso_grant_failed' : outcome.code,
      }));
  }, [navigate, result, scrubUrl, toApiKeys, toProtectedRoot]);

  return (
    <AuthScreenLayout
      title={t('connectorsSettings.stepUp.returnTitle')}
      description={t('connectorsSettings.stepUp.description')}
      footerText=""
    >
      <p role="status" className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        {t(toProtectedRoot
          ? 'common:fileTree.unlockReturning'
          : toApiKeys ? 'apiKeys.stepUp.returning' : 'connectorsSettings.stepUp.returning')}
      </p>
    </AuthScreenLayout>
  );
}
