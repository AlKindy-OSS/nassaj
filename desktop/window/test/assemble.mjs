/**
 * The folders that the tests run: both builds of the window with stand-in.cjs in the place of the launcher.
 *
 *   node assemble.mjs <staged package> <test build> <user build> <new folder>
 *
 * Moves the runtime out of the staged package, because a copy takes minutes; the user build gets only Node.
 */
import fs from 'node:fs';
import path from 'node:path';

const HERE = import.meta.dirname;
const [stage, testBuild, userBuild, output] = process.argv.slice(2).map((folder) => path.resolve(folder));
const staged = (...parts) => path.join(stage, 'resources', ...parts);

function assemble(window, folder) {
  const resources = path.join(folder, 'resources');
  fs.cpSync(window, folder, { recursive: true });
  fs.cpSync(path.join(HERE, 'screen'), path.join(resources, 'launcher', 'screen'), { recursive: true });
  fs.copyFileSync(path.join(HERE, 'stand-in.cjs'), path.join(resources, 'launcher', 'main.cjs'));
  fs.copyFileSync(staged('nassaj.ico'), path.join(resources, 'nassaj.ico'));
  return path.join(resources, 'runtime');
}

const user = assemble(userBuild, path.join(output, 'user'));
fs.mkdirSync(user);
fs.copyFileSync(staged('runtime', 'node.exe'), path.join(user, 'node.exe'));
fs.renameSync(staged('runtime'), assemble(testBuild, path.join(output, 'test')));
