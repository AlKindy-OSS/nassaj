/**
 * ADR-240 D6 (T-2144): a SSO step-up return for an API-key action goes back
 * to the API-keys tab with the grant handed over in memory (never stored);
 * a connector step-up started later still wins the return.
 */
import { StrictMode } from 'react';
import type { ReactNode } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ loginWithOidcCode: vi.fn() }) }));
const submitConnectorStepUp = vi.fn();
vi.mock('../../settings/view/tabs/connectorStepUpClient', async importOriginal => ({
  ...await importOriginal<typeof import('../../settings/view/tabs/connectorStepUpClient')>(),
  submitConnectorStepUp: (...args: unknown[]) => submitConnectorStepUp(...args),
}));
vi.mock('./AuthScreenLayout', () => ({
  default: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

import { consumeApiKeyStepUpReturn } from '../../settings/view/tabs/api-settings/apiKeyStepUp';

import OidcReturnPage from './OidcReturnPage';

const PENDING = 'nassaj:api-key-step-up-pending';
let location = '';
function LocationProbe() {
  const current = useLocation();
  location = `${current.pathname}${current.search}`;
  return null;
}

function renderAt(url: string) {
  return render(
    <StrictMode>
      <MemoryRouter initialEntries={[url]}>
        <LocationProbe />
        <Routes>
          <Route path="/auth/oidc/return" element={<OidcReturnPage />} />
          <Route path="/" element={<p>app-home</p>} />
        </Routes>
      </MemoryRouter>
    </StrictMode>,
  );
}

const pending = (at = Date.now()) =>
  sessionStorage.setItem(PENDING, JSON.stringify({ action: { kind: 'create', keyName: 'Deploy' }, at }));

beforeEach(() => { submitConnectorStepUp.mockReset(); consumeApiKeyStepUpReturn(); });
afterEach(() => { cleanup(); sessionStorage.clear(); });

describe('API-key SSO step-up return', () => {
  it('hands the action and grant to the API-keys tab once, and stores no grant', async () => {
    pending();
    renderAt('/auth/oidc/return?oidc_step_up=grant-xyz');
    await waitFor(() => expect(location).toBe('/?settings=api'));
    expect(consumeApiKeyStepUpReturn()).toEqual({ action: { kind: 'create', keyName: 'Deploy' }, grant: 'grant-xyz' });
    expect(sessionStorage.getItem(PENDING)).toBeNull();
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('grant-xyz');
    expect(submitConnectorStepUp).not.toHaveBeenCalled();
  });

  it('hands over the refusal code from the error return', async () => {
    pending();
    renderAt('/auth/oidc/return?oidc_step_up_error=oidc_step_up_identity_mismatch');
    await waitFor(() => expect(location).toBe('/?settings=api'));
    expect(consumeApiKeyStepUpReturn())
      .toEqual({ action: { kind: 'create', keyName: 'Deploy' }, errorCode: 'oidc_step_up_identity_mismatch' });
  });

  it('reads a plain IdP error after an API-key start as a refusal', async () => {
    pending();
    renderAt('/auth/oidc/return?error=access_denied');
    await waitFor(() => expect(location).toBe('/?settings=api'));
    expect(consumeApiKeyStepUpReturn()).toMatchObject({ errorCode: 'provider_denied' });
  });

  it('leaves a newer connector step-up to the connectors tab', async () => {
    pending(Date.now() - 5000);
    sessionStorage.setItem('nassaj:connector-step-up-pending', JSON.stringify({ view: 'accounts', at: Date.now() }));
    submitConnectorStepUp.mockResolvedValue({ ok: true });
    renderAt('/auth/oidc/return?oidc_step_up=grant-c');
    await waitFor(() => expect(location).toBe('/?settings=connectors'));
    expect(consumeApiKeyStepUpReturn()).toBeNull();
  });
});
