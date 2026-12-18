/**
 * B-2030: file-action confirmations say what will really happen — a folder delete names the
 * folder, a staged addition is unstaged, and a deleted file is restored.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, describe, expect, it } from 'vitest';

import commonAr from '../../../../i18n/locales/ar/common.json';
import commonEn from '../../../../i18n/locales/en/common.json';
import { describeFileAction } from '../../utils/gitPanelUtils';

import ConfirmActionModal from './ConfirmActionModal';

function i18nFor(lng: 'ar' | 'en') {
  const i18n = createInstance();
  void i18n.use(initReactI18next).init({
    lng, fallbackLng: 'en',
    resources: { ar: { common: commonAr }, en: { common: commonEn } },
    interpolation: { escapeValue: false },
  });
  return i18n;
}

function renderFor(filePath: string, status: 'M' | 'A' | 'D' | 'U', lng: 'ar' | 'en' = 'en') {
  const i18n = i18nFor(lng);
  const described = describeFileAction(filePath, status);
  const action = {
    type: described.type, folder: described.folder,
    message: i18n.t(`git.operations.${described.promptKey}`, { ns: 'common', file: filePath }),
    onConfirm: () => undefined,
  };
  render(
    <I18nextProvider i18n={i18n}>
      <ConfirmActionModal action={action} onCancel={() => undefined} onConfirm={() => undefined} />
    </I18nextProvider>,
  );
}

afterEach(cleanup);

describe('file action confirmations (B-2030)', () => {
  it('names an untracked folder as a folder and warns about its contents', () => {
    renderFor('build-cache/', 'U');
    expect(screen.getByRole('heading').textContent).toBe('Delete untracked folder');
    expect(screen.getByRole('dialog').textContent).toMatch(/folder .*everything inside/i);
  });

  it('keeps the file wording for an untracked file', () => {
    renderFor('notes.txt', 'U');
    expect(screen.getByRole('heading').textContent).toBe('Delete untracked file');
  });

  it('words a staged addition as unstaging, not restoring from the index', () => {
    renderFor('new.ts', 'A');
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toMatch(/unstage/i);
    expect(text).not.toMatch(/from the Git index/);
  });

  it('words a deletion as bringing the file back', () => {
    renderFor('gone.ts', 'D');
    expect(screen.getByRole('dialog').textContent).toMatch(/restore the deleted file/i);
  });

  it('has Arabic wording for the folder case', () => {
    renderFor('build-cache/', 'U', 'ar');
    expect(screen.getByRole('heading').textContent).toBe('حذف مجلد غير متتبّع');
  });
});
