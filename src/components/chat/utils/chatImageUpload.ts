/**
 * Composer image upload with a failure the sender can read.
 *
 * The upload goes through `authenticatedFetch` (bearer, CSRF, 401 refresh), so
 * its progress is indeterminate: fetch exposes no upload progress, and an XHR
 * twin would have to duplicate that auth path. What the caller gets instead is
 * a typed failure — HTTP status plus server text, network, or timeout.
 */

import { authenticatedFetch } from '../../../utils/api';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The step a send with attachments failed at: before upload, upload, or send. */
export type AttachmentSendStep = 'blocked' | 'upload' | 'send';

/** What the composer shows about a send that carries attachments. */
export type AttachmentSendStatus =
  | { phase: 'uploading' }
  | { phase: 'uploaded' }
  | { phase: 'failed'; step: AttachmentSendStep; reason: string };

/** Why an upload failed, as precise as the response allows. */
export type ChatUploadFailure =
  | { kind: 'http'; status: number; detail: string }
  | { kind: 'network'; detail: string }
  | { kind: 'timeout' };

/** Thrown by `uploadChatImages`; carries the classified failure. */
export class ChatUploadError extends Error {
  readonly failure: ChatUploadFailure;

  constructor(failure: ChatUploadFailure) {
    super(failure.kind === 'timeout' ? 'Upload timed out' : `Upload failed (${failure.kind})`);
    this.name = 'ChatUploadError';
    this.failure = failure;
  }
}

/** A phone upload over a weak link may be slow, but never silent forever. */
export const CHAT_IMAGE_UPLOAD_TIMEOUT_MS = 120_000;

/** Only for sends where WebSocketContext checks the complete serialized image frame. */
export const IMAGE_FRAME_CHECK_HEADERS = { 'X-Nassaj-Image-Frame-Check': '1' } as const;

async function readServerError(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    const error = (body as { error?: unknown } | null)?.error;
    return typeof error === 'string' ? error : '';
  } catch {
    return '';
  }
}

/**
 * Uploads composer images through `/upload-images` and returns the objects the
 * server expects on a prompt. Shared by the normal send and `/steer`.
 *
 * @throws ChatUploadError on an HTTP refusal, a network failure or a timeout
 */
export async function uploadChatImages(
  projectId: string,
  files: File[],
  timeoutMs = CHAT_IMAGE_UPLOAD_TIMEOUT_MS,
  { checksImageFrame = false } = {},
): Promise<unknown[]> {
  if (files.length === 0) return [];
  const formData = new FormData();
  files.forEach((file) => formData.append('images', file));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await authenticatedFetch(`/api/projects/${projectId}/upload-images`, {
      method: 'POST',
      headers: checksImageFrame ? IMAGE_FRAME_CHECK_HEADERS : {},
      body: formData,
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) throw new ChatUploadError({ kind: 'timeout' });
    throw new ChatUploadError({ kind: 'network', detail: error instanceof Error ? error.message : '' });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new ChatUploadError({ kind: 'http', status: response.status, detail: await readServerError(response) });
  }
  const result = await response.json();
  return result.images;
}

/**
 * One localized sentence for any upload failure (typed or not).
 *
 * @param error - what the upload threw
 * @param t - i18n translate bound to the `chat` namespace
 */
export function describeChatUploadFailure(error: unknown, t: Translate): string {
  if (!(error instanceof ChatUploadError)) {
    return error instanceof Error && error.message ? error.message : t('composer.attachments.unknownError');
  }
  const { failure } = error;
  if (failure.kind === 'timeout') return t('composer.attachments.timeout');
  if (failure.kind === 'network') {
    return [t('composer.attachments.networkError'), failure.detail].filter(Boolean).join(' — ');
  }
  const status = Number.isFinite(failure.status) ? `HTTP ${failure.status}` : 'HTTP';
  return [status, failure.detail].filter(Boolean).join(' — ');
}
