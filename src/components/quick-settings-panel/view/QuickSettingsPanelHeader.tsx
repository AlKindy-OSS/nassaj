import { Settings2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

type QuickSettingsPanelHeaderProps = {
  /** Id the drawer dialog points `aria-labelledby` at. */
  titleId?: string;
};

export default function QuickSettingsPanelHeader({ titleId }: QuickSettingsPanelHeaderProps) {
  const { t } = useTranslation('settings');

  return (
    <div className="border-b border-border bg-secondary p-4">
      <h3 id={titleId} className="flex items-center gap-2 text-lg font-semibold text-foreground">
        <Settings2 aria-hidden="true" className="h-5 w-5 text-muted-foreground" />
        {t('quickSettings.title')}
      </h3>
    </div>
  );
}
