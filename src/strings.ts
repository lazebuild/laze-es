// The builtins (laze spec/program.md Builtins) with cel-go's semantics. String lengths count UTF-8
// bytes, and string indexes count code points. Every search is linear in the worst case.
import {
  BUILTIN_CHAR_AT,
  BUILTIN_CONTAINS,
  BUILTIN_ENDS_WITH,
  BUILTIN_HAS_VALUE,
  BUILTIN_INDEX_OF,
  BUILTIN_INDEX_OF_FROM,
  BUILTIN_JOIN,
  BUILTIN_JOIN_SEP,
  BUILTIN_LAST_INDEX_OF,
  BUILTIN_LAST_INDEX_OF_FROM,
  BUILTIN_LOWER_ASCII,
  BUILTIN_OPT_OF,
  BUILTIN_OPT_OF_NON_ZERO,
  BUILTIN_QUOTE,
  BUILTIN_REPLACE,
  BUILTIN_REPLACE_N,
  BUILTIN_SIZE,
  BUILTIN_SPLIT,
  BUILTIN_SPLIT_N,
  BUILTIN_STARTS_WITH,
  BUILTIN_SUBSTRING,
  BUILTIN_SUBSTRING_RANGE,
  BUILTIN_TO_BOOL,
  BUILTIN_TO_DOUBLE,
  BUILTIN_TO_INT,
  BUILTIN_TO_STRING,
  BUILTIN_TO_UINT,
  BUILTIN_TRIM,
  BUILTIN_UPPER_ASCII,
  BUILTIN_VALUE,
  ERROR_CONVERSION,
  ERROR_INDEX_OUT_OF_RANGE,
  ERROR_INT_OVERFLOW,
  ERROR_NONE_DEREFERENCE,
  ERROR_SUBSTRING_RANGE,
  ERROR_UINT_OVERFLOW,
} from "./gen/program.consts.ts";
import * as w from "./int64.ts";
import { checkedInt, checkedUint, type Machine } from "./machine.ts";
import {
  cp,
  KIND_BOOL,
  KIND_DOUBLE,
  KIND_INT,
  KIND_LIST_BUILT,
  KIND_MAP_BUILT,
  KIND_STR,
  KIND_UINT,
  set,
  setBool,
  setDouble,
  setErr,
  setErrAt,
  setNone,
  Slot,
  SPACE_INLINE,
  tag,
} from "./slot.ts";
import { byteOf, decodeLastRune, decodeRune, runeCount, runeLen } from "./utf8.ts";

const MAX_INT32 = 2147483647;

const decoder = new TextDecoder();

/**
 * Finds the occurrences of a needle in a haystack in time linear in both in the worst case, with no
 * memory beyond its own. It is Crochemore and Perrin's Two-Way algorithm. An empty needle occurs at
 * each code point boundary of the haystack, its ends included. Positions are from the haystack's
 * start.
 */
class Search {
  h: Uint8Array = new Uint8Array(0);
  hs = 0;
  hl = 0;
  n: Uint8Array = new Uint8Array(0);
  ns = 0;
  nl = 0;
  /** The critical position, where the needle's right half starts. */
  suffix = 0;
  /** The needle's period, or with periodic false the shift after a match. */
  period = 0;
  /** Whether the needle's left half repeats at its period. */
  periodic = false;
  /** Where the next alignment starts in h. */
  j = 0;
  /** How much of the needle's start is known to match at j. */
  memory = 0;

  init(h: Uint8Array, hs: number, hl: number, n: Uint8Array, ns: number, nl: number): void {
    this.h = h;
    this.hs = hs;
    this.hl = hl;
    this.n = n;
    this.ns = ns;
    this.nl = nl;
    this.j = 0;
    this.memory = 0;
    this.periodic = false;
    this.suffix = 0;
    this.period = 0;
    if (nl === 0) return;
    const ms = this.maxSuffix(false);
    const p = maxPeriod;
    const msr = this.maxSuffix(true);
    const pr = maxPeriod;
    if (msr < ms) {
      this.suffix = ms + 1;
      this.period = p;
    } else {
      this.suffix = msr + 1;
      this.period = pr;
    }
    const s = this.suffix;
    const q = this.period;
    let eq = s + q <= nl;
    for (let i = 0; eq && i < s; i++) eq = n[ns + i] === n[ns + q + i];
    if (eq) this.periodic = true;
    else this.period = Math.max(s, nl - s) + 1;
  }

