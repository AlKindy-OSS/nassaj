// Spreadsheet number formats for the read-only preview: dates (ISO), and the
// common numeric codes — fixed decimals, thousands separators, percent,
// scientific, literal text, currency tags and up to three sections. Anything
// else (fractions, conditions, text sections) returns null so the caller
// shows the raw number instead of a wrong one.

/** Formats one cell value for display. */
export type ValueFormatter = (value: number) => string;

const MS_PER_DAY = 86_400_000;
const EPOCH_1900 = Date.UTC(1899, 11, 30);
const EPOCH_1904 = Date.UTC(1904, 0, 1);
const MAX_CODE_CHARS = 255;
/** toFixed switches to exponent notation past this; show the raw value instead. */
const MAX_FIXED = 1e15;

/** Built-in number formats that represent dates or times (ECMA-376 §18.8.30). */
export const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

/** Locale-independent built-in numeric codes (ECMA-376 §18.8.30). */
export const BUILTIN_NUMBER_FORMATS: Readonly<Record<number, string>> = {
  1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00',
  37: '#,##0 ;(#,##0)', 38: '#,##0 ;(#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;(#,##0.00)', 48: '##0.0E+0',
};

/** True when a custom number format code renders a date or time. */
export function isDateFormatCode(code: string): boolean {
  const stripped = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '');
  return /[dmyhs]/i.test(stripped);
}

/** Formats a date serial as ISO date, date-time, or time. */
export function formatDateSerial(serial: number, date1904: boolean): string {
  const epoch = date1904 ? EPOCH_1904 : EPOCH_1900;
  const date = new Date(epoch + Math.round(serial * MS_PER_DAY));
  if (Number.isNaN(date.getTime())) return String(serial);
  const iso = date.toISOString();
  if (serial < 1 && serial >= 0) return iso.slice(11, 19);
  return Number.isInteger(serial) ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

type NumberSpec = {
  minInt: number;
  decimals: number;
  minDecimals: number;
  grouping: boolean;
  /** Divisor from trailing thousands commas ("0,"). */
  divisor: number;
  /** Minimum exponent digits; null for fixed notation. */
  exponentDigits: number | null;
};

type Section = { before: string; after: string; spec: NumberSpec | null; percent: number };

/** Splits a code on unquoted, unescaped `;`. */
function splitSections(code: string): string[] {
  const sections: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < code.length; index += 1) {
    const char = code[index];
    if (char === '"') quoted = !quoted;
    if (char === '\\' && !quoted) {
      current += char + (code[index + 1] ?? '');
      index += 1;
    } else if (char === ';' && !quoted) {
      sections.push(current);
      current = '';
    } else current += char;
  }
  sections.push(current);
  return sections;
}

