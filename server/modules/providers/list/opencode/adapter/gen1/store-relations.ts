/**
 * ADR-268 §5 gen-1 store relations: the legacy tables of `opencode.db`, read as they are.
 * Every reader names these relations instead of a table, so one query serves both generations.
 */
import type { OpenCodeStoreRelations } from '../store-generation.js';

/** Gen-1 relations: the tables themselves. */
export const OPENCODE_GEN1_STORE_RELATIONS: OpenCodeStoreRelations = Object.freeze({
  sessions: 'session',
  messages: 'message',
  parts: 'part',
});
