/**
 * True for the search stream's own `error` event when this server cannot search inside
 * conversations at all (Windows, ADR-276). A dropped connection carries no data and is not that.
 */
export function isConversationSearchUnavailable(event: Event): boolean {
  const data: unknown = (event as MessageEvent).data;
  if (typeof data !== 'string') return false;
  try {
    return (JSON.parse(data) as { code?: unknown } | null)?.code === 'platform_feature_unsupported';
  } catch {
    return false;
  }
}
