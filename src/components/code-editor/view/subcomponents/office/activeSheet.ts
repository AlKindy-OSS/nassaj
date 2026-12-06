import type { WorkbookData } from '../../../utils/office/sheetGrid';

/** The user's sheet choice: position plus name, so reloads can follow the name. */
export type ActiveSheet = { index: number; name: string };

/**
 * The selected sheet's index in a (possibly reloaded) workbook: the same
 * name wins, so a background refresh that reorders sheets keeps the user on
 * theirs; otherwise the old position, clamped.
 */
export function resolveActiveSheet(workbook: WorkbookData, active: ActiveSheet): number {
  const last = workbook.sheets.length - 1;
  if (workbook.sheets[active.index]?.name === active.name) return active.index;
  const byName = workbook.sheets.findIndex((sheet) => sheet.name === active.name);
  return byName >= 0 ? byName : Math.max(0, Math.min(active.index, last));
}
