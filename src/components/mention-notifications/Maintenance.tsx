import { AlertTriangle, Check, CheckCheck, CheckCircle, ChevronDown, Wrench, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button, Dialog, DialogContent, DialogTitle } from '../../shared/view/ui';
import { authenticatedFetch } from '../../utils/api';
import { getIdentityBarrierSnapshot, subscribeIdentityBarrier } from '../auth/accountIdentityBarrier';
import { useOptionalAuth } from '../auth/context/AuthContext';

type Incident = {
  id: string; title: string; detail: string; kind: string; createdAt: string; read: boolean;
  severity: 'critical' | 'warning' | 'info' | 'success';
  status: 'open' | 'resolved' | 'info';
};
type Page = { items: Incident[]; unreadCount: number };
type Feed = { scope: string; page?: Page; failed?: boolean; denied?: boolean; lastSync?: Date };
const endpoint = '/api/maintenance/notifications';
const filters = ['all', 'unread', 'open', 'resolved'] as const;
const Maintenance = createContext<{ count: number; open: (button: HTMLButtonElement) => void } | null>(null);

function useFeed(scope: string) {
  const [feed, setFeed] = useState<Feed>({ scope });
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async (ids?: string[]) => {
    if (!scope || (request.current && !ids)) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    try {
      if (ids) {
        const result = await authenticatedFetch(endpoint + '/read', {
          method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
        });
        if (signal.aborted) return;
        if (result.status === 403 || result.status === 401) return setFeed({ scope, denied: true });
        if (!result.ok) throw new Error();
      }
      const response = await authenticatedFetch(endpoint, { signal, cache: 'no-store' });
      if (signal.aborted) return;
      if (response.status === 403 || response.status === 401) return setFeed({ scope, denied: true });
      if (!response.ok) throw new Error();
      const page: Page = await response.json();
      if (!Array.isArray(page.items)) throw new Error();
      if (!signal.aborted) setFeed({ scope, page, lastSync: new Date() });
    } catch {
      if (!signal.aborted) setFeed(last => ({ ...(last.scope === scope ? last : { scope }), failed: true }));
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [scope]);
  useEffect(() => {
    setFeed({ scope });
    if (!scope) return;
    const sync = () => { void refresh(); };
    sync();
    const timer = setInterval(sync, 60_000);
    window.addEventListener('online', sync);
    window.addEventListener('focus', sync);
    return () => {
      clearInterval(timer);
      request.current?.abort();
      request.current = null;
      window.removeEventListener('online', sync);
      window.removeEventListener('focus', sync);
    };
  }, [refresh, scope]);
  return { feed: feed.scope === scope ? feed : { scope } as Feed, refresh };
}

const updateSteps = new Set([
  'update_leftovers_pruned', 'system_restart_triggered', 'update_auto_activate_attempt', 'update_consent_recorded',
]);

function batchKind(item: Incident) {
  if (item.status !== 'info' || item.severity !== 'info') return null;
  if (item.kind === 'harness_monitor_available') return 'agentUpdates';
  return updateSteps.has(item.kind) ? 'maintenanceSteps' : null;
}

// Only adjacent routine notices in a five-minute window share a summary.
function batches(items: Incident[]) {
  const result: Incident[][] = [];
  for (const item of items) {
    const previous = result[result.length - 1];
    const first = previous?.[0];
    const kind = batchKind(item);
    if (previous && first && kind && batchKind(first) === kind &&
        Math.abs(Date.parse(first.createdAt) - Date.parse(item.createdAt)) <= 300_000) {
      previous.push(item);
    } else result.push([item]);
  }
  return result;
}

type Mark = (ids: string[]) => void;

function ReadButton({ items, mark }: { items: Incident[]; mark: Mark }) {
  const { t } = useTranslation('settings');
  const ids = items.filter(item => !item.read).map(item => item.id);
  if (!ids.length) return null;
  const Icon = items.length > 1 ? CheckCheck : Check;
  const label = t(items.length > 1 ? 'maintenance.markGroup' : 'maintenance.markRead');
  return (
    <Button variant="ghost" title={label} aria-label={label + ' · ' + items[0].title + ' · ' + items[0].detail} className="size-11 shrink-0 p-0 text-muted-foreground focus-visible:ring-inset"
      onClick={() => mark(ids)}>
      <Icon aria-hidden /><span className="sr-only">{label}</span>
    </Button>
  );
}

function IncidentDetails({ items, mark }: { items: Incident[]; mark: Mark }) {
  const { t, i18n } = useTranslation('settings');
  return (
    <div className="divide-y divide-border bg-muted/40 text-xs">
      {items.map(item => (
        <div key={item.id} className="flex items-center ps-4">
          <div className="min-w-0 flex-1 py-2 pe-3">
            <div className={item.read ? '' : 'font-semibold'}><bdi>{item.title}</bdi> · <bdi>{item.detail}</bdi></div>
            <div className="mt-1 text-muted-foreground">
              {t('maintenance.' + item.status)} · <time dateTime={item.createdAt}>
                {new Date(item.createdAt).toLocaleString(i18n.language, { numberingSystem: 'latn' })}
              </time>
            </div>
          </div>
          {items.length > 1 && <ReadButton items={[item]} mark={mark} />}
        </div>
      ))}
    </div>
  );
}

function shortTime(value: string, locale: string) {
  const date = new Date(value);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(locale, today
    ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', numberingSystem: 'latn' }
    : { month: 'short', day: 'numeric', numberingSystem: 'latn' });
}

function IncidentRow({ items, mark }: { items: Incident[]; mark: Mark }) {
  const { t, i18n } = useTranslation('settings');
  const [expanded, setExpanded] = useState(false);
  const first = items[0];
  const unread = items.some(item => !item.read);
  const group = items.length > 1 ? batchKind(first) : null;
  const urgent = first.severity === 'critical' || first.severity === 'warning';
  const title = group ? t('maintenance.' + group, { total: items.length }) : first.title;
  const subtitle = group === 'maintenanceSteps' ? first.title : [...new Set(items.map(item => item.detail))].join(' · ');
  return (
    <li className="text-sm [overflow-wrap:anywhere]">
      <div className="flex items-center">
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="flex min-h-14 min-w-0 flex-1 items-center gap-2 py-2 ps-3 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          <span className="flex w-4 shrink-0 justify-center">
            {first.status === 'resolved' ? <CheckCircle aria-hidden className="size-4 text-muted-foreground" />
              : urgent ? <AlertTriangle aria-hidden className="size-4 text-danger" />
                : unread && <span className="size-2 rounded-full bg-primary" />}
          </span>
          <span className="min-w-0 flex-1">
            {unread && <span className="sr-only">{t('maintenance.new')}</span>}
            <bdi className={unread ? 'font-semibold' : ''}>{title}</bdi>
            {subtitle !== 'نسّاج' && <bdi className="block truncate text-xs text-muted-foreground">{subtitle}</bdi>}
          </span>
          <time dateTime={first.createdAt} className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {shortTime(first.createdAt, i18n.language)}
          </time>
          <ChevronDown aria-hidden className={expanded ? 'size-4 shrink-0 rotate-180' : 'size-4 shrink-0'} />
        </button>
        {unread ? <ReadButton items={items} mark={mark} /> : <span className="w-11 shrink-0" />}
      </div>
      {expanded && <IncidentDetails items={items} mark={mark} />}
    </li>
  );
}

function Inbox({ feed, refresh, close }: ReturnType<typeof useFeed> & { close: () => void }) {
  const { t, i18n } = useTranslation('settings');
  const [filter, setFilter] = useState<typeof filters[number]>('all');
  const items = feed.page?.items ?? [];
  const visible = items.filter(item => filter === 'unread' ? !item.read : filter === 'all' || item.status === filter);
  const unread = items.filter(item => !item.read);
  return (
    <DialogContent className="flex max-h-[85dvh] w-[calc(100%-1.5rem)] max-w-[480px] flex-col overflow-hidden p-0">
      <header className="flex shrink-0 items-center gap-1 px-1 ps-4 pt-1">
        <DialogTitle className="not-sr-only me-auto font-semibold">{t('maintenance.title')}</DialogTitle>
        {unread.length > 0 && <Button variant="ghost" className="h-11 shrink-0 gap-1 px-2 text-xs text-primary"
          onClick={() => void refresh(unread.map(item => item.id))}>
          <CheckCheck aria-hidden />{t('maintenance.markAll')}
        </Button>}
        <Button variant="ghost" className="size-11 shrink-0 p-0" aria-label={t('maintenance.close')} onClick={close}><X aria-hidden /></Button>
      </header>
      <div className="flex shrink-0 border-b border-border px-2">
        {filters.map(key => <Button key={key} aria-pressed={key === filter} variant="ghost"
          className="h-auto min-h-11 flex-1 whitespace-normal rounded-none border-b-2 border-transparent px-1 text-xs text-muted-foreground focus-visible:ring-inset aria-pressed:border-primary aria-pressed:font-semibold aria-pressed:text-foreground"
          onClick={() => setFilter(key)}>{t('maintenance.' + key)}</Button>)}
      </div>
      {feed.failed && <div role="alert" className="p-3 text-sm">
        {t('maintenance.error')}
        {feed.lastSync && <p>{t('maintenance.sync')} {feed.lastSync.toLocaleString(i18n.language, {numberingSystem:'latn'})}</p>}
        <Button variant="outline" onClick={() => void refresh()}>{t('maintenance.retry')}</Button>
      </div>}
      {!feed.failed && !visible.length && <p role="status" className="p-4 text-center text-sm">{t(feed.page ? 'maintenance.empty' : 'maintenance.loading')}</p>}
      <ul className="min-h-0 divide-y divide-border overflow-y-auto overscroll-contain">
        {batches(visible).map(group => <IncidentRow key={group[0].id} items={group} mark={refresh} />)}
      </ul>
    </DialogContent>
  );
}

/** Maintenance stays available independently of the chat notification capability. */
export function MaintenanceProvider({ children }: { children: ReactNode }) {
  const user = useOptionalAuth()?.user;
  const identity = useSyncExternalStore(subscribeIdentityBarrier, getIdentityBarrierSnapshot, getIdentityBarrierSnapshot);
  const scope = identity.phase === 'stable' && user?.id != null && (user.role === 'owner' || user.role === 'admin')
    ? [user.id, user.role, identity.version].join(':') : '';
  const { feed, refresh } = useFeed(scope);
  const [opener, setOpener] = useState<{ scope: string; button: HTMLButtonElement } | null>(null);
  const enabled = Boolean(scope && !feed.denied);
  useEffect(() => { setOpener(null); }, [enabled, scope]);
  const close = () => { setOpener(null); opener?.button.focus(); };
  const open = (button: HTMLButtonElement) => { setOpener({ scope, button }); void refresh(); };
  return (
    <Maintenance.Provider value={enabled ? { count: feed.page?.unreadCount ?? 0, open } : null}>
      {children}
      {enabled && opener?.scope === scope && <Dialog open onOpenChange={close}>
        <Inbox feed={feed} refresh={refresh} close={close} />
      </Dialog>}
    </Maintenance.Provider>
  );
}

/** Access point shared by mobile and both sidebar layouts. */
export function MaintenanceButton({ variant }: { variant: 'sidebar' | 'rail' | 'header' }) {
  const inbox = useContext(Maintenance);
  const { t } = useTranslation('settings');
  if (!inbox) return null;
  const title = t('maintenance.title');
  return (
    <button type="button" title={title} aria-haspopup="dialog" aria-label={title + (inbox.count ? ' (' + inbox.count + ')' : '')}
      onClick={event => inbox.open(event.currentTarget)}
      className={'relative flex shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:size-11 ' + (variant === 'rail' ? 'size-8' : 'size-7')}>
      <Wrench aria-hidden className="size-4" />
      {inbox.count > 0 && <span aria-hidden className="absolute -end-1 -top-1 min-w-4 rounded-full bg-primary px-1 text-xs font-semibold text-primary-foreground">
        {inbox.count > 99 ? '99+' : inbox.count}
      </span>}
    </button>
  );
}
