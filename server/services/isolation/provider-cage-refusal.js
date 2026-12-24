/**
 * provider-cage-refusal (B-2161) — the refusals of provider-cage-database.js, apart from it so that
 * the places that only show them to a user do not load the sandbox. No imports on purpose.
 */

/** `code` of every refusal below. */
export const CAGE_DATABASE_REFUSED = 'CAGE_DATABASE_REFUSED';
const REFUSED = 'The provider sandbox refused this launch: ';
const RECOVERY = 'If you did not do this yourself, find out what moved it first. If you did, restart the server.';
/** What a user may read: no server path. The server log names the folder. */
export const CAGE_DATABASE_REFUSALS = Object.freeze({
  missing: `${REFUSED}the server's database or its folder is missing, so it cannot be hidden. Put it back. ${RECOVERY}`,
  replaced: `${REFUSED}the server's database is not where it was when the server started. ${RECOVERY}`,
  working_folder: `${REFUSED}this folder belongs to the server's database. Open another folder, or move the `
    + 'database to a folder of its own and set DATABASE_PATH.',
  shared_store: `${REFUSED}a folder every chat writes to (.cache, .npm, the transcripts or the member folders) lies in `
    + 'the server\'s database folder. Separate them, then restart the server.',
});

/** A launch the sandbox cannot make safe; nothing was started. */
export class CageDatabaseRefusal extends Error {
  /** @param {keyof typeof CAGE_DATABASE_REFUSALS} reason @param {string} folder for the server log only */
  constructor(reason, folder) {
    super(CAGE_DATABASE_REFUSALS[reason]);
    this.name = 'CageDatabaseRefusal';
    this.code = CAGE_DATABASE_REFUSED;
    this.reason = reason;
    console.error('[provider-cage] launch refused', { reason, folder });
  }
}
