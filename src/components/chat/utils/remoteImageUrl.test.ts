import { describe, expect, it } from 'vitest';

import { remoteImageUrl } from './remoteImageUrl';

describe('remoteImageUrl', () => {
  it.each([
    'http://odoo.com', '//odoo.com', 'https://local', 'https://a.localhost',
    'https://printer.local', 'https://a.internal', 'https://odoo.com:8080',
    'https://user@odoo.com', 'https://0x7f000001', 'https://127.1',
    'https://10.0.0.1', 'https://[::1]', 'https://[::ffff:192.168.1.1]',
    'https://odoo.com.', 'https://a.home.arpa', 'https://a.lan', location.origin,
    'https://odoo.com\\@example.org', 'https://odoo.com\n/path',
  ])('rejects %s', raw => expect(remoteImageUrl(raw)).toBeNull());

  it('canonicalizes HTTPS origin', () => {
    expect(remoteImageUrl('HTTPS://ODOO.COM:443/images/logo.png')?.origin).toBe('https://odoo.com');
  });
});
