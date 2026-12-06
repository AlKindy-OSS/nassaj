import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import { MAX_SLIDES, type PresentationData, type SlideText } from '../../../utils/office/previewModel';
import { inferDirection } from '../../../utils/office/styleValues';

import SlideCanvas from './SlideCanvas';

/** The text of a slide, for presentations whose layout could not be read. */
function SlideTextList({ slide }: { slide: SlideText }) {
  const { t } = useTranslation('codeEditor');
  if (slide.paragraphs.length === 0) {
    return <p className="text-sm italic text-muted-foreground">{t('officePreview.emptySlide')}</p>;
  }
  return (
    <>
      {slide.paragraphs.map((text, index) => (
        <p
          // Paragraph order is fixed; duplicates are legitimate.
          key={index}
          dir={inferDirection(text)}
          className={`whitespace-pre-wrap text-start ${
            index === 0 ? 'text-base font-semibold text-foreground' : 'mt-1 text-sm text-foreground'
          }`}
        >
          {text}
        </p>
      ))}
    </>
  );
}

/**
 * Read-only presentation preview. Slides with a readable layout are drawn at
 * their real aspect ratio with positioned, formatted shapes; otherwise each
 * slide's text is listed in order.
 */
export default function OfficeSlidesView({ presentation }: { presentation: PresentationData }) {
  const { t } = useTranslation('codeEditor');
  const idPrefix = useId();
  const { size } = presentation;
  const positioned = Boolean(size) && presentation.slides.some((slide) => slide.shapes);
  return (
    <div className="h-full w-full overflow-auto">
      <div className="mx-auto flex max-w-4xl flex-col gap-4 p-4">
        <p className="text-xs text-muted-foreground">{t(positioned ? 'officePreview.slidesLayoutNotice' : 'officePreview.slidesNotice')}</p>
        {presentation.slides.length === 0 && (
          <p className="text-sm text-muted-foreground">{t('officePreview.noSlides')}</p>
        )}
        {presentation.slides.map((slide) => (
          <section
            key={slide.number}
            aria-labelledby={`${idPrefix}-slide-${slide.number}`}
            className={`rounded-lg border border-border bg-card shadow-sm ${
              size && slide.shapes ? 'overflow-hidden p-2 [contain-intrinsic-size:auto_480px] [content-visibility:auto]' : 'p-4'
            }`}
          >
            <h4 id={`${idPrefix}-slide-${slide.number}`} className="mb-2 text-xs font-medium text-muted-foreground">
              {t('officePreview.slide', { number: slide.number })}
            </h4>
            {size && slide.shapes ? <SlideCanvas slide={slide} size={size} /> : <SlideTextList slide={slide} />}
          </section>
        ))}
        {presentation.truncated && (
          <p className="text-xs text-muted-foreground">{t('officePreview.slidesTruncated', { count: MAX_SLIDES })}</p>
        )}
      </div>
    </div>
  );
}
