/**
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 * The spreadsheet preview renders Excel's basic properties from a parsed
 * synthetic workbook: frozen rows/columns stay sticky (logical insets, so
 * right-to-left sheets work), widths, hidden rows/columns, cell styles as
 * validated style objects, and only safe links.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { parseXlsx } from '../../../utils/office/parseXlsx';
import type { SheetData } from '../../../utils/office/sheetGrid';
import { openFiles } from '../../../utils/office/testing/officeFixtures';
import { formattedXlsxFiles } from '../../../utils/office/testing/xlsxFormattingFixture';

import OfficeSpreadsheetView from './OfficeSpreadsheetView';

const renderFixture = async (patch: Partial<SheetData> = {}) => {
  const { sheets } = await parseXlsx(await openFiles(formattedXlsxFiles()));
  render(<OfficeSpreadsheetView workbook={{ sheets: [{ ...sheets[0], ...patch }] }} />);
  return screen.getByRole('table');
};

const cellWithText = (table: HTMLElement, text: string) => within(table).getByText(text).closest('td') as HTMLElement;

describe('OfficeSpreadsheetView sheet properties', () => {
  afterEach(cleanup);

  it('keeps the frozen top row and first column sticky with cumulative offsets', async () => {
    const table = await renderFixture();
    const header = cellWithText(table, 'Header');
    expect(header.style.position).toBe('sticky');
    expect(header.style.top).not.toBe('');
    expect(header.style.insetInlineStart).not.toBe('');
    const frozenRowOnly = cellWithText(table, 'Wrapped long text');
    expect(frozenRowOnly.style.position).toBe('sticky');
    expect(frozenRowOnly.style.insetInlineStart).toBe('');
    const frozenColumnOnly = cellWithText(table, 'Link');
    expect(frozenColumnOnly.style.position).toBe('sticky');
    expect(frozenColumnOnly.style.top).toBe('');
    expect(cellWithText(table, 'boxed').style.position).toBe('');
    // No physical left/right anywhere: the sheet may be right-to-left.
    expect(table.innerHTML).not.toMatch(/(^|[;\s"])(left|right):/);
  });

  it('applies widths, row heights and hides hidden rows and columns', async () => {
    const table = await renderFixture();
    const widths = Array.from(table.querySelectorAll('col')).map((col) => col.style.width);
    expect(widths).toContain('210px');
    expect(within(table).queryByText('secret column')).toBeNull();
    expect(within(table).queryByText('hidden row')).toBeNull();
    expect(within(table).queryByRole('columnheader', { name: 'D' })).toBeNull();
    expect(within(table).getByRole('columnheader', { name: 'E' })).toBeTruthy();
    expect((cellWithText(table, 'Header').parentElement as HTMLElement).style.height).toBe('40px');
  });

  it('renders validated cell styles', async () => {
    const table = await renderFixture();
    const header = cellWithText(table, 'Header');
    expect(header.style.fontWeight).toBe('700');
    expect(header.style.backgroundColor).toBe('rgb(255, 255, 0)');
    expect(header.style.color).toBe('rgb(31, 78, 121)');
    const boxed = cellWithText(table, 'boxed');
    expect(boxed.style.borderInlineStart).toBe('1px solid #ff0000');
    expect(boxed.style.borderTop).toContain('dashed');
    const wrapped = cellWithText(table, 'Wrapped long text');
    expect(wrapped.style.textAlign).toBe('center');
    expect(wrapped.style.whiteSpace).toBe('pre-wrap');
    expect(cellWithText(table, 'مرحبا').style.direction).toBe('rtl');
    expect(cellWithText(table, '25.60%')).toBeTruthy();
  });

  it('links only http(s) and mailto targets, opening in a new tab', async () => {
    const table = await renderFixture();
    const link = within(table).getByRole('link', { name: 'Link' });
    expect(link.getAttribute('href')).toBe('https://example.com/x?a=1');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(within(table).getByRole('link', { name: 'mail' }).getAttribute('href')).toBe('mailto:team@example.com');
    expect(within(table).queryByRole('link', { name: 'bad' })).toBeNull();
    expect(within(table).queryByRole('link', { name: 'jump' })).toBeNull();
  });

  it('drops hostile style values and link schemes that reach the view directly', async () => {
    const table = await renderFixture({
      styles: [undefined, { fill: 'red;background:url(x)', color: 'expression(1)', fontSizePx: 9999 }],
      rows: [[{ text: 'evil', numeric: false, style: 1, link: 'javascript:alert(1)' }]],
      columnCount: 1,
    });
    const cell = cellWithText(table, 'evil');
    expect(cell.style.backgroundColor).toBe('');
    expect(cell.style.color).toBe('');
    expect(parseFloat(cell.style.fontSize)).toBeLessThanOrEqual(72);
    expect(within(table).queryByRole('link')).toBeNull();
  });

  it('still renders plain sheets without layout information', () => {
    render(<OfficeSpreadsheetView workbook={{ sheets: [{ name: 'S', rows: [[{ text: 'plain', numeric: false }]], columnCount: 1, rtl: true, truncated: false }] }} />);
    expect(screen.getByText('plain').closest('td')?.style.position).toBe('');
  });
});

describe('OfficeSpreadsheetView across workbook reloads', () => {
  afterEach(cleanup);
  const book = (...names: string[]) => ({
    sheets: names.map((name): SheetData => ({ name, rows: [[{ text: `in ${name}`, numeric: false }]], columnCount: 1, rtl: false, truncated: false })),
  });

  it('keeps the selected sheet by name (then by position) and the same scroll container', () => {
    const view = render(<OfficeSpreadsheetView workbook={book('One', 'Two', 'Three')} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Two' }));
    const panel = screen.getByRole('tabpanel');
    // A reload that reorders the sheets: still on "Two".
    view.rerender(<OfficeSpreadsheetView workbook={book('Zero', 'One', 'Three', 'Two')} />);
    expect(screen.getByRole('tab', { name: 'Two' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('in Two')).toBeTruthy();
    expect(screen.getByRole('tabpanel')).toBe(panel);
    // "Two" was removed: fall back to its last position, clamped.
    view.rerender(<OfficeSpreadsheetView workbook={book('Zero', 'One')} />);
    expect(screen.getByRole('tab', { name: 'One' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel')).toBe(panel);
  });
});
