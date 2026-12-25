/**
 * Command lines for Nassaj's terminals: `bash` everywhere, PowerShell on Windows (T-2255). PowerShell prints
 * a line that begins with a quoted text; `&` makes it run the program of that name.
 */

/** Every character that ends a single-quoted text in PowerShell: the plain apostrophe and the typographic ones. */
const POWERSHELL_QUOTES = /['\u2018-\u201B]/gu;

/** `value` as one word of a terminal line. */
export function quoteTerminalWord(value) {
    if (process.platform === 'win32') return `'${String(value).replace(POWERSHELL_QUOTES, '$&$&')}'`;
    return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/** The beginning of a terminal line that runs the program at `file`. */
export const terminalProgram = (file) => `${process.platform === 'win32' ? '& ' : ''}${quoteTerminalWord(file)}`;
