import { AlertTriangle, CheckCircle, Info, Wrench, X } from 'lucide-react';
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

function IncidentRow({ item, mark }: { item: Incident; mark: (ids: string[]) => void }) {
  const { t, i18n } = useTranslation('settings');
  const Icon = item.status === 'resolved' ? CheckCircle : item.severity === 'info' ? Info : AlertTriangle;
  return (
    <li className="space-y-1 py-3 text-sm [overflow-wrap:anywhere]">
      <div className="flex items-center gap-2">
        <Icon aria-hidden className={item.severity === 'critical' ? 'size-4 shrink-0 text-danger' : 'size-4 shrink-0'} />
        <h3 className="font-semibold">{item.title}</h3>
        {!item.read && <span className="ms-auto text-xs text-primary">{t('maintenance.new')}</span>}
      </div>
      <p>{item.detail}</p>
      <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
        <span>{t('maintenance.' + item.status)}</span>
        <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString(i18n.language, { numberingSystem: 'latn' })}</time>
        {!item.read && <Button variant="ghost" className="min-h-11" onClick={() => mark([item.id])}>{t('maintenance.markRead')}</Button>}
      </div>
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
    <DialogContent className="flex max-h-[85dvh] max-w-[360px] flex-col gap-3 overflow-hidden p-4 max-md:bottom-0 max-md:top-auto max-md:max-w-full max-md:translate-y-0 max-md:rounded-b-none">
      <header className="flex items-center justify-between">
        <DialogTitle className="not-sr-only font-semibold">{t('maintenance.title')}</DialogTitle>
        <Button variant="ghost" className="size-11" aria-label={t('maintenance.close')} onClick={close}><X className="size-4" /></Button>
      </header>
      <div className="flex flex-wrap gap-1">
        {filters.map(key => <Button key={key} aria-pressed={key === filter} variant={key === filter ? 'outline' : 'ghost'}
          className="min-h-11 px-2 text-xs" onClick={() => setFilter(key)}>{t('maintenance.' + key)}</Button>)}
      </div>
      {feed.failed && <div role="alert" className="text-sm">
        {t('maintenance.error')}
        {feed.lastSync && <p>{t('maintenance.sync')} {feed.lastSync.toLocaleString(i18n.language, {numberingSystem:'latn'})}</p>}
        <Button variant="outline" onClick={() => void refresh()}>{t('maintenance.retry')}</Button>
      </div>}
      {!feed.failed && !visible.length && <p role="status" className="py-4 text-sm">{t(feed.page ? 'maintenance.empty' : 'maintenance.loading')}</p>}
      <ul className="min-h-0 divide-y divide-border overflow-y-auto overscroll-contain">
        {visible.map(item => <IncidentRow key={item.id} item={item} mark={refresh} />)}
      </ul>
      {unread.length > 0 && <Button variant="outline" className="min-h-11" onClick={() => void refresh(unread.map(item => item.id))}>
        {t('maintenance.markAll')}
      </Button>}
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