  /** The start, less one, of the greatest suffix of the needle in byte order, or with rev in the reverse order. Its period goes to maxPeriod. */
  maxSuffix(rev: boolean): number {
    const n = this.n;
    const o = this.ns;
    const len = this.nl;
    let ms = -1;
    let j = 0;
    let k = 1;
    let p = 1;
    while (j + k < len) {
      let a = n[o + j + k]!;
      let b = n[o + ms + k]!;
      if (rev) {
        const t = a;
        a = b;
        b = t;
      }
      if (a < b) {
        j += k;
        k = 1;
        p = j - ms;
      } else if (a === b && k !== p) k++;
      else if (a === b) {
        j += p;
        k = 1;
      } else {
        ms = j;
        j++;
        k = 1;
        p = 1;
      }
    }
    maxPeriod = p;
    return ms;
  }

  /** Where the next occurrence starts, at or after the one before it, or -1. */
  next(): number {
    const h = this.h;
    const hs = this.hs;
    const hl = this.hl;
    const n = this.n;
    const ns = this.ns;
    const m = this.nl;
    if (m === 0) {
      const at = this.j;
      if (at > hl) return -1;
      if (at === hl) this.j++;
      else {
        decodeRune(h, hs + at, hs + hl);
        this.j += runeLen;
      }
      return at;
    }
    while (this.j + m <= hl) {
      const j = this.j;
      const memory = this.memory;
      let i = Math.max(this.suffix, memory);
      while (i < m && n[ns + i] === h[hs + i + j]) i++;
      if (i < m) {
        this.j += i - this.suffix + 1;
        this.memory = 0;
        continue;
      }
      i = this.suffix - 1;
      while (i >= memory && n[ns + i] === h[hs + i + j]) i--;
      this.j += this.period;
      if (this.periodic) this.memory = m - this.period;
      if (i < memory) return j;
    }
    return -1;
  }

  /** Where the next occurrence starts that does not overlap the one before it, or -1. */
  apart(): number {
    const at = this.next();
    if (at >= 0 && this.nl > 0) {
      this.j = at + this.nl;
      this.memory = 0;
    }
    return at;
  }
}

let maxPeriod = 0;
const search = new Search();

/** Where the first occurrence of n in h starts, or -1. */
export function index(h: Uint8Array, hs: number, hl: number, n: Uint8Array, ns: number, nl: number): number {
  search.init(h, hs, hl, n, ns, nl);
  return search.next();
}

/** Where the last occurrence of n in h starts, or -1. */
export function lastIndex(h: Uint8Array, hs: number, hl: number, n: Uint8Array, ns: number, nl: number): number {
  search.init(h, hs, hl, n, ns, nl);
  let last = -1;
  for (let at = search.next(); at >= 0; at = search.next()) last = at;
  return last;
}

/** Yields the parts of s split by sep, at most n of them when n >= 0, as byte ranges from s's start. */
class Splitter {
  s: Uint8Array = new Uint8Array(0);
  ss = 0;
  sl = 0;
  sepl = 0;
  n = 0;
  /** Counts the parts from 1. */
  i = 0;
  start = 0;
  done = false;
  readonly f = new Search();
  /** The part next found. */
  from = 0;
  to = 0;

  init(s: Uint8Array, ss: number, sl: number, sep: Uint8Array, seps: number, sepl: number, n: number): void {
    this.s = s;
    this.ss = ss;
    this.sl = sl;
    this.sepl = sepl;
    this.n = n;
    this.i = 1;
    this.start = 0;
    this.done = n === 0;
    this.f.init(s, ss, sl, sep, seps, sepl);
  }

  next(): boolean {
    if (this.done) return false;
    const start = this.start;
    this.from = start;
    if (this.sepl === 0) {
      // Each code point, with the rest in the last of n parts.
      if (start === this.sl) {
        this.done = true;
        return false;
      }
      let end = this.sl;
      if (this.i !== this.n) {
        decodeRune(this.s, this.ss + start, this.ss + this.sl);
        end = start + runeLen;
      }
      this.i++;
      this.start = end;
      this.to = end;
      return true;
    }
    if (this.i !== this.n) {
      const at = this.f.apart();
      if (at >= 0) {
        this.i++;
        this.start = at + this.sepl;
        this.to = at;
        return true;
      }
    }
    this.done = true;
    this.to = this.sl;
    return true;
  }
}

