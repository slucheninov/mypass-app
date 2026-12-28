/**
 * A rough estimate of how hard a password is to guess, for the meter next to a password field.
 * It is advice, not a gate: nothing is refused because of it. The score is a number from 0 (empty)
 * to 4, so the caller can keep it in state without keeping the password.
 */
export type Strength = 0 | 1 | 2 | 3 | 4;

/** Stems of the most used passwords: a password built around one is as weak as what is left. */
const COMMON = ["password", "passw0rd", "qwerty", "azerty", "qwertz", "letmein", "welcome", "iloveyou", "admin", "monkey", "dragon", "football", "mypass", "master", "secret", "abc123", "111111", "123123"];

/** Characters that carry information: a repeat or the next step of a run (`aaa`, `abc`, `321`) adds little. */
function effectiveLength(chars: string[]): number {
  let length = 0;
  let previous = Number.NaN;
  for (const ch of chars) {
    const code = ch.codePointAt(0) ?? 0;
    length += Math.abs(code - previous) <= 1 ? 0.25 : 1;
    previous = code;
  }
  // Few distinct characters over and over ("abababab") are one short pattern.
  return Math.min(length, new Set(chars).size * 2);
}

export function passwordStrength(password: string): Strength {
  if (password === "") return 0;
  let rest = password.toLowerCase();
  let text = password;
  for (const stem of COMMON) {
    const at = rest.indexOf(stem);
    if (at === -1) continue;
    text = text.slice(0, at) + text.slice(at + stem.length);
    rest = rest.slice(0, at) + rest.slice(at + stem.length);
  }
  let pool = 0;
  if (/\p{Ll}/u.test(text)) pool += 26;
  if (/\p{Lu}/u.test(text)) pool += 26;
  if (/\p{Nd}/u.test(text)) pool += 10;
  if (/[^\p{L}\p{Nd}]/u.test(text)) pool += 32;
  if (/[^\p{Ll}\p{Lu}\P{L}]/u.test(text)) pool += 26;
  const bits = effectiveLength(Array.from(text)) * Math.log2(Math.max(pool, 2));
  if (bits < 40) return 1;
  if (bits < 60) return 2;
  if (bits < 80) return 3;
  return 4;
}
