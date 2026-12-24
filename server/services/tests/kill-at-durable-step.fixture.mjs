/**
 * Preload for one fixture process: SIGKILL it right after its Nth durable step.
 * A step is a rename, an unlink or a synchronous child (git, the atomic exchange).
 * Without a reached limit the total is written beside the log, so a test can walk them all.
 */
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const limit = Number(process.env.FIXTURE_KILL_AT);
let steps = 0;
for (const [owner, name] of [[fs, 'renameSync'], [fs, 'unlinkSync'], [childProcess, 'spawnSync']]) {
    const original = owner[name];
    owner[name] = (...args) => {
        const result = original(...args);
        steps += 1;
        if (steps === limit) process.kill(process.pid, 'SIGKILL');
        return result;
    };
}
syncBuiltinESMExports();
process.on('exit', () => fs.writeFileSync(`${process.env.FIXTURE_LOG}.steps`, String(steps)));