const splitter = new Splitter();

/** Sets out to bytes start to end of the string s, sharing its storage. */
function slice(s: Slot, start: number, end: number, out: Slot): void {
  const n = end - start;
  if (s.hi === SPACE_INLINE) {
    let v = s.lo >>> (8 * start);
    if (n < 4) v &= (1 << (8 * n)) - 1;
    set(out, KIND_STR, n, v >>> 0, SPACE_INLINE);
    return;
  }
  set(out, KIND_STR, n, s.lo + start, s.hi);
}

function setInt(out: Slot, v: number): void {
  set(out, KIND_INT, 0, 0, 0);
  w.setInt(out, v);
}

function outOfRange(s: Slot, out: Slot): void {
  setErrAt(out, ERROR_INDEX_OUT_OF_RANGE, 0, 0, s.lo, s.hi);
}

/** The number of arguments of each builtin. */
export const ARITY: readonly number[] = [1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 3, 2, 3, 1, 1, 3, 4, 2, 3, 2, 3, 1, 1, 2, 1];

/** How many arguments of each string builtin, its first, are strings, which it pays to read. The rest are ints. */
const STR_ARGS: readonly number[] = [0, 2, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 2, 2, 2, 1, 1, 3, 3, 2, 2, 1, 1, 1, 0, 0, 1];

/**
 * Runs builtin b on its arguments from S[first], none an error and each of the type b takes, with
 * cel-go's semantics, into out. It returns false if the run stopped.
 */
