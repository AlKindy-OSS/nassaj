/**
 * Test-only, SYNTHETIC .xlsx exercising the sheet properties a preview must
 * honour: a frozen top row and first column, a custom column width, a hidden
 * column and row, a tall row, bold + solid fill, borders, wrapped and
 * centred text, theme colours with tint, percent and thousands formats, and
 * hyperlinks (one safe, one hostile scheme, one internal location).
 */
import { R_NS, PKG_REL_NS, type PackageFiles } from './officeFixtures';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';

const THEME = `<a:theme xmlns:a="${A}" name="Office"><a:themeElements><a:clrScheme name="Office">
  <a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
  <a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
  <a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
  <a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>
  <a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>
  <a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
</a:clrScheme></a:themeElements></a:theme>`;

// cellXfs: 0 default · 1 bold+yellow fill · 2 thin red box · 3 wrap/centre/top
// · 4 percent (built-in 10) · 5 custom "#,##0.00" · 6 hyperlink font
// · 7 accent1 fill at 60% tint · 8 RTL reading order, 16pt italic strike.
const STYLES = `<styleSheet xmlns="${MAIN}">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts>
  <fonts>
    <font><sz val="11"/><color theme="1"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FF1F4E79"/><name val="Calibri"/></font>
    <font><u/><sz val="11"/><color theme="10"/><name val="Calibri"/></font>
    <font><i/><strike/><sz val="16"/><color indexed="64"/><name val="Calibri"/></font>
  </fonts>
  <fills>
    <fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor theme="4" tint="0.59999389629810485"/></patternFill></fill>
  </fills>
  <borders>
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border><left style="thin"><color indexed="10"/></left><right style="medium"><color indexed="10"/></right>
      <top style="dashed"><color indexed="10"/></top><bottom style="thick"><color auto="1"/></bottom><diagonal/></border>
  </borders>
  <cellXfs>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" applyFont="1" applyFill="1"/>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="10" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" applyFont="1"/>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="0" applyFill="1"/>
    <xf numFmtId="0" fontId="3" fillId="0" borderId="0" applyFont="1" applyAlignment="1"><alignment readingOrder="2"/></xf>
  </cellXfs>
</styleSheet>`;

const SHEET = `<worksheet xmlns="${MAIN}" xmlns:r="${R_NS}">
  <sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="15"/>
  <cols><col min="2" max="2" width="30" customWidth="1"/><col min="4" max="4" width="0" hidden="1" customWidth="1"/></cols>
  <sheetData>
    <row r="1" ht="30" customHeight="1">
      <c r="A1" s="1" t="inlineStr"><is><t>Header</t></is></c>
      <c r="B1" s="3" t="inlineStr"><is><t>Wrapped long text</t></is></c>
      <c r="C1" s="4"><v>0.256</v></c>
      <c r="D1" t="inlineStr"><is><t>secret column</t></is></c>
      <c r="E1" s="7" t="inlineStr"><is><t>tinted</t></is></c>
    </row>
    <row r="2">
      <c r="A2" s="6" t="inlineStr"><is><t>Link</t></is></c>
      <c r="B2" s="5"><v>1234567.891</v></c>
      <c r="C2" s="2" t="inlineStr"><is><t>boxed</t></is></c>
      <c r="E2" s="8" t="inlineStr"><is><t>مرحبا</t></is></c>
    </row>
    <row r="3" hidden="1"><c r="A3" t="inlineStr"><is><t>hidden row</t></is></c></row>
    <row r="4">
      <c r="A4" t="inlineStr"><is><t>bad</t></is></c>
      <c r="B4" t="inlineStr"><is><t>mail</t></is></c>
      <c r="C4" t="inlineStr"><is><t>jump</t></is></c>
      <c r="D4" s="2"/>
    </row>
  </sheetData>
  <hyperlinks>
    <hyperlink ref="A2" r:id="rId1"/><hyperlink ref="A4" r:id="rId2"/>
    <hyperlink ref="B4" r:id="rId3"/><hyperlink ref="C4" location="Sheet1!A1"/>
  </hyperlinks>
</worksheet>`;

const SHEET_RELS = `<Relationships xmlns="${PKG_REL_NS}">
  <Relationship Id="rId1" Type="${R_NS}/hyperlink" Target="https://example.com/x?a=1" TargetMode="External"/>
  <Relationship Id="rId2" Type="${R_NS}/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
  <Relationship Id="rId3" Type="${R_NS}/hyperlink" Target="mailto:team@example.com" TargetMode="External"/>
</Relationships>`;

/** Parts of the formatting fixture workbook (one visible sheet named "Formatted"). */
export const formattedXlsxFiles = (): PackageFiles => ({
  'xl/workbook.xml': `<workbook xmlns="${MAIN}" xmlns:r="${R_NS}"><sheets><sheet name="Formatted" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${PKG_REL_NS}">
    <Relationship Id="rId1" Type="${R_NS}/worksheet" Target="worksheets/sheet1.xml"/>
    <Relationship Id="rId2" Type="${R_NS}/theme" Target="theme/theme1.xml"/>
    <Relationship Id="rId3" Type="${R_NS}/styles" Target="styles.xml"/></Relationships>`,
  'xl/styles.xml': STYLES,
  'xl/theme/theme1.xml': THEME,
  'xl/worksheets/sheet1.xml': SHEET,
  'xl/worksheets/_rels/sheet1.xml.rels': SHEET_RELS,
});
