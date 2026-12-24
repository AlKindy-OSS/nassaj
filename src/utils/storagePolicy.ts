/**
 * Storage policy client: the fetch/save path for the owner-only
 * `/api/system/storage-policy`, plus a tiny shared store for the per-file
 * attachment cap read from the member-readable `/api/system/attachment-limit`,
 * so the settings screen and every open composer see the same value (T-2116).
 * The server enforces the cap on upload; this copy only refuses early.
 *
 * ADR-259: it also reads and drives the server-owned retention sweep (status,
 * the owner's one-time confirmation, the stop switch). The browser never lists
 * or deletes expired conversations itself.
 */

import { IMAGE_COUNT, IMAGE_MAX_TOTAL_BYTES, IMAGE_MB, imageTotalBytes } from '../../shared/image-limits.contract';

import { api, authenticatedFetch } from './api';
import {
  parseRetentionSweepStatus, parseSweepConfirmAccepted, parseSweepDisarmed, readContractRefusal,
  type RetentionSweepStatus,
} from './retentionContract';

export type StoragePolicy = {
  /** Null when the stored period is corrupt (`retentionDaysInvalid`); the owner re-enters it. */
  retentionDays: number | null;
  closedRetentionDays?: number | null;
  closedRetentionDaysInvalid?: boolean;
  retentionDaysIsDefault: boolean;
  retentionDaysInvalid?: boolean;
  imageMaxTotalBytes?: number;
  imageMaxMb: number;
  imageMaxMbIsDefault: boolean;
  imageMaxCount: number;
  imageMaxCountIsDefault: boolean;
  attachmentMaxMb: number;
  attachmentMaxMbIsDefault: boolean;
};

/** Server default for `attachmentMaxMb`; used while loading or when the read fails. */
export const DEFAULT_ATTACHMENT_MAX_MB = 50;
/** Upper bound of `attachmentMaxMb`; matches `ATTACHMENT_MAX_MB_BOUNDS` on the server. */
export const ATTACHMENT_MAX_MB_LIMIT = 200;

const STORAGE_POLICY_URL = '/api/system/storage-policy';
const ATTACHMENT_LIMIT_URL = '/api/system/attachment-limit';

/** Focus/visibility refreshes closer together than this reuse the last read. */
export const ATTACHMENT_LIMIT_REFRESH_MS = 10_000;

export const DEFAULT_IMAGE_LIMITS = {
  maxMb: IMAGE_MB.fallback, maxCount: IMAGE_COUNT.fallback, maxTotalBytes: IMAGE_MAX_TOTAL_BYTES,
};
let images = DEFAULT_IMAGE_LIMITS;
let generation = 0;
let attachmentMaxMb = DEFAULT_ATTACHMENT_MAX_MB;

/** Stable snapshot shared by the picker, paste, editing, and send paths. */
export function getImageLimits() {
  return images;
}

function validLimit(value: number | undefined, upper: number, current: number): number {
  return value && Number.isInteger(value) && value > 0 && value <= upper ? value : current;
}
let loadRequest: Promise<void> | null = null;
let lastLoadAt = 0;
const listeners = new Set<() => void>();

/** Reads the current policy; throws `Error(<status>)` on a non-OK response. */
export async function fetchStoragePolicy(): Promise<StoragePolicy> {
  const res = await authenticatedFetch(STORAGE_POLICY_URL);
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as StoragePolicy;
}

