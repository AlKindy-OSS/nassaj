

import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Languages } from 'lucide-react';

import { languages } from '../../../i18n/languages';

type LanguageSelectorProps = {
  compact?: boolean;
  /** Compact row surface, so the row matches its host's sibling rows (B-1973). */
  rowClassName?: string;
};

const DEFAULT_COMPACT_ROW_CLASS = 'flex items-center justify-between rounded-lg bg-secondary p-3';

/**
 * Language Selector Component
 *
 * A dropdown component for selecting the application language.
 * Automatically updates the i18n language and persists to localStorage.
 *
 * Props:
 * @param {boolean} compact - If true, uses compact style (default: false)
 * @param {string} rowClassName - Compact row surface supplied by the host
 */
export default function LanguageSelector({ compact = false, rowClassName }: LanguageSelectorProps) {
  const { i18n, t } = useTranslation('settings');
  const selectId = useId();

  const handleLanguageChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const newLanguage = event.target.value;
    i18n.changeLanguage(newLanguage);
  };

  // Compact style for QuickSettingsPanel
  if (compact) {
    return (
      <div className={rowClassName ?? DEFAULT_COMPACT_ROW_CLASS}>
        <label htmlFor={selectId} className="flex items-center gap-2 text-sm text-foreground">
          <Languages className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {t('account.language')}
        </label>
        <select
          id={selectId}
          value={i18n.language}
          onChange={handleLanguageChange}
          className="w-[100px] rounded-lg border border-input bg-card p-2 text-sm text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          {languages.map((lang) => (
            <option key={lang.value} value={lang.value}>
              {lang.nativeName}
            </option>
          ))}
        </select>
      </div>
    );
  }

  // Full style for Settings page
  return (
    <div className="flex items-center justify-between px-4 py-3.5">
      <div>
        <label htmlFor={selectId} className="block text-sm font-medium text-foreground">
          {t('account.languageLabel')}
        </label>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {t('account.languageDescription')}
        </div>
      </div>
      <select
        id={selectId}
        value={i18n.language}
        onChange={handleLanguageChange}
        className="w-36 rounded-lg border border-input bg-card p-2 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary"
      >
        {languages.map((lang) => (
          <option key={lang.value} value={lang.value}>
            {lang.nativeName}
          </option>
        ))}
      </select>
    </div>
  );
}
