/**
 * The one muted tile palette; each colour keeps at least 4.5:1 contrast with white (pinned by a
 * test). The browser extension draws the same tiles, so the palette and the hash below change in
 * both places together.
 */
export const AVATAR_PALETTE = [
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
] as const;

/** First character uppercased when it is a letter, `#` otherwise (also for empty text). */
export function avatarLetter(text: string): string {
  const first = Array.from(text.trim())[0] ?? "";
  return /\p{L}/u.test(first) ? first.toUpperCase() : "#";
}

/** A stable colour from an FNV-1a hash of the lower-cased text. */
export function avatarColor(text: string): string {
  let h = 0x811c9dc5;
  for (const ch of text.toLowerCase()) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return AVATAR_PALETTE[h % AVATAR_PALETTE.length] ?? AVATAR_PALETTE[0];
}