const PLACEHOLDER = /[0#?]/;
// Characters Excel shows literally without quotes; letters must be quoted.
const BARE_LITERAL = /^[$\-+():^'{}<>=! ]$|^[^\x00-\x7f]$/;

/** Parses the digit pattern ("#,##0.00", "0.00E+00"), or null when unsupported. */
function parseNumberPattern(pattern: string): NumberSpec | null {
  const exponent = /E[+-]/i.exec(pattern);
  const mantissa = exponent ? pattern.slice(0, exponent.index) : pattern;
  const exponentPart = exponent ? pattern.slice(exponent.index + 2) : '';
  if (exponent && !/^0+$/.test(exponentPart)) return null;
  const [intPart = '', decPart = '', extra] = mantissa.split('.');
  if (extra !== undefined || /,/.test(decPart)) return null;
  const trailingCommas = /,*$/.exec(intPart)?.[0].length ?? 0;
  const digitsOnly = intPart.slice(0, intPart.length - trailingCommas);
  return {
    minInt: (digitsOnly.match(/0/g) ?? []).length,
    decimals: (decPart.match(/[0#?]/g) ?? []).length,
    minDecimals: (decPart.match(/0/g) ?? []).length,
    grouping: digitsOnly.includes(','),
    divisor: 1000 ** trailingCommas,
    exponentDigits: exponent ? exponentPart.length : null,
  };
}

/** Reads a `[...]` tag: currency text, or '' for colours/locales; null for conditions. */
function bracketLiteral(content: string): string | null {
  if (/^[<>=]/.test(content)) return null;
  if (content.startsWith('$')) return content.slice(1).split('-')[0];
  return '';
}

/** Index just past a quoted string, escape, bracket, `_x` or `*x` starting at `index`. */
function readSpecial(text: string, index: number): { end: number; literal: string | null } | undefined {
  const char = text[index];
  if (char === '"') {
    const end = text.indexOf('"', index + 1);
    return end < 0 ? { end: text.length, literal: null } : { end: end + 1, literal: text.slice(index + 1, end) };
  }
  if (char === '\\') return { end: index + 2, literal: text[index + 1] ?? '' };
  if (char === '_') return { end: index + 2, literal: ' ' };
  if (char === '*') return { end: index + 2, literal: '' };
  if (char === '[') {
    const end = text.indexOf(']', index);
    return end < 0 ? { end: text.length, literal: null } : { end: end + 1, literal: bracketLiteral(text.slice(index + 1, end)) };
  }
  return undefined;
}

/** True when `char` starts or extends the section's single digit pattern. */
function extendsPattern(char: string, pattern: string, after: string): boolean {
  if (pattern === '') return PLACEHOLDER.test(char) || char === '.';
  return after === '' && (PLACEHOLDER.test(char) || char === '.' || char === ',' || char === 'E' || char === 'e');
}

/** Compiles one section into literal text around at most one digit pattern. */
function parseSection(text: string): Section | null {
  const section: Section = { before: '', after: '', spec: null, percent: 0 };
  let pattern = '';
  for (let index = 0; index < text.length;) {
    const special = readSpecial(text, index);
    const char = text[index];
    let literal: string | null;
    if (special) {
      literal = special.literal;
      index = special.end;
    } else if (extendsPattern(char, pattern, section.after)) {
      // An exponent marker always carries its sign: "E+" / "E-".
      const length = char === 'E' || char === 'e' ? 2 : 1;
      pattern += text.slice(index, index + length);
      index += length;
      continue;
    } else {
      literal = char === '%' || BARE_LITERAL.test(char) ? char : null;
      index += 1;
    }
    if (literal === null) return null;
    if (literal === '%') section.percent += 1;
    if (pattern === '') section.before += literal;
    else section.after += literal;
  }
  if (pattern !== '') section.spec = parseNumberPattern(pattern);
  return pattern !== '' && section.spec === null ? null : section;
}

/** Inserts thousands separators into a digit string. */
const group = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** Formats a non-negative value per a digit pattern. */
function formatDigits(value: number, spec: NumberSpec): string {
  if (spec.exponentDigits !== null) {
    const [mantissa, exponent] = value.toExponential(spec.decimals).split('e');
    const power = Math.abs(Number(exponent)).toString().padStart(spec.exponentDigits, '0');
    return `${mantissa.toUpperCase()}E${Number(exponent) < 0 ? '-' : '+'}${power}`;
  }
  const [rawInt, rawDec = ''] = (value / spec.divisor).toFixed(spec.decimals).split('.');
  let decimals = rawDec;
  while (decimals.length > spec.minDecimals && decimals.endsWith('0')) decimals = decimals.slice(0, -1);
  const intDigits = rawInt === '0' && spec.minInt === 0 ? '' : rawInt.padStart(spec.minInt, '0');
  const int = spec.grouping ? group(intDigits) : intDigits;
  return decimals === '' ? int : `${int}.${decimals}`;
}

function formatSection(section: Section, value: number, signed: boolean): string {
  const scaled = value * 100 ** section.percent;
  if (section.spec === null) return section.before + section.after;
  if (Math.abs(scaled) >= MAX_FIXED) return String(value);
  const digits = formatDigits(Math.abs(scaled), section.spec);
  const sign = signed && scaled < 0 && /[1-9]/.test(digits) ? '-' : '';
  return `${sign}${section.before}${digits}${section.after}`;
}

/**
 * Compiles a numeric format code into a formatter, or null when the code is
 * General, text-only, a fraction, conditional, or otherwise unsupported.
 */
export function compileNumberFormat(code: string): ValueFormatter | null {
  if (code.length === 0 || code.length > MAX_CODE_CHARS || /^general$/i.test(code.trim()) || /[@/]/.test(code.replace(/"[^"]*"/g, ''))) return null;
  const parts = splitSections(code).slice(0, 3).map(parseSection);
  const [positive, negative, zero] = parts;
  if (!positive || positive.spec === null || parts.some((part) => part === null)) return null;
  return (value: number) => {
    if (value === 0 && zero) return formatSection(zero, 0, false);
    if (value < 0 && negative) return formatSection(negative, -value, false);
    return formatSection(positive, value, true);
  };
}
