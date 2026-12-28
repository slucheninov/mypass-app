// The popup and inline picker share the app's tile palette and FNV-1a hash.
// Their parity with src/lib/ui/avatar.ts is checked by the extension suite.

const LETTER_AVATAR_PALETTE = [
  "#8a5a2b",
  "#4b5563",
  "#a14b1f",
  "#2563a8",
  "#4a5aa8",
  "#6b52a3",
  "#36424f",
  "#0f766e",
  "#1a7a55",
  "#9a3f5b",
];

/** First character uppercased when it is a letter, `#` otherwise (also for empty text). */
function letterFromTitle(text) {
  const first = Array.from(text.trim())[0] ?? "";
  return /\p{L}/u.test(first) ? first.toUpperCase() : "#";
}

/** A stable colour from an FNV-1a hash of the lower-cased text. */
function colorForTitle(text) {
  let h = 0x811c9dc5;
  for (const ch of text.toLowerCase()) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return LETTER_AVATAR_PALETTE[h % LETTER_AVATAR_PALETTE.length] ?? LETTER_AVATAR_PALETTE[0];
}

if (typeof module !== 'undefined') {
  module.exports = { LETTER_AVATAR_PALETTE, letterFromTitle, colorForTitle };
}
