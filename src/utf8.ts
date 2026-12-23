// UTF-8, as Go's unicode/utf8 decodes and encodes it.

/** The length of the rune decodeRune last read: 0 for none, 1 for an invalid byte. */
export let runeLen = 0;

/** Decodes the rune of s at i, before end, as Go's utf8.DecodeRune does, with U+FFFD and length 1 for an invalid byte. */
export function decodeRune(s: Uint8Array, i: number, end: number): number {
  if (i >= end) {
    runeLen = 0;
    return 0xfffd;
  }
  const c = s[i]!;
  if (c < 0x80) {
    runeLen = 1;
    return c;
  }
  let need: number;
  let r: number;
  let lo = 0x80;
  let hi = 0xbf;
  if (c >= 0xc2 && c <= 0xdf) {
    need = 1;
    r = c & 0x1f;
  } else if (c >= 0xe0 && c <= 0xef) {
    need = 2;
    r = c & 0x0f;
    if (c === 0xe0) lo = 0xa0;
    else if (c === 0xed) hi = 0x9f;
  } else if (c >= 0xf0 && c <= 0xf4) {
    need = 3;
    r = c & 0x07;
    if (c === 0xf0) lo = 0x90;
    else if (c === 0xf4) hi = 0x8f;
  } else {
    runeLen = 1;
    return 0xfffd;
  }
  if (i + need >= end) {
    runeLen = 1;
    return 0xfffd;
  }
  for (let k = 1; k <= need; k++) {
    const b = s[i + k]!;
    if (b < (k === 1 ? lo : 0x80) || b > (k === 1 ? hi : 0xbf)) {
      runeLen = 1;
      return 0xfffd;
    }
    r = (r << 6) | (b & 0x3f);
  }
  runeLen = need + 1;
  return r;
}

/** Decodes the last rune of s[start:end], valid UTF-8, setting runeLen. */
export function decodeLastRune(s: Uint8Array, start: number, end: number): number {
  let i = end - 1;
  while (i > start && (s[i]! & 0xc0) === 0x80) i--;
  return decodeRune(s, i, end);
}

/** Writes the UTF-8 of rune r at s[i], as Go's utf8.EncodeRune does, and returns its length. A surrogate or a rune past U+10FFFF is written as U+FFFD. */
export function encodeRune(s: Uint8Array, i: number, r: number): number {
  if (r < 0x80) {
    s[i] = r;
    return 1;
  }
  if (r < 0x800) {
    s[i] = 0xc0 | (r >> 6);
    s[i + 1] = 0x80 | (r & 0x3f);
    return 2;
  }
  if (r > 0x10ffff || (r >= 0xd800 && r < 0xe000)) r = 0xfffd;
  if (r < 0x10000) {
    s[i] = 0xe0 | (r >> 12);
    s[i + 1] = 0x80 | ((r >> 6) & 0x3f);
    s[i + 2] = 0x80 | (r & 0x3f);
    return 3;
  }
  s[i] = 0xf0 | (r >> 18);
  s[i + 1] = 0x80 | ((r >> 12) & 0x3f);
  s[i + 2] = 0x80 | ((r >> 6) & 0x3f);
  s[i + 3] = 0x80 | (r & 0x3f);
  return 4;
}

/** The number of code points of s[start:end], valid UTF-8. */
export function runeCount(s: Uint8Array, start: number, end: number): number {
  let n = 0;
  for (let i = start; i < end; i++) if ((s[i]! & 0xc0) !== 0x80) n++;
  return n;
}

/** The byte offset of code point i of s[start:end] from start, or its length if it has fewer. */
export function byteOf(s: Uint8Array, start: number, end: number, i: number): number {
  let at = start;
  for (; i > 0 && at < end; i--) {
    decodeRune(s, at, end);
    at += runeLen;
  }
  return at - start;
}

/** The UTF-8 length of s, a lone surrogate counted as the 3 bytes of U+FFFD, which TextEncoder writes for it. */
export function utf8Length(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) continue;
    if (c < 0x800) n += 1;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 2;
      i++;
    } else n += 2;
  }
  return n;
}

/** Orders the bytes of a at [ao, ao + an) and b at [bo, bo + bn). */
export function compareBytes(a: Uint8Array, ao: number, an: number, b: Uint8Array, bo: number, bn: number): number {
  const n = Math.min(an, bn);
  for (let i = 0; i < n; i++) {
    const x = a[ao + i]!;
    const y = b[bo + i]!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return an === bn ? 0 : an < bn ? -1 : 1;
}
