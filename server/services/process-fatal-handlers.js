/**
 * Last-resort process error handlers (moved from server/index.js unchanged,
 * plus ADR-242 C-2). See the asymmetry note at the install site in index.js.
 */
import fs from 'node:fs';

import { reportSchemaGroupRefusal } from '../modules/database/schema-catchup-registry.js';

/**
 * Registers the uncaughtException (log, close the database, exit) and
 * unhandledRejection (log only) handlers. A typed schema-group refusal
 * (ADR-242 C-2) is logged once per source and group and never exits.
 */
export function installProcessFatalHandlers({ closeUniversalConversationShadowRuntime, closeConnection }) {
    let fatalHandlerRan = false;
    process.on('uncaughtException', (error, origin) => {
        // ADR-242 C-2: a repository guard refuses before any SQL runs, so a timer or
        // callback that hits a degraded schema group leaves no partial state. Log one
        // code-only line per (source, group) and keep serving instead of a crash loop.
        if (reportSchemaGroupRefusal('uncaught', error)) return;
        // Guard against recursion if the logging/close path itself throws.
        if (fatalHandlerRan) {
            process.exit(1);
        }
        fatalHandlerRan = true;
        try {
            // writeSync, NOT console.error: PM2 attaches stderr as a PIPE, and
            // writes to a pipe are asynchronous — process.exit() below would
            // truncate the very record we are here to produce. fd 2 written
            // synchronously always lands in the log first.
            fs.writeSync(2, `[FATAL] uncaughtException (origin=${origin}) — exiting\n`
                + `        name: ${error?.name}\n`
                + `        code: ${error?.code}\n`
                + `        message: ${error?.message}\n`
                + `        stack: ${error?.stack}\n`);
        } catch { /* logging must never mask the original failure */ }
        try {
            closeUniversalConversationShadowRuntime();
            // Flush/checkpoint SQLite rather than dying with an open WAL.
            closeConnection();
        } catch { /* best effort only */ }
        process.exit(1);
    });

    process.on('unhandledRejection', (reason) => {
        if (reportSchemaGroupRefusal('rejection', reason)) return;
        const error = reason instanceof Error ? reason : null;
        console.error('[ERROR] unhandledRejection — request path failed, process kept alive', {
            name: error?.name,
            code: error?.code,
            message: error ? error.message : String(reason),
            stack: error?.stack,
        });
    });
}
