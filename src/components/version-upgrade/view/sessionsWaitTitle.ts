import type { TFunction } from 'i18next';

/** "Waiting for N open sessions", or the countless form when the server sent no count. */
export function sessionsWaitTitle(count: number | null | undefined, t: TFunction): string {
  return count && count > 0
    ? t('versionUpdate.wait.sessionsTitle', { count })
    : t('versionUpdate.wait.sessionsUnknownTitle');
}
