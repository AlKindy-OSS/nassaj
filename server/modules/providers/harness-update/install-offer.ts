/**
 * What this computer can do for each installable harness (ADR-276 D10): the one answer behind
 * `GET /api/providers/install-offers`, and the check `POST /:id/install` asks before anything else.
 * The page never guesses the system. Who may press a button is not decided here.
 */
import { AppError } from '@/shared/utils.js';

import { HARNESS_CAPABILITIES } from '../../../../shared/harness-capabilities.contract.js';
import {
  HARNESS_INSTALL_INFO,
  type HarnessInstallOffer,
  type HarnessInstallOffers,
  type HarnessUnavailableReason,
  type HarnessUpdateOffer,
  type InstallableHarnessId,
} from '../../../../shared/harness-install.contract.js';

import { WINDOWS_INSTALL_SOURCES } from './install-sources.js';

/** The system and processor of this server process (tests inject another). */
export interface InstallHost {
  platform: NodeJS.Platform;
  arch: string;
}

const INSTALLABLE = Object.keys(HARNESS_INSTALL_INFO) as InstallableHarnessId[];

/** Processors a Linux build exists for; a harness that is not named here chooses its own. */
const LINUX_BUILDS: Readonly<Partial<Record<InstallableHarnessId, readonly string[]>>> = Object.freeze({
  claude: ['x64', 'arm64'],
  opencode: ['x64', 'arm64'],
  dsh: ['x64'],
});

/** The vendor's own PowerShell lines (code.claude.com/docs/en/troubleshoot-install, 2026-12-25), for `folder` of the profile. */
const addToUserPath = (folder: string): string => "$currentPath = [Environment]::GetEnvironmentVariable('PATH', 'User'); "
  + `[Environment]::SetEnvironmentVariable('PATH', ("$currentPath;$env:USERPROFILE\\${folder}" -replace ';+', ';').TrimStart(';'), 'User')`;

type WindowsText = Readonly<{ command: string; note: string; pathCommand: string; update: HarnessUpdateOffer }>;

/** Texts of the harnesses with a Windows source. */
const WINDOWS_TEXT: Readonly<Partial<Record<InstallableHarnessId, WindowsText>>> = Object.freeze({
  claude: Object.freeze({
    command: 'irm https://claude.ai/install.ps1 | iex',
    note: 'Official native installer → %USERPROFILE%\\.local\\bin\\claude.exe; '
      + "Nassaj checks the published SHA-256 and Anthropic's signature first.",
    pathCommand: addToUserPath('.local\\bin'),
    update: Object.freeze({ state: 'terminal', command: 'claude update' }),
  }),
  opencode: Object.freeze({
    command: 'npm install -g @opencode/cli',
    note: 'Official program → %USERPROFILE%\\.opencode\\bin\\opencode.exe; Nassaj checks the published SHA-512 first.',
    pathCommand: addToUserPath('.opencode\\bin'),
    update: Object.freeze({ state: 'unavailable' }),
  }),
});

const unavailable = (reason: HarnessUnavailableReason, command?: string): HarnessInstallOffer =>
  ({ state: 'unavailable', reason, ...(command ? { command } : {}) });

function vendorButton(id: InstallableHarnessId): HarnessInstallOffer {
  const { command, note } = HARNESS_INSTALL_INFO[id];
  return { state: 'button', command, note, pathCommand: null };
}

/** The Windows text of `id` when Nassaj can install it there: proven on Windows, and with a source. */
function windowsText(id: InstallableHarnessId): WindowsText | undefined {
  const isReady = HARNESS_CAPABILITIES[id].windows === 'verified' && Object.hasOwn(WINDOWS_INSTALL_SOURCES, id);
  return isReady ? WINDOWS_TEXT[id] : undefined;
}

function windowsOffer(id: InstallableHarnessId, arch: string): HarnessInstallOffer {
  const text = windowsText(id);
  if (!text) return unavailable('not_ready_on_windows');
  if (arch !== 'x64') return unavailable('no_build_for_processor');
  return { state: 'button', command: text.command, note: text.note, pathCommand: text.pathCommand };
}

/** macOS has no supported server; what works there without Nassaj keeps its command. */
function macosOffer(id: InstallableHarnessId): HarnessInstallOffer {
  const { macosInstall } = HARNESS_CAPABILITIES[id];
  if (macosInstall === 'button') return vendorButton(id);
  return unavailable('not_supported_on_macos', macosInstall === 'command' ? HARNESS_INSTALL_INFO[id].command : undefined);
}

/** The install offer of one harness on `host`. */
export function installOfferFor(id: InstallableHarnessId, host: InstallHost = process): HarnessInstallOffer {
  if (host.platform === 'win32') return windowsOffer(id, host.arch);
  if (host.platform === 'darwin') return macosOffer(id);
  const hasBuild = LINUX_BUILDS[id]?.includes(host.arch) ?? true;
  return hasBuild ? vendorButton(id) : unavailable('no_build_for_processor');
}

function updateOfferFor(id: InstallableHarnessId, host: InstallHost): HarnessUpdateOffer {
  if (host.platform !== 'win32') return { state: 'button' };
  return windowsText(id)?.update ?? { state: 'unavailable' };
}

const systemOf = (platform: NodeJS.Platform): HarnessInstallOffers['system'] => {
  if (platform === 'win32') return 'windows';
  return platform === 'darwin' ? 'macos' : 'linux';
};

/** The whole answer of `GET /api/providers/install-offers`. */
export function installOffers(host: InstallHost = process): HarnessInstallOffers {
  const entries = INSTALLABLE.map((id) => [id, { install: installOfferFor(id, host), update: updateOfferFor(id, host) }] as const);
  return { system: systemOf(host.platform), harnesses: Object.fromEntries(entries) as HarnessInstallOffers['harnesses'] };
}

/** Refuses with 409 what the offer does not offer. */
export function assertInstallOffered(id: InstallableHarnessId, host: InstallHost = process): void {
  const offer = installOfferFor(id, host);
  if (offer.state === 'button') return;
  throw new AppError('This harness cannot be installed on this computer.', {
    code: 'HARNESS_INSTALL_UNAVAILABLE', statusCode: 409, details: { reason: offer.reason },
  });
}
