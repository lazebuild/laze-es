import { MAX_LIST_BYTES, RESERVED, type Arena } from "./arena.ts";
import { TooLargeError, ValidateError } from "./errors.ts";
import {
  NODE_ALIGN,
  NODE_CHECK_KIND,
  NODE_CHECK_LEVELS,
  NODE_ELEM_LEN,
  NODE_HEIGHT,
  NODE_KIND,
  NODE_KIND_BOOL,
  NODE_KIND_BOX,
  NODE_KIND_CHAR,
  NODE_KIND_ENUM,
  NODE_KIND_FLAGS,
  NODE_KIND_LIST,
  NODE_KIND_MAP,
  NODE_KIND_OPTION,
  NODE_KIND_RECORD,
  NODE_KIND_S16,
  NODE_KIND_S32,
  NODE_KIND_S64,
  NODE_KIND_S8,
  NODE_KIND_STRING,
  NODE_KIND_TRUSTED,
  NODE_KIND_TUPLE,
  NODE_PLAIN,
  NODE_RECORD_CHECKS,
  NODE_RECORD_FIELDS,
  NODE_SHAPE,
  NODE_SHAPE_BASE,
  NODE_SIZE,
  NODE_VARIANT_CASES,
  NODE_VARIANT_DISC_SIZE,
  SIZEOF_NODE_CHECK,
  SIZEOF_NODE_FIELD,
} from "./gen/layout.consts.ts";
import { elemOf, follow, NODE_PARTS, nodeAt, OPTION_U32, SIZEOF_CASE, type Linked, type Value } from "./linked.ts";
import { compareBytes } from "./utf8.ts";

// What the walk reads of a node and tells apart, as constants of this module: V8 folds those into the
// code that reads them, and loads an imported one from memory each time.
const KIND = NODE_KIND;
const PLAIN = NODE_PLAIN;
const HEIGHT = NODE_HEIGHT;
const ALIGN = NODE_ALIGN;
const SIZE = NODE_SIZE;
const SHAPE = NODE_SHAPE;
const LABELS = NODE_PARTS;
const LEN = NODE_PARTS + NODE_ELEM_LEN;
const FIELDS = NODE_PARTS + NODE_RECORD_FIELDS;
const CHECKS = NODE_PARTS + NODE_RECORD_CHECKS;
const CASES = NODE_PARTS + NODE_VARIANT_CASES;
const DISC_SIZE = NODE_PARTS + NODE_VARIANT_DISC_SIZE;
// The sizes of an item of each of its lists, and what a check and a case hold.
const FIELD = SIZEOF_NODE_FIELD;
const CHECK = SIZEOF_NODE_CHECK;
const CHECK_LEVELS = NODE_CHECK_LEVELS;
const CHECK_KIND = NODE_CHECK_KIND;
const CASE = SIZEOF_CASE;
const CASE_NODE = OPTION_U32;
// The shape of a reference, and the kinds of data.
const BASE = NODE_SHAPE_BASE;
const BOOL = NODE_KIND_BOOL;
const CHAR = NODE_KIND_CHAR;
const STRING = NODE_KIND_STRING;
const TRUSTED = NODE_KIND_TRUSTED;
const LIST = NODE_KIND_LIST;
const MAP = NODE_KIND_MAP;
const RECORD = NODE_KIND_RECORD;
const TUPLE = NODE_KIND_TUPLE;
const ENUM = NODE_KIND_ENUM;
const FLAGS = NODE_KIND_FLAGS;
const OPTION = NODE_KIND_OPTION;
const BOX = NODE_KIND_BOX;

/** The most levels that a value nests: the records, tuples, lists, maps, variants, results and flags values it is in, itself included. */
const MAX_DEPTH = 64;

// What the parts of a frame's values are: a record's checks, the value itself, or a map entry's key
// and value.
const STEP_CHECKS = 0;
const STEP_ELEMENTS = 1;
const STEP_ENTRIES = 2;

