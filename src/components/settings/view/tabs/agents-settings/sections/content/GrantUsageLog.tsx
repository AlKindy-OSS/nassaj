import { Loader2 } from 'lucide-react';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import { westernDigitsLocale } from '../../../../../../credential-switch/claudeCredentialOptions';
import { useGrantUsageLog, type GrantUsageEntry } from '../../../../../hooks/useGrantUsageLog';

type GrantUsageLogProps = {
  /** Grant unit (`claude`, `codex`, …), as the grants API names it. */
  provider: string;
  /** ADR-273: the log of this one named credential instead of the whole grant. */
  credentialId?: string;
};

function formatWhen(iso: string | null, locale: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** One grantee: name (the row header), session count, last use. */
function UsageRow({ row, locale }: { row: GrantUsageEntry; locale: string }) {
  return (
    <tr className="border-b border-border/60 last:border-b-0">
      <th scope="row" className="py-1.5 pe-3 text-start font-normal text-foreground">
        <bdi>{row.granteeUsername}</bdi>
      </th>
      <td className="py-1.5 pe-3 text-end tabular-nums text-foreground">
        {new Intl.NumberFormat(locale).format(row.sessions)}
      </td>
      <td className="py-1.5 text-end tabular-nums text-muted-foreground">{formatWhen(row.lastUsedAt, locale)}</td>
    </tr>
  );
}

function UsageTable({ items, locale }: { items: GrantUsageEntry[]; locale: string }) {
  const { t } = useTranslation('settings');
  return (
    <table className="w-full border-collapse text-[13px] leading-6">
      <thead>
        <tr className="border-b border-border text-start text-muted-foreground">
          <th scope="col" className="py-1.5 pe-3 text-start font-medium">{t('credentialGrants.usageLog.member')}</th>
          <th scope="col" className="py-1.5 pe-3 text-end font-medium">{t('credentialGrants.usageLog.sessions')}</th>
          <th scope="col" className="py-1.5 text-end font-medium">{t('credentialGrants.usageLog.lastUsed')}</th>
        </tr>
      </thead>
      <tbody>
        {items.map((row) => <UsageRow key={row.granteeUserId} row={row} locale={locale} />)}
      </tbody>
    </table>
  );
}

/**
 * T-2159: "who uses my subscription" — for the grantor, one row per member who
 * ran on their grant: how many sessions and when last. Counts only; the server
 * never returns turn content. Members whose grant was since removed stay listed
 * because this is history.
 */
export default function GrantUsageLog({ provider, credentialId }: GrantUsageLogProps) {
  const { t, i18n } = useTranslation('settings');
  const locale = westernDigitsLocale(i18n?.language);
  const { items, total, loading, error, loadMore } = useGrantUsageLog(provider, true, credentialId);
  const titleId = useId();

  return (
    <section className="space-y-2" aria-labelledby={titleId} aria-busy={loading}>
      <div className="flex items-center gap-2">
        <h4 id={titleId} className="text-[15px] font-medium leading-relaxed text-foreground">
          {t(credentialId ? 'credentialGrants.named.usageTitle' : 'credentialGrants.usageLog.title')}
        </h4>
        {loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />}
      </div>

      {error && (
        <p role="alert" className="text-[13px] leading-relaxed text-danger">{t('credentialGrants.usageLog.error')}</p>
      )}

      {!error && !loading && items.length === 0 && (
        <p className="text-[13px] leading-relaxed text-muted-foreground">{t('credentialGrants.usageLog.empty')}</p>
      )}

      {items.length > 0 && <UsageTable items={items} locale={locale} />}

      {items.length < total && (
        <button
          type="button"
          onClick={() => { void loadMore(); }}
          disabled={loading}
          className="rounded-md px-2 py-1 text-[13px] font-medium text-primary hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        >
          {t('credentialGrants.usageLog.more')}
        </button>
      )}

      <p className="text-[13px] leading-relaxed text-muted-foreground">{t('credentialGrants.usageLog.note')}</p>
    </section>
  );
}
