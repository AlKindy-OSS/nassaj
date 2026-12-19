/**
 * ADR-268 gen-2 store reads: token usage and stored fill of a turn. A crossed member whose
 * database is not migrated yet reads the legacy tables; once `session_v2` exists only the
 * gen-2 tables are read (the legacy ones are frozen).
 */
import { createOpenCodeStore } from '../store-readers.js';

/** Gen-2 store reads. */
export const OPENCODE_GEN2_STORE = createOpenCodeStore(2);
