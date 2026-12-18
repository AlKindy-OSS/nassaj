import { Info } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useExecutionLimits, type ExecutionScope } from '../../hooks/useExecutionLimits';

import { resolveAnchoredPlacement } from './anchoredPopover';

function useLimitsPopover() {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({});
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!trigger.current) return;
      const { placement: _side, ...style } = resolveAnchoredPlacement({
        trigger: trigger.current.getBoundingClientRect(),
        viewport: { width: window.innerWidth, height: window.innerHeight },
        measuredHeight: 0,
        preferredWidth: 320,
        isRtl: document.documentElement.dir === 'rtl',
      });
      setPosition(style);
    };
    const dismiss = (event: Event) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    document.addEventListener('keydown', escape);
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      document.removeEventListener('keydown', escape);
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);
  return { open, setOpen, trigger, panel, position };
}

/** Read-only launch details. The adjacent mode switch remains the only permission control. */
export function ExecutionLimitsInfo(scope: ExecutionScope) {
  const { t } = useTranslation('chat');
  const id = useId();
  const limits = useExecutionLimits(scope);
  const { open, setOpen, trigger, panel, position } = useLimitsPopover();
  const title = t('executionLimits.title');
  return (
    <>
      <button
        type="button" ref={trigger} aria-label={title} aria-expanded={open}
        aria-controls={open ? id : undefined} aria-describedby={open ? `${id}-details` : undefined}
        onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setOpen(true); }}
        onClick={() => setOpen(value => !value)}
        className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-expanded:bg-muted aria-expanded:text-foreground"
      >
        <Info aria-hidden="true" className="h-4 w-4" />
      </button>
      {open && createPortal(
        <div
          id={id} ref={panel} role="region" aria-label={title} style={position}
          className="fixed z-[9999] overflow-y-auto rounded-xl border border-border bg-popover p-4 text-start text-sm leading-6 text-popover-foreground shadow-xl"
        >
          <p className="mb-2 text-base font-semibold">{title}</p>
          <div id={`${id}-details`} aria-live="polite">
            <LimitDetails limits={limits} />
          </div>
        </div>, document.body,
      )}
    </>
  );
}

function LimitDetails({ limits }: { limits: ReturnType<typeof useExecutionLimits> }) {
  const { t } = useTranslation('chat');
  if (!limits) return <p>{t('executionLimits.unverified')}</p>;
  return (
    <>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        {(['sandbox', 'network', 'approval'] as const).map(field => (
          <div key={field} className="contents">
            <dt>{t(`executionLimits.${field}.label`)}</dt>
            <dd className="text-end font-semibold">{t(`executionLimits.${field}.${limits[field]}`)}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 border-t border-border pt-2">
        {t(`executionLimits.enforcement.${limits.enforcement}`)}
      </p>
    </>
  );
}
