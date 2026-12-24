import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BODY_AXIS_IDS } from './bodyEngineMatrix.js';
import { BATCH_HARNESS_IDS } from './harness-update-batch.js';
import { sortByHarnessOrder } from './harnessOrder.js';
import {
  HARNESS_AVAILABILITY_KEY,
  HARNESS_AVAILABILITY_RESERVED_PREFIX,
  HARNESS_AVAILABILITY_UNAVAILABLE_CODE,
  HARNESS_DEFAULT_CONFIRMED_KEY,
  HARNESS_DISABLED_CODE,
  OWNER_TOGGLEABLE_HARNESS_IDS,
  RUN_PROVIDER_TO_HARNESS,
  availabilityHarnessOfRunProvider,
  confirmsDefaultHarness,
  deriveDefaultHarness,
  enabledHarnessIds,
  harnessAvailabilityRefusal,
  harnessOfRunProvider,
  INVALID_HARNESS_AVAILABILITY_CODE,
  parseHarnessAvailabilityUpdate,
  parseStoredHarnessAvailability,
  validateHarnessAvailabilityUpdate,
} from './harness-availability.contract.js';

// ADR-258 (T-2231). Every case runs over the whole body axis: no harness is special.

describe('harness availability: codes and storage key', () => {
  it('names the two refusal codes and keeps the key under the reserved prefix', () => {
    assert.equal(HARNESS_DISABLED_CODE, 'harness_disabled');
    assert.equal(HARNESS_AVAILABILITY_UNAVAILABLE_CODE, 'harness_availability_unavailable');
    assert.ok(HARNESS_AVAILABILITY_KEY.startsWith(HARNESS_AVAILABILITY_RESERVED_PREFIX));
  });

  it('marks harness_disabled permanent and the unreadable setting retryable', () => {
    assert.deepEqual(harnessAvailabilityRefusal(HARNESS_DISABLED_CODE), { code: 'harness_disabled', retryable: false });
    assert.deepEqual(
      harnessAvailabilityRefusal(HARNESS_AVAILABILITY_UNAVAILABLE_CODE),
      { code: 'harness_availability_unavailable', retryable: true },
    );
    assert.equal(harnessAvailabilityRefusal('harness_updating'), null);
    assert.equal(harnessAvailabilityRefusal(undefined), null);
  });
});

describe('harness availability: the closed owner list', () => {
  it('is the body axis minus retired and statically disabled ids, in axis order', () => {
    assert.deepEqual([...OWNER_TOGGLEABLE_HARNESS_IDS], ['claude', 'opencode', 'codex', 'antigravity', 'dsh']);
    for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) assert.ok(BODY_AXIS_IDS.some(body => body === id));
  });

  it('matches the update-all list, so a disabled harness is still updated (C5)', () => {
    // Same members; the batch admits in the one display order (shared/harnessOrder.ts).
    assert.deepEqual(sortByHarnessOrder(OWNER_TOGGLEABLE_HARNESS_IDS), [...BATCH_HARNESS_IDS]);
  });
});

describe('harness availability: run provider to harness', () => {
  it('maps aliases and carriers to the harness whose binary runs', () => {
    assert.equal(harnessOfRunProvider('glm'), 'opencode');
    assert.equal(harnessOfRunProvider('agy'), 'antigravity');
    assert.equal(harnessOfRunProvider('deepseek'), 'deepseek');
    assert.equal(harnessOfRunProvider('nope'), null);
    assert.equal(harnessOfRunProvider(undefined), null);
    assert.equal(harnessOfRunProvider('toString'), null);
    assert.ok(Object.isFrozen(RUN_PROVIDER_TO_HARNESS));
  });

  it('maps every body-axis id to itself on the availability axis', () => {
    for (const id of BODY_AXIS_IDS) assert.equal(availabilityHarnessOfRunProvider(id), id);
  });

  it('keeps the carrier and the alias on the axis', () => {
    assert.equal(availabilityHarnessOfRunProvider('glm'), 'opencode');
    assert.equal(availabilityHarnessOfRunProvider('agy'), 'antigravity');
  });

  it('puts harness-less runs outside the axis (M5)', () => {
    assert.equal(availabilityHarnessOfRunProvider('deepseek'), null);
    assert.equal(availabilityHarnessOfRunProvider('unknown'), null);
    assert.equal(availabilityHarnessOfRunProvider('glm', { hostedWithoutHarness: true }), null);
    assert.equal(availabilityHarnessOfRunProvider('deepseek', { hostedWithoutHarness: true }), null);
  });

  it('never lets the hosted flag free a run that has a real harness binary', () => {
    for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
      assert.equal(availabilityHarnessOfRunProvider(id, { hostedWithoutHarness: true }), id);
    }
  });
});

