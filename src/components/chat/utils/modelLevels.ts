/**
 * modelLevels.ts (T-2274) — thinking levels of a harness that lists one id per model and level.
 *
 * The full id (`<model>-<level>`) is what is stored and sent; a level is a choice of another full
 * id. Grouping the ids is display only, read from the live list, so nothing here names a model.
 */
import { DEFAULT_EFFORT_MODE } from '../constants/thinkingModes';

type ModelOption = { value: string; label: string; description?: string };

/** From the lowest to the highest. */
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
type Level = (typeof LEVELS)[number];

type ParsedOption = { base: string; label: string; level: Level };

/** A row carries a level only when its id and its label both say the same one. */
function parseOption({ value, label }: ModelOption): ParsedOption | null {
  const [, name, word] = /^(.+) \(([a-z]+)\)$/i.exec(label) ?? [];
  const level = LEVELS.find((known) => known === word?.toLowerCase());
  if (!level || !value.endsWith(`-${level}`)) return null;
  return { base: value.slice(0, -level.length - 1), label: name, level };
}

/** The levels of `model` with the full id behind each; empty when it has no choice of level. */
export function levelsOf(options: ModelOption[], model: string): Array<{ level: Level; model: string }> {
  const current = options.find(({ value }) => value === model);
  const base = current && parseOption(current)?.base;
  if (!base) return [];
  const siblings = options.flatMap((option) => {
    const parsed = parseOption(option);
    return parsed?.base === base ? [{ level: parsed.level, model: option.value }] : [];
  });
  if (siblings.length < 2) return [];
  return siblings.sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level));
}

/** The wanted level, else the nearest lower one, else the lowest: never a costlier one unasked. */
function closestLevel(levels: Array<{ level: Level; model: string }>, wanted: Level): string {
  const reachable = levels.filter(({ level }) => LEVELS.indexOf(level) <= LEVELS.indexOf(wanted));
  return (reachable.at(-1) ?? levels[0]).model;
}

/** One row per model. The id behind a row is the current one, else the one a pick should open on. */
export function foldLevels(options: ModelOption[], current: string): ModelOption[] {
  const wanted = levelsOf(options, current).find(({ model }) => model === current)?.level ?? DEFAULT_EFFORT_MODE;
  const shown = new Set<string>();
  return options.flatMap((option) => {
    const parsed = parseOption(option);
    const levels = levelsOf(options, option.value);
    if (!parsed || levels.length === 0) return [option];
    if (shown.has(parsed.base)) return [];
    shown.add(parsed.base);
    return [{ value: closestLevel(levels, wanted), label: parsed.label }];
  });
}

/** True when `from` and `to` are the same model on two levels. */
export function isLevelChange(options: ModelOption[], from: string, to: string): boolean {
  return from !== to && levelsOf(options, from).some(({ model }) => model === to);
}

/** The label with its level, as the harness prints it; the id itself when it is not listed. */
export const fullModelLabel = (options: ModelOption[], model: string): string =>
  options.find(({ value }) => value === model)?.label || model;
