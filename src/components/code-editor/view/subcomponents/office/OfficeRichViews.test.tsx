/**
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 * Rendered DOM of the positioned slide preview and the formatted
 * OpenDocument text preview, fed by the real parsers on synthetic packages.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { parseOdp, parseOdt } from '../../../utils/office/parseOdf';
import { parsePptx } from '../../../utils/office/parsePptx';
import type { PresentationData } from '../../../utils/office/previewModel';
import { openFiles } from '../../../utils/office/testing/officeFixtures';
import { ODF_ROOT, RICH_SLIDE, pSp, richOdpFiles, richOdtFiles, richPptxFiles, xfrm } from '../../../utils/office/testing/richFixtures';

import OfficeSlidesView from './OfficeSlidesView';
import OfficeTextView from './OfficeTextView';

afterEach(cleanup);

const styleOf = (element: Element | null): CSSStyleDeclaration => (element as HTMLElement).style;

describe('OfficeSlidesView (positioned)', () => {
  it('draws the slide at its aspect ratio with background, positioned shapes and formatted runs', async () => {
    const presentation = await parsePptx(await openFiles(richPptxFiles()));
    render(<OfficeSlidesView presentation={presentation} />);
    const canvas = screen.getByTestId('office-slide-canvas');
    expect(styleOf(canvas).aspectRatio).toBe('960 / 540');
    expect(styleOf(canvas).backgroundColor).toBe('rgb(16, 32, 48)');
    const bold = screen.getByText('Quarterly');
    expect(styleOf(bold).fontWeight).toBe('700');
    expect(styleOf(bold).color).toBe('rgb(192, 0, 0)');
    const titleShape = bold.closest('[data-shape]') as HTMLElement;
    expect(titleShape.style.left).toBe('5%');
    expect(titleShape.style.width).toBe('90%');
    const arabic = screen.getByText('مرحبا').closest('p');
    expect(arabic?.getAttribute('dir')).toBe('rtl');
    expect(styleOf(arabic).textAlign).toBe('right');
    expect(screen.getByAltText('Logo').getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(screen.getByRole('table').textContent).toContain('Header');
  });

  it('re-validates model values: no unsafe colour, image or size reaches the DOM', () => {
    const hostile = {
      size: { width: 960, height: 540 },
      truncated: false,
      slides: [{
        number: 1,
        paragraphs: ['x'],
        background: 'red;background:url(https://evil)',
        backgroundImage: 'https://evil/x.png',
        shapes: [
          { box: { x: 0, y: 0, width: 1e9, height: 10 }, fill: 'url(x)', paragraphs: [{ runs: [{ text: 'x', color: 'expression(1)', sizePt: 1e9 }] }] },
          { box: { x: 0, y: 0, width: 10, height: 10 }, image: { src: 'data:image/svg+xml;base64,PHN2Zy8+', alt: 'svg' } },
        ],
      }],
    } as PresentationData;
    render(<OfficeSlidesView presentation={hostile} />);
    const canvas = screen.getByTestId('office-slide-canvas');
    expect(canvas.getAttribute('style') ?? '').not.toMatch(/evil|url\(/);
    expect(screen.queryByAltText('svg')).toBeNull();
    const run = screen.getByText('x');
    expect(run.getAttribute('style') ?? '').not.toMatch(/expression/);
    const shape = run.closest('[data-shape]') as HTMLElement;
    expect(Number.parseFloat(shape.style.width)).toBeLessThanOrEqual(300);
  });

  it('draws OpenDocument presentation pages the same way', async () => {
    render(<OfficeSlidesView presentation={await parseOdp(await openFiles(richOdpFiles()))} />);
    expect(styleOf(screen.getByTestId('office-slide-canvas')).backgroundColor).toBe('rgb(32, 48, 64)');
    expect(styleOf(screen.getByText('Box').closest('[data-shape]')).backgroundColor).toBe('rgb(0, 255, 0)');
    expect(screen.queryByText('speaker')).toBeNull();
  });
});

describe('OfficeTextView (formatted)', () => {
  it('renders headings, formatted runs, RTL, lists, tables and pictures', async () => {
    render(<OfficeTextView text={await parseOdt(await openFiles(richOdtFiles()))} />);
    expect(screen.getByRole('heading', { name: 'Report' })).toBeTruthy();
    const bold = screen.getByText('bold red');
    expect(styleOf(bold).fontWeight).toBe('700');
    expect(styleOf(bold).color).toBe('rgb(192, 0, 0)');
    expect(styleOf(bold).textDecorationLine || styleOf(bold).textDecoration).toContain('underline');
    expect(styleOf(screen.getByText('Plain', { exact: false }).closest('p')).textAlign).toBe('center');
    expect(screen.getByText('نص عربي').closest('p')?.getAttribute('dir')).toBe('rtl');
    expect(screen.getByText('first').closest('p')?.textContent).toBe('1.first');
    const table = screen.getByRole('table');
    expect(table.querySelector('td')?.getAttribute('colspan')).toBe('2');
    expect(screen.getByAltText('Chart').getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  });
});

describe('paragraph direction', () => {
  const odt = (styles: string, body: string) => ({
    'content.xml': `<office:document-content ${ODF_ROOT}><office:automatic-styles>${styles}</office:automatic-styles>`
      + `<office:body><office:text>${body}</office:text></office:body></office:document-content>`,
  });
  const dirOf = (text: string) => screen.getByText(text).closest('p')?.getAttribute('dir');

  it('odt: infers direction from the text when the file does not state it; explicit direction wins', async () => {
    const files = odt(
      '<style:style style:name="LTR" style:family="paragraph"><style:paragraph-properties style:writing-mode="lr-tb" fo:text-align="start"/></style:style>'
      + '<style:style style:name="S" style:family="paragraph"><style:paragraph-properties fo:text-align="start"/></style:style>',
      '<text:p text:style-name="S">مرحبا بالعالم</text:p><text:p>Hello world</text:p>'
      + '<text:p text:style-name="LTR">نص صريح الاتجاه</text:p><text:p>123 ...</text:p>',
    );
    render(<OfficeTextView text={await parseOdt(await openFiles(files))} />);
    const arabic = screen.getByText('مرحبا بالعالم').closest('p') as HTMLElement;
    expect(arabic.getAttribute('dir')).toBe('rtl');
    // "start" resolves against the paragraph's own direction: right for RTL.
    expect(['start', 'right', '']).toContain(arabic.style.textAlign);
    expect(dirOf('Hello world')).toBe('ltr');
    expect(dirOf('نص صريح الاتجاه')).toBe('ltr');
    expect(dirOf('123 ...')).toBeNull();
  });

  it('pptx/odp: infers direction for unmarked paragraphs; rtl="0" on the paragraph stays ltr', async () => {
    const shapes = pSp({ spPr: xfrm(0, 0, 100, 100), body: '<a:p><a:r><a:t>شريحة عربية</a:t></a:r></a:p>'
      + '<a:p><a:pPr rtl="0"/><a:r><a:t>عربي صريح</a:t></a:r></a:p>' });
    const slide = RICH_SLIDE.replace('<p:spTree>', `<p:spTree>${shapes}`);
    render(<OfficeSlidesView presentation={await parsePptx(await openFiles(richPptxFiles(slide)))} />);
    expect(dirOf('شريحة عربية')).toBe('rtl');
    expect(dirOf('عربي صريح')).toBe('ltr');
    expect(dirOf('Quarterly')).toBe('ltr');
  });
});