describe('harness availability: enabled list', () => {
  it('is every toggleable harness when nothing is disabled', () => {
    assert.deepEqual(enabledHarnessIds([]), [...OWNER_TOGGLEABLE_HARNESS_IDS]);
  });

  it('drops each harness in turn and nothing else', () => {
    for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
      assert.deepEqual(enabledHarnessIds([id]), OWNER_TOGGLEABLE_HARNESS_IDS.filter(other => other !== id));
    }
  });

  it('never enables a retired or statically disabled id', () => {
    assert.ok(!enabledHarnessIds([]).some(id => (id as string) === 'cursor'));
  });
});

describe('harness availability: default harness', () => {
  const all = enabledHarnessIds([]);

  it('falls back to the first enabled harness in axis order when unset', () => {
    assert.equal(deriveDefaultHarness(all, null), OWNER_TOGGLEABLE_HARNESS_IDS[0]);
    for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
      const enabled = enabledHarnessIds([id]);
      assert.equal(deriveDefaultHarness(enabled, null), enabled[0]);
      assert.notEqual(deriveDefaultHarness(enabled, null), id);
    }
  });

  it('keeps a stored choice while it is enabled, for every harness', () => {
    for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) assert.equal(deriveDefaultHarness(all, id), id);
  });

  it('ignores a stored choice that is disabled, unknown or not a string', () => {
    for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
      const enabled = enabledHarnessIds([id]);
      assert.equal(deriveDefaultHarness(enabled, id), enabled[0]);
    }
    assert.equal(deriveDefaultHarness(all, 'cursor'), all[0]);
    assert.equal(deriveDefaultHarness(all, 42), all[0]);
  });

  it('tries preferences in order: member choice, then node default', () => {
    assert.equal(deriveDefaultHarness(all, 'codex', 'dsh'), 'codex');
    assert.equal(deriveDefaultHarness(enabledHarnessIds(['codex']), 'codex', 'dsh'), 'dsh');
    assert.equal(deriveDefaultHarness(enabledHarnessIds(['codex', 'dsh']), 'codex', 'dsh'), 'claude');
  });

  it('orders the fallback by the body axis, not by the input order', () => {
    assert.equal(deriveDefaultHarness(['dsh', 'codex'], null), 'codex');
  });

  it('answers null when nothing is enabled', () => {
    assert.equal(deriveDefaultHarness([], 'claude'), null);
  });
});

describe('harness availability: owner update body', () => {
  it('accepts a strict body and normalizes the disabled list to axis order', () => {
    assert.deepEqual(
      parseHarnessAvailabilityUpdate({ disabled: ['dsh', 'codex'], defaultHarness: 'claude', revision: 3 }),
      { disabled: ['codex', 'dsh'], defaultHarness: 'claude', revision: 3 },
    );
    assert.deepEqual(
      parseHarnessAvailabilityUpdate({ disabled: [], defaultHarness: null, revision: 0 }),
      { disabled: [], defaultHarness: null, revision: 0 },
    );
  });

  it('accepts disabling each harness alone', () => {
    for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
      assert.deepEqual(
        parseHarnessAvailabilityUpdate({ disabled: [id], defaultHarness: null, revision: 1 }),
        { disabled: [id], defaultHarness: null, revision: 1 },
      );
    }
  });

  it('refuses a state with no enabled harness', () => {
    const body = { disabled: [...OWNER_TOGGLEABLE_HARNESS_IDS], defaultHarness: null, revision: 1 };
    assert.equal(parseHarnessAvailabilityUpdate(body), null);
  });

  it('refuses anything outside the closed shape', () => {
    const bad: unknown[] = [
      null, 'x', [],
      { disabled: [], defaultHarness: null },
      { disabled: [], defaultHarness: null, revision: 1, extra: true },
      { disabled: 'codex', defaultHarness: null, revision: 1 },
      { disabled: ['cursor'], defaultHarness: null, revision: 1 },
      { disabled: ['glm'], defaultHarness: null, revision: 1 },
      { disabled: ['codex', 'codex'], defaultHarness: null, revision: 1 },
      { disabled: [7], defaultHarness: null, revision: 1 },
      { disabled: [], defaultHarness: 'cursor', revision: 1 },
      { disabled: [], revision: 1 },
      { disabled: ['codex'], defaultHarness: 'codex', revision: 1 },
      { disabled: [], defaultHarness: null, revision: -1 },
      { disabled: [], defaultHarness: null, revision: 1.5 },
      { disabled: [], defaultHarness: null, revision: '1' },
    ];
    for (const body of bad) assert.equal(parseHarnessAvailabilityUpdate(body), null, JSON.stringify(body));
  });
});

