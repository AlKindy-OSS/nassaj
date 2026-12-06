import type { CSSProperties } from 'react';

import type { SlideShape, SlideText } from '../../../utils/office/previewModel';
import { clampNumber, isRasterDataUrl, safeColor } from '../../../utils/office/styleValues';

import { PreviewTableView, RichParagraphView } from './RichContent';
import type { FontSizer } from './richTextStyle';

const MIN_SLIDE_PT = 1;
const DEFAULT_FONT_PT = 18;
const MAX_SLIDE_PT = 4032; // PowerPoint's 56 in maximum
const JUSTIFY: Record<NonNullable<SlideShape['anchor']>, CSSProperties['justifyContent']> = { top: 'flex-start', middle: 'center', bottom: 'flex-end' };
const RADIUS: Partial<Record<NonNullable<SlideShape['geometry']>, string>> = { ellipse: '50%', roundRect: '8%' };

const round = (value: number): number => Math.round(value * 10_000) / 10_000;

/**
 * Font sizes and insets scale with the slide: points become a share of the
 * canvas width in container query units, so text keeps its place at any size.
 */
const slideFontSizer = (slideWidthPt: number): FontSizer => (pt) => `${round((pt / slideWidthPt) * 100)}cqw`;

/**
 * Absolute placement of a shape. Slide coordinates are physical (measured
 * from the top-left corner in every language), so `left`/`top` are correct
 * here; the canvas is pinned to `dir="ltr"` for the same reason.
 */
function shapeStyle(shape: SlideShape, fontSize: FontSizer): CSSProperties {
  const { box } = shape;
  const rotation = clampNumber(box.rotation, -360, 360);
  const line = safeColor(shape.line);
  return {
    position: 'absolute',
    left: `${clampNumber(box.x, -100, 200) ?? 0}%`,
    top: `${clampNumber(box.y, -100, 200) ?? 0}%`,
    width: `${clampNumber(box.width, 0, 300) ?? 0}%`,
    height: `${clampNumber(box.height, 0, 300) ?? 0}%`,
    transform: rotation ? `rotate(${rotation}deg)` : undefined,
    backgroundColor: safeColor(shape.fill),
    border: line ? `1px solid ${line}` : undefined,
    borderRadius: shape.geometry ? RADIUS[shape.geometry] : undefined,
    display: 'flex',
    flexDirection: 'column',
    justifyContent: shape.anchor ? JUSTIFY[shape.anchor] : 'flex-start',
    padding: shape.paragraphs ? `${fontSize(3.6)} ${fontSize(7.2)}` : undefined,
    lineHeight: 1.2,
  };
}

function ShapeView({ shape, fontSize }: { shape: SlideShape; fontSize: FontSizer }) {
  const image = shape.image && isRasterDataUrl(shape.image.src) ? shape.image : null;
  return (
    <div data-shape="" style={shapeStyle(shape, fontSize)}>
      {image && (
        <img src={image.src} alt={image.alt} draggable={false} decoding="async" className="absolute inset-0 h-full w-full object-fill" />
      )}
      {shape.table && <PreviewTableView table={shape.table} fontSize={fontSize} className="h-full w-full" />}
      {shape.paragraphs?.map((paragraph, index) => (
        <RichParagraphView key={index} paragraph={paragraph} fontSize={fontSize} className="relative" />
      ))}
    </div>
  );
}

type SlideCanvasProps = { slide: SlideText; size: { width: number; height: number } };

/** One slide drawn at its real aspect ratio, with its background and positioned shapes. */
export default function SlideCanvas({ slide, size }: SlideCanvasProps) {
  const width = clampNumber(size.width, MIN_SLIDE_PT, MAX_SLIDE_PT) ?? 720;
  const height = clampNumber(size.height, MIN_SLIDE_PT, MAX_SLIDE_PT) ?? 540;
  const fontSize = slideFontSizer(width);
  const backgroundImage = isRasterDataUrl(slide.backgroundImage) ? `url("${slide.backgroundImage}")` : undefined;
  return (
    <div
      data-testid="office-slide-canvas"
      dir="ltr"
      className="relative w-full overflow-hidden [container-type:inline-size]"
      style={{
        aspectRatio: `${width} / ${height}`,
        backgroundColor: safeColor(slide.background) ?? '#FFFFFF',
        backgroundImage,
        backgroundSize: backgroundImage ? '100% 100%' : undefined,
        color: '#000000',
      }}
    >
      {/* Container units resolve against the canvas, so the default size is set one level in. */}
      <div className="absolute inset-0" style={{ fontSize: fontSize(DEFAULT_FONT_PT) }}>
        {slide.shapes?.map((shape, index) => (
          // Drawing order is fixed; the index is the stable key.
          <ShapeView key={index} shape={shape} fontSize={fontSize} />
        ))}
      </div>
    </div>
  );
}
