import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { MAX_COLUMNS, MAX_ROWS, type WorkbookData } from '../../../utils/office/sheetGrid';

import { resolveActiveSheet, type ActiveSheet } from './activeSheet';
import SheetTable from './SheetTable';

export { MAX_DISPLAY_CELL_CHARS, MAX_DISPLAY_PAGE_CHARS, ROWS_PER_PAGE } from './SheetTable';

/** Read-only spreadsheet preview: one table per sheet with sheet tabs. */
export default function OfficeSpreadsheetView({ workbook }: { workbook: WorkbookData }) {
  const { t } = useTranslation('codeEditor');
  const [selection, setSelection] = useState<ActiveSheet>(() => ({ index: 0, name: workbook.sheets[0]?.name ?? '' }));
  const active = resolveActiveSheet(workbook, selection);
  const setActive = (index: number) => setSelection({ index, name: workbook.sheets[index]?.name ?? '' });
  const idPrefix = useId();
  const panelId = `${idPrefix}-panel`;
  const tabId = (index: number) => `${idPrefix}-tab-${index}`;
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const sheet = workbook.sheets[active];

  const selectTab = (index: number) => {
    const next = (index + workbook.sheets.length) % workbook.sheets.length;
    setActive(next);
    tabRefs.current[next]?.focus();
  };

  // Arrow keys follow visual order, which flips in right-to-left layouts.
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const step = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 }[event.key];
    if (step !== undefined) selectTab(index + step);
    else if (event.key === 'Home') selectTab(0);
    else if (event.key === 'End') selectTab(workbook.sheets.length - 1);
    else return;
    event.preventDefault();
  };

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {sheet.truncated && (
        <p className="border-b border-border bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground">
          {t('officePreview.truncated', { rows: MAX_ROWS, columns: MAX_COLUMNS })}
        </p>
      )}
      <div
        role="tabpanel"
        id={panelId}
        aria-labelledby={tabId(active)}
        tabIndex={0}
        // The scroll origin follows the sheet: a left-to-right sheet opens
        // at column A even inside the Arabic (right-to-left) interface.
        dir={sheet.rtl ? 'rtl' : 'ltr'}
        className="min-h-0 flex-1 overflow-auto focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        {/* Keyed per sheet so "show more" restarts for each sheet; the
            scroll container above is never remounted, so a reload keeps
            the scroll position. */}
        <SheetTable key={active} sheet={sheet} />
      </div>
      <div
        role="tablist"
        aria-label={t('officePreview.sheetTabs')}
        className="flex shrink-0 gap-1 overflow-x-auto border-t border-border bg-muted/40 px-2 py-1"
      >
        {workbook.sheets.map((item, index) => (
          <button
            // Sheet names may repeat across odd files; position is the identity.
            key={index}
            ref={(element) => { tabRefs.current[index] = element; }}
            id={tabId(index)}
            type="button"
            role="tab"
            aria-selected={index === active}
            aria-controls={panelId}
            tabIndex={index === active ? 0 : -1}
            onClick={() => setActive(index)}
            onKeyDown={(event) => onTabKeyDown(event, index)}
            className={`min-h-9 shrink-0 whitespace-nowrap rounded-md px-3 text-sm [unicode-bidi:plaintext] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring ${
              index === active
                ? 'bg-background font-medium text-foreground shadow-sm'
                : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            }`}
          >
            {item.name || t('officePreview.untitledSheet', { number: index + 1 })}
          </button>
        ))}
      </div>
    </div>
  );
}
