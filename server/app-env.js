// The application .env loader with no import side effect (B-1838). load-env.js
// runs it on import for the server; the workflow supervisor calls it only after
// its dormant check, so a dormant unit never reads (or dies on) the .env.
import fs from 'fs';
import path from 'path';

import { applyEnvContent } from './utils/env-file.js';
import { findAppRoot, getModuleDir } from './utils/runtime-paths.js';
import { DEFAULT_DATABASE_PATH } from './modules/database/database-path.js';

const __dirname = getModuleDir(import.meta.url);
// Resolve the repo/app root via the nearest /server folder so this file keeps finding the
// same top-level .env file from both /server/app-env.js and /dist-server/server/app-env.js.
const APP_ROOT = findAppRoot(__dirname);

/**
 * Apply `<appRoot>/.env` to `env` (values already set win) and default
 * DATABASE_PATH. Every process that reads the application database — the server
 * and the standalone workflow supervisor (B-1838) — loads its env through here.
 */
export function loadAppEnv({ appRoot = APP_ROOT, env = process.env } = {}) {
  const envPath = path.join(appRoot, '.env');
  try {
    applyEnvContent(fs.readFileSync(envPath, 'utf8'), env);
  } catch (e) {
    // A genuinely-missing .env is an optional-config case (env vars may instead be
    // supplied by the process manager / shell) — preserve the prior behavior: log
    // and continue. But any OTHER read error (EACCES, EISDIR, a partial/corrupt
    // read, the wrong cwd, ...) must NOT be swallowed: silently continuing would
    // let DATABASE_PATH fall through to the ~/.cloudcli/auth.db default below
    // instead of the live ~/.local/share/nassaj-dev/db.sqlite, booting the backend
    // on an empty database with a fresh bootstrap-owner window. Fail fast and loud.
    if (e.code !== 'ENOENT') {
      console.error(`FATAL: cannot read .env at ${envPath}: ${e.message}`);
      process.exit(1);
    }
    console.log('No .env file found or error reading it:', e.message);
  }
  // Keep the default database in a stable user-level location so rebuilding dist-server
  // never changes where the backend stores auth.db when DATABASE_PATH is not set explicitly.
  // The default is shared from modules/database/database-path.js so every consumer agrees.
  if (!env.DATABASE_PATH) {
    env.DATABASE_PATH = DEFAULT_DATABASE_PATH;
  }
}