describe('harness availability: owner update invariants', () => {
  const refusal = (reason: string) => ({ ok: false, code: INVALID_HARNESS_AVAILABILITY_CODE, reason });

  it('accepts a valid change and returns the normalized value', () => {
    assert.deepEqual(
      validateHarnessAvailabilityUpdate({ disabled: ['dsh', 'codex'], defaultHarness: null, revision: 2 }, 'claude'),
      { ok: true, value: { disabled: ['codex', 'dsh'], defaultHarness: null, revision: 2 } },
    );
  });

  it('refuses disabling the last enabled harness, whichever one is left', () => {
    const all = [...OWNER_TOGGLEABLE_HARNESS_IDS];
    for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
      assert.deepEqual(
        validateHarnessAvailabilityUpdate({ disabled: all, defaultHarness: null, revision: 1 }, id),
        refusal('last_enabled'),
      );
      const others = all.filter(other => other !== id);
      assert.equal(validateHarnessAvailabilityUpdate({ disabled: others, defaultHarness: id, revision: 1 }, id).ok, true);
    }
  });

  it('refuses disabling the current default without a new default, for every harness', () => {
    for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
      assert.deepEqual(
        validateHarnessAvailabilityUpdate({ disabled: [id], defaultHarness: null, revision: 1 }, id),
        refusal('default_disabled'),
      );
    }
  });

  it('accepts disabling the current default when the same request names an enabled one', () => {
    for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
      const next = OWNER_TOGGLEABLE_HARNESS_IDS.find(other => other !== id);
      const result = validateHarnessAvailabilityUpdate({ disabled: [id], defaultHarness: next, revision: 1 }, id);
      assert.equal(result.ok, true);
    }
  });

  it('refuses a new default that the same request disables', () => {
    assert.deepEqual(
      validateHarnessAvailabilityUpdate({ disabled: ['codex'], defaultHarness: 'codex', revision: 1 }, 'claude'),
      refusal('default_disabled'),
    );
  });

  it('lets a harness that is not the default be disabled with no default named', () => {
    assert.equal(
      validateHarnessAvailabilityUpdate({ disabled: ['codex'], defaultHarness: null, revision: 1 }, 'claude').ok,
      true,
    );
  });

  it('reports any other bad body as malformed', () => {
    for (const body of [null, {}, { disabled: ['cursor'], defaultHarness: null, revision: 1 }]) {
      assert.deepEqual(validateHarnessAvailabilityUpdate(body, 'claude'), refusal('malformed'));
    }
  });
});

describe('harness availability: stored row', () => {
  it('reads an absent row as everything enabled at revision 0', () => {
    assert.deepEqual(parseStoredHarnessAvailability(undefined), { disabled: [], defaultHarness: null, revision: 0 });
    assert.deepEqual(parseStoredHarnessAvailability(null), { disabled: [], defaultHarness: null, revision: 0 });
  });

  it('reads a valid row back', () => {
    const raw = JSON.stringify({ disabled: ['codex'], defaultHarness: 'dsh', revision: 4 });
    assert.deepEqual(parseStoredHarnessAvailability(raw), { disabled: ['codex'], defaultHarness: 'dsh', revision: 4 });
  });

  it('reports a corrupt row instead of guessing (M3)', () => {
    const noneEnabled = JSON.stringify({ disabled: [...OWNER_TOGGLEABLE_HARNESS_IDS], defaultHarness: null, revision: 1 });
    for (const raw of ['', '{', '[]', '{"disabled":["nope"],"defaultHarness":null,"revision":1}', '{"revision":1}', noneEnabled]) {
      assert.equal(parseStoredHarnessAvailability(raw), 'corrupt', raw);
    }
  });
});

describe('default-agent confirmation key (T-2237)', () => {
  const [first] = OWNER_TOGGLEABLE_HARNESS_IDS;

  it('accepts the key only as true beside a named default, and keeps it out of the value', () => {
    const body = { disabled: [], defaultHarness: first, revision: 2, confirmDefault: true };
    assert.deepEqual(parseHarnessAvailabilityUpdate(body), { disabled: [], defaultHarness: first, revision: 2 });
    assert.equal(confirmsDefaultHarness(body), true);
    assert.equal(confirmsDefaultHarness({ disabled: [], defaultHarness: first, revision: 2 }), false);
    for (const bad of [false, 1, 'true', null]) {
      assert.equal(parseHarnessAvailabilityUpdate({ ...body, confirmDefault: bad }), null, String(bad));
    }
    assert.equal(parseHarnessAvailabilityUpdate({ ...body, defaultHarness: null }), null);
  });

  it('keeps the marker in its own reserved row, and refuses the key in the stored switch row', () => {
    assert.ok(HARNESS_DEFAULT_CONFIRMED_KEY.startsWith(HARNESS_AVAILABILITY_RESERVED_PREFIX));
    assert.notEqual(HARNESS_DEFAULT_CONFIRMED_KEY, HARNESS_AVAILABILITY_KEY);
    const stored = JSON.stringify({ disabled: [], defaultHarness: first, revision: 1, confirmDefault: true });
    assert.equal(parseStoredHarnessAvailability(stored), 'corrupt');
  });
});
