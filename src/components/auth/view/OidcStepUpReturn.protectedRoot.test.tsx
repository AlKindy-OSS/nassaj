/**
 * ADR-244 (T-2162): a SSO step-up return for a protected-root unlock goes back
 * to the page it started on with the grant handed over in memory (never
 * stored); a step-up started later elsewhere still wins the return.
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
import { consumeProtectedRootStepUpReturn } from '../../file-tree/utils/protectedRootUnlock';

import OidcReturnPage from './OidcReturnPage';

const PENDING = 'nassaj:protected-root-step-up-pending';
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
          <Route path="*" element={<p>app</p>} />
        </Routes>
      </MemoryRouter>
    </StrictMode>,
  );
}

const pending = (at = Date.now()) =>
  sessionStorage.setItem(PENDING, JSON.stringify({ projectId: 'p1', returnPath: '/session/s1', at }));

beforeEach(() => { submitConnectorStepUp.mockReset(); consumeProtectedRootStepUpReturn('p1'); consumeApiKeyStepUpReturn(); });
afterEach(() => { cleanup(); sessionStorage.clear(); });

describe('protected-root SSO step-up return', () => {
  it('returns to the starting page and hands the grant over once, storing none', async () => {
    pending();
    renderAt('/auth/oidc/return?oidc_step_up=grant-xyz');
    await waitFor(() => expect(location).toBe('/session/s1'));
    expect(consumeProtectedRootStepUpReturn('p1')).toEqual({ projectId: 'p1', grant: 'grant-xyz' });
    expect(sessionStorage.getItem(PENDING)).toBeNull();
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('grant-xyz');
    expect(submitConnectorStepUp).not.toHaveBeenCalled();
  });

  it('reads a plain IdP error after a protected-root start as a refusal', async () => {
    pending();
    renderAt('/auth/oidc/return?error=access_denied');
    await waitFor(() => expect(location).toBe('/session/s1'));
    expect(consumeProtectedRootStepUpReturn('p1')).toMatchObject({ errorCode: 'provider_denied' });
  });

  it('leaves a newer API-key step-up to the API-keys tab', async () => {
    pending(Date.now() - 5000);
    sessionStorage.setItem('nassaj:api-key-step-up-pending', JSON.stringify({ action: { kind: 'create', keyName: 'K' }, at: Date.now() }));
    renderAt('/auth/oidc/return?oidc_step_up=grant-k');
    await waitFor(() => expect(location).toBe('/?settings=api'));
    expect(consumeProtectedRootStepUpReturn('p1')).toBeNull();
  });
});
