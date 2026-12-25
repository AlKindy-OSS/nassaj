import { useEffect, useRef, type ReactNode } from 'react';
import { AlertTriangle, Check, LogIn, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  HARNESS_INSTALL_INFO,
  type HarnessInstallOffers,
  type InstallableHarnessId,
} from '../../../../../../../../shared/harness-install.contract';
import type { HarnessSuppliedAck } from '../../../../../../../../shared/harness-update.contract';
import type { HarnessInstallState } from '../../../../../../../hooks/useHarnessInstall';
import type { HarnessOffersState } from '../../../../../../../hooks/useHarnessInstallOffers';
import { Button } from '../../../../../../../shared/view/ui';
import { isolateLtrRuns } from '../../../../../../../utils/isolateLtrRuns';
import SettingsCard from '../../../../SettingsCard';

import HarnessCommandLine from './HarnessCommandLine';
import HarnessInstallProgress, { HarnessInstallButton } from './HarnessInstallControl';

const NOTE_CLASS = 'text-[13px] leading-relaxed text-muted-foreground';
const TEXT_CLASS = 'text-[13px] leading-relaxed text-foreground';

type Install = {
  state: HarnessInstallState;
  start: (acks?: HarnessSuppliedAck[]) => Promise<void>;
  cancel: () => void;
};

type Props = {
  provider: InstallableHarnessId;
  install: Install;
  offers: HarnessOffersState & { reload: () => void };
  canInstall: boolean;
  /** Opens the sign-in; absent when this agent has none or is signed in already. */
  onSignIn?: () => void;
};

/** The missing-CLI note of this system; the server's own text covers a system we have no wording for. */
function useInstallNote(provider: InstallableHarnessId, system: HarnessInstallOffers['system'], fallback: string) {
  const { t } = useTranslation('settings');
  const key = system === 'windows' ? 'windowsNote' : 'note';
  return t(`harnessInstall.info.${provider}.${key}`, { defaultValue: fallback });
}

function InstallOffer({ provider, system, offer, install, canInstall }: Pick<Props, 'provider' | 'install' | 'canInstall'> & {
  system: HarnessInstallOffers['system'];
  offer: Extract<HarnessInstallOffers['harnesses'][InstallableHarnessId]['install'], { state: 'button' }>;
}) {
  const { t } = useTranslation('settings');
  const note = useInstallNote(provider, system, offer.note);
  return (
    <>
      <HarnessCommandLine command={offer.command}>
        {canInstall && <HarnessInstallButton provider={provider} state={install.state} onStart={() => void install.start()} />}
      </HarnessCommandLine>
      {note && <p className={NOTE_CLASS}>{isolateLtrRuns(note)}</p>}
      {canInstall
        ? <HarnessInstallProgress provider={provider} state={install.state} system={system} onConfirm={(acks) => void install.start(acks)} onCancel={install.cancel} />
        : <p className={TEXT_CLASS}>{t('harnessInstall.whoCanInstall')}</p>}
    </>
  );
}

/** The body under "… is not installed": exactly what the server's offer says, or that we do not know it. */
function MissingBody({ provider, offers, install, canInstall }: Omit<Props, 'onSignIn'>) {
  const { t } = useTranslation('settings');
  if (offers.status === 'loading') return <p role="status" className={NOTE_CLASS}>{t('harnessInstall.offer.loading')}</p>;
  if (offers.status === 'failed') {
    return (
      <>
        <p role="alert" className={TEXT_CLASS}>{t('harnessInstall.offer.failed')}</p>
        <Button type="button" size="sm" variant="outline" onClick={offers.reload}>
          <RefreshCw className="me-2 h-4 w-4" aria-hidden />{t('harnessInstall.retry')}
        </Button>
      </>
    );
  }
  const offer = offers.offers.harnesses[provider].install;
  if (offer.state === 'button') {
    return <InstallOffer provider={provider} system={offers.offers.system} offer={offer} install={install} canInstall={canInstall} />;
  }
  return (
    <>
      <p className={TEXT_CLASS}>{t(`harnessInstall.unavailable.${offer.reason}`)}</p>
      {offer.command && (
        <>
          <p className={TEXT_CLASS}>{t('harnessInstall.manualCommand')}</p>
          <HarnessCommandLine command={offer.command} />
        </>
      )}
    </>
  );
}

/** After the install: the version, then signing in, then the command for a terminal outside Nassaj. */
function InstalledBody({ provider, offers, install, onSignIn }: Omit<Props, 'canInstall'>) {
  const { t } = useTranslation('settings');
  const heading = useRef<HTMLParagraphElement>(null);
  // The pressed button is gone; hand its focus to the result unless the reader moved elsewhere.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body) heading.current?.focus({ preventScroll: true });
  }, []);
  const offer = offers.offers?.harnesses[provider].install;
  const pathCommand = offer?.state === 'button' ? offer.pathCommand : null;
  return (
    <>
      <p ref={heading} tabIndex={-1} role="status" className="flex items-start gap-2 text-sm font-medium text-foreground outline-none">
        <Check className="mt-0.5 h-4 w-4 flex-shrink-0 text-success" aria-hidden />
        <span>
          {t('harnessInstall.succeeded')}
          {install.state.version && <>{' '}{t('harnessInstall.version')} <bdi dir="ltr" className="font-mono">{install.state.version}</bdi></>}
        </span>
      </p>
      {onSignIn && (
        <div className="space-y-2">
          <p className={TEXT_CLASS}>{t('harnessInstall.nextSignIn')}</p>
          <Button type="button" size="sm" onClick={onSignIn}>
            <LogIn className="me-2 h-4 w-4 rtl:-scale-x-100" aria-hidden />{t('agents.login.button')}
          </Button>
        </div>
      )}
      {pathCommand && (
        <div className="space-y-2">
          <p className={NOTE_CLASS}>{t('harnessInstall.pathCommand')}</p>
          <HarnessCommandLine command={pathCommand} wrap />
        </div>
      )}
      <HarnessInstallProgress provider={provider} state={install.state} />
    </>
  );
}

/**
 * The install card of one agent, on every system (T-2062, ADR-276 D10).
 *
 * صندوق نبرة `warning` (v3 §2.4): «الثنائية غائبة عن الخادم» ليس سطراً في تدفّق
 * البطاقة — هو الشرط الذي يجعل كل ما تحته بلا أثر. وبعد التثبيت يبقى الصندوق نفسه
 * بنبرة النجاح ليحمل الخطوة التالية بدل أن يختفي.
 */
export default function HarnessInstallCard(props: Props): ReactNode {
  const { t } = useTranslation('settings');
  const { provider, install } = props;
  if (install.state.status === 'succeeded') {
    return <SettingsCard tone="success"><div className="space-y-3"><InstalledBody {...props} /></div></SettingsCard>;
  }
  return (
    <SettingsCard tone="warning">
      <div className="space-y-2">
        <p className="flex items-start gap-2 text-sm font-medium text-warning">
          <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden="true" />
          {t(`harnessInstall.info.${provider}.label`, { defaultValue: HARNESS_INSTALL_INFO[provider].label })}
        </p>
        <MissingBody {...props} />
      </div>
    </SettingsCard>
  );
}
