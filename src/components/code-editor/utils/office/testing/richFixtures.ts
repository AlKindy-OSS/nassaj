/**
 * Test-only SYNTHETIC presentation and OpenDocument packages that exercise the
 * positioned/formatted previews: placeholders inherited from layouts, theme
 * colours, backgrounds, pictures, tables and right-to-left text.
 */
import { A_NS, PKG_REL_NS, PNG_1X1, R_NS, type PackageFiles } from './officeFixtures';

export const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const ROOT = `xmlns:p="${P_NS}" xmlns:a="${A_NS}" xmlns:r="${R_NS}"`;

const rels = (entries: [id: string, type: string, target: string][]): string =>
  `<Relationships xmlns="${PKG_REL_NS}">${entries
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL_TYPE}/${type}" Target="${target}"/>`).join('')}</Relationships>`;

/** A positioned DrawingML transform (EMU). */
export const xfrm = (x: number, y: number, cx: number, cy: number, tag = 'a:xfrm'): string =>
  `<${tag}><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></${tag}>`;

/** A text shape; `ph` makes it a placeholder, `spPr` holds geometry and fill. */
export const pSp = ({ ph = '', spPr = '', body }: { ph?: string; spPr?: string; body: string }): string =>
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr>`
  + `<p:spPr>${spPr}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>${body}</p:txBody></p:sp>`;

const MASTER = `<p:sldMaster ${ROOT}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></p:bgPr></p:bg>
<p:spTree>${pSp({ ph: '<p:ph type="title"/>', spPr: xfrm(0, 0, 100, 100), body: '<a:p/>' })}</p:spTree></p:cSld>
<p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl1pPr></p:titleStyle>
<p:bodyStyle><a:lvl1pPr><a:buChar char="&#xF0B7;"/><a:defRPr sz="2800"/></a:lvl1pPr></p:bodyStyle></p:txStyles></p:sldMaster>`;

const THEME = `<a:theme xmlns:a="${A_NS}" name="T"><a:themeElements><a:clrScheme name="c">
<a:dk1><a:sysClr val="windowText" lastClr="111111"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
<a:dk2><a:srgbClr val="222222"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2>
<a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`;

const LAYOUT = `<p:sldLayout ${ROOT}><p:cSld><p:spTree>
${pSp({ ph: '<p:ph type="title"/>', spPr: xfrm(609600, 304800, 10972800, 1143000), body: '<a:p/>' })}
</p:spTree></p:cSld></p:sldLayout>`;

/** Slide body: inherited-position title, RTL filled body, picture, table, hostile values. */
export const RICH_SLIDE = `<p:sld ${ROOT}><p:cSld>
<p:bg><p:bgPr><a:solidFill><a:srgbClr val="102030"/></a:solidFill></p:bgPr></p:bg><p:spTree>
${pSp({ ph: '<p:ph type="title"/>', body: '<a:p><a:r><a:rPr lang="en-US" b="1" sz="4000"><a:solidFill><a:srgbClr val="C00000"/></a:solidFill></a:rPr><a:t>Quarterly</a:t></a:r><a:r><a:t> plan</a:t></a:r></a:p>' })}
${pSp({
    ph: '<p:ph idx="1"/>',
    spPr: `${xfrm(1219200, 2057400, 6096000, 1371600)}<a:prstGeom prst="ellipse"/><a:solidFill><a:schemeClr val="accent1"/></a:solidFill>`,
    body: '<a:p><a:pPr algn="r" rtl="1"/><a:r><a:rPr i="1" u="sng"/><a:t>مرحبا</a:t></a:r></a:p>'
      + '<a:p><a:r><a:rPr sz="999999"><a:solidFill><a:srgbClr val="red;x:url(a)"/></a:solidFill></a:rPr><a:t>hostile</a:t></a:r></a:p>',
  })}
<p:pic><p:nvPicPr><p:cNvPr id="4" name="Picture 3" descr="Logo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
<p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill><p:spPr>${xfrm(8534400, 2057400, 1828800, 1828800)}</p:spPr></p:pic>
<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="t"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
${xfrm(1219200, 4114800, 6096000, 1371600, 'p:xfrm')}<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
<a:tbl><a:tblGrid><a:gridCol w="3048000"/><a:gridCol w="3048000"/></a:tblGrid>
<a:tr h="370840"><a:tc gridSpan="2"><a:txBody><a:bodyPr/><a:p><a:r><a:t>Header</a:t></a:r></a:p></a:txBody><a:tcPr><a:solidFill><a:srgbClr val="DDEEFF"/></a:solidFill></a:tcPr></a:tc><a:tc hMerge="1"><a:txBody><a:bodyPr/><a:p/></a:txBody><a:tcPr/></a:tc></a:tr>
<a:tr h="370840"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>A</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>B</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr>
</a:tbl></a:graphicData></a:graphic></p:graphicFrame>
</p:spTree></p:cSld></p:sld>`;