export function call(m: Machine, b: number, S: readonly Slot[], first: number, out: Slot): boolean {
  const n = ARITY[b]!;
  const x = S[first]!;
  const y = n > 1 ? S[first + 1]! : x;
  const z = n > 2 ? S[first + 2]! : x;
  const strs = STR_ARGS[b]!;
  let read = 0;
  for (let i = 0; i < strs; i++) read += S[first + i]!.a;
  if (strs > 0 && !m.payBytes(read)) return false;
  switch (b) {
    case 0 satisfies typeof BUILTIN_SIZE: {
      if (x.kind !== KIND_STR) {
        setInt(out, x.a);
        return true;
      }
      if (!m.payBytes(x.a)) return false;
      const s = m.text(x, m.ib0);
      const at = m.textStart(x);
      setInt(out, runeCount(s, at, at + x.a));
      return true;
    }
    case 1 satisfies typeof BUILTIN_CONTAINS:
      setBool(out, index(m.text(x, m.ib0), m.textStart(x), x.a, m.text(y, m.ib1), m.textStart(y), y.a) >= 0);
      return true;
    case 2 satisfies typeof BUILTIN_STARTS_WITH:
    case 3 satisfies typeof BUILTIN_ENDS_WITH: {
      const s = m.text(x, m.ib0);
      const t = m.text(y, m.ib1);
      const to = m.textStart(y);
      const from = m.textStart(x) + (b === BUILTIN_STARTS_WITH ? 0 : x.a - y.a);
      let eq = y.a <= x.a;
      for (let i = 0; i < y.a && eq; i++) eq = s[from + i] === t[to + i];
      setBool(out, eq);
      return true;
    }
    case 4 satisfies typeof BUILTIN_TO_INT:
    case 5 satisfies typeof BUILTIN_TO_UINT:
    case 6 satisfies typeof BUILTIN_TO_DOUBLE:
    case 7 satisfies typeof BUILTIN_TO_BOOL:
    case 8 satisfies typeof BUILTIN_TO_STRING:
      return convert(m, b, x, out);
    case 9 satisfies typeof BUILTIN_OPT_OF:
      cp(out, x);
      return m.some(out);
    case 10 satisfies typeof BUILTIN_OPT_OF_NON_ZERO: {
      const t = tag(x);
      let zero = false;
      if (t === KIND_DOUBLE) zero = x.d === 0;
      else if (t <= KIND_UINT) zero = x.lo === 0 && x.hi === 0;
      else if (t <= KIND_MAP_BUILT) zero = x.a === 0;
      if (zero) {
        setNone(out);
        return true;
      }
      cp(out, x);
      return m.some(out);
    }
    case 11 satisfies typeof BUILTIN_HAS_VALUE:
      setBool(out, x.somes > 0);
      return true;
    case 12 satisfies typeof BUILTIN_VALUE:
      if (x.somes === 0) setErr(out, ERROR_NONE_DEREFERENCE);
      else {
        cp(out, x);
        out.somes--;
      }
      return true;
    case 13 satisfies typeof BUILTIN_CHAR_AT: {
      const s = m.text(x, m.ib0);
      const so = m.textStart(x);
      const i = w.intToDouble(y);
      if (i < 0 || i > runeCount(s, so, so + x.a)) {
        outOfRange(y, out);
        return true;
      }
      const start = byteOf(s, so, so + x.a, i);
      const end = byteOf(s, so, so + x.a, i + 1);
      if (!m.out(end - start)) return false;
      slice(x, start, end, out);
      return true;
    }
    case 14 satisfies typeof BUILTIN_INDEX_OF:
    case 15 satisfies typeof BUILTIN_INDEX_OF_FROM: {
      const from = b === BUILTIN_INDEX_OF ? 0 : w.intToDouble(z);
      indexOf(m.text(x, m.ib0), m.textStart(x), x.a, m.text(y, m.ib1), m.textStart(y), y.a, from, z, out);
      return true;
    }
    case 16 satisfies typeof BUILTIN_LAST_INDEX_OF:
    case 17 satisfies typeof BUILTIN_LAST_INDEX_OF_FROM: {
      const s = m.text(x, m.ib0);
      const so = m.textStart(x);
      let from = w.intToDouble(z);
      if (b === BUILTIN_LAST_INDEX_OF) {
        const count = runeCount(s, so, so + x.a);
        if (y.a === 0 || x.a < y.a) {
          // cel-go compares lengths in bytes here.
          setInt(out, y.a === 0 ? count : -1);
          return true;
        }
        from = count - 1;
      }
      lastIndexOf(s, so, x.a, m.text(y, m.ib1), m.textStart(y), y.a, from, z, out);
      return true;
    }
    case 18 satisfies typeof BUILTIN_LOWER_ASCII:
    case 19 satisfies typeof BUILTIN_UPPER_ASCII: {
      if (!m.out(x.a) || !m.room(x.a)) return false;
      const s = m.text(x, m.ib0);
      const so = m.textStart(x);
      const low = b === BUILTIN_UPPER_ASCII ? 97 : 65;
      for (let i = 0; i < x.a; i++) {
        const c = s[so + i]!;
        m.texts[m.textsLen + i] = c >= low && c < low + 26 ? c ^ 0x20 : c;
      }
      m.take(x.a, out);
      return true;
    }
    case 20 satisfies typeof BUILTIN_REPLACE:
    case 21 satisfies typeof BUILTIN_REPLACE_N: {
      // A negative count replaces every match, as Go's strings.Replace.
      let limit = -1;
      if (b === BUILTIN_REPLACE_N) limit = Math.min(w.intToDouble(S[first + 3]!), MAX_INT32);
      const so = m.textStart(x);
      let k = 0;
      search.init(m.text(x, m.ib0), so, x.a, m.text(y, m.ib1), m.textStart(y), y.a);
      while (!(limit >= 0 && k === limit) && search.apart() >= 0) k++;
      const size = x.a - k * y.a + k * z.a;
      if (!m.out(size) || !m.room(size)) return false;
      const s = m.text(x, m.ib0);
      const by = m.text(z, m.ib2);
      const from = m.textStart(z);
      let at = m.textsLen;
      let last = 0;
      search.init(s, so, x.a, m.text(y, m.ib1), m.textStart(y), y.a);
      for (let i = 0; i < k; i++) {
        const next = search.apart();
        at = append(m.texts, at, s, so + last, next - last);
        at = append(m.texts, at, by, from, z.a);
        last = next + y.a;
      }
      append(m.texts, at, s, so + last, x.a - last);
      m.take(size, out);
      return true;
    }
    case 22 satisfies typeof BUILTIN_SPLIT:
    case 23 satisfies typeof BUILTIN_SPLIT_N:
      return split(m, x, y, b === BUILTIN_SPLIT_N ? w.intToDouble(z) : -1, out);
    case 24 satisfies typeof BUILTIN_SUBSTRING:
    case 25 satisfies typeof BUILTIN_SUBSTRING_RANGE: {
      const s = m.text(x, m.ib0);
      const so = m.textStart(x);
      const count = runeCount(s, so, so + x.a);
      const start = w.intToDouble(y);
      let end = count;
      if (b === BUILTIN_SUBSTRING_RANGE) {
        end = w.intToDouble(z);
        if (w.cmpInt(y, z) > 0) {
          // The error keeps the end in 48 bits, two's complement.
          const c = Math.min(Math.max(end, -(2 ** 47)), 2 ** 47 - 1);
          const e = c < 0 ? c + 2 ** 48 : c;
          setErrAt(out, ERROR_SUBSTRING_RANGE, Math.floor(e / 2 ** 32), e >>> 0, y.lo, y.hi);
          return true;
        }
      }
      if (start < 0 || start > count) {
        outOfRange(y, out);
        return true;
      }
      if (end < 0 || end > count) {
        outOfRange(z, out);
        return true;
      }
      const from = byteOf(s, so, so + x.a, start);
      const to = byteOf(s, so, so + x.a, end);
      if (!m.out(to - from)) return false;
      slice(x, from, to, out);
      return true;
    }
    case 26 satisfies typeof BUILTIN_TRIM: {
      const s = m.text(x, m.ib0);
      const so = m.textStart(x);
      let start = so;
      let end = so + x.a;
      while (start < end && isSpace(decodeRune(s, start, end))) start += runeLen;
      while (start < end && isSpace(decodeLastRune(s, start, end))) end -= runeLen;
      if (!m.out(end - start)) return false;
      slice(x, start - so, end - so, out);
      return true;
    }
    case 27 satisfies typeof BUILTIN_JOIN:
    case 28 satisfies typeof BUILTIN_JOIN_SEP:
      return join(m, x, b === BUILTIN_JOIN_SEP ? y : undefined, out);
    case 29 satisfies typeof BUILTIN_QUOTE: {
      const so = m.textStart(x);
      const end = so + x.a;
      let s = m.text(x, m.ib0);
      // What quote escapes is ASCII, so it reads a byte at a time.
      let size = 2 + x.a;
      for (let i = so; i < end; i++) if (escape(s[i]!) !== 0) size++;
      if (!m.out(size) || !m.room(size)) return false;
      s = m.text(x, m.ib0);
      let at = m.textsLen;
      m.texts[at++] = 34;
      for (let i = so; i < end; i++) {
        const e = escape(s[i]!);
        if (e !== 0) m.texts[at++] = 92;
        m.texts[at++] = e !== 0 ? e : s[i]!;
      }
      m.texts[at] = 34;
      m.take(size, out);
      return true;
    }
  }
  throw new Error(`laze: no builtin ${b}`);
}

