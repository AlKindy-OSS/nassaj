/**
 * B-2322 — what the viewers of a reply another session woke read when it ends at its spend limit
 * after a person joined it. The browser shows it translated (`chatNotice.peerSpendLimit`); `content`
 * is the text for one that does not know the code. A reply nobody joined gets no such notice.
 */

export const PEER_SPEND_LIMIT_NOTICE_CODE = 'peer_spend_limit';

type SpendLimitEnd = {
  /** The limit that applied to this reply, in USD. */
  limitUsd: number;
  /** The reply had background work running, which ends with it. */
  hasBackgroundWork: boolean;
};

/** The fields of that notice, without its session and provider. */
export function peerSpendLimitNotice({ limitUsd, hasBackgroundWork }: SpendLimitEnd) {
  return {
    kind: 'notice' as const,
    noticeCode: PEER_SPEND_LIMIT_NOTICE_CODE,
    spendLimitUsd: limitUsd,
    ...(hasBackgroundWork ? { noticeReason: 'background_stopped' } : {}),
    content: `This reply was started by another session and reached its spend limit of $${limitUsd.toFixed(2)}, so it ended. `
      + 'Send a message, for example "continue", to go on without that limit. '
      + 'If your last message went unanswered, send it again.'
      + (hasBackgroundWork ? ' Background work this reply had started was stopped too.' : ''),
  };
}