/**
 * Checks that the arena of `value` holds a value of its type at its view: that what it points to is in
 * bounds, shares no bytes and nests at most 64 levels. It returns the bytes the value takes, which size
 * the limits of a check of its rules.
 *
 * It throws a ValidateError for a value that is not valid, and a TooLargeError if `work` can't hold the
 * marks it makes, at most 2 bits for each byte the value spans. `work` keeps the values it holds, and
 * keeps the memory for the next call. Give it an arena apart from those that hold the values.
 */
export function validate(work: Arena, value: Value): number {
  const { linked, index } = value.$type;
  work.lendable();
  return validatorOf(work).value(linked, index, value.$view.arena.bytes, value.$view.offset, work.free);
}

/** The validator that `work` keeps. */
export function validatorOf(work: Arena): Validator {
  return (work.validator ??= new Validator());
}

/** Validates values, one at a time, and keeps its memory from one to the next. */
export class Validator {
  #buf: Uint8Array = new Uint8Array(0);
  #data: DataView = new DataView(this.#buf.buffer);
  /** The most bytes #claimed may take, or undefined to measure a value that validated before, which marks nothing. */
  #budget: number | undefined;
  /** A bit for each claimed byte, for the #words words of 32 bytes from word #lo on, and 0 past them. */
  #claimed = new Uint32Array(0);
  #lo = 0;
  #words = 0;
  /** The bytes of the regions claimed so far, the start of the lowest and the end of the highest. */
  #size = 0;
  #low = 0;
  #high = 0;
  // The open frames, each with parts left and each a level deeper than the one before.
  readonly #fLinked: Linked[] = [];
  readonly #fNode = new Uint32Array(MAX_DEPTH);
  readonly #fStep = new Uint8Array(MAX_DEPTH);
  readonly #fLevel = new Uint8Array(MAX_DEPTH);
  readonly #fSrc = new Uint32Array(MAX_DEPTH);
  readonly #fLeft = new Uint32Array(MAX_DEPTH);
  readonly #fAt = new Uint32Array(MAX_DEPTH);
  /** A reference being followed. */
  readonly #ref = { linked: undefined as unknown as Linked, index: 0 };

