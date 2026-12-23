// A value on the machine (laze spec/program.md Values). The spec's slot is 16 bytes: a kind, a mark,
// somes, a and the 64-bit b. Here b is two unsigned 32-bit words, lo and hi, and a double keeps its
// value in d. Slots are allocated once and copied field by field, so running a program allocates none.
// The items of built lists and maps, which an untrusted value makes many of, are Cells of 16 bytes.

/** A value on the machine. */
export class Slot {
  kind = 0;
  /**
   * Bit 0 marks a value partway along a chain that passed an optional step, and bits 1 to 4 hold the
   * memory of a list, map or object in memory. An error keeps its code here.
   */
  mark = 0;
  /** The number of optional.of wrappers around the value. An error keeps the kind of its detail here. */
  somes = 0;
  a = 0;
  lo = 0;
  hi = 0;
  d = 0;
}

// The kinds of a slot.
/** No value: a slot not stored to. */
export const KIND_EMPTY = 0;
export const KIND_BOOL = 1;
export const KIND_INT = 2;
export const KIND_UINT = 3;
export const KIND_DOUBLE = 4;
/** a: byte length; lo: offset, or up to 4 bytes inline; hi: the space. */
export const KIND_STR = 5;
/** a: length; lo: pointer; hi: the element's data node. */
export const KIND_LIST_MEM = 6;
/** a: length; lo: its block in the heap. */
export const KIND_LIST_BUILT = 7;
/** a: entry count; lo: pointer; hi: the entry's data node. */
export const KIND_MAP_MEM = 8;
/** a: entry count; lo: its block in the heap. */
export const KIND_MAP_BUILT = 9;
/** a: data node; lo: offset. */
export const KIND_OBJECT = 10;
export const KIND_NONE = 11;
export const KIND_ERROR = 12;
/** Not a kind. It is what tag gives an optional value. */
export const KIND_OPTIONAL = 13;

// The spaces a string's bytes are in.
/** The memories of a run. Memory i is space i. */
export const SPACE_MEMS = 10;
/** The run's text, where it builds strings. */
export const SPACE_TEXT = 10;
/** The slot itself, little-endian in lo. */
export const SPACE_INLINE = 11;
/** The program of loaded bundle 0. Bundle k's is SPACE_PROGRAM + k. */
export const SPACE_PROGRAM = 12;

/** Copies s into d. */
export function cp(d: Slot, s: Slot): void {
  d.kind = s.kind;
  d.mark = s.mark;
  d.somes = s.somes;
  d.a = s.a;
  d.lo = s.lo;
  d.hi = s.hi;
  d.d = s.d;
}

/** Sets d to the value of kind with a, lo and hi, and no mark or somes. */
export function set(d: Slot, kind: number, a: number, lo: number, hi: number): void {
  d.kind = kind;
  d.mark = 0;
  d.somes = 0;
  d.a = a;
  d.lo = lo;
  d.hi = hi;
  d.d = 0;
}

export function setBool(d: Slot, v: boolean): void {
  set(d, KIND_BOOL, 0, v ? 1 : 0, 0);
}

export function setNone(d: Slot): void {
  set(d, KIND_NONE, 0, 0, 0);
}

export function setDouble(d: Slot, v: number): void {
  set(d, KIND_DOUBLE, 0, 0, 0);
  d.d = v;
}

/** Sets d to a value of kind in memory k. */
export function setMem(d: Slot, kind: number, k: number, a: number, lo: number, hi: number): void {
  set(d, kind, a, lo, hi);
  d.mark = k << 1;
}

/** Sets d to the error code with no detail. */
export function setErr(d: Slot, code: number): void {
  setErrAt(d, code, 0, 0, 0, 0);
}

/** Sets d to the error code with a detail: the kind of the detail, and its a, lo and hi. */
export function setErrAt(d: Slot, code: number, detail: number, a: number, lo: number, hi: number): void {
  set(d, KIND_ERROR, a, lo, hi);
  d.mark = code;
  d.somes = detail;
}

/** The kind, or KIND_OPTIONAL for an optional value. */
export function tag(s: Slot): number {
  return s.kind !== KIND_ERROR && (s.somes > 0 || s.kind === KIND_NONE) ? KIND_OPTIONAL : s.kind;
}

/** Whether s is the bool v. */
export function is(s: Slot, v: boolean): boolean {
  return s.kind === KIND_BOOL && s.somes === 0 && s.lo === (v ? 1 : 0);
}

/** Whether s is optional.none(). */
export function isNone(s: Slot): boolean {
  return s.kind === KIND_NONE && s.somes === 0;
}

export function isList(s: Slot): boolean {
  return s.somes === 0 && isListKind(s.kind);
}

export function isListKind(k: number): boolean {
  return k === KIND_LIST_MEM || k === KIND_LIST_BUILT;
}

export function isMapKind(k: number): boolean {
  return k === KIND_MAP_MEM || k === KIND_MAP_BUILT;
}

/** The memory of a list, map or object in memory. */
export function memOf(s: Slot): number {
  return (s.mark >> 1) & 15;
}

/** The bytes of a cell. */
export const CELL = 16;

/**
 * Slots stored as the spec lays them out, a value's in 16 bytes: its kind, mark and somes in one word,
 * then a, then lo and hi or a double. A slot that holds an error isn't stored.
 */
export class Cells {
  #words = new Uint32Array(0);
  #doubles = new Float64Array(0);

  /** Makes cells [from, to) empty, with room for `to`, and keeps those before. It takes at most twice the bytes it needs, or `most`. */
  clear(from: number, to: number, most: number): void {
    const cells = this.#words.length / 4;
    if (to > cells) {
      const grown = new Uint32Array(4 * Math.max(to, Math.min(2 * cells, Math.floor(most / CELL)), 16));
      grown.set(this.#words.subarray(0, 4 * from));
      this.#words = grown;
      this.#doubles = new Float64Array(grown.buffer);
    } else this.#words.fill(0, 4 * from, 4 * to);
  }

  /** Copies cell i into d. */
  load(i: number, d: Slot): void {
    const w = this.#words;
    const at = 4 * i;
    const tags = w[at]!;
    const kind = tags & 0xff;
    d.kind = kind;
    d.mark = (tags >>> 8) & 0xff;
    d.somes = tags >>> 16;
    d.a = w[at + 1]!;
    const double = kind === KIND_DOUBLE;
    d.lo = double ? 0 : w[at + 2]!;
    d.hi = double ? 0 : w[at + 3]!;
    d.d = double ? this.#doubles[2 * i + 1]! : 0;
  }

  /** Copies s into cell i. */
  store(i: number, s: Slot): void {
    const w = this.#words;
    const at = 4 * i;
    w[at] = s.kind | (s.mark << 8) | (s.somes << 16);
    w[at + 1] = s.a;
    if (s.kind === KIND_DOUBLE) this.#doubles[2 * i + 1] = s.d;
    else {
      w[at + 2] = s.lo;
      w[at + 3] = s.hi;
    }
  }

  /** Copies n cells from cell `from` on to cell `to` on. */
  copy(to: number, from: number, n: number): void {
    this.#words.copyWithin(4 * to, 4 * from, 4 * (from + n));
  }
}
