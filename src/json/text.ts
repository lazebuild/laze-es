// Places in JSON text.
/** The RFC 6901 pointer of the value that text[0:end], JSON so far, ends at. It is at most MAX_DEPTH deep, as it is before any failure. */
export function pointer(text: Uint8Array, end: number): string {
  // Each open level's segment: -1 for none, -2 - k for the key whose quote is at k, or an index.
  const segs: number[] = [];
  const counts: number[] = [];
  const objects: boolean[] = [];
  let pending = -1;
  let key = -1;
  let wantKey = false;
  for (let i = 0; i < end; ) {
    const c = text[i++]!;
    switch (c) {
      case 91:
      case 123:
        segs.push(pending);
        counts.push(0);
        objects.push(c === 123);
        pending = c === 91 ? 0 : -1;
        wantKey = c === 123;
        break;
      case 93:
      case 125:
        segs.pop();
        counts.pop();
        objects.pop();
        pending = -1;
        break;
      case 44: {
        const top = counts.length - 1;
        counts[top]!++;
        pending = objects[top] ? -1 : counts[top]!;
        wantKey = objects[top]!;
        break;
      }
      case 58:
        pending = key;
        break;
      case 34: {
        const e = stringEnd(text, i, end);
        if (wantKey) {
          key = -2 - (i - 1);
          wantKey = false;
        } else if (e < end) pending = -1;
        i = e + 1;
        break;
      }
      case 32:
      case 9:
      case 10:
      case 13:
        break;
      default: {
        while (i < end && !isScalarEnd(text[i]!)) i++;
        const last = text[i - 1]!;
        const cut = c !== 116 && c !== 102 && c !== 110 && (last === 45 || last === 43 || last === 46 || last === 101 || last === 69);
        if (i < end || !cut) pending = -1;
      }
    }
  }
  let out = "";
  for (const s of segs) out += segment(text, end, s);
  return out + segment(text, end, pending);
}

function isScalarEnd(c: number): boolean {
  return c === 44 || c === 93 || c === 125 || c === 32 || c === 9 || c === 10 || c === 13;
}

/** The offset of the quote closing the string whose body starts at i, or end. */
function stringEnd(text: Uint8Array, i: number, end: number): number {
  while (i < end) {
    if (text[i] === 92) i += 2;
    else if (text[i] === 34) return i;
    else i++;
  }
  return end;
}

const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

function segment(text: Uint8Array, end: number, s: number): string {
  if (s === -1) return "";
  if (s >= 0) return "/" + s;
  const q = -2 - s;
  const e = stringEnd(text, q + 1, end);
  return `/${escapeToken(JSON.parse(textDecoder.decode(text.subarray(q, e + 1))) as string)}`;
}

/** The offset in `text`, valid JSON, of the value at the RFC 6901 pointer `at`, or undefined if it has none. */
export function find(text: Uint8Array, at: string): number | undefined {
  let i = skipSpace(text, 0);
  for (const part of at.split("/").slice(1)) {
    const object = text[i] === 123;
    if (!object && text[i] !== 91) return undefined;
    i = skipSpace(text, i + 1);
    for (let item = 0; ; item++) {
      if (i >= text.length || text[i] === 93 || text[i] === 125) return undefined;
      const key = i;
      if (object) i = skipSpace(text, skipSpace(text, stringEnd(text, i + 1, text.length) + 1) + 1);
      if (segment(text, text.length, object ? -2 - key : item) === `/${part}`) break;
      i = skipValue(text, i);
      if (text[i] === 44) i = skipSpace(text, i + 1);
    }
  }
  return i;
}

/** The place of offset `off` in `text`: its line, and its column in bytes, from 1. */
export function lineCol(text: Uint8Array, off: number): { line: number; col: number } {
  let line = 1;
  let start = 0;
  for (let i = 0; i < off; i++) {
    if (text[i] !== 10) continue;
    line++;
    start = i + 1;
  }
  return { line, col: off - start + 1 };
}

function skipSpace(text: Uint8Array, i: number): number {
  while (text[i] === 32 || text[i] === 9 || text[i] === 10 || text[i] === 13) i++;
  return i;
}

/** The offset of the `,`, `]` or `}` after the value at i, in valid JSON, or the end of a text that is cut. */
function skipValue(text: Uint8Array, i: number): number {
  for (let depth = 0; i < text.length; i++) {
    switch (text[i]) {
      case 34:
        i = stringEnd(text, i + 1, text.length);
        break;
      case 91:
      case 123:
        depth++;
        break;
      case 44:
        if (depth === 0) return i;
        break;
      case 93:
      case 125:
        if (depth === 0) return i;
        depth--;
    }
  }
  return i;
}

/** `s`, a key, in an RFC 6901 pointer. */
export function escapeToken(s: string): string {
  return s.replaceAll("~", "~0").replaceAll("/", "~1");
}