  /** Checks that `mem`, an arena's bytes, holds a value of node `i` of `l` at `off`, with marks of at most `budget` bytes, and returns its size. A value that validated before needs no marks. */
  value(l: Linked, i: number, mem: Uint8Array, off: number, budget?: number): number {
    this.#start(l, i, mem, budget);
    ({ linked: l, index: i } = this.#ref);
    const k = nodeAt(l, i);
    this.#region(off, l.data.getUint32(k + SIZE, true), l.file[k + ALIGN]!);
    if (l.file[k + PLAIN] === 0) this.#walk(l, i, off, 1, false, 0);
    return this.#size;
  }

  /** Checks that `mem` holds the `n` elements or entries of a list or map of node `i` of `l` at `off`, as `value` does. */
  list(l: Linked, i: number, mem: Uint8Array, off: number, n: number, budget?: number): number {
    this.#start(l, i, mem, budget);
    ({ linked: l, index: i } = this.#ref);
    const k = nodeAt(l, i);
    if (this.#items(l, k, off, n, off, 1)) this.#walk(l, elemOf(l, k), off, n, l.file[k + KIND] === MAP, 1);
    return this.#size;
  }

  /** The bytes from the start of the lowest region of the last value to the end of its highest. */
  get span(): number {
    return Math.max(this.#high - this.#low, 0);
  }

  /** Readies the validator for `mem`, and sets #ref to the data node of node `index` of `linked`. */
  #start(linked: Linked, index: number, mem: Uint8Array, budget: number | undefined): void {
    if (budget !== undefined && mem.length < RESERVED) throw new ValidateError("out_of_bounds", 0);
    this.#buf = mem;
    this.#data = new DataView(mem.buffer, mem.byteOffset, mem.length);
    this.#budget = budget;
    this.#claimed.fill(0, 0, this.#words);
    this.#lo = 0;
    this.#words = 0;
    this.#size = 0;
    this.#low = 2 ** 32;
    this.#high = 0;
    this.#ref.linked = linked;
    this.#ref.index = index;
    follow(this.#ref);
  }

  /**
   * Checks and claims the `n` elements or entries at `ptr` of the list or map node at `k` of `l`, in a
   * value at `level`, itself included. A size past the limit is a fault at `off`. It returns whether
   * they have parts to check.
   */
  #items(l: Linked, k: number, ptr: number, n: number, off: number, level: number): boolean {
    const e = nodeAt(l, elemOf(l, k));
    const bytes = n * l.data.getUint32(e + SIZE, true);
    if (bytes > MAX_LIST_BYTES) throw new ValidateError("too_large", off);
    this.#region(ptr, bytes, l.file[e + ALIGN]!);
    if (n === 0) return false;
    if (l.file[k + KIND] === MAP) {
      // An entry is no level, because its key and value are in the map.
      if (level + l.file[e + HEIGHT]! - 1 > MAX_DEPTH) {
        const value = l.data.getUint32(e + FIELDS, true) + FIELD;
        throw new ValidateError("depth_limit", ptr + l.data.getUint32(value, true));
      }
      return true;
    }
    if (level + l.file[e + HEIGHT]! > MAX_DEPTH) throw new ValidateError("depth_limit", ptr);
    return l.file[e + PLAIN] === 0;
  }

  /**
   * Checks the `n` values of node `i` of `m` from `off`, which are not plain and whose own bytes are
   * claimed, and what they point to, depth first. They are the entries of a map if `map`, and in a value
   * at `level`. Nothing recurses: the walk holds a frame for each record, list or map on the path to the
   * part it checks that has parts left after it, the innermost in locals.
   */
  #walk(m: Linked, i: number, off: number, n: number, map: boolean, level: number): void {
    const ref = this.#ref;
    // The frame: `left` values of node fn of fm, `size` bytes apart from src. A record's next part
    // is the checks entry at `at` of fm's file, of those from `first` to `end`, inside a value at
    // fLevel. A map's `at` is 1 past its first entry.
    let fm = m;
    let fn = i;
    let step = STEP_ELEMENTS;
    let fLevel = 0;
    let src = 0;
    let left = 0;
    let at = 0;
    let size = 0;
    let first = 0;
    let end = 0;
    let open = 0;
    frames: for (;;) {
      if (n > 0) {
        // A frame with no parts left isn't stored, so a chain of last parts takes no more frames.
        if (left > 0) {
          this.#fLinked[open] = fm;
          this.#fNode[open] = fn;
          this.#fStep[open] = step;
          this.#fLevel[open] = fLevel;
          this.#fSrc[open] = src;
          this.#fLeft[open] = left;
          this.#fAt[open] = at;
          open++;
        }
        if (m.file[nodeAt(m, i) + SHAPE] === BASE) {
          ref.linked = m;
          ref.index = i;
          follow(ref);
          m = ref.linked;
          i = ref.index;
        }
        fm = m;
        fn = i;
        src = off;
        left = n;
        n = 0;
        const k = nodeAt(m, i);
        const kind = m.file[k + KIND]!;
        size = m.data.getUint32(k + SIZE, true);
        if (map) {
          step = STEP_ENTRIES;
          fLevel = level;
          at = 0;
          map = false;
        } else if (kind === RECORD || kind === TUPLE) {
          step = STEP_CHECKS;
          fLevel = level + 1;
          first = m.data.getUint32(k + CHECKS, true);
          end = first + m.data.getUint32(k + CHECKS + 4, true) * CHECK;
          at = first;
        } else {
          step = STEP_ELEMENTS;
          fLevel = level;
        }
      } else if (left === 0) {
        if (open === 0) return;
        open--;
        fm = this.#fLinked[open]!;
        fn = this.#fNode[open]!;
        step = this.#fStep[open]!;
        fLevel = this.#fLevel[open]!;
        src = this.#fSrc[open]!;
        left = this.#fLeft[open]!;
        at = this.#fAt[open]!;
        const k = nodeAt(fm, fn);
        size = fm.data.getUint32(k + SIZE, true);
        if (step === STEP_CHECKS) {
          first = fm.data.getUint32(k + CHECKS, true);
          end = first + fm.data.getUint32(k + CHECKS + 4, true) * CHECK;
        }
      }

      // The frame's next part: the value of node i of m at off, inside a value at level.
      m = fm;
      level = fLevel;
      if (step === STEP_CHECKS) {
        // An entry's kind is its node's, so a string, bool or char is checked without reading the
        // node, which may be an import stub.
        for (;;) {
          off = src + m.data.getUint32(at, true);
          i = m.data.getUint32(at + 4, true);
          level = fLevel + m.file[at + CHECK_LEVELS]!;
          const kind = m.file[at + CHECK_KIND]!;
          at += CHECK;
          if (at === end) {
            at = first;
            src += size;
            left--;
          }
          if (kind === STRING) this.#string(off);
          else if (kind === BOOL) this.#bool(off);
          else if (kind === CHAR) this.#char(off);
          else break;
          if (left === 0) continue frames;
        }
      } else if (step === STEP_ELEMENTS) {
        const kind = m.file[nodeAt(m, fn) + KIND]!;
        if (kind === STRING) {
          for (; left > 0; left--, src += size) this.#string(src);
          continue;
        }
        if (kind === BOOL) {
          for (; left > 0; left--, src += size) this.#bool(src);
          continue;
        }
        if (kind === CHAR) {
          for (; left > 0; left--, src += size) this.#char(src);
          continue;
        }
        i = fn;
        off = src;
        src += size;
        left--;
      } else {
        // A key is a scalar or string, which is checked by its kind. An alias has its target's
        // kind.
        const fields = m.data.getUint32(nodeAt(m, fn) + FIELDS, true);
        const key = nodeAt(m, m.data.getUint32(fields + 4, true));
        const kind = m.file[key + KIND]!;
        if (kind === STRING) this.#string(src);
        else if (kind === BOOL) this.#bool(src);
        else if (kind === CHAR) this.#char(src);
        if (at > 0 && this.#keyCmp(kind, m.data.getUint32(key + SIZE, true), src - size, src) >= 0) throw new ValidateError("unsorted_map", src);
        at = 1;
        off = src + m.data.getUint32(fields + FIELD, true);
        i = m.data.getUint32(fields + FIELD + 4, true);
        src += size;
        left--;
        if (m.file[nodeAt(m, i) + PLAIN] !== 0) continue;
      }

      // The part, through boxes and payloads, to the values the next frame walks, if any.
      part: for (;;) {
        let k = nodeAt(m, i);
        if (m.file[k + SHAPE] === BASE) {
          ref.linked = m;
          ref.index = i;
          follow(ref);
          m = ref.linked;
          i = ref.index;
          k = nodeAt(m, i);
        }
        const kind = m.file[k + KIND]!;
        switch (kind) {
          case RECORD:
          case TUPLE:
            n = 1;
            break part;
          case STRING:
          case TRUSTED:
            this.#string(off);
            break part;
          case BOOL:
            this.#bool(off);
            break part;
          case CHAR:
            this.#char(off);
            break part;
          case ENUM:
            if (this.#load(off, m.data.getUint32(k + SIZE, true)) >= m.data.getUint32(k + LABELS, true)) throw new ValidateError("bad_discriminant", off);
            break part;
          case FLAGS: {
            const count = m.data.getUint32(k + LABELS, true);
            if (count < 32 && this.#load(off, m.data.getUint32(k + SIZE, true)) >>> count !== 0) throw new ValidateError("bad_flags", off);
            break part;
          }
          case BOX: {
            const ptr = this.#u32(off);
            if (ptr === 0) throw new ValidateError("null_box", off);
            i = elemOf(m, k);
            k = nodeAt(m, i);
            this.#region(ptr, m.data.getUint32(k + SIZE, true), m.file[k + ALIGN]!);
            off = ptr;
            break;
          }
          case LIST:
          case MAP: {
            const fixed = m.data.getUint32(k + LEN, true);
            level++;
            if (fixed > 0) {
              i = elemOf(m, k);
              n = fixed;
              break part;
            }
            const ptr = this.#u32(off);
            const count = this.#u32(off + 4);
            if (this.#items(m, k, ptr, count, off, level)) {
              map = kind === MAP;
              i = elemOf(m, k);
              off = ptr;
              n = count;
            }
            break part;
          }
          case OPTION: {
            const some = this.#buf[off]!;
            if (some > 1) throw new ValidateError("bad_discriminant", off);
            if (some === 0) break part;
            off += m.file[k + ALIGN]!;
            i = elemOf(m, k);
            k = nodeAt(m, i);
            break;
          }
          default: {
            // A variant or a result.
            const disc = this.#load(off, m.file[k + DISC_SIZE]!);
            if (disc >= m.data.getUint32(k + CASES + 4, true)) throw new ValidateError("bad_discriminant", off);
            const c = m.data.getUint32(k + CASES, true) + disc * CASE;
            if (m.file[c] === 0) break part;
            off += m.file[k + ALIGN]!;
            i = m.data.getUint32(c + CASE_NODE, true);
            k = nodeAt(m, i);
            level++;
          }
        }
        // The target of a box or a payload, at node k.
        if (level + m.file[k + HEIGHT]! > MAX_DEPTH) throw new ValidateError("depth_limit", off);
        if (m.file[k + PLAIN] !== 0) break;
      }
    }
  }

  #bool(off: number): void {
    if (this.#buf[off]! > 1) throw new ValidateError("bad_bool", off);
  }

  #char(off: number): void {
    const c = this.#u32(off);
    if (c >= 0x110000 || (c >= 0xd800 && c < 0xe000)) throw new ValidateError("bad_char", off);
  }

  #u32(off: number): number {
    return this.#data.getUint32(off, true);
  }

  /** Checks the string at off, and claims its bytes. */
  #string(off: number): void {
    const ptr = this.#u32(off);
    const len = this.#u32(off + 4);
    if (len > MAX_LIST_BYTES) throw new ValidateError("too_large", off);
    if (ptr + len > this.#buf.length) throw new ValidateError("out_of_bounds", ptr);
    if (!this.#claim(ptr, len)) throw new ValidateError("overlap", ptr);
    if (this.#budget !== undefined && !utf8Valid(this.#buf, ptr, ptr + len)) throw new ValidateError("bad_utf8", ptr);
  }

  /** Counts a region, and marks it as used. It returns false if any byte already was or is below RESERVED. */
  #claim(off: number, n: number): boolean {
    if (n === 0) return true;
    const start = off;
    const end = off + n;
    this.#size += n;
    if (start < this.#low) this.#low = start;
    if (end > this.#high) this.#high = end;
    if (this.#budget === undefined) return true;
    if (start < RESERVED) return false;
    // Offsets are below 2^32, so >>> 5 divides by 32. A region inside one word already covered,
    // as most are, takes one mask.
    const first = start >>> 5;
    const last = (end - 1) >>> 5;
    const word = first - this.#lo;
    if (first === last && word >= 0 && word < this.#words) {
      const mask = n === 32 ? 0xffffffff : ((1 << n) - 1) << (start & 31);
      const w = this.#claimed[word]!;
      if ((w & mask) !== 0) return false;
      this.#claimed[word] = w | mask;
      return true;
    }
    this.#cover(first, last + 1);
    for (let i = start; i < end; ) {
      const word = (i >>> 5) - this.#lo;
      const bit = i & 31;
      const take = Math.min(32 - bit, end - i);
      const mask = take === 32 ? 0xffffffff : (((1 << take) - 1) << bit) >>> 0;
      const w = this.#claimed[word]!;
      if ((w & mask) !== 0) return false;
      this.#claimed[word] = (w | mask) >>> 0;
      i += take;
    }
    return true;
  }

  /**
   * Grows the claimed words to span words [first, last). It at least doubles them when they grow
   * down, and up to doubles them within the room they have when they grow up, as they mostly do.
   */
  #cover(first: number, last: number): void {
    const old = this.#words;
    if (old === 0) this.#lo = first;
    let lo = this.#lo;
    const hi = Math.max(lo + old, last);
    if (first < lo) lo = Math.min(first, lo - Math.min(lo, old));
    const shift = this.#lo - lo;
    let words = hi - lo;
    if (shift === 0 && words === old) return;
    const room = Math.floor(this.#budget! / 4);
    if (words > room) throw new TooLargeError();
    let c = this.#claimed;
    if (words > c.length) {
      c = new Uint32Array(Math.min(Math.max(words, 2 * c.length), room));
      c.set(this.#claimed.subarray(0, old), shift);
      this.#claimed = c;
    } else if (shift > 0) {
      c.copyWithin(shift, 0, old);
      c.fill(0, 0, shift);
    }
    if (shift === 0) words = Math.max(words, Math.min(2 * old, c.length, room));
    this.#words = words;
    this.#lo = lo;
  }

  /** Checks and claims the out-of-line bytes a pointer refers to. */
  #region(off: number, n: number, align: number): void {
    if ((off & (align - 1)) !== 0) throw new ValidateError("misaligned", off);
    if (off + n > this.#buf.length) throw new ValidateError("out_of_bounds", off);
    if (!this.#claim(off, n)) throw new ValidateError("overlap", off);
  }

  /** Reads a 1, 2 or 4 byte little-endian value. Any other size reads 4. */
  #load(off: number, size: number): number {
    if (size === 1) return this.#buf[off]!;
    if (size === 2) return this.#data.getUint16(off, true);
    return this.#u32(off);
  }

  /** Orders two valid map keys of `kind`, `size` bytes each. */
  #keyCmp(kind: number, size: number, a: number, b: number): number {
    if (kind === STRING) {
      return compareBytes(this.#buf, this.#u32(a), this.#u32(a + 4), this.#buf, this.#u32(b), this.#u32(b + 4));
    }
    const signed = kind === NODE_KIND_S8 || kind === NODE_KIND_S16 || kind === NODE_KIND_S32 || kind === NODE_KIND_S64;
    // Compare from the most significant byte. A signed key flips its sign bit.
    for (let k = size - 1; k >= 0; k--) {
      let x = this.#buf[a + k]!;
      let y = this.#buf[b + k]!;
      if (signed && k === size - 1) {
        x ^= 0x80;
        y ^= 0x80;
      }
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }
}

/** Whether s[start:end] is valid UTF-8, as Go's utf8.Valid. */
export function utf8Valid(s: Uint8Array, start: number, end: number): boolean {
  let i = start;
  while (i < end) {
    const c = s[i]!;
    if (c < 0x80) {
      i++;
      continue;
    }
    let need: number;
    let lo = 0x80;
    let hi = 0xbf;
    if (c >= 0xc2 && c <= 0xdf) need = 1;
    else if (c >= 0xe0 && c <= 0xef) {
      need = 2;
      if (c === 0xe0) lo = 0xa0;
      else if (c === 0xed) hi = 0x9f;
    } else if (c >= 0xf0 && c <= 0xf4) {
      need = 3;
      if (c === 0xf0) lo = 0x90;
      else if (c === 0xf4) hi = 0x8f;
    } else return false;
    if (i + need >= end) return false;
    const b1 = s[i + 1]!;
    if (b1 < lo || b1 > hi) return false;
    for (let k = 2; k <= need; k++) {
      const b = s[i + k]!;
      if (b < 0x80 || b > 0xbf) return false;
    }
    i += need + 1;
  }
  return true;
}
