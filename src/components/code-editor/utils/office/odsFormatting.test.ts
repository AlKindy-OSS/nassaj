/**
 * RUNNER: vitest (`npm run test:client`) — jsdom (DOMParser).
 * OpenDocument spreadsheets get the same basic properties as Excel files:
 * frozen panes (settings.xml), column widths, row heights, hidden lines,
 * cell styles and safe links. Synthetic package, LibreOffice-shaped.
 */
import { describe, expect, it } from 'vitest';

import { lengthToPx } from './odsLayout';
import { parseOds } from './parseOds';
import { openFiles } from './testing/officeFixtures';

const ODF = 'urn:oasis:names:tc:opendocument:xmlns';
const NS = `xmlns:office="${ODF}:office:1.0" xmlns:table="${ODF}:table:1.0" xmlns:text="${ODF}:text:1.0" `
  + `xmlns:style="${ODF}:style:1.0" xmlns:fo="${ODF}:xsl-fo-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" `
  + `xmlns:config="${ODF}:config:1.0"`;

const STYLES = `<office:automatic-styles>
  <style:style style:name="co1" style:family="table-column"><style:table-column-properties style:column-width="2.646cm"/></style:style>
  <style:style style:name="ro1" style:family="table-row"><style:table-row-properties style:row-height="0.9cm"/></style:style>
  <style:style style:name="ce1" style:family="table-cell">
    <style:table-cell-properties fo:background-color="#ffff00" fo:border="0.06pt solid #ff0000" fo:wrap-option="wrap" style:vertical-align="top"/>
    <style:paragraph-properties fo:text-align="center"/>
    <style:text-properties fo:font-weight="bold" fo:color="#1f4e79" fo:font-size="15pt" style:text-underline-style="solid"/>
  </style:style>
  <style:style style:name="ce2" style:family="table-cell"><style:table-cell-properties fo:background-color="url(x)"/></style:style>
</office:automatic-styles>`;

const CONTENT = `<office:document-content ${NS}>${STYLES}<office:body><office:spreadsheet>
  <table:table table:name="Data">
    <table:table-column table:style-name="co1"/><table:table-column table:visibility="collapse"/><table:table-column table:number-columns-repeated="3"/>
    <table:table-row table:style-name="ro1">
      <table:table-cell table:style-name="ce1"><text:p>Head</text:p></table:table-cell>
      <table:table-cell><text:p>gone</text:p></table:table-cell>
      <table:table-cell table:style-name="ce2"><text:p><text:a xlink:href="https://example.org/">site</text:a></text:p></table:table-cell>
      <table:table-cell><text:p><text:a xlink:href="javascript:alert(1)">evil</text:a></text:p></table:table-cell>
    </table:table-row>
    <table:table-row table:visibility="collapse"><table:table-cell><text:p>hidden</text:p></table:table-cell></table:table-row>
  </table:table>
</office:spreadsheet></office:body></office:document-content>`;

const SETTINGS = `<office:document-settings ${NS}><office:settings><config:config-item-set config:name="ooo:view-settings">
  <config:config-item-map-indexed config:name="Views"><config:config-item-map-entry>
    <config:config-item-map-named config:name="Tables"><config:config-item-map-entry config:name="Data">
      <config:config-item config:name="HorizontalSplitMode" config:type="short">2</config:config-item>
      <config:config-item config:name="HorizontalSplitPosition" config:type="int">1</config:config-item>
      <config:config-item config:name="VerticalSplitMode" config:type="short">2</config:config-item>
      <config:config-item config:name="VerticalSplitPosition" config:type="int">1</config:config-item>
    </config:config-item-map-entry></config:config-item-map-named>
  </config:config-item-map-entry></config:config-item-map-indexed>
</config:config-item-set></office:settings></office:document-settings>`;

describe('parseOds sheet properties', () => {
  it('reads frozen panes, widths, heights, hidden lines, styles and safe links', async () => {
    const [sheet] = (await parseOds(await openFiles({ 'content.xml': CONTENT, 'settings.xml': SETTINGS }))).sheets;
    expect(sheet).toMatchObject({ frozenRows: 1, frozenColumns: 1, defaultColumnWidthPx: 85 });
    expect(sheet.columns?.[0]).toEqual({ widthPx: 100 });
    expect(sheet.columns?.[1]).toEqual({ hidden: true });
    expect(sheet.rowLayout?.[0]).toEqual({ heightPx: 34 });
    expect(sheet.rowLayout?.[1]).toEqual({ hidden: true });
    expect(sheet.styles?.[sheet.rows[0][0]?.style ?? -1]).toEqual({
      bold: true, underline: true, color: '#1f4e79', fontSizePx: 21, fill: '#ffff00', wrap: true, vAlign: 'top', align: 'center',
      borderTop: { width: 1, line: 'solid', color: '#ff0000' }, borderBottom: { width: 1, line: 'solid', color: '#ff0000' },
      borderStart: { width: 1, line: 'solid', color: '#ff0000' }, borderEnd: { width: 1, line: 'solid', color: '#ff0000' },
    });
    expect(sheet.rows[0][2]).toMatchObject({ text: 'site', link: 'https://example.org/' });
    expect(sheet.rows[0][2]?.style).toBeUndefined(); // invalid colour → no style at all
    expect(sheet.rows[0][3]?.link).toBeUndefined();
  });

  it('keeps plain grids for files without settings or column styles', async () => {
    const content = CONTENT.replace(/<table:table-column[^>]*\/>/g, '');
    const [sheet] = (await parseOds(await openFiles({ 'content.xml': content }))).sheets;
    expect(sheet.frozenRows).toBeUndefined();
    expect(sheet.defaultColumnWidthPx).toBeUndefined();
  });

  it('converts ODF lengths', () => {
    expect(lengthToPx('1in')).toBe(96);
    expect(lengthToPx('12pt')).toBe(16);
    expect(lengthToPx('2.54cm')).toBeCloseTo(96);
    for (const bad of ['', '1em', 'calc(1px)', null]) expect(lengthToPx(bad)).toBeUndefined();
  });
});
