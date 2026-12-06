import { useMemo } from 'react';

import {
  startConnectorOidcStepUp,
  submitConnectorPasskeyStepUp,
  submitConnectorStepUp,
  type ConnectorReturnView,
} from './connectorStepUpClient';
import StepUpDialog, { type StepUpDialogProps } from './StepUpDialog';

type Props = Omit<StepUpDialogProps, 'adapter' | 'methods' | 'title' | 'description'> & {
  /** Connector view to reopen after an IdP round trip. */
  returnView: ConnectorReturnView;
};

/**
 * Connector recent-auth step-up (T-1939 slice 6C): the shared StepUpDialog
 * presenting its evidence to POST /api/connectors/owner-session/step-up.
 * `onVerified` follows a 204 (the recent-auth window is open; refetch
 * readiness); `onVerifiedAfterClose` a 204 that landed after Cancel.
 */
export default function ConnectorStepUpDialog({ returnView, ...props }: Props) {
  const adapter = useMemo(() => ({
    submitPassword: (password: string) => submitConnectorStepUp({ method: 'password', password }),
    submitPasskey: submitConnectorPasskeyStepUp,
    startSso: (signal: AbortSignal) => startConnectorOidcStepUp(returnView, { signal }),
  }), [returnView]);
  return <StepUpDialog {...props} adapter={adapter} />;
}
