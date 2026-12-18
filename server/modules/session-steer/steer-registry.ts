/**
 * Server-registered `midTurnInjection` capability (T-1903). A provider is
 * steerable only when its runtime registered an adapter here; the client's
 * word about the provider is never consulted. Claude and Codex (App Server
 * runs, B-2038) register at load; the matrix (`steer.midTurn`) must agree (G3).
 */

import type { SteerImageRef } from '../../../shared/session-steer.contract.js';

import type { SteerRun } from './steer-run.js';

export type MidTurnInjectionAdapter = {
  /** The live run of this session, or null when none is running. */
  findRun(sessionId: string): SteerRun | null;
  /** A run is live but was started without a steer controller (no consent/hooks at start). */
  hasUnarmedRun?(sessionId: string): boolean;
  /**
   * Provider-native payload hash persisted to prove delivery from the transcript,
   * over the canonical form the provider records (with the steer's stored images).
   */
  payloadHash(wrapped: string, images?: readonly SteerImageRef[]): string | null;
  /** The runtime binds the native uuid to the receipt-identity column (else the row carrier holds it). */
  receiptIdentity?: boolean;
};

const adapters = new Map<string, MidTurnInjectionAdapter>();

/** Registers (or replaces) the adapter of one provider. */
export function registerMidTurnInjection(provider: string, adapter: MidTurnInjectionAdapter): void {
  adapters.set(provider, adapter);
}

/** The adapter of a provider, or null when it cannot take mid-turn input. */
export function getMidTurnInjection(provider: string | null | undefined): MidTurnInjectionAdapter | null {
  return provider ? adapters.get(provider) ?? null : null;
}

/** Capability flag exposed to clients. */
export function supportsMidTurnInjection(provider: string | null | undefined): boolean {
  return getMidTurnInjection(provider) !== null;
}

/** Test seam. */
export function __resetMidTurnInjectionForTests(): void {
  adapters.clear();
}
