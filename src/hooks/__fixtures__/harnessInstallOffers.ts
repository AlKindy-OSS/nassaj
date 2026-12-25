import {
  HARNESS_INSTALL_INFO,
  type HarnessInstallOffer,
  type HarnessInstallOffers,
  type HarnessUpdateOffer,
  type InstallableHarnessId,
} from '../../../shared/harness-install.contract';

type Entry = { install: HarnessInstallOffer; update: HarnessUpdateOffer };

export const WINDOWS_CLAUDE_COMMAND = 'irm https://claude.ai/install.ps1 | iex';
export const WINDOWS_PATH_COMMAND = '[Environment]::SetEnvironmentVariable("Path", "$env:USERPROFILE\\.local\\bin", "User")';

/** Test answers of GET /api/providers/install-offers, one per system (ADR-276 D10 table). */
export function offersFor(system: HarnessInstallOffers['system'], over: Partial<Record<InstallableHarnessId, Partial<Entry>>> = {}): HarnessInstallOffers {
  const linux = (id: InstallableHarnessId): Entry => ({
    install: { state: 'button', command: HARNESS_INSTALL_INFO[id].command, note: HARNESS_INSTALL_INFO[id].note, pathCommand: null },
    update: { state: 'button' },
  });
  const entry = (id: InstallableHarnessId): Entry => {
    if (system === 'windows') {
      return id === 'claude'
        ? {
          install: { state: 'button', command: WINDOWS_CLAUDE_COMMAND, note: 'server note', pathCommand: WINDOWS_PATH_COMMAND },
          update: { state: 'terminal', command: 'claude update' },
        }
        : { install: { state: 'unavailable', reason: 'not_ready_on_windows' }, update: { state: 'unavailable' } };
    }
    if (system === 'linux' || id === 'codex' || id === 'antigravity') return linux(id);
    return {
      install: { state: 'unavailable', reason: 'not_supported_on_macos', ...(id === 'dsh' ? {} : { command: HARNESS_INSTALL_INFO[id].command }) },
      update: { state: 'button' },
    };
  };
  const harnesses = {} as Record<InstallableHarnessId, Entry>;
  for (const id of Object.keys(HARNESS_INSTALL_INFO) as InstallableHarnessId[]) harnesses[id] = { ...entry(id), ...over[id] };
  return { system, harnesses };
}
