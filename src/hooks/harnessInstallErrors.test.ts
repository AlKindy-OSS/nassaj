import { describe, expect, it } from 'vitest';

import arSettings from '../i18n/locales/ar/settings.json';
import enSettings from '../i18n/locales/en/settings.json';

import { HARNESS_INSTALL_ERROR_CODES, harnessInstallErrorText } from './harnessInstallErrors';

const t = (key: string) => `T:${key}`;
const ARABIC = /[\u0600-\u06FF]/;

describe('install error sentences', () => {
  it('does not require a minimum installer version', () => {
    expect(HARNESS_INSTALL_ERROR_CODES).not.toContain('version_too_old');
    for (const locale of [arSettings, enSettings]) {
      expect(locale.harnessInstall.error).not.toHaveProperty('version_too_old');
    }
  });

  it.each(HARNESS_INSTALL_ERROR_CODES)('%s has its own sentence in both languages', (code) => {
    const ar = (arSettings.harnessInstall.error as Record<string, string>)[code];
    const en = (enSettings.harnessInstall.error as Record<string, string>)[code];
    expect(ar).toMatch(ARABIC);
    expect(en).toMatch(/[a-z]/);
    expect(en).not.toMatch(ARABIC);
    expect(ar).not.toBe(arSettings.harnessInstall.error.generic);
  });

  it('never shows a server text that only repeats the code', () => {
    expect(harnessInstallErrorText({ errorCode: 'install_failed', errorMessage: 'Harness install failed (install_failed).', errorMessageAr: 'x' }, false, t))
      .toBe('T:harnessInstall.error.install_failed');
    expect(harnessInstallErrorText({ errorCode: 'download_failed', errorMessage: 'Harness install failed (download_failed).' }, false, t))
      .toBe('T:harnessInstall.error.download_failed');
  });

  it('keeps the server sentence of a cut download, which names the proxy', () => {
    const error = { errorCode: 'download_failed', errorMessage: 'No connection. Proxy: proxy.example:8080', errorMessageAr: 'لا اتصال. الوسيط: proxy.example:8080' };
    expect(harnessInstallErrorText(error, true, t)).toBe('لا اتصال. الوسيط: proxy.example:8080');
    expect(harnessInstallErrorText(error, false, t)).toBe('No connection. Proxy: proxy.example:8080');
  });

  it.each(['verifier_unavailable', 'script_rejected', 'verify_failed', 'insufficient_space', 'processor_unsupported'])('%s: the server sentence on Windows, ours elsewhere', (errorCode) => {
    const error = { errorCode, errorMessage: 'The Windows cause.', errorMessageAr: 'سبب ويندوز.' };
    expect(harnessInstallErrorText(error, true, t, 'windows')).toBe('سبب ويندوز.');
    expect(harnessInstallErrorText(error, false, t, 'windows')).toBe('The Windows cause.');
    for (const system of ['linux', 'macos', undefined] as const) {
      expect(harnessInstallErrorText(error, true, t, system)).toBe(`T:harnessInstall.error.${errorCode}`);
    }
  });

  it('uses a readable server text for an unknown code, else the generic sentence', () => {
    expect(harnessInstallErrorText({ errorCode: 'brand_new', errorMessage: 'Something new.' }, false, t)).toBe('Something new.');
    expect(harnessInstallErrorText({ errorCode: 'http_500' }, true, t)).toBe('T:harnessInstall.error.generic');
  });
});
