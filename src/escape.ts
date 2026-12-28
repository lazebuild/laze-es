// The escapers a template hole writes through (laze spec/template.md Escapers, program.json#escaper),
// shared by the machine's emit and the trusted constructors. Each works on bytes, and folds and
// classes ASCII only. The append functions append to an Out. The length functions return how many
// bytes the matching append writes, and write nothing.
import { ESCAPER_COMPONENT, ESCAPER_NORMALISE, ESCAPER_RESOURCE_COMPONENT, ESCAPER_TEXT, ESCAPER_URL, ESCAPER_VERBATIM } from "./gen/program.consts.ts";

/** What the URL filter writes for a value it replaces. */
export const INVALID_URL = "about:invalid#laze";

/** What the resource component filter writes for a value it replaces. */
export const INVALID_COMPONENT = "laze-invalid";

/** A growable byte buffer, appended to in place. Its capacity is explicit, and it doubles when full. */
export class Out {
  buf: Uint8Array = new Uint8Array(0);
  /** The numbers of `buf`. */
  data = new DataView(this.buf.buffer);
  len = 0;

  /** Makes room for n more bytes. */
  grow(n: number): void {
    const need = this.len + n;
    if (need <= this.buf.length) return;
    const b = new Uint8Array(Math.max(need, 2 * this.buf.length, 256));
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
    this.data = new DataView(b.buffer);
  }

  byte(c: number): void {
    if (this.len === this.buf.length) this.grow(1);
    this.buf[this.len++] = c;
  }

  /** Appends s[start:end]. */
  bytes(s: Uint8Array, start: number, end: number): void {
    const n = end - start;
    this.grow(n);
    const b = this.buf;
    if (s === b) b.copyWithin(this.len, start, end);
    else if (n < 64) {
      // A short run copies faster byte by byte than through a subarray view.
      let o = this.len;
      for (let i = start; i < end; i++) b[o++] = s[i]!;
    } else b.set(s.subarray(start, end), this.len);
    this.len += n;
  }

  /** Appends bytes start to end of s, in words when they are few. */
  words(s: DataView, start: number, end: number): void {
    const n = end - start;
    this.grow(n);
    const { data, len } = this;
    this.len += n;
    if (n > 256) {
      this.buf.set(new Uint8Array(s.buffer, s.byteOffset + start, n), len);
      return;
    }
    if (n < 4) {
      for (let i = 0; i < n; i++) data.setUint8(len + i, s.getUint8(start + i));
      return;
    }
    // The last word may overlap the one before it.
    for (let i = 0; i < n - 4; i += 4) data.setUint32(len + i, s.getUint32(start + i, true), true);
    data.setUint32(len + n - 4, s.getUint32(end - 4, true), true);
  }

  /** Appends the decimal digits of n, a safe integer. */
  int(n: number): void {
    this.grow(17);
    const b = this.buf;
    if (n < 0) {
      b[this.len++] = 45;
      n = -n;
    }
    let digits = 1;
    for (let x = n; x >= 10; x = Math.floor(x / 10)) digits++;
    let o = this.len + digits;
    this.len = o;
    do {
      const q = Math.floor(n / 10);
      b[--o] = 48 + (n - 10 * q);
      n = q;
    } while (n > 0);
  }

  /** Appends t, ASCII. */
  ascii(t: string): void {
    this.grow(t.length);
    for (let i = 0; i < t.length; i++) this.buf[this.len++] = t.charCodeAt(i);
  }
}

const HEX = "0123456789abcdef";

/** The most bytes escaper esc, other than JSON, writes for n bytes, or script or JSON string escapes write: n for verbatim, else 6 a byte and the 18 of the longest replacement. */
export function most(esc: number, n: number): number {
  return esc === ESCAPER_VERBATIM ? n : 6 * n + INVALID_URL.length;
}