/** Copies n bytes of src from `from` to dst at `at`, and returns where they end. */
function append(dst: Uint8Array, at: number, src: Uint8Array, from: number, n: number): number {
  if (n < 32) for (let i = 0; i < n; i++) dst[at + i] = src[from + i]!;
  else dst.set(src.subarray(from, from + n), at);
  return at + n;
}

function indexOf(s: Uint8Array, so: number, sl: number, sub: Uint8Array, subo: number, subl: number, off: number, offSlot: Slot, out: Slot): void {
  if (off < 0) {
    outOfRange(offSlot, out);
    return;
  }
  const n = runeCount(s, so, so + sl);
  if (subl === 0) {
    setInt(out, Math.min(off, n));
    return;
  }
  if (off >= n) {
    setInt(out, -1);
    return;
  }
  const start = byteOf(s, so, so + sl, off);
  const at = index(s, so + start, sl - start, sub, subo, subl);
  if (at < 0) setInt(out, -1);
  else setInt(out, off + runeCount(s, so + start, so + start + at));
}

function lastIndexOf(s: Uint8Array, so: number, sl: number, sub: Uint8Array, subo: number, subl: number, off: number, offSlot: Slot, out: Slot): void {
  if (off < 0) {
    outOfRange(offSlot, out);
    return;
  }
  const n = runeCount(s, so, so + sl);
  if (subl === 0) {
    setInt(out, Math.min(off, n));
    return;
  }
  if (off >= n) {
    setInt(out, -1);
    return;
  }
  const last = Math.min(off, n - runeCount(sub, subo, subo + subl));
  if (last < 0) {
    setInt(out, -1);
    return;
  }
  // A match that starts at or before code point last ends within s[:end].
  let end = Math.min(byteOf(s, so, so + sl, last) + subl, sl);
  while (end < sl && (s[so + end]! & 0xc0) === 0x80) end--;
  const at = lastIndex(s, so, end, sub, subo, subl);
  if (at < 0) setInt(out, -1);
  else setInt(out, runeCount(s, so, so + at));
}

