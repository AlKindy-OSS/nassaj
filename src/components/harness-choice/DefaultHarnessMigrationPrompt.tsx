/**
 * DefaultHarnessMigrationPrompt — ONE-TIME MIGRATION PROMPT (T-2237).
 *
 * REMOVE ONLY once the server marker below is confirmed present on every fleet
 * node (check the nodes; a version number alone does not prove the owner chose).
 * Then delete this file, its test, its mount in `StartupDialogs.tsx` and the
 * `harnessAvailability.defaultPrompt` i18n keys. The server marker
 * (`harness_availability.default_confirmed.v1`) and onboarding's
 * `confirmDefault` may stay; they are inert without this prompt.
 *
 * Why it exists: T-2236 made the server default agent start every new chat for
 * every member. Nodes that update to that release never chose it, so the owner
 * is asked once. After the choice the server stores the marker and no browser
 * of this node shows the prompt again. A node set up through onboarding stores
 * the same marker there and never shows it.
 *
 * Shown to the owner only: `PUT /api/harness-availability` is
 * `requireRole('owner')`. It waits for a live server answer, so a cached or
 * missing answer never opens it.
 *
 * No "later" (M3): before a failed save, Esc and an outside click do nothing;
 * the owner answers with «اعتماد». After a failure, «إغلاق» (and Esc / outside
 * click) hides it for this page visit only, beside «اعتماد» to retry.
 */
import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { BodyAxisId } from '../../../shared/harness-availability.contract';
import { sortByHarnessOrder } from '../../../shared/harnessOrder';
import { Alert, AlertDescription } from '../../shared/view/ui';
import { Button } from '../../shared/view/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../shared/view/ui/Dialog';
import { useAuth } from '../auth';
import { useHarnessAvailability, type HarnessSaveFailure } from '../settings/hooks/useHarnessAvailability';

import { disabledOf } from './harnessChoice';
import HarnessChoiceList from './HarnessChoiceList';
import { harnessSaveFailureKey } from './harnessSaveFailure';

function OwnerPrompt() {
  const { t } = useTranslation('settings');
  const { snapshot, saving, save } = useHarnessAvailability();
  const [picked, setPicked] = useState<BodyAxisId | null>(null);
  const [postponed, setPostponed] = useState(false);
  const [failure, setFailure] = useState<HarnessSaveFailure | null>(null);

  if (snapshot.source !== 'live' || snapshot.defaultConfirmed || postponed) return null;
  const chosen = picked !== null && snapshot.enabled.includes(picked) ? picked : snapshot.default;

  const confirm = async () => {
    if (chosen === null) return;
    setFailure(await save({ disabled: disabledOf(snapshot.enabled), defaultHarness: chosen, confirmDefault: true }));
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next && failure) setPostponed(true); }}>
      <DialogContent
        layerClassName="z-[10040]"
        className="w-[calc(100%-2rem)] max-w-md p-5"
        data-testid="default-harness-migration-prompt"
      >
        <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
          {t('harnessAvailability.defaultPrompt.title')}
        </DialogTitle>
        <DialogDescription className="mt-1 text-sm leading-relaxed text-muted-foreground">
          {t('harnessAvailability.defaultPrompt.description')}
        </DialogDescription>
        <div className="mt-4 max-h-[50vh] overflow-y-auto">
          <HarnessChoiceList
            ids={sortByHarnessOrder(snapshot.enabled)}
            enabled={snapshot.enabled}
            defaultHarness={chosen}
            legend={t('harnessAvailability.defaultLabel')}
            busy={saving}
            onDefaultChange={setPicked}
          />
        </div>
        {failure && (
          <Alert variant="destructive" className="mt-4">
            <AlertTriangle />
            <AlertDescription>{t(harnessSaveFailureKey(failure))}</AlertDescription>
          </Alert>
        )}
        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          {failure && (
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => setPostponed(true)}>
              {t('harnessAvailability.defaultPrompt.close')}
            </Button>
          )}
          <Button type="button" size="sm" disabled={saving || chosen === null} onClick={() => void confirm()}>
            {t('harnessAvailability.defaultPrompt.confirm')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Owner-only, once per node; renders nothing for anyone else. */
export default function DefaultHarnessMigrationPrompt() {
  const { user } = useAuth();
  if (user?.role !== 'owner') return null;
  return <OwnerPrompt />;
}
