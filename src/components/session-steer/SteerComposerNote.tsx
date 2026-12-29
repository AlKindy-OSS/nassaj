import { useTranslation } from 'react-i18next';

import type { SendStatus } from '../chat/hooks/useSendDelivery';
import { Button } from '../../shared/view/ui/Button';

export interface SteerComposerNoteProps {
  starterName: string | null;
  peerSendStatus?: SendStatus | null;
  onCancel?: () => void;
}

/**
 * T-1903 (ADR-190) — ملاحظة أسفل صندوق الكتابة لغير بادئ الدور حين يستطيع
 * توجيهه: توضّح قبل أن يكتب أن التوجيه يُنفَّذ باسم بادئ الدور (وعلى اشتراكه)،
 * وأن أي تغيير يحتاج موافقة البادئ (T-2126 / ADR-237). T-1956: تلميح `/steer` للبادئ نفسه لم يعد
 * هنا — صار تلميحاً على مؤشّر في شريط الدور الجاري (RunStatusSteerHint) لأنّ
 * ظهوره الدائم كان مزعجاً.
 */
export default function SteerComposerNote({ starterName, peerSendStatus, onCancel }: SteerComposerNoteProps) {
  const { t } = useTranslation('chat');
  const isWaiting = peerSendStatus === 'waiting' || peerSendStatus === 'queued';
  return (
    <>
      {starterName && (
        <p className="mx-3 mt-1 text-xs text-muted-foreground sm:mx-0" data-testid="steer-composer-note">
          {t('steer.composerNote', { starter: starterName, defaultValue: 'Runs under {{starter}}’s name.' })}
        </p>
      )}
      <div className={peerSendStatus ? 'mx-3 flex flex-wrap items-center justify-between gap-x-2 py-1 text-sm leading-relaxed text-foreground sm:mx-0' : undefined}>
        <span role="status" className="min-w-0 grow basis-48">
          {peerSendStatus === 'waiting' && t('steer.peerWaiting')}
          {peerSendStatus === 'queued' && t('steer.sendQueued')}
          {peerSendStatus === 'sending' && t('steer.sending')}
          {peerSendStatus === 'cancelled' && t('steer.peerCancelled')}
        </span>
        {isWaiting && (
          <Button type="button" variant="ghost" size="smWrap" className="min-h-11 underline underline-offset-4 sm:min-h-9"
            onMouseDown={event => event.preventDefault()} onClick={onCancel}>
            {t('steer.cancelPeerSend')}
          </Button>
        )}
      </div>
    </>
  );
}