const part = new Slot();

/** Sets out to x.split(sep), or with n >= 0 x.split(sep, n), as Go's strings.SplitN does. The parts share x's storage. */
function split(m: Machine, x: Slot, sep: Slot, n: number, out: Slot): boolean {
  const s = m.text(x, m.ib0);
  const so = m.textStart(x);
  const t = m.text(sep, m.ib1);
  const to = m.textStart(sep);
  let k = 0;
  let sum = 0;
  splitter.init(s, so, x.a, t, to, sep.a, n);
  while (splitter.next()) {
    k++;
    sum += splitter.to - splitter.from;
  }
  if (!m.pay(k) || !m.payBytes(sum) || !m.alloc(8 + 16 * k + sum) || !m.block(KIND_LIST_BUILT, k, k, 1, out)) return false;
  splitter.init(s, so, x.a, t, to, sep.a, n);
  for (let i = 0; i < k; i++) {
    splitter.next();
    slice(x, splitter.from, splitter.to, part);
    m.heap.store(out.lo + 1 + i, part);
  }
  return true;
}

/** Sets out to list.join(), or list.join(sep). */
function join(m: Machine, list: Slot, sep: Slot | undefined, out: Slot): boolean {
  const n = list.a;
  if (!m.pay(n)) return false;
  let size = sep !== undefined && n > 0 ? sep.a * (n - 1) : 0;
  for (let i = 0; i < n; i++) {
    if (!m.item(list, i, out)) return false;
    size += out.a;
  }
  if (!m.payBytes(size) || !m.out(size) || !m.room(size)) return false;
  let at = m.textsLen;
  for (let i = 0; i < n; i++) {
    if (i > 0 && sep !== undefined) at = append(m.texts, at, m.text(sep, m.ib1), m.textStart(sep), sep.a);
    // Reading an item was paid for as the lengths were added.
    m.look(list, i, out);
    at = append(m.texts, at, m.text(out, m.ib0), m.textStart(out), out.a);
  }
  m.take(size, out);
  return true;
}

/**
 * Runs the conversions int, uint, double, bool and string, as cel-go's ConvertToType, and strings
 * as spec/rules.md Numbers takes them.
 */
function convert(m: Machine, b: number, x: Slot, out: Slot): boolean {
  const t = tag(x);
  if (b === BUILTIN_TO_STRING) {
    if (t === KIND_STR) {
      cp(out, x);
      return true;
    }
    // A number has at most 24 digits, with its sign, point and exponent.
    const d = m.digits;
    let n: number;
    if (t === KIND_BOOL) n = ascii(d, 0, x.lo !== 0 ? "true" : "false");
    else if (t === KIND_DOUBLE) n = formatDouble(d, x.d);
    else n = w.format(d, 0, x, t === KIND_UINT);
    if (!m.out(n) || !m.room(n)) return false;
    append(m.texts, m.textsLen, d, 0, n);
    m.take(n, out);
    return true;
  }
  if (t !== KIND_STR) {
    switch (b) {
      case BUILTIN_TO_INT:
        cp(out, x);
        out.kind = KIND_INT;
        if (t === KIND_UINT ? x.hi >= 0x80000000 : t === KIND_DOUBLE && !checkedInt(out, x.d)) setErr(out, ERROR_INT_OVERFLOW);
        break;
      case BUILTIN_TO_UINT:
        cp(out, x);
        out.kind = KIND_UINT;
        if (t === KIND_INT ? x.hi >= 0x80000000 : t === KIND_DOUBLE && !checkedUint(out, x.d)) setErr(out, ERROR_UINT_OVERFLOW);
        break;
      case BUILTIN_TO_DOUBLE:
        setDouble(out, t === KIND_INT ? w.intToDouble(x) : t === KIND_UINT ? w.uintToDouble(x) : x.d);
        break;
      default:
        cp(out, x);
    }
    return true;
  }
  if (!m.payBytes(x.a)) return false;
  const s = m.text(x, m.ib0);
  const start = m.textStart(x);
  const end = start + x.a;
  let ok = true;
  switch (b) {
    case BUILTIN_TO_INT:
      set(out, KIND_INT, 0, 0, 0);
      ok = w.parseInt(out, s, start, end);
      break;
    case BUILTIN_TO_UINT:
      set(out, KIND_UINT, 0, 0, 0);
      ok = w.parseUint(out, s, start, end);
      break;
    case BUILTIN_TO_DOUBLE: {
      const d = parseDouble(s, start, end);
      ok = d !== undefined;
      if (d !== undefined) setDouble(out, d);
      break;
    }
    default: {
      const v = boolOf(s, start, x.a);
      ok = v >= 0;
      setBool(out, v === 1);
    }
  }
  if (!ok) setErrAt(out, ERROR_CONVERSION, 0, b, 0, 0);
  return true;
}