/** A 16:9 presentation (960×540 pt) with master, layout, theme and one rich slide. */
export function richPptxFiles(slide = RICH_SLIDE, extra: PackageFiles = {}): PackageFiles {
  return {
    'ppt/presentation.xml': `<p:presentation ${ROOT}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdM"/></p:sldMasterIdLst>
<p:sldIdLst><p:sldId id="256" r:id="rIdS1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels([['rIdS1', 'slide', 'slides/slide1.xml'], ['rIdM', 'slideMaster', 'slideMasters/slideMaster1.xml']]),
    'ppt/slides/slide1.xml': slide,
    'ppt/slides/_rels/slide1.xml.rels': rels([['rIdL', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rIdImg', 'image', '../media/image1.png']]),
    'ppt/slideLayouts/slideLayout1.xml': LAYOUT,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rels([['rIdM', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
    'ppt/slideMasters/slideMaster1.xml': MASTER,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': rels([['rIdT', 'theme', '../theme/theme1.xml']]),
    'ppt/theme/theme1.xml': THEME,
    'ppt/media/image1.png': PNG_1X1,
    ...extra,
  };
}

const ODF = 'urn:oasis:names:tc:opendocument:xmlns';
export const ODF_ROOT = `xmlns:office="${ODF}:office:1.0" xmlns:table="${ODF}:table:1.0" xmlns:text="${ODF}:text:1.0" `
  + `xmlns:style="${ODF}:style:1.0" xmlns:draw="${ODF}:drawing:1.0" xmlns:presentation="${ODF}:presentation:1.0" `
  + `xmlns:fo="${ODF}:xsl-fo-compatible:1.0" xmlns:svg="${ODF}:svg-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"`;

const ODT_STYLES = `<office:document-styles ${ODF_ROOT}><office:styles>
<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style>
<style:style style:name="Heading" style:family="paragraph"><style:text-properties fo:font-size="130%" fo:font-weight="bold"/></style:style>
<style:style style:name="Heading_20_1" style:family="paragraph" style:parent-style-name="Heading"><style:text-properties fo:color="#1F3864"/></style:style>
</office:styles></office:document-styles>`;

const ODT_AUTOMATIC = `<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:text-align="center"/></style:style>
<style:style style:name="P2" style:family="paragraph"><style:paragraph-properties fo:text-align="end" style:writing-mode="rl-tb"/></style:style>
<style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold" fo:color="#C00000" style:text-underline-style="solid"/></style:style>
<style:style style:name="T2" style:family="text"><style:text-properties fo:color="expression(alert(1))" fo:font-size="9000pt"/></style:style>
<style:style style:name="ce1" style:family="table-cell"><style:table-cell-properties fo:background-color="#ddeeff"/></style:style>
<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-suffix="."/></text:list-style>`;

/** An ODT with a styled heading, bold coloured span, RTL paragraph, list, table and picture. */
export function richOdtFiles(): PackageFiles {
  return {
    'styles.xml': ODT_STYLES,
    'content.xml': `<office:document-content ${ODF_ROOT}><office:automatic-styles>${ODT_AUTOMATIC}</office:automatic-styles><office:body><office:text>
<text:h text:style-name="Heading_20_1" text:outline-level="1">Report</text:h>
<text:p text:style-name="P1">Plain <text:span text:style-name="T1">bold red</text:span> <text:span text:style-name="T2">x</text:span></text:p>
<text:p text:style-name="P2">نص عربي</text:p>
<text:list text:style-name="L1"><text:list-item><text:p>first</text:p></text:list-item><text:list-item><text:p>second</text:p></text:list-item></text:list>
<table:table table:name="T"><table:table-column table:number-columns-repeated="2"/>
<table:table-row><table:table-cell table:style-name="ce1" table:number-columns-spanned="2"><text:p>Head</text:p></table:table-cell><table:covered-table-cell/></table:table-row>
<table:table-row><table:table-cell><text:p>a</text:p></table:table-cell><table:table-cell><text:p>b</text:p></table:table-cell></table:table-row>
</table:table>
<text:p><draw:frame svg:width="2cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.png"/><svg:desc>Chart</svg:desc></draw:frame></text:p>
</office:text></office:body></office:document-content>`,
    'Pictures/a.png': PNG_1X1,
  };
}

/** An ODP (28cm×15.75cm) with a background, a positioned title and a filled shape with a picture. */
export function richOdpFiles(): PackageFiles {
  return {
    'styles.xml': `<office:document-styles ${ODF_ROOT}><office:automatic-styles>
<style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm"/></style:page-layout>
</office:automatic-styles><office:master-styles><style:master-page style:name="Default" style:page-layout-name="PM1"/></office:master-styles></office:document-styles>`,
    'content.xml': `<office:document-content ${ODF_ROOT}><office:automatic-styles>
<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#203040"/></style:style>
<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#00ff00" draw:stroke="none"/></style:style>
<style:style style:name="pr1" style:family="presentation"><style:text-properties fo:font-size="40pt" fo:font-weight="bold" fo:color="#ffffff"/></style:style>
<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:text-align="center"/></style:style>
</office:automatic-styles><office:body><office:presentation>
<draw:page draw:name="p1" draw:style-name="dp1" draw:master-page-name="Default">
<draw:frame presentation:style-name="pr1" presentation:class="title" svg:x="1.4cm" svg:y="0.7875cm" svg:width="25.2cm" svg:height="2.8cm"><draw:text-box><text:p text:style-name="P1">Title</text:p></draw:text-box></draw:frame>
<draw:custom-shape draw:style-name="gr1" svg:x="14cm" svg:y="7.875cm" svg:width="7cm" svg:height="3.9375cm"><text:p>Box</text:p></draw:custom-shape>
<draw:frame svg:x="0cm" svg:y="0cm" svg:width="2.8cm" svg:height="1.575cm"><draw:image xlink:href="Pictures/a.png"/></draw:frame>
<presentation:notes><draw:frame><draw:text-box><text:p>speaker</text:p></draw:text-box></draw:frame></presentation:notes>
</draw:page></office:presentation></office:body></office:document-content>`,
    'Pictures/a.png': PNG_1X1,
  };
}
