/**
 * RUNNER: vitest (`npm run test:client`) — jsdom (DOMParser).
 * Excel's basic sheet properties in the parsed preview model: frozen panes,
 * column widths and row heights (hidden ones flagged), cell styles from
 * styles.xml with theme/indexed/tinted colours, number formats, and
 * hyperlinks limited to http(s)/mailto.
 */
import { describe, expect, it } from 'vitest';

import { compileNumberFormat } from './numberFormat';
import { parseXlsx } from './parseXlsx';
import { formattedXlsxFiles } from './testing/xlsxFormattingFixture';
import { openFiles } from './testing/officeFixtures';
import { safeColor } from './sheetStyle';

const parseFixture = async () => (await parseXlsx(await openFiles(formattedXlsxFiles()))).sheets[0];

describe('parseXlsx sheet properties', () => {
  it('reads frozen panes, column widths, row heights and hidden rows/columns', async () => {
    const sheet = await parseFixture();
    expect(sheet.frozenRows).toBe(1);
    expect(sheet.frozenColumns).toBe(1);
    expect(sheet.defaultColumnWidthPx).toBe(64);
    expect(sheet.defaultRowHeightPx).toBe(20);
    expect(sheet.columns?.[1]).toEqual({ widthPx: 210 });
    expect(sheet.columns?.[3]?.hidden).toBe(true);
    expect(sheet.rowLayout?.[0]).toEqual({ heightPx: 40 });
    expect(sheet.rowLayout?.[2]?.hidden).toBe(true);
  });

  it('resolves cell styles: fonts, fills, borders, alignment and colours', async () => {
    const sheet = await parseFixture();
    const styleOf = (row: number, col: number) => sheet.styles?.[sheet.rows[row][col]?.style ?? -1];
    expect(styleOf(0, 0)).toEqual({ bold: true, color: '#1f4e79', fill: '#ffff00' });
    expect(styleOf(0, 1)).toEqual({ align: 'center', vAlign: 'top', wrap: true });
    // Accent 1 at 60% lighter is #B4C6E7 in Excel; HSL rounding may differ by one step.
    const tinted = styleOf(0, 4)?.fill ?? '';
    [0xb4, 0xc6, 0xe7].forEach((channel, index) => {
      expect(Math.abs(Number.parseInt(tinted.slice(1 + index * 2, 3 + index * 2), 16) - channel)).toBeLessThanOrEqual(1);
    });
    expect(styleOf(1, 0)).toEqual({ underline: true, color: '#0563c1' });
    expect(styleOf(1, 2)).toEqual({
      borderStart: { width: 1, line: 'solid', color: '#ff0000' },
      borderEnd: { width: 2, line: 'solid', color: '#ff0000' },
      borderTop: { width: 1, line: 'dashed', color: '#ff0000' },
      borderBottom: { width: 3, line: 'solid' },
    });
    expect(styleOf(1, 4)).toEqual({ italic: true, strike: true, fontSizePx: 20, direction: 'rtl' });
    // Default-style cells carry no style; styled empty cells are kept.
    expect(sheet.rows[0][3]?.style).toBeUndefined();
    expect(sheet.rows[3][3]).toMatchObject({ text: '', style: 2 });
  });

  it('applies number formats and keeps only safe hyperlinks', async () => {
    const sheet = await parseFixture();
    expect(sheet.rows[0][2]).toMatchObject({ text: '25.60%', numeric: true });
    expect(sheet.rows[1][1]).toMatchObject({ text: '1,234,567.89', numeric: true });
    expect(sheet.rows[1][0]?.link).toBe('https://example.com/x?a=1');
    expect(sheet.rows[3][1]?.link).toBe('mailto:team@example.com');
    expect(sheet.rows[3][0]?.link).toBeUndefined(); // javascript: refused
    expect(sheet.rows[3][2]?.link).toBeUndefined(); // internal location
  });

  it('ignores frozen panes that are split (not frozen) and clamps hostile values', async () => {
    const files = formattedXlsxFiles();
    files['xl/worksheets/sheet1.xml'] = String(files['xl/worksheets/sheet1.xml'])
      .replace('state="frozen"', 'state="split"')
      .replace('width="30"', 'width="999999"')
      .replace('ht="30"', 'ht="-5"');
    const sheet = (await parseXlsx(await openFiles(files))).sheets[0];
    expect(sheet.frozenRows ?? 0).toBe(0);
    expect(sheet.frozenColumns ?? 0).toBe(0);
    expect(sheet.columns?.[1]?.widthPx).toBeLessThanOrEqual(2000);
    expect(sheet.rowLayout?.[0]?.heightPx).toBeUndefined();
  });
});

describe('compileNumberFormat', () => {
  const format = (code: string, value: number) => compileNumberFormat(code)?.(value);

  it('formats percent, decimals, thousands and sections', () => {
    expect(format('0.00%', 0.256)).toBe('25.60%');
    expect(format('0%', 0.5)).toBe('50%');
    expect(format('#,##0', 1234567.6)).toBe('1,234,568');
    expect(format('0.00', -3.14159)).toBe('-3.14');
    expect(format('#,##0.00;(#,##0.00)', -1234.5)).toBe('(1,234.50)');
    expect(format('0;-0;"zero"', 0)).toBe('zero');
    expect(format('[Red]0.0', -2)).toBe('-2.0');
    expect(format('0.0;[Red]0.0', -2)).toBe('2.0');
    expect(format('"SAR "#,##0', 1500)).toBe('SAR 1,500');
    expect(format('[$€-407] #,##0.00', 1500)).toBe('€ 1,500.00');
    expect(format('#,##0.00_);(#,##0.00)', 12)).toBe('12.00 ');
    expect(format('0.00E+00', 12345)).toBe('1.23E+04');
    expect(format('000', 7)).toBe('007');
  });

  it('returns null for formats it does not understand', () => {
    for (const code of ['General', '@', '# ?/?', '', '"text only"']) expect(compileNumberFormat(code)).toBeNull();
  });
});

describe('safeColor', () => {
  it('accepts only #rrggbb', () => {
    expect(safeColor('#A1b2C3')).toBe('#a1b2c3');
    for (const bad of ['red', '#fff', 'url(x)', '#12345g', '#1234567', undefined]) expect(safeColor(bad)).toBeUndefined();
  });
});
