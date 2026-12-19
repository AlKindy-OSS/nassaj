import DefaultHarnessMigrationPrompt from '../harness-choice/DefaultHarnessMigrationPrompt';
import { WhatsNewDialog } from '../version-upgrade/whatsNew/WhatsNewDialog';

/** What `useWhatsNew` reports; `settled` = the account preferences are loaded. */
export type StartupWhatsNew = {
  version: string | null;
  items: readonly string[] | null;
  dismiss: () => void;
  settled: boolean;
};

type StartupDialogsProps = {
  whatsNew: StartupWhatsNew;
  /** The running version is known (`/health` answered), so "what's new" could decide. */
  versionSettled: boolean;
};

/**
 * The dialogs that open on app start, one at a time: "what's new" first, then
 * the ONE-TIME default-agent prompt (T-2237). The prompt waits until "what's
 * new" has loaded the preferences and the version, and found nothing to show
 * or was closed, so it never opens over it or a moment before it (M2).
 */
export default function StartupDialogs({ whatsNew, versionSettled }: StartupDialogsProps) {
  if (whatsNew.version && whatsNew.items) {
    return <WhatsNewDialog version={whatsNew.version} items={whatsNew.items} onDismiss={whatsNew.dismiss} />;
  }
  if (!whatsNew.settled || !versionSettled) return null;
  return <DefaultHarnessMigrationPrompt />;
}
