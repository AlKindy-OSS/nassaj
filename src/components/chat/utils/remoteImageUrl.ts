const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_SUFFIX = /\.(?:local|localhost|lan|internal|home|arpa|onion|invalid|test)$/;

/** Only external HTTPS DNS names on the default port. DNS resolution remains browser-controlled. */
export function remoteImageUrl(raw: string): URL | null {
  if (!/^https:\/\/[^/]/i.test(raw) || /[\s\\]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    const host = url.hostname;
    if (url.origin === location.origin || url.port || url.username || url.password) return null;
    if (host.length > 253 || LOCAL_SUFFIX.test(host) || !/\.[a-z][a-z0-9-]+$/.test(host)) return null;
    if (!host.split('.').every(label => DNS_LABEL.test(label))) return null;
    return url;
  } catch {
    return null;
  }
}