/** Writes a partial policy; throws `Error(<status>)` on a non-OK response. */
export async function saveStoragePolicy(patch: Partial<StoragePolicy>): Promise<StoragePolicy> {
  const res = await authenticatedFetch(STORAGE_POLICY_URL, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(String(res.status));
  const next = (await res.json()) as StoragePolicy;
  publishStoragePolicy(next);
  return next;
}

/** Shares a freshly read or saved policy with subscribers; ignores invalid values. */
export function publishStoragePolicy(policy: Partial<StoragePolicy>): void {
  generation++;
  const next = validLimit(policy.attachmentMaxMb, ATTACHMENT_MAX_MB_LIMIT, attachmentMaxMb);
  const maxMb = validLimit(policy.imageMaxMb, IMAGE_MB.max, images.maxMb);
  const maxCount = validLimit(policy.imageMaxCount, IMAGE_COUNT.max, images.maxCount);
  const ceiling = imageTotalBytes(maxMb, maxCount);
  const maxTotalBytes = validLimit(policy.imageMaxTotalBytes, ceiling, ceiling);
  if (maxMb !== images.maxMb || maxCount !== images.maxCount || maxTotalBytes !== images.maxTotalBytes) {
    images = { maxMb, maxCount, maxTotalBytes };
  } else if (next === attachmentMaxMb) return;
  attachmentMaxMb = next;
  listeners.forEach((listener) => listener());
}

/** Reads the effective attachment cap; any signed-in user may call it. */
async function fetchAttachmentLimit(): Promise<Partial<StoragePolicy>> {
  const res = await authenticatedFetch(ATTACHMENT_LIMIT_URL);
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as Partial<StoragePolicy>;
}

function startLoad(): void {
  lastLoadAt = Date.now();
  const started = ++generation;
  loadRequest = fetchAttachmentLimit().then(policy => {
    if (started === generation) publishStoragePolicy(policy);
  }, () => undefined);
}

/** Loads the cap once per page; a failure keeps the default without retry storms. */
export function ensureStoragePolicyLoaded(): void {
  if (!loadRequest) startLoad();
}

/**
 * Re-reads the cap so a limit changed in another tab or by the owner reaches an
 * open page (called on focus and when the page becomes visible). Throttled.
 */
export function refreshAttachmentLimit(): void {
  if (loadRequest && Date.now() - lastLoadAt < ATTACHMENT_LIMIT_REFRESH_MS) return;
  startLoad();
}

/** Current per-file attachment cap in MB (default until loaded). */
export function getAttachmentMaxMb(): number {
  return attachmentMaxMb;
}

/** Subscribes to cap changes; returns the unsubscribe function. */
export function subscribeStoragePolicy(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type {
  CountsByProvider, RetentionHoldReason, RetentionLastRun, RetentionSweepMode, RetentionSweepStatus,
} from './retentionContract';

/** A refused sweep request; `code` is the server's stable code when it sent one. */
export class RetentionSweepRefused extends Error {
  constructor(readonly code: string | null, readonly status: number) {
    super(String(status));
  }
}

async function readBody(response: Response): Promise<unknown> {
  return Promise.resolve().then(() => response.json()).catch(() => null);
}

async function refusal(response: Response): Promise<RetentionSweepRefused> {
  const { code } = readContractRefusal(response.status, await readBody(response));
  return new RetentionSweepRefused(code, response.status);
}

/** Reads the sweep status; throws `RetentionSweepRefused` on a refusal or a body off the D7 shape. */
export async function fetchRetentionSweep(): Promise<RetentionSweepStatus> {
  const res = await api.retentionSweep();
  if (!res.ok) throw await refusal(res);
  const status = parseRetentionSweepStatus(await readBody(res));
  if (!status) throw new RetentionSweepRefused(null, res.status);
  return status;
}

/** The owner's one-time go for exactly the count, period and cutoff that were shown (D4). */
export async function confirmRetentionSweep(input: {
  count: number; closedRetentionDays?: number; olderThanDays: number; cutoff: string; confirm: string;
}): Promise<void> {
  const res = await api.confirmRetentionSweep(input);
  if (!res.ok) throw await refusal(res);
  if (!parseSweepConfirmAccepted(await readBody(res))) throw new RetentionSweepRefused(null, res.status);
}

/** Returns the node to dry run: the stop switch. */
export async function disarmRetentionSweep(): Promise<void> {
  const res = await api.disarmRetentionSweep();
  if (!res.ok) throw await refusal(res);
  if (!parseSweepDisarmed(await readBody(res))) throw new RetentionSweepRefused(null, res.status);
}

/** Test-only: restores the default and forgets the cached request. */
export function resetStoragePolicyForTests(): void {
  attachmentMaxMb = DEFAULT_ATTACHMENT_MAX_MB;
  loadRequest = null;
  images = DEFAULT_IMAGE_LIMITS;
  generation++;
  lastLoadAt = 0;
  listeners.clear();
}
