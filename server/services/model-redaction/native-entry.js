import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { hashTree, sameFileMap } from './bundle-file-set.js';
import { NATIVE_REDACT_ENTRIES, REDACTION_BUNDLE_FILES } from './claude-hook-bundle-pin.js';
import { chooseHookNode } from './hook-node.js';
import { lastRedactionBundle } from './redaction-bundle-deploy.js';
import { REDACTION_TAG, SYSTEM_NODE, shellQuote } from './redaction-entries.js';
import { runRedactionSelfTest } from './redaction-self-test.js';

const prefix = `PATH=/usr/bin:/bin; d=@NASSAJ_CORE@/hooks/model-secret-redact; h=$(getent passwd "$(id -u)" | cut -d: -f6); n=${SYSTEM_NODE};`;

/** Render only the pinned command. Quoting protects literal paths, including dollar signs. */
export function renderNativeEntry(harness, dir, home, node) {
  const entry = NATIVE_REDACT_ENTRIES[harness];
  if (![dir, home, node].every(file => path.isAbsolute(file) && !/[\p{Cc}]/u.test(file))) return null;
  if (!entry.command.startsWith(prefix) || !entry.command.endsWith(REDACTION_TAG)) return null;
  const body = entry.command.slice(prefix.length, -REDACTION_TAG.length);
  return `PATH=/usr/bin:/bin; d=${shellQuote(dir)}; h=${shellQuote(home)}; n=${shellQuote(node)};${body}# nassaj-${harness}-redaction`;
}

/** Return a candidate session hook only after the deployed bundle itself masks a synthetic key. */
export async function prepareCodexEntry({ env, userId, cwd, home = os.homedir(), systemNode = SYSTEM_NODE, bundle = lastRedactionBundle() }) {
  if (process.platform === 'win32' || !bundle?.verified) return null;
  try {
    if (!fs.lstatSync(bundle.dir).isDirectory() || !sameFileMap(hashTree(bundle.dir), REDACTION_BUNDLE_FILES)) return null;
    const command = renderNativeEntry('codex', bundle.dir, home, chooseHookNode({ systemNode }));
    if (!command) return null;
    const { matcher, timeout } = NATIVE_REDACT_ENTRIES.codex;
    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await runRedactionSelfTest({ env, cwd, userId, command }, { codex: true });
      if (outcome === 'masked') return { matcher, hooks: [{ type: 'command', command, timeout, onFailure: 'block' }] };
    }
  } catch { return null; }
  return null;
}
