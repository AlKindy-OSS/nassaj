/** A throwaway nassaj-core holding only an agy plugin and its manifest (B-2130 tests). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type MiniFiles = Record<string, string>;
export const sha = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');

/** `hooks.json` text with one marker, in the shape and with the token nassaj-core ships. */
export const hooksText = (mark: string) => `${JSON.stringify({ 'nassaj-service-gate': {
  PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: `@NASSAJ_CORE@/hooks/gate.js ${mark}`, timeout: 10 }] }],
} }, null, 2)}\n`;

export const miniPlugin = (mark: string): MiniFiles => ({
  'hooks.json': hooksText(mark),
  'plugin.json': `{"name":"nassaj","components":["agents","skills","hooks"],"mark":"${mark}"}\n`,
  'agents/researcher.md': `card ${mark}\n`,
  'skills/verify/SKILL.md': `skill ${mark}\n`,
  'skills/verify/scripts/run.sh': `#!/bin/sh\necho ${mark}\n`,
});

/** (Re)writes `core` so its plugin is exactly `files`, with a matching manifest. */
export function writeMiniCore(core: string, files: MiniFiles): void {
  fs.rmSync(path.join(core, 'agy'), { recursive: true, force: true });
  const manifest: Record<string, { mode: string; sha256: string }> = {};
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(core, 'agy', 'nassaj', rel);
    const mode = rel.endsWith('.sh') ? '0755' : '0644';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    fs.chmodSync(file, Number.parseInt(mode, 8));
    manifest[`agy/nassaj/${rel}`] = { mode, sha256: sha(text) };
  }
  fs.mkdirSync(path.join(core, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(core, 'dist', 'MANIFEST.json'), JSON.stringify({ files: manifest }));
}