/** Appends s[start:end] through esc, which is not JSON, to out, reporting whether a filter replaced it. */
export function append(out: Out, esc: number, s: Uint8Array, start: number, end: number): boolean {
  switch (esc) {
    case ESCAPER_VERBATIM:
      out.bytes(s, start, end);
      return false;
    case ESCAPER_TEXT:
      text(out, s, start, end);
      return false;
    case ESCAPER_URL:
      if (!safeScheme(s, start, end)) {
        out.ascii(INVALID_URL);
        return true;
      }
      percent(out, s, start, end, true);
      return false;
    case ESCAPER_NORMALISE:
      percent(out, s, start, end, true);
      return false;
    case ESCAPER_COMPONENT:
      percent(out, s, start, end, false);
      return false;
    case ESCAPER_RESOURCE_COMPONENT:
      if (!resourceComponent(s, start, end)) {
        out.ascii(INVALID_COMPONENT);
        return true;
      }
      out.bytes(s, start, end);
      return false;
  }
  throw new Error(`laze: no escaper ${esc}`);
}

/** The length of what append writes for s[start:end] through esc. */
export function length(esc: number, s: Uint8Array, start: number, end: number): number {
  switch (esc) {
    case ESCAPER_VERBATIM:
      return end - start;
    case ESCAPER_TEXT: {
      let n = end - start;
      for (let i = start; i < end; i++) n += replacementLen(s[i]!);
      return n;
    }
    case ESCAPER_URL:
      return safeScheme(s, start, end) ? percentLen(s, start, end, true) : INVALID_URL.length;
    case ESCAPER_NORMALISE:
      return percentLen(s, start, end, true);
    case ESCAPER_COMPONENT:
      return percentLen(s, start, end, false);
    case ESCAPER_RESOURCE_COMPONENT:
      return resourceComponent(s, start, end) ? end - start : INVALID_COMPONENT.length;
  }
  throw new Error(`laze: no escaper ${esc}`);
}

/** Whether s is [A-Za-z0-9._~-]* without a leading dot. */
function resourceComponent(s: Uint8Array, start: number, end: number): boolean {
  if (end > start && s[start] === 46) return false;
  for (let i = start; i < end; i++) {
    const c = s[i]!;
    if (!alnum(c) && c !== 46 && c !== 95 && c !== 126 && c !== 45) return false;
  }
  return true;
}

function alnum(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57);
}

function hexDigit(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
}

/**
 * Whether the URL s has no scheme, or http, https, mailto or tel in any ASCII case. The test is
 * whether its text up to the first of :/?# does not end in : after another scheme.
 */
export function safeScheme(s: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = s[i]!;
    if (c === 47 || c === 63 || c === 35) return true;
    if (c === 58) return foldEqual(s, start, i, "http") || foldEqual(s, start, i, "https") || foldEqual(s, start, i, "mailto") || foldEqual(s, start, i, "tel");
  }
  return true;
}