/** 1 or 0 for the strings bool takes as true or false, else -1. */
function boolOf(s: Uint8Array, so: number, n: number): number {
  switch (n) {
    case 1: {
      const c = s[so]!;
      if (c === 49 || c === 116 || c === 84) return 1;
      if (c === 48 || c === 102 || c === 70) return 0;
      return -1;
    }
    case 4:
      if (is(s, so, "TRUE") || is(s, so, "true") || is(s, so, "True")) return 1;
      return -1;
    case 5:
      if (is(s, so, "FALSE") || is(s, so, "false") || is(s, so, "False")) return 0;
      return -1;
  }
  return -1;
}

function is(s: Uint8Array, so: number, t: string): boolean {
  for (let i = 0; i < t.length; i++) if (s[so + i] !== t.charCodeAt(i)) return false;
  return true;
}

function ascii(d: Uint8Array, at: number, t: string): number {
  for (let i = 0; i < t.length; i++) d[at + i] = t.charCodeAt(i);
  return at + t.length;
}

/**
 * Writes d as Go's strconv.FormatFloat(d, 'g', -1, 64) does to dst, which has room for 24 bytes,
 * and returns the length. It writes the shortest digits that read back as d, in %e form when the
 * exponent is below -4 or at least 6.
 */
export function formatDouble(dst: Uint8Array, d: number): number {
  if (d !== d) return ascii(dst, 0, "NaN");
  if (d === Infinity) return ascii(dst, 0, "+Inf");
  if (d === -Infinity) return ascii(dst, 0, "-Inf");
  let o = 0;
  if (d < 0 || Object.is(d, -0)) {
    dst[o++] = 45;
    d = -d;
  }
  if (d === 0) {
    dst[o++] = 48;
    return o;
  }
  // toExponential gives the shortest digits that read back as d: "d.ddde+x".
  const e = d.toExponential();
  const ei = e.indexOf("e");
  const exp = Number(e.slice(ei + 1));
  let nd = 0;
  const digits = digitBuf;
  for (let i = 0; i < ei; i++) {
    const c = e.charCodeAt(i);
    if (c !== 46) digits[nd++] = c;
  }
  if (exp < -4 || exp >= 6) {
    dst[o++] = digits[0]!;
    if (nd > 1) {
      dst[o++] = 46;
      for (let i = 1; i < nd; i++) dst[o++] = digits[i]!;
    }
    dst[o++] = 101;
    dst[o++] = exp < 0 ? 45 : 43;
    const a = Math.abs(exp);
    if (a < 10) dst[o++] = 48;
    if (a >= 100) dst[o++] = 48 + Math.floor(a / 100);
    if (a >= 10) dst[o++] = 48 + (Math.floor(a / 10) % 10);
    dst[o++] = 48 + (a % 10);
    return o;
  }
  if (exp < 0) {
    dst[o++] = 48;
    dst[o++] = 46;
    for (let i = -1; i > exp; i--) dst[o++] = 48;
    for (let i = 0; i < nd; i++) dst[o++] = digits[i]!;
    return o;
  }
  for (let i = 0; i <= exp; i++) dst[o++] = i < nd ? digits[i]! : 48;
  if (nd > exp + 1) {
    dst[o++] = 46;
    for (let i = exp + 1; i < nd; i++) dst[o++] = digits[i]!;
  }
  return o;
}

const digitBuf = new Uint8Array(24);

