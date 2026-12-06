// Word and PowerPoint store Symbol/Wingdings bullets as private-use code
// points (U+F0xx) that only render with those legacy fonts, so they would
// show blank. Map them to visible Unicode.

const SYMBOL_BULLETS: Record<string, string> = {
  '': '•', // Symbol bullet
  '': '▪', // Wingdings small square
  '': '➢', // Wingdings arrowhead
  '': '❖', // Wingdings diamond
  '': '✔', // Wingdings check mark
  '': '■', // Wingdings black square
  '': '●', // Wingdings black circle
  '': '➔', // Wingdings right arrow
  '': '◻', // Symbol/Wingdings white square
  '': '®', // Symbol registered sign
  '': '❑', // Wingdings shadowed white square
};
const PRIVATE_USE_SYMBOL = /[-]/g;

/** Replaces private-use Symbol/Wingdings bullets with visible Unicode (others: bullet). */
export const mapSymbolBullets = (text: string): string =>
  text.replace(PRIVATE_USE_SYMBOL, (char) => SYMBOL_BULLETS[char] ?? '•');
