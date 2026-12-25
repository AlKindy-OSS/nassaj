import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { offersFor } from '../../../../hooks/__fixtures__/harnessInstallOffers';
import { SettingsNavigationProvider } from '../SettingsNavigationContext';

import HarnessUpdatesSection from './HarnessUpdatesSection';
import ProfileSettingsTab from './profile-settings/ProfileSettingsTab';
import HarnessVersionSection from './agents-settings/sections/HarnessVersionSection';
import AgentsSettingsTab from './agents-settings/AgentsSettingsTab';
import type { AgentsSettingsTabProps } from './agents-settings/types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key:string) => key, i18n:{language:'ar'} }) }));
vi.mock('../../../auth', () => ({useAuth: () => ({user:{id:1,username:'test', role:'admin'}})}));
vi.mock('../../hooks/useHarnessAvailability', () => ({
  useHarnessAvailability: () => ({ snapshot: { enabled:['codex','claude'], default:'codex' }, saving:false, save:vi.fn() }),
}));
vi.mock('../../hooks/useHarnessBatch', () => ({
  useHarnessBatch: () => ({versions:['codex','claude'].map(provider => ({provider, installedVersion:'1.2.3'}))}),
}));
vi.mock('../../../auth/context/AuthContext', () => ({useOptionalAuth: () => ({user:{username:'test',role:'admin'}})}));
vi.mock('./profile-settings/AvatarIdentitySection', () => ({ default: () => null }));
vi.mock('./profile-settings/PasskeysSection', () => ({ default: () => null }));
vi.mock('./profile-settings/SsoSelfLinkSection', () => ({ default: () => null }));
vi.mock('./profile-settings/SteerConsentSection', () => ({ default: () => null }));
vi.mock('./profile-settings/OutboxCleanupSection', () => ({ default: () => <span>cleanup</span> }));
vi.mock('./agents-settings/sections/AgentSelectorSection', () => ({default: () => <span>agent</span>}));
vi.mock('./agents-settings/sections/AgentCategoryTabsSection', () => ({default: () => null}));
vi.mock('./agents-settings/sections/AgentCategoryContentSection', () => ({default: () => null}));
vi.mock('./agents-settings/sections/content/DelegationModeSection', () => ({default: () => <span>delegation</span>}));
vi.mock('../../../../utils/api', () => ({authenticatedFetch:async (url:string) => Response.json(url.endsWith('/install-offers') ? offersFor('linux') : {
  provider:'codex',state:'updatable',installedVersion:'1.2.3',latestVersion:'1.3.0',upToDate:false,updatable:true,
})}));
afterEach(cleanup);
it('keeps browser cleanup inside a single profile panel', () => {
  render(<ProfileSettingsTab />);
  expect(screen.getByText('cleanup').closest('[role="tabpanel"]')).toBeTruthy();
});
it('shows the shared delegation setting outside the selected agent', () => {
  render(<AgentsSettingsTab {...({providerAuthStatus:{},projects:[]} as unknown as AgentsSettingsTabProps)} />);
  expect(screen.getByText('delegation')).toBeTruthy();
});
it('retains version visibility and routes admin actions to the update center', async () => {
  const openHarnessUpdates = vi.fn();
  const navigation = {openAgentAccount:vi.fn(),openVendors:vi.fn(),openHarnessUpdates};
  render(<SettingsNavigationProvider value={navigation}><HarnessVersionSection agent="codex" /></SettingsNavigationProvider>);
  await screen.findByText('1.2.3');
  fireEvent.click(screen.getByText('maintenance.openUpdates'));
  expect(openHarnessUpdates).toHaveBeenCalledWith('codex');
  expect(screen.queryByText('harnessVersion.update')).toBeNull();
});

it('opens only the chosen agent and focuses the real admin controls', async () => {
  render(<HarnessUpdatesSection initialAgent="codex" />);
  const button = await screen.findByText('harnessVersion.update');
  expect(button.closest('#agent-update-codex')).toBe(document.activeElement);
  expect(document.getElementById('agent-update-claude')).toBeNull();
  expect(screen.queryByRole('switch')).toBeNull();
});
