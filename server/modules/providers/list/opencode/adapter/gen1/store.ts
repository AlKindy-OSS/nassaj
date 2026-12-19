/**
 * ADR-268 gen-1 store reads: token usage and stored fill of a turn, through the store
 * generation resolver (a database migrated by gen 2 is refused on gen 1 and reads as unknown).
 */
import { createOpenCodeStore } from '../store-readers.js';

/** Gen-1 store reads. */
export const OPENCODE_GEN1_STORE = createOpenCodeStore(1);
