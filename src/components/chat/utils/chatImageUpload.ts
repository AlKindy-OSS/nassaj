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

/** The slowest link worth waiting for; `fetch` reports no progress, so size sets the limit. */
const SLOWEST_UPLOAD_BYTES_PER_MS = 32;

/** How long one upload of these files may take (B-2278). */
export const uploadTimeLimitMs = (files: readonly File[]): number => CHAT_IMAGE_UPLOAD_TIMEOUT_MS
  + files.reduce((sum, file) => sum + file.size, 0) / SLOWEST_UPLOAD_BYTES_PER_MS;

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
  timeoutMs = uploadTimeLimitMs(files),
  { checksImageFrame = false } = {},
): Promise<unknown[]> {
  if (files.length === 0) return [];
  const formData = new FormData();
  files.forEach((file) => formData.append('images', file));
  return postChatUpload(`/api/projects/${projectId}/upload-images`, {
    headers: checksImageFrame ? IMAGE_FRAME_CHECK_HEADERS : {}, body: formData,
  }, async (response) => {
    if (!response.ok) {
      throw new ChatUploadError({ kind: 'http', status: response.status, detail: await readServerError(response) });
    }
    return (await response.json()).images;
  }, timeoutMs);
}

/**
 * Posts composer attachments and reads the answer, all within one time limit: a body that
 * never arrives must release the composer too (B-2278).
 */
export async function postChatUpload<T>(
  url: string,
  init: { headers: Record<string, string>; body: FormData },
  read: (response: Response) => Promise<T>,
  timeoutMs = CHAT_IMAGE_UPLOAD_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const failed = (error: unknown) => (controller.signal.aborted ? new ChatUploadError({ kind: 'timeout' }) : error);
  try {
    const response = await authenticatedFetch(url, { method: 'POST', ...init, signal: controller.signal })
      .catch((error: unknown) => {
        throw new ChatUploadError({ kind: 'network', detail: error instanceof Error ? error.message : '' });
      });
    return await read(response);
  } catch (error) {
    throw failed(error);
  } finally {
    clearTimeout(timer);
  }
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
