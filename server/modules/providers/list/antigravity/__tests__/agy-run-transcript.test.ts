/** B-2150: what `readAgyRunTranscript` answers when a read is refused. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { writeBrain } from './agy-transcript-fixture.js';

const reader = await import('@/modules/providers/shared/session-transcript-reader.js');
/** Refusals the next opens answer before the real reader is asked. */
let refusals: string[] = [];
let opens = 0;
mock.module('../../../shared/session-transcript-reader.js', { namedExports: {
  ...reader,
  openRunTranscript: async (input: Parameters<typeof reader.openRunTranscript>[0]) => {
    opens += 1;
    const reason = refusals.shift();
    return reason ? { reason } : reader.openRunTranscript(input);
  },
} });
const { readAgyRunTranscript } = await import('../agy-run-transcript.js');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-run-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const id = '21500000-0000-4000-8000-000000000001';
await writeBrain(root, id, 'text\n', null);

async function read(answers: string[], conversation = id) {
  refusals = answers;
  opens = 0;
  return { ...await readAgyRunTranscript(root, conversation), opens };
}

test('a file that changed while it was opened is tried once more, any other refusal is not', async () => {
  assert.deepEqual(await read([]), { text: 'text\n', opens: 1 });
  assert.deepEqual(await read(['changed_during_open']), { text: 'text\n', opens: 2 });
  assert.deepEqual(await read(['changed_during_open', 'changed_during_open']), { reason: 'changed_during_open', opens: 2 });
  assert.deepEqual(await read(['symlink']), { reason: 'symlink', opens: 1 });
});

test('a missing transcript is told apart from a refused one', async () => {
  assert.deepEqual(await read([], '21500000-0000-4000-8000-000000000002'), { reason: 'missing', opens: 1 });
});
