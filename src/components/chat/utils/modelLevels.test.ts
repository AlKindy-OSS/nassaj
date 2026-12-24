/**
 * T-2274 — one row per model, its levels read from the full ids of the live list.
 */
import { describe, expect, it } from 'vitest';

import { foldLevels, fullModelLabel, isLevelChange, levelsOf } from './modelLevels';

const option = (value: string, label = value) => ({ value, label });
const AUTO = option('auto', 'agy default');

/** `agy models` on agy 1.6.3, 2026-12-23, in the order it prints them. */
const REAL = [
  AUTO,
  option('gemini-helium-high', 'Gemini Helium (High)'),
  option('gemini-helium-xhigh', 'Gemini Helium (XHigh)'),
  option('gemini-helium-medium', 'Gemini Helium (Medium)'),
  option('gemini-helium-low', 'Gemini Helium (Low)'),
  option('gemini-4-hydrogen-high', 'Gemini Hydrogen (High)'),
  option('gemini-4-hydrogen-xhigh', 'Gemini Hydrogen (XHigh)'),
  option('gemini-4-hydrogen-medium', 'Gemini Hydrogen (Medium)'),
  option('gemini-4-hydrogen-low', 'Gemini Hydrogen (Low)'),
];
const TWO_LEVELS = [...REAL, option('nova-high', 'Nova (High)'), option('nova-low', 'Nova (Low)')];
const modelBehind = (options: typeof REAL, label: string, current: string) =>
  foldLevels(options, current).find((row) => row.label === label)?.value;

describe('levelsOf', () => {
  it('lists the levels of a model from the lowest up, each with its full id', () => {
    expect(levelsOf(REAL, 'gemini-helium-low')).toEqual([
      { level: 'low', model: 'gemini-helium-low' },
      { level: 'medium', model: 'gemini-helium-medium' },
      { level: 'high', model: 'gemini-helium-high' },
      { level: 'xhigh', model: 'gemini-helium-xhigh' },
    ]);
  });

  it('has none for the default, an unknown id, or a model with a single row', () => {
    expect(levelsOf(REAL, 'auto')).toEqual([]);
    expect(levelsOf(REAL, 'gemini-retired-low')).toEqual([]);
    expect(levelsOf([...REAL, option('oss-medium', 'OSS (Medium)')], 'oss-medium')).toEqual([]);
  });
});

describe('foldLevels', () => {
  it('shows each model once, in the place of its first row', () => {
    expect(foldLevels(REAL, 'gemini-helium-low')).toEqual([
      AUTO,
      option('gemini-helium-low', 'Gemini Helium'),
      option('gemini-4-hydrogen-low', 'Gemini Hydrogen'),
    ]);
  });

  it('opens on Medium when the current choice has no level', () => {
    expect(modelBehind(REAL, 'Gemini Helium', 'auto')).toBe('gemini-helium-medium');
    expect(modelBehind(TWO_LEVELS, 'Nova', 'auto')).toBe('nova-low');
  });

  it('keeps the level, else takes the nearest lower one, else the lowest', () => {
    expect(modelBehind(REAL, 'Gemini Hydrogen', 'gemini-helium-xhigh')).toBe('gemini-4-hydrogen-xhigh');
    expect(modelBehind(TWO_LEVELS, 'Nova', 'gemini-helium-xhigh')).toBe('nova-high');
    expect(modelBehind(TWO_LEVELS, 'Nova', 'gemini-helium-medium')).toBe('nova-low');
    const highOnly = [...REAL, option('apex-max', 'Apex (Max)'), option('apex-high', 'Apex (High)')];
    expect(modelBehind(highOnly, 'Apex', 'gemini-helium-low')).toBe('apex-high');
  });

  it('leaves every row it cannot read as a level as it is', () => {
    const separate = [
      AUTO,
      option('claude-opus-4-6-thinking', 'Claude Opus 4.6 (Thinking)'),
      option('oss-medium', 'OSS (Medium)'),
      // The id and the label disagree.
      option('odd-low', 'Odd (High)'), option('odd-high', 'Odd (Low)'),
      // An old agy printed labels only.
      option('Gemini 3.5 Flash (High)'), option('Gemini 3.5 Flash (Low)'),
      // The embedded list has no labels.
      option('gemini-3.1-pro-high'), option('gemini-3.1-pro-low'),
    ];
    expect(foldLevels(separate, 'auto')).toEqual(separate);
  });

  it('keeps a level name it does not know beside the folded model', () => {
    const options = [...REAL, option('gemini-helium-none', 'Gemini Helium (None)')];
    expect(foldLevels(options, 'auto').map(({ label }) => label))
      .toEqual(['agy default', 'Gemini Helium', 'Gemini Hydrogen', 'Gemini Helium (None)']);
  });
});

it('tells a level change from a model change', () => {
  expect(isLevelChange(REAL, 'gemini-helium-low', 'gemini-helium-high')).toBe(true);
  expect(isLevelChange(REAL, 'gemini-helium-low', 'gemini-4-hydrogen-low')).toBe(false);
  expect(isLevelChange(REAL, 'auto', 'gemini-helium-low')).toBe(false);
});

it('names a model with its level, and an id outside the list as it is', () => {
  expect(fullModelLabel(REAL, 'gemini-helium-low')).toBe('Gemini Helium (Low)');
  expect(fullModelLabel(REAL, 'gemini-retired-low')).toBe('gemini-retired-low');
});
