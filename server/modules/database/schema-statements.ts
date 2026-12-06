/**
 * ADR-242 D1: shared single-statement DDL helpers. The ordinary migrations and
 * the admitted catch-up build their statements from the same constants, so the
 * two boot paths cannot drift apart in text.
 */

/** One additive column: `ALTER TABLE <table> ADD COLUMN <column> <definition>`. */
export type ColumnSpec = Readonly<{ table: string; column: string; definition: string }>;

/** The exact ALTER text both boot paths execute for a column spec. */
export const addColumnSql = (spec: ColumnSpec): string =>
  `ALTER TABLE ${spec.table} ADD COLUMN ${spec.column} ${spec.definition}`;

/**
 * Splits a reviewed multi-statement DDL script into single statements without
 * their trailing `;` or leading comment lines. A statement ends at a line ending in `;`; a trigger ends
 * only at the line ending in `END;` (its body contains `;`).
 */
export const splitSqlScript = (script: string): string[] => {
  const statements: string[] = [];
  let current: string[] = [];
  for (const line of script.split('\n')) {
    // Blank lines and leading `--` comment lines between statements are not part of a statement.
    if (current.length === 0 && (line.trim() === '' || line.trim().startsWith('--'))) continue;
    current.push(line);
    const trimmed = line.trimEnd();
    const isTrigger = /^\s*CREATE\s+TRIGGER\b/i.test(current[0]);
    if (isTrigger ? trimmed.endsWith('END;') : trimmed.endsWith(';')) {
      statements.push(current.join('\n').replace(/;\s*$/, ''));
      current = [];
    }
  }
  if (current.some(line => line.trim() !== '')) throw new Error('sql_script_unterminated_statement');
  return statements;
};