/** The least integer that rounds past the largest finite double, 2^1024 - 2^970. */
const MAX_DECIMAL =
  "179769313486231580793728971405303415079934132710037826936173778980444968292764750946649017977587207096330286416692887910946555547851940402630657488671505820681908902000708383676273854845817711531764475730270069855571366959622842914819860834936475292719074168444365510704342711559699508093042880177904174497792";

/**
 * Parses s[start:end] as a double as spec/rules.md Numbers takes it: a decimal, rounded to nearest
 * even, or inf, infinity or nan, failing on overflow. Returns undefined if it does not parse.
 */
export function parseDouble(s: Uint8Array, start: number, end: number): number | undefined {
  let body = start;
  const neg = end > start && s[start] === 45;
  if (end > start && (s[start] === 43 || s[start] === 45)) body++;
  if (equalFold(s, body, end, "inf") || equalFold(s, body, end, "infinity")) return neg ? -Infinity : Infinity;
  if (equalFold(s, start, end, "nan")) return NaN;
  const whole = digits(s, body, end);
  let i = body + whole;
  let frac = 0;
  if (i < end && s[i] === 46) {
    frac = digits(s, i + 1, end);
    i += 1 + frac;
  }
  if (whole + frac === 0) return undefined;
  let exp = 0;
  if (i < end && (s[i] === 101 || s[i] === 69)) {
    i++;
    const eneg = i < end && s[i] === 45;
    if (i < end && (s[i] === 43 || s[i] === 45)) i++;
    const e = digits(s, i, end);
    if (e === 0) return undefined;
    for (let k = i; k < i + e; k++) exp = Math.min(exp * 10 + (s[k]! - 48), 2 ** 30);
    if (eneg) exp = -exp;
    i += e;
  }
  if (i !== end || overflows(s, body, whole, frac, exp)) return undefined;
  // The bytes are ASCII digits, signs, a point and an exponent, which Number reads correctly rounded.
  return Number(decoder.decode(s.subarray(start, end)));
}

function digits(s: Uint8Array, i: number, end: number): number {
  let n = 0;
  while (i + n < end && s[i + n]! >= 48 && s[i + n]! <= 57) n++;
  return n;
}

/** Whether the decimal of whole digits, a point and frac digits at body, times 10^exp, rounds past the largest finite double. */
function overflows(s: Uint8Array, body: number, whole: number, frac: number, exp: number): boolean {
  const n = whole + frac;
  const digit = (k: number) => s[body + (k >= whole ? k + 1 : k)]!;
  let lead = 0;
  while (lead < n && digit(lead) === 48) lead++;
  // The decimal is 0.d times 10^p, d its digits from lead.
  const p = whole - lead + exp;
  if (lead === n || p < MAX_DECIMAL.length) return false;
  if (p > MAX_DECIMAL.length) return true;
  for (let k = 0; lead + k < n || k < MAX_DECIMAL.length; k++) {
    const c = lead + k < n ? digit(lead + k) : 48;
    const h = k < MAX_DECIMAL.length ? MAX_DECIMAL.charCodeAt(k) : 48;
    if (c !== h) return c > h;
  }
  return true;
}

/** Whether s[i:end] is t, an ASCII lower case word, in any case. */
function equalFold(s: Uint8Array, i: number, end: number, t: string): boolean {
  if (end - i !== t.length) return false;
  for (let k = 0; k < t.length; k++) if ((s[i + k]! | 0x20) !== t.charCodeAt(k)) return false;
  return true;
}

/** The escape CEL's strings.quote writes for r after a backslash, or 0. */
function escape(r: number): number {
  switch (r) {
    case 7:
      return 97;
    case 8:
      return 98;
    case 12:
      return 102;
    case 10:
      return 110;
    case 13:
      return 114;
    case 9:
      return 116;
    case 11:
      return 118;
    case 92:
      return 92;
    case 34:
      return 34;
  }
  return 0;
}

/** Whether r has the Unicode White_Space property. */
function isSpace(r: number): boolean {
  if (r <= 0x20) return r === 0x20 || (r >= 9 && r <= 13);
  if (r < 0x85) return false;
  if (r <= 0xa0) return r === 0x85 || r === 0xa0;
  if (r < 0x1680) return false;
  if (r < 0x2000) return r === 0x1680;
  if (r <= 0x200a) return true;
  return r === 0x2028 || r === 0x2029 || r === 0x202f || r === 0x205f || r === 0x3000;
}
