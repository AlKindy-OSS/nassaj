/**
 * transcript-home-events — tells the session watcher that a run writes its transcript in a home
 * that may not have existed when the server started (T-2260). A leaf, so the spawn path can name a
 * home without loading the watcher.
 */

/** @type {((provider: string, rootPath: string) => Promise<void>)|null} */
let listener = null;

/** @param {((provider: string, rootPath: string) => Promise<void>)|null} next the watcher's hook, or null when it closes */
export function configureTranscriptHomeListener(next) {
  listener = next;
}

/**
 * Names the transcript root a run writes to. Never throws: a watch that cannot start leaves the
 * history lookup, which finds the file by itself.
 * @param {string} provider
 * @param {string} rootPath absolute transcript root (`<CODEX_HOME>/sessions`, an OpenCode data dir)
 */
export async function noteTranscriptHome(provider, rootPath) {
  try {
    await listener?.(provider, rootPath);
  } catch (error) {
    console.error('Could not watch a new transcript home', {
      provider, error: error instanceof Error ? error.message : String(error),
    });
  }
}
