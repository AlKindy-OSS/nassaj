/**
 * Pure helpers for the composer's attachment status line: why Send is
 * disabled while something is attached, and which files carry an error.
 */

/** A refused or failed attachment, by file name. */
export interface AttachmentRejection {
  name: string;
  message: string;
}

interface SendBlockInput {
  hasAttachments: boolean;
  isWsConnected: boolean;
  isImageCropping: boolean;
  isCommandRunning: boolean;
  isReplyRunning: boolean;
}

/**
 * A disabled button fires no click, so a tap on it "does nothing". With an
 * attachment present the composer names the reason instead.
 *
 * @returns the i18n key (chat namespace) of the reason, or null when not blocked
 */
export function attachmentSendBlockedReasonKey(input: SendBlockInput): string | null {
  if (!input.hasAttachments) return null;
  if (!input.isWsConnected) return 'composer.attachments.blockedOffline';
  if (input.isImageCropping) return 'composer.attachments.blockedCropping';
  if (input.isCommandRunning) return 'composer.attachments.blockedCommandRunning';
  if (input.isReplyRunning) return 'composer.replyInProgress';
  return null;
}

/** Every per-file error, attached or not, in a stable order without duplicates. */
export function collectAttachmentRejections(
  imageErrors: Map<string, string>,
  fileErrors: Map<string, string>,
): AttachmentRejection[] {
  const merged = new Map<string, string>([...imageErrors, ...fileErrors]);
  return [...merged].map(([name, message]) => ({ name, message }));
}
