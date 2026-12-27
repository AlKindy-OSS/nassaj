import fs from 'node:fs/promises';
import path from 'node:path';
import { mock } from 'node:test';

/** Only the generated CLI fixtures omit serve. Opt-in executables always run the real probe. */
export async function mockFixtureProbe(matches: (file: string) => boolean): Promise<void> {
  const target = new URL('../self-test.js', import.meta.url).href;
  const real = await import(target);
  mock.module(target, { namedExports: {
    ...real,
    runOpenCode2ParitySelfTest: (file: string) => matches(file)
      ? Promise.resolve({ verdict: 'passed', check: null })
      : real.runOpenCode2ParitySelfTest(file),
  } });
}

/** Only the CLI is simulated. Store the connection id under the child data home, never the key. */
export async function installCredentialCli(sandboxHome: string): Promise<void> {
  const binary = path.join(sandboxHome, 'opencode');
  await fs.writeFile(binary, `#!${process.execPath}
const fs = require('node:fs');
const file = require('node:path').join(process.env.XDG_DATA_HOME || '.', 'connections.json');
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('opencode v2.6.7');
else if (!args.includes('--standalone') || args[0] !== 'auth') process.exit(1);
else if (args[1] === 'list') console.log(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '[]');
else if (args[1] === 'import') {
  const [entry] = JSON.parse(fs.readFileSync(0, 'utf8'));
  fs.mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
  fs.writeFileSync(file, JSON.stringify([{ id: entry.integrationID, connections: [{ id: entry.id, method: entry.value.type }] }]));
} else process.exit(1);
`, { mode: 0o700 });
  await mockFixtureProbe(file => file === binary);
  process.env.OPENCODE_PATH = binary;
}
