/**
 * RUNNER: vitest (`npm run test:client`) — jsdom (DOMParser).
 * Positioned slides (pptx/odp) and formatted OpenDocument text: the preview
 * model carries layout and formatting, and only validated values survive.
 */
import { describe, expect, it } from 'vitest';

import { parseOdp, parseOdt } from './parseOdf';
import { parsePptx } from './parsePptx';
import { MAX_IMAGES_PER_SLIDE, MAX_SHAPES_PER_SLIDE, type ImageBlock, type ParagraphBlock, type TableBlock } from './previewModel';
import { openFiles } from './testing/officeFixtures';
import { RICH_SLIDE, pSp, richOdpFiles, richOdtFiles, richPptxFiles, xfrm } from './testing/richFixtures';

const PNG_URL = /^data:image\/png;base64,/;

describe('parsePptx positioned slides', () => {
  it('reads slide size, background, inherited placeholder position and run formatting', async () => {
    const { size, slides } = await parsePptx(await openFiles(richPptxFiles()));
    expect(size).toEqual({ width: 960, height: 540 });
    const [slide] = slides;
    expect(slide.paragraphs).toEqual(['Quarterly plan', 'مرحبا', 'hostile', 'Header', 'A', 'B']);
    expect(slide.background).toBe('#102030');
    const title = slide.shapes?.[0];
    expect(title?.box.x).toBeCloseTo(5);
    expect(title?.box.y).toBeCloseTo(4.444, 2);
    expect(title?.box.width).toBeCloseTo(90);
    expect(title?.box.height).toBeCloseTo(16.667, 2);
    expect(title?.paragraphs?.[0]).toMatchObject({
      align: 'center',
      runs: [
        { text: 'Quarterly', bold: true, color: '#C00000', sizePt: 40 },
        { text: ' plan', color: '#111111', sizePt: 44 },
      ],
    });
  });

  it('reads theme fills, geometry, RTL paragraphs, bullets and drops hostile values', async () => {
    const [slide] = (await parsePptx(await openFiles(richPptxFiles()))).slides;
    const body = slide.shapes?.[1];
    expect(body).toMatchObject({ fill: '#4472C4', geometry: 'ellipse' });
    expect(body?.paragraphs?.[0]).toMatchObject({ rtl: true, align: 'right', bullet: '•', runs: [{ text: 'مرحبا', italic: true, underline: true, sizePt: 28 }] });
    const hostile = body?.paragraphs?.[1].runs[0];
    expect(hostile?.color).toBeUndefined();
    expect(hostile?.sizePt).toBeLessThanOrEqual(400);
  });

  it('embeds pictures as validated data URLs and tables as grids', async () => {
    const [slide] = (await parsePptx(await openFiles(richPptxFiles()))).slides;
    const picture = slide.shapes?.[2];
    expect(picture?.image).toMatchObject({ alt: 'Logo' });
    expect(picture?.image?.src).toMatch(PNG_URL);
    const table = slide.shapes?.[3]?.table;
    expect(table?.rows).toHaveLength(2);
    expect(table?.rows[0]).toHaveLength(1);
    expect(table?.rows[0][0]).toMatchObject({ colSpan: 2, fill: '#DDEEFF' });
    expect(table?.rows[1].map((cell) => cell.paragraphs[0].runs[0].text)).toEqual(['A', 'B']);
  });

  it('refuses non-image bytes posing as a picture', async () => {
    const files = richPptxFiles(RICH_SLIDE, { 'ppt/media/image1.png': '<svg onload="alert(1)"/>' });
    const [slide] = (await parsePptx(await openFiles(files))).slides;
    expect(slide.shapes?.some((shape) => shape.image)).toBe(false);
  });

  it('caps shapes and pictures per slide', async () => {
    const pictures = Array.from({ length: MAX_IMAGES_PER_SLIDE + 5 }, () =>
      `<p:pic><p:nvPicPr><p:cNvPr id="4" name="p"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill><p:spPr>${xfrm(0, 0, 10, 10)}</p:spPr></p:pic>`).join('');
    const shapes = pSp({ spPr: xfrm(0, 0, 10, 10), body: '<a:p><a:r><a:t>s</a:t></a:r></a:p>' }).repeat(MAX_SHAPES_PER_SLIDE + 5);
    const slide = RICH_SLIDE.replace('<p:spTree>', `<p:spTree>${pictures}${shapes}`);
    const [parsed] = (await parsePptx(await openFiles(richPptxFiles(slide)))).slides;
    expect(parsed.shapes?.length).toBeLessThanOrEqual(MAX_SHAPES_PER_SLIDE);
    expect(parsed.shapes?.filter((shape) => shape.image).length).toBe(MAX_IMAGES_PER_SLIDE);
  });
});

describe('parseOdt formatted blocks', () => {
  it('reads heading, run formatting, alignment, RTL, lists, tables and pictures', async () => {
    const { blocks } = await parseOdt(await openFiles(richOdtFiles()));
    const [heading, styled, arabic, first, second, table, image] = blocks as [
      ParagraphBlock, ParagraphBlock, ParagraphBlock, ParagraphBlock, ParagraphBlock, TableBlock, ImageBlock];
    expect(heading).toMatchObject({ text: 'Report', heading: 1, runs: [{ text: 'Report', bold: true, color: '#1F3864', sizePt: 15.6 }] });
    expect(styled.align).toBe('center');
    expect(styled.runs).toEqual([
      { text: 'Plain ', sizePt: 12 },
      { text: 'bold red', bold: true, color: '#C00000', underline: true, sizePt: 12 },
      { text: ' ', sizePt: 12 },
      { text: 'x', sizePt: 400 },
    ]);
    expect(arabic).toMatchObject({ text: 'نص عربي', rtl: true, align: 'end' });
    expect([first.bullet, second.bullet, first.level]).toEqual(['1.', '2.', 0]);
    expect(table.kind).toBe('table');
    expect(table.table.rows[0][0]).toMatchObject({ colSpan: 2, fill: '#DDEEFF' });
    expect(table.table.rows[1].map((cell) => cell.paragraphs[0].runs[0].text)).toEqual(['a', 'b']);
    expect(image).toMatchObject({ kind: 'image', text: 'Chart' });
    expect(image.src).toMatch(PNG_URL);
    expect(image.widthPt).toBeCloseTo(56.69, 1);
  });
});

describe('parseOdp positioned slides', () => {
  it('reads page size, background, frames, fills, text styles and pictures', async () => {
    const { size, slides } = await parseOdp(await openFiles(richOdpFiles()));
    expect(size?.width).toBeCloseTo(793.7, 0);
    const [slide] = slides;
    expect(slide.paragraphs).toEqual(['Title', 'Box']);
    expect(slide.background).toBe('#203040');
    const [title, box, picture] = slide.shapes ?? [];
    expect(title.box).toMatchObject({ x: 5, width: 90 });
    expect(title.box.y).toBeCloseTo(5);
    expect(title.paragraphs?.[0]).toMatchObject({ align: 'center', runs: [{ text: 'Title', bold: true, color: '#FFFFFF', sizePt: 40 }] });
    expect(box).toMatchObject({ fill: '#00FF00', box: { x: 50, y: 50, width: 25, height: 25 } });
    expect(picture.image?.src).toMatch(PNG_URL);
  });
});
