import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight } from 'lucide-react';

import type { Step } from './lightboxNav';
import type { LightboxNav } from './useLightboxNav';

const NAV_BUTTON_CLASS = 'absolute top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/55 p-2.5 text-white '
  + 'transition-colors hover:bg-black/75 focus:outline-none focus-visible:ring-2 focus-visible:ring-white '
  + 'disabled:cursor-not-allowed disabled:opacity-30';

/**
 * T-2170 — previous/next buttons, the "2 / 3" counter and the caption.
 *
 * Laid out in the gallery's own direction, so "previous" sits on the side the
 * first picture sits on (right in RTL) and its chevron points that way. Hidden
 * entirely for a single picture. Insets are raw logical properties: the
 * `start-*`/`end-*` utilities of tailwindcss-rtl set both sides inside a
 * `dir` island nested in the other direction.
 */
const LightboxNavControls = ({ nav, onStep }: { nav: LightboxNav; onStep: (step: Step) => boolean }) => {
  const { t } = useTranslation('chat');
  if (nav.total < 2) return null;
  const rtl = nav.dir === 'rtl';
  const PrevIcon = rtl ? ChevronRight : ChevronLeft;
  const NextIcon = rtl ? ChevronLeft : ChevronRight;
  return (
    <div dir={nav.dir} className="contents">
      <button type="button" className={`${NAV_BUTTON_CLASS} [inset-inline-start:0.75rem]`} aria-label={t('images.previous')}
        disabled={nav.index <= 0} onClick={() => onStep(-1)}>
        <PrevIcon className="h-5 w-5" aria-hidden="true" />
      </button>
      <button type="button" className={`${NAV_BUTTON_CLASS} [inset-inline-end:0.75rem]`} aria-label={t('images.next')}
        disabled={nav.index >= nav.total - 1} onClick={() => onStep(1)}>
        <NextIcon className="h-5 w-5" aria-hidden="true" />
      </button>
      <p className="absolute inset-x-16 top-4 z-10 mx-auto flex w-fit max-w-[min(40rem,calc(100%-8rem))] items-center gap-3 rounded-full bg-black/60 px-4 py-1.5 text-sm text-white">
        <span dir="ltr" aria-live="polite" className="flex-none tabular-nums opacity-75">
          {t('images.position', { current: nav.index + 1, total: nav.total })}
        </span>
        {nav.caption && <span className="truncate [unicode-bidi:plaintext]">{nav.caption}</span>}
      </p>
    </div>
  );
};

export default LightboxNavControls;
