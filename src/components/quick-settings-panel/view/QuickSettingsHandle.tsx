import type {
  MouseEvent as ReactMouseEvent,
  Ref,
  TouchEvent as ReactTouchEvent,
} from 'react';
import {
  ChevronLeft,
  ChevronRight,
  GripVertical,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useIsImageOverlayOpen } from '../../../stores/imageOverlayStore';
import type { QuickSettingsHandleStyle } from '../types';

type QuickSettingsHandleProps = {
  isOpen: boolean;
  isDragging: boolean;
  style: QuickSettingsHandleStyle;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onTouchStart: (event: ReactTouchEvent<HTMLButtonElement>) => void;
  /** Focus target when the drawer closes from inside (Escape, backdrop). */
  buttonRef?: Ref<HTMLButtonElement>;
  /** Id of the drawer this handle opens, for `aria-controls`. */
  controlsId?: string;
};

export default function QuickSettingsHandle({
  isOpen,
  isDragging,
  style,
  onClick,
  onMouseDown,
  onTouchStart,
  buttonRef,
  controlsId,
}: QuickSettingsHandleProps) {
  const { t } = useTranslation('settings');
  // T-2173: an enlarged image covers the screen; the edge notch steps aside
  // (the drawer itself, if open, is left alone).
  const imageOverlayOpen = useIsImageOverlayOpen();

  const placementClass = isOpen ? 'end-64' : 'end-0';
  const borderClass = isDragging
    ? 'border-primary'
    : 'border-border';
  const transitionClass = isDragging
    ? ''
    : 'transition-all duration-150 ease-out';
  const cursorClass = isDragging ? 'cursor-grabbing' : 'cursor-pointer';
  const ariaLabel = isDragging
    ? t('quickSettings.dragHandle.dragging')
    : isOpen
      ? t('quickSettings.dragHandle.closePanel')
      : t('quickSettings.dragHandle.openPanel');
  const title = isDragging
    ? t('quickSettings.dragHandle.draggingStatus')
    : t('quickSettings.dragHandle.toggleAndMove');

  const { transform: baseTransform, ...positionStyle } = style;

  if (imageOverlayOpen) return null;

  return (
    <div
      className={`fixed ${placementClass} z-[10002] ${transitionClass} ${!isOpen && !isDragging ? 'ltr:translate-x-[75%] rtl:-translate-x-[75%] ltr:hover:translate-x-0 rtl:hover:translate-x-0' : ''}`}
      style={positionStyle}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={isOpen}
        aria-controls={controlsId}
        onClick={onClick}
        onMouseDown={onMouseDown}
        onTouchStart={onTouchStart}
        className={`border bg-card ${borderClass} rounded-s-md p-2 shadow-lg transition-[colors,transform,opacity] hover:bg-accent ${cursorClass} touch-none`}
        style={{
          transform: baseTransform,
          touchAction: 'none',
          WebkitTouchCallout: 'none',
          WebkitUserSelect: 'none',
        }}
        aria-label={ariaLabel}
        title={title}
      >
        {isDragging ? (
          <GripVertical className="h-5 w-5 text-primary" />
        ) : isOpen ? (
          <ChevronRight className="h-5 w-5 text-muted-foreground rtl:rotate-180" />
        ) : (
          <ChevronLeft className="h-5 w-5 text-muted-foreground rtl:rotate-180" />
        )}
      </button>
    </div>
  );
}
