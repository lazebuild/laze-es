// Regular expressions (laze spec/program.md Regular expressions) run on an unanchored Pike VM over
// code points, each taking at most one step per instruction.
import type { Regex } from "./load.ts";
import { decodeRune, runeLen } from "./utf8.ts";

// The ops of a regex instruction.
const RE_ALT = 2;
const RE_EMPTY = 3;
const RE_NOP = 4;
const RE_RUNE = 5;
const RE_MATCH = 1;

// The conditions of an empty width, as Go's syntax.EmptyOp.
const EMPTY_BEGIN_LINE = 1;
const EMPTY_END_LINE = 2;
const EMPTY_BEGIN_TEXT = 4;
const EMPTY_END_TEXT = 8;
const EMPTY_WORD_BOUNDARY = 16;
const EMPTY_NO_WORD_BOUNDARY = 32;

/**
 * The words that a match of a program of `insts` instructions works in, one for each instruction in each
 * of: the mark of the position that last reached it, the threads at the current position and at the
 * next, and the stack that a closure adds threads from.
 */
export function scratchWords(insts: number): number {
  return 4 * insts;
}

/**
 * Whether s[start:end], valid UTF-8, contains a match of re, which works in `buf`, of the words its
 * instructions need. While no thread is alive and the program starts with a rune, the match skips to
 * the next rune of that rune's set, so a search for a literal looks at each rune once.
 */
export function matchRegex(re: Regex, s: Uint8Array, start: number, end: number, buf: Uint32Array): boolean {
  const { code, ranges } = re;
  const insts = code.length / 2;
  buf.fill(0, 0, insts);
  let now = insts;
  let next = 2 * insts;
  const stack = 3 * insts;
  // The set of the first rune of every match, if the program reads one before anything else.
  let first = re.start;
  for (let i = 0; i < insts && (code[2 * first]! & 7) === RE_NOP; i++) first = code[2 * first]! >>> 16;
  const set = code[2 * first + 1]!;
  const skip = (code[2 * first]! & 7) === RE_RUNE;
  // The number of the position whose threads are being added. 0 marks an instruction that none reached.
  let pos = 1;
  let n = 0;
  let prev = -1;
  let r = -1;
  let at = start;
  if (at < end) {
    r = decodeRune(s, at, end);
    at += runeLen;
  }
  for (;;) {
    if (n === 0 && skip) {
      while (r >= 0 && !has(ranges, set, r)) {
        prev = r;
        r = -1;
        pos++;
        if (at < end) {
          r = decodeRune(s, at, end);
          at += runeLen;
        }
      }
    }
    n = add(code, buf, now, n, stack, re.start, emptyContext(prev, r), pos);
    if (n < 0) return true;
    if (r < 0) return false;
    let after = -1;
    if (at < end) {
      after = decodeRune(s, at, end);
      at += runeLen;
    }
    const context = emptyContext(r, after);
    pos++;
    let m = 0;
    for (let i = 0; i < n; i++) {
      const pc = buf[now + i]!;
      if (has(ranges, code[2 * pc + 1]!, r)) {
        m = add(code, buf, next, m, stack, code[2 * pc]! >>> 16, context, pos);
        if (m < 0) return true;
      }
    }
    const t = now;
    now = next;
    next = t;
    n = m;
    prev = r;
    r = after;
  }
}

/**
 * Adds to the n threads at `list` of buf those that pc reaches without reading, and that no thread of the
 * position `pos` has reached. It returns their new number, or -1 if one matches. Each instruction is
 * reached once per position, so the stack holds at most one word per instruction.
 */
function add(code: Uint32Array, buf: Uint32Array, list: number, n: number, stack: number, pc: number, context: number, pos: number): number {
  if (buf[pc] === pos) return n;
  buf[pc] = pos;
  let top = 0;
  buf[stack + top++] = pc;
  while (top > 0) {
    const p = buf[stack + --top]!;
    const w0 = code[2 * p]!;
    const out = w0 >>> 16;
    switch (w0 & 7) {
      case RE_RUNE:
        buf[list + n++] = p;
        continue;
      case RE_MATCH:
        return -1;
      case RE_ALT: {
        const other = code[2 * p + 1]!;
        if (buf[other] !== pos) {
          buf[other] = pos;
          buf[stack + top++] = other;
        }
        break;
      }
      case RE_NOP:
        break;
      case RE_EMPTY:
        if (((w0 >>> 4) & 0x3f & ~context) !== 0) continue;
        break;
      default:
        continue;
    }
    if (buf[out] !== pos) {
      buf[out] = pos;
      buf[stack + top++] = out;
    }
  }
  return n;
}

/** Whether rune r is in the set at `at` of ranges: by its one pair, by its bit for an ASCII rune, else by a binary search of its pairs. */
function has(ranges: Uint32Array, at: number, r: number): boolean {
  const pairs = ranges[at]!;
  if (pairs === 1) return ranges[at + 1]! <= r && r <= ranges[at + 2]!;
  if (r < 128) return pairs > 0 && ((ranges[at + 1 + (r >>> 5)]! >>> (r & 31)) & 1) !== 0;
  const base = at + 5;
  let lo = 0;
  let hi = pairs;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[base + 2 * mid + 1]! < r) lo = mid + 1;
    else hi = mid;
  }
  return lo < pairs && ranges[base + 2 * lo]! <= r;
}

/** Go's syntax.EmptyOpContext. -1 is the edge of the text. */
function emptyContext(r1: number, r2: number): number {
  let op = EMPTY_NO_WORD_BOUNDARY;
  let boundary = 0;
  if (isWordChar(r1)) boundary = 1;
  else if (r1 === 10) op |= EMPTY_BEGIN_LINE;
  else if (r1 < 0) op |= EMPTY_BEGIN_TEXT | EMPTY_BEGIN_LINE;
  if (isWordChar(r2)) boundary ^= 1;
  else if (r2 === 10) op |= EMPTY_END_LINE;
  else if (r2 < 0) op |= EMPTY_END_TEXT | EMPTY_END_LINE;
  if (boundary !== 0) op ^= EMPTY_WORD_BOUNDARY | EMPTY_NO_WORD_BOUNDARY;
  return op;
}

function isWordChar(r: number): boolean {
  return (r >= 97 && r <= 122) || (r >= 65 && r <= 90) || (r >= 48 && r <= 57) || r === 95;
}