/** Whether s[start:end] is t, a lower-case ASCII word, ignoring ASCII case. */
function foldEqual(s: Uint8Array, start: number, end: number, t: string): boolean {
  if (end - start !== t.length) return false;
  for (let i = 0; i < t.length; i++) {
    let c = s[start + i]!;
    if (c >= 65 && c <= 90) c += 32;
    if (c !== t.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Whether percent keeps byte s[i] as it is, and with norm, whether it writes & as &amp;, as
 * html/template's urlEscaper and urlNormalizer do, whose output its attribute escaper then takes.
 */
function keep(s: Uint8Array, i: number, end: number, norm: boolean): boolean {
  const c = s[i]!;
  switch (c) {
    case 33: // !
    case 35: // #
    case 36: // $
    case 42: // *
    case 43: // +
    case 44: // ,
    case 47: // /
    case 58: // :
    case 59: // ;
    case 61: // =
    case 63: // ?
    case 64: // @
    case 91: // [
    case 93: // ]
      return norm;
    case 45: // -
    case 46: // .
    case 95: // _
    case 126: // ~
      return true;
    case 37: // %
      return norm && i + 2 < end && hexDigit(s[i + 1]!) && hexDigit(s[i + 2]!);
  }
  return alnum(c);
}

/** Appends s with each byte but the unreserved ones as %XX, or with norm keeping the reserved ones and valid %XX too and writing & as &amp;. */
function percent(out: Out, s: Uint8Array, start: number, end: number, norm: boolean): void {
  let last = start;
  for (let i = start; i < end; i++) {
    const c = s[i]!;
    if (c === 38 && norm) {
      out.bytes(s, last, i);
      out.ascii("&amp;");
      last = i + 1;
      continue;
    }
    if (keep(s, i, end, norm)) continue;
    out.bytes(s, last, i);
    out.byte(37);
    out.byte(HEX.charCodeAt(c >> 4));
    out.byte(HEX.charCodeAt(c & 15));
    last = i + 1;
  }
  out.bytes(s, last, end);
}

function percentLen(s: Uint8Array, start: number, end: number, norm: boolean): number {
  let n = end - start;
  for (let i = start; i < end; i++) {
    if (s[i] === 38 && norm) n += 4;
    else if (!keep(s, i, end, norm)) n += 2;
  }
  return n;
}

/** What element content writes for c, or "" for c itself: & < > " ' as character references, and NUL and ESC as U+FFFD. */
function replacement(c: number): string {
  switch (c) {
    case 38:
      return "&amp;";
    case 60:
      return "&lt;";
    case 62:
      return "&gt;";
    case 34:
      return "&#34;";
    case 39:
      return "&#39;";
  }
  return "";
}

/** How many more bytes than one element content writes for c. */
function replacementLen(c: number): number {
  if (c === 0 || c === 0x1b) return 2;
  const r = replacement(c);
  return r === "" ? 0 : r.length - 1;
}

function text(out: Out, s: Uint8Array, start: number, end: number): void {
  let last = start;
  for (let i = start; i < end; i++) {
    const c = s[i]!;
    if (c === 0 || c === 0x1b) {
      out.bytes(s, last, i);
      out.byte(0xef);
      out.byte(0xbf);
      out.byte(0xbd);
      last = i + 1;
      continue;
    }
    const r = replacement(c);
    if (r === "") continue;
    out.bytes(s, last, i);
    out.ascii(r);
    last = i + 1;
  }
  out.bytes(s, last, end);
}

/**
 * The escape of the character at s[i] that a script can't hold as it is, else "": < > & as \u003c
 * \u003e \u0026, and U+2028 and U+2029 as \u2028 and \u2029, so JSON text can't end a script, open a
 * comment, or end a line in older JavaScript. Its length in s is scriptLen.
 */
function scriptEscape(s: Uint8Array, i: number, end: number): string {
  switch (s[i]) {
    case 60:
      scriptLen = 1;
      return "\\u003c";
    case 62:
      scriptLen = 1;
      return "\\u003e";
    case 38:
      scriptLen = 1;
      return "\\u0026";
    case 0xe2:
      if (i + 2 < end && s[i + 1] === 0x80 && (s[i + 2] === 0xa8 || s[i + 2] === 0xa9)) {
        scriptLen = 3;
        return s[i + 2] === 0xa8 ? "\\u2028" : "\\u2029";
      }
  }
  scriptLen = 0;
  return "";
}

let scriptLen = 0;

/** Appends JSON text j[start:end] through the script escapes. Each character it escapes appears only in a string, where the escape means the same. */
export function appendScript(out: Out, j: Uint8Array, start: number, end: number): void {
  let last = start;
  for (let i = start; i < end; ) {
    const r = scriptEscape(j, i, end);
    if (scriptLen === 0) {
      i++;
      continue;
    }
    out.bytes(j, last, i);
    out.ascii(r);
    i += scriptLen;
    last = i;
  }
  out.bytes(j, last, end);
}

/** The length of what appendScript writes for j[start:end]. */
export function scriptLength(j: Uint8Array, start: number, end: number): number {
  let n = end - start;
  for (let i = start; i < end; ) {
    const r = scriptEscape(j, i, end);
    if (scriptLen === 0) {
      i++;
      continue;
    }
    n += r.length - scriptLen;
    i += scriptLen;
  }
  return n;
}

/** Per byte: 2 if a JSON string holds it as it is, 1 if it does but for the script escapes, else 0. */
const plain = new Uint8Array(256);
for (let c = 0x20; c < 256; c++) plain[c] = c === 34 || c === 92 ? 0 : c === 60 || c === 62 || c === 38 || c === 0xe2 ? 1 : 2;

/** Whether a byte is written as it is in a JSON string, and in one through the script escapes. */
const jsonPlain = plain.map((p) => (p >= 1 ? 1 : 0));
const scriptPlain = plain.map((p) => (p >= 2 ? 1 : 0));

/** The letter after `\\` that escapes byte c in a JSON string, or `u` for `\\u00XX`, for each byte plain marks 0. */
const shortLetter = new Uint8Array(256);
for (let c = 0; c < 0x20; c++) shortLetter[c] = 117;
for (const [c, l] of [[34, 34], [92, 92], [10, 110], [13, 114], [9, 116], [8, 98], [12, 102]] as const) shortLetter[c] = l;

/** Appends the string s[start:end] as JSON (laze spec/json.md), through the script escapes when script. */
export function appendJSONString(out: Out, s: Uint8Array, start: number, end: number, script: boolean): void {
  out.byte(34);
  appendJSONText(out, s, start, end, script);
  out.byte(34);
}

/** Appends what appendJSONString does between its quotes. Without script, s[start:end] may be a string cut anywhere, as each escape is of one byte. */
export function appendJSONText(out: Out, s: Uint8Array, start: number, end: number, script: boolean): void {
  // Plain bytes are copied as they are scanned. An escape grows the room left for the rest.
  out.grow(end - start);
  let b = out.buf;
  let o = out.len;
  const t = script ? scriptPlain : jsonPlain;
  for (let i = start; i < end; ) {
    let c = s[i]!;
    while (t[c] !== 0) {
      b[o++] = c;
      if (++i === end) break;
      c = s[i]!;
    }
    if (i === end) break;
    const p = plain[c]!;
    if (o + (end - i) + 7 > b.length) {
      out.len = o;
      out.grow(end - i + 8);
      b = out.buf;
    }
    if (p === 0) {
      const l = shortLetter[c]!;
      b[o++] = 92;
      b[o++] = l;
      if (l === 117) {
        b[o++] = 48;
        b[o++] = 48;
        b[o++] = HEX.charCodeAt(c >> 4);
        b[o++] = HEX.charCodeAt(c & 15);
      }
      i++;
      continue;
    }
    const r = scriptEscape(s, i, end);
    if (scriptLen === 0) {
      b[o++] = c;
      i++;
      continue;
    }
    for (let x = 0; x < r.length; x++) b[o++] = r.charCodeAt(x);
    i += scriptLen;
  }
  out.len = o;
}

/** The length of what appendJSONString writes for s[start:end], through the script escapes. */
export function jsonStringLength(s: Uint8Array, start: number, end: number): number {
  let n = end - start + 2;
  for (let i = start; i < end; ) {
    const c = s[i]!;
    if (plain[c] === 0) {
      n += shortLetter[c] === 117 ? 5 : 1;
      i++;
      continue;
    }
    const r = scriptEscape(s, i, end);
    if (scriptLen === 0) {
      i++;
      continue;
    }
    n += r.length - scriptLen;
    i += scriptLen;
  }
  return n;
}

/**
 * s, a {% file %} name, as an error shows it (laze spec/program.md Templates): in double quotes,
 * with " and \ after a backslash, tab, line feed, carriage return and NUL as \t, \n, \r and \0,
 * and each other code point below 0x20 and 0x7F as \u{h}.
 */
export function quote(s: string): string {
  return `"${s.replace(/[\x00-\x1f"\\\x7f]/g, (c) => SHORT[c] ?? `\\u{${c.charCodeAt(0).toString(16)}}`)}"`;
}

const SHORT: Readonly<Record<string, string>> = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\0": "\\0" };
