import i18next from 'i18next';
import { describe, expect, it } from 'vitest';
import arSettings from './locales/ar/settings.json';

/** B-1836: Arabic count agreement in the seed-launchers label ("3 أشخاص", not "3 شخص"). */
describe('Arabic plural forms for users.visibility.preview.seedLaunchers', () => {
  const instance = i18next.createInstance();
  instance.init({ lng: 'ar', resources: { ar: { settings: arSettings } }, initImmediate: false });
  const label = (count: number) => instance.t('users.visibility.preview.seedLaunchers', { ns: 'settings', count });

  it.each([
    [0, '(لا أحد)'],
    [1, '(شخص واحد)'],
    [2, '(شخصان)'],
    [3, '(3 أشخاص)'],
    [11, '(11 شخصًا)'],
    [100, '(100 شخص)'],
  ])('count %i ends with %s', (count, tail) => {
    expect(label(count).endsWith(tail)).toBe(true);
  });
});
