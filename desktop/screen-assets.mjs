/** The fonts and the logo of the launcher page, copied into its own folder (ADR-276 D4). */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(DESKTOP);
const FONT = 'node_modules/@fontsource/ibm-plex-sans-arabic';

/** File name in `screen/assets`, and the file of the repository or of its packages that it comes from. */
export const SCREEN_ASSETS = {
  'nassaj-logo-on-dark.svg': 'public/nassaj-logo-on-dark.svg',
  'LICENSE.ibm-plex-sans-arabic.txt': `${FONT}/LICENSE`,
  ...Object.fromEntries(['arabic', 'latin'].flatMap((script) => ['400', '600'].map((weight) => {
    const file = `ibm-plex-sans-arabic-${script}-${weight}-normal.woff2`;
    return [file, `${FONT}/files/${file}`];
  }))),
};

/** Write the assets that `screen/screen.js` loads; the folder is not in git. */
export function copyScreenAssets(folder = path.join(DESKTOP, 'screen', 'assets')) {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  for (const [name, source] of Object.entries(SCREEN_ASSETS)) fs.copyFileSync(path.join(ROOT, source), path.join(folder, name));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) copyScreenAssets();
