/**
 * ADR-268 §6: the crossing snapshots the whole OpenCode install root, not the one binary.
 *
 * The official installer owns `~/.opencode`: `bin/opencode`, the `bin/opencode2` shim it
 * rewrites on every run, and the plugin `package.json` + `node_modules`. The root is captured
 * and restored as one directory tree (the `npm-prefix` layout: materialized beside the live
 * root, then swapped in by rename), so a rollback returns every file the installer touched.
 * A launcher anywhere else (an `OPENCODE_PATH` override, an npm copy) is not the official
 * layout and is refused before any change.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { HarnessDescriptor } from '../descriptors.js';
import type { BinaryLayoutSpec } from '../snapshot/binary-snapshot.js';
import { snapshotError } from '../snapshot/errors.js';
import type { HarnessSnapshotManifest } from '../snapshot/manifest.js';
import { OPENCODE_AUTH_STORE, OPENCODE_STORE } from '../snapshot/store-backup.js';

/** The install root name the official installer uses under HOME. */
const INSTALL_ROOT_NAME = '.opencode';
/** The installer's binary file name under `<root>/bin`: a file name on disk, not a harness id. */
const OPENCODE_BINARY_FILE_NAME = 'opencode';

/** `<root>/bin/opencode` → the install-root layout; anything else is SNAPSHOT_LAYOUT_MISMATCH. */
export function openCodeInstallRootLayout(binaryPath: string): BinaryLayoutSpec {
  const root = path.dirname(path.dirname(binaryPath));
  const shaped = path.isAbsolute(binaryPath) && path.basename(binaryPath) === OPENCODE_BINARY_FILE_NAME
    && path.basename(path.dirname(binaryPath)) === 'bin' && path.basename(root) === INSTALL_ROOT_NAME;
  const rootStat = shaped ? fs.lstatSync(root, { throwIfNoEntry: false }) : undefined;
  const binStat = shaped ? fs.lstatSync(binaryPath, { throwIfNoEntry: false }) : undefined;
  if (!rootStat?.isDirectory() || !binStat?.isFile()) throw snapshotError('SNAPSHOT_LAYOUT_MISMATCH');
  return { layout: 'npm-prefix', linkMode: 'copy', binaryPath, packageDir: root, symlinks: [] };
}

/** The opencode descriptor seen through the crossing's snapshot spec (root, stores, backup API). */
export function crossingSnapshotView(base: HarnessDescriptor): HarnessDescriptor {
  return {
    ...base,
    snapshot: {
      layout: 'npm-prefix', linkMode: 'copy', stores: [OPENCODE_STORE, OPENCODE_AUTH_STORE], storeBackup: 'sqlite-api',
      resolveLayout: openCodeInstallRootLayout,
    },
  };
}

/** The descriptor view a snapshot was taken with (boot reconcile compares live facts with it). */
export function snapshotViewFor(d: HarnessDescriptor, m: HarnessSnapshotManifest): HarnessDescriptor {
  return m.kind === 'crossing' ? crossingSnapshotView(d) : d;
}
