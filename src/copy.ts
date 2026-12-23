import { View, type Arena } from "./arena.ts";
import {
  NODE_ALIGN,
  NODE_ELEM_LEN,
  NODE_KIND,
  NODE_KIND_BOX,
  NODE_KIND_LIST,
  NODE_KIND_MAP,
  NODE_KIND_OPTION,
  NODE_KIND_RECORD,
  NODE_KIND_RESULT,
  NODE_KIND_STRING,
  NODE_KIND_TRUSTED,
  NODE_KIND_TUPLE,
  NODE_KIND_VARIANT,
  NODE_RECORD_FIELDS,
  NODE_SHAPE,
  NODE_SHAPE_BASE,
  NODE_SIZE,
  NODE_VARIANT_CASES,
  NODE_VARIANT_DISC_SIZE,
  SIZEOF_NODE_FIELD,
} from "./gen/layout.consts.ts";
import { Struct } from "./types.ts";
import { elemOf, follow, NODE_PARTS, nodeAt, OPTION_U32, SIZEOF_CASE, type DeclaredType, type Linked, type LinkedType, type Value } from "./linked.ts";

// What a copy reads of a node and tells apart, as constants of this module, as in validate.ts.
const KIND = NODE_KIND;
const ALIGN = NODE_ALIGN;
const SIZE = NODE_SIZE;
const SHAPE = NODE_SHAPE;
const LEN = NODE_PARTS + NODE_ELEM_LEN;
const FIELDS = NODE_PARTS + NODE_RECORD_FIELDS;
const CASES = NODE_PARTS + NODE_VARIANT_CASES;
const DISC_SIZE = NODE_PARTS + NODE_VARIANT_DISC_SIZE;
// The sizes of a field and a case, and where a case holds its node.
const FIELD = SIZEOF_NODE_FIELD;
const CASE = SIZEOF_CASE;
const CASE_NODE = OPTION_U32;
// The shape of a reference, and the kinds of data.
const BASE = NODE_SHAPE_BASE;
const STRING = NODE_KIND_STRING;
const TRUSTED = NODE_KIND_TRUSTED;
const LIST = NODE_KIND_LIST;
const MAP = NODE_KIND_MAP;
const RECORD = NODE_KIND_RECORD;
const TUPLE = NODE_KIND_TUPLE;
const VARIANT = NODE_KIND_VARIANT;
const RESULT = NODE_KIND_RESULT;
const OPTION = NODE_KIND_OPTION;
const BOX = NODE_KIND_BOX;

/**
 * Copies the valid value `value` into `dst`, which may be its own arena, and returns the copy. Each
 * list, string and box is an allocation of its own, in depth-first order, so a copy shares nothing,
 * and a copy into an empty arena is the value's canonical bytes (laze spec/layout.md). If `dst` has no
 * room, it throws a TooLargeError and leaves `dst` as it was.
 */
export function copy<T extends Value>(dst: Arena, value: T): T {
  const length = dst.length;
  const t = { linked: value.$type.linked, index: value.$type.index };
  follow(t);
  const n = nodeAt(t.linked, t.index);
  try {
    const at = dst.alloc(t.linked.data.getUint32(n + SIZE, true), t.linked.file[n + ALIGN]!);
    copyTo(dst, at, value.$type, value.$view.arena, value.$view.offset);
    return (value instanceof Struct ? (value.$type as DeclaredType<Struct>).read(dst, at) : { $type: value.$type, $view: new View(dst, at) }) as unknown as T;
  } catch (e) {
    dst.rewind(length);
    throw e;
  }
}

/**
 * Copies the valid value `value` into `dst`, a zero value of the same type, such as one that `$init`
 * gives, and allocates what it points to in the arena of `dst` as `copy` does. If that has no room, it
 * throws a TooLargeError, and `dst` holds a part of the value.
 */
export function copyAt<T extends Value>(dst: T, value: T): void {
  copyTo(dst.$view.arena, dst.$view.offset, value.$type, value.$view.arena, value.$view.offset);
}

/**
 * Copies the valid value of `type` at `off` of `src` into the zero bytes at `at` of `dst`, and
 * allocates what it points to.
 */
export function copyTo(dst: Arena, at: number, type: LinkedType, src: Arena, off: number): void {
  const c = new Copier(dst, src.values);
  c.push(type.linked, type.index, off, at, 1, 0, src);
  c.run();
}

/** The numbers of a waiting copy: its next field or 0, its node, where it reads and writes, how many values are left, and the size of each. */
const FRAME = 6;

/** Copies the values that wait in it, last in first out, so regions are allocated in depth-first order and nothing recurses. */
class Copier {
  readonly #dst: Arena;
  /** The arena that pointers lead into. */
  readonly #src: Arena;
  readonly #ref: { linked: Linked; index: number } = { linked: undefined as unknown as Linked, index: 0 };
  // Each waiting copy: the package of its nodes, the arena it reads, which is that of the builder for a
  // value that is staged, and FRAME numbers.
  readonly #linked: Linked[] = [];
  readonly #from: Arena[] = [];
  readonly #frames: number[] = [];
  #depth = 0;

  constructor(dst: Arena, src: Arena) {
    this.#dst = dst;
    this.#src = src;
  }

  /** Copies `n` values of node `index` of `l`, from `off` of `from` to `at`, `size` bytes apart. */
  push(l: Linked, index: number, off: number, at: number, n: number, size: number, from: Arena = this.#src): void {
    this.#push(l, from, 0, index, off, at, n, size);
  }

  /** The copy of `n` values as `push` makes, or with `field`, of the values of the `n` fields that start there. */
  #push(l: Linked, from: Arena, field: number, index: number, off: number, at: number, n: number, size: number): void {
    const i = this.#depth++;
    this.#linked[i] = l;
    this.#from[i] = from;
    const frames = this.#frames;
    const f = i * FRAME;
    frames[f] = field;
    frames[f + 1] = index;
    frames[f + 2] = off;
    frames[f + 3] = at;
    frames[f + 4] = n;
    frames[f + 5] = size;
  }

  run(): void {
    const frames = this.#frames;
    while (this.#depth > 0) {
      const i = this.#depth - 1;
      const f = i * FRAME;
      const l = this.#linked[i]!;
      const from = this.#from[i]!;
      const field = frames[f]!;
      let index = frames[f + 1]!;
      let off = frames[f + 2]!;
      let at = frames[f + 3]!;
      if (--frames[f + 4]! === 0) this.#depth = i;
      if (field === 0) {
        frames[f + 2] = off + frames[f + 5]!;
        frames[f + 3] = at + frames[f + 5]!;
      } else {
        frames[f] = field + FIELD;
        const o = l.data.getUint32(field, true);
        index = l.data.getUint32(field + 4, true);
        off += o;
        at += o;
      }
      this.#fill(l, index, from, off, at);
    }
  }

  /** Copies the value of node `index` of `l` at `off` of `from` to the zero bytes at `at`, but not its padding. */
  #fill(l: Linked, index: number, from: Arena, off: number, at: number): void {
    let n = nodeAt(l, index);
    if (l.file[n + SHAPE] === BASE) {
      const ref = this.#ref;
      ref.linked = l;
      ref.index = index;
      follow(ref);
      l = ref.linked;
      n = nodeAt(l, ref.index);
    }
    const src = from.data;
    const kind = l.file[n + KIND]!;
    switch (kind) {
      case STRING:
      case TRUSTED: {
        const size = src.getUint32(off + 4, true);
        const to = this.#bytes(src.getUint32(off, true), size, size, 1);
        this.#put(at, to, size);
        return;
      }
      case LIST:
      case MAP: {
        const e = elemOf(l, n);
        const length = l.data.getUint32(n + LEN, true);
        if (length > 0) {
          this.push(l, e, off, at, length, l.data.getUint32(nodeAt(l, e) + SIZE, true), from);
          return;
        }
        const count = src.getUint32(off + 4, true);
        this.#put(at, this.#list(l, e, src.getUint32(off, true), count), count);
        return;
      }
      case RECORD:
      case TUPLE: {
        const fields = n + FIELDS;
        const count = l.data.getUint32(fields + 4, true);
        if (count > 0) this.#push(l, from, l.data.getUint32(fields, true), 0, off, at, count, 0);
        return;
      }
      case BOX: {
        const e = elemOf(l, n);
        const k = nodeAt(l, e);
        const to = this.#dst.alloc(l.data.getUint32(k + SIZE, true), l.file[k + ALIGN]!);
        this.#dst.data.setUint32(at, to, true);
        this.push(l, e, src.getUint32(off, true), to, 1, 0);
        return;
      }
      case OPTION: {
        if (src.getUint8(off) === 0) return;
        this.#dst.data.setUint8(at, 1);
        const payload = l.file[n + ALIGN]!;
        this.push(l, elemOf(l, n), off + payload, at + payload, 1, 0, from);
        return;
      }
      case VARIANT:
      case RESULT: {
        const size = l.file[n + DISC_SIZE]!;
        this.#move(from, off, at, size);
        const disc = size === 1 ? src.getUint8(off) : size === 2 ? src.getUint16(off, true) : src.getUint32(off, true);
        const c = l.data.getUint32(n + CASES, true) + disc * CASE;
        if (l.file[c] === 0) return;
        const payload = l.file[n + ALIGN]!;
        this.push(l, l.data.getUint32(c + CASE_NODE, true), off + payload, at + payload, 1, 0, from);
        return;
      }
      default:
        this.#move(from, off, at, l.data.getUint32(n + SIZE, true));
    }
  }

  /** Copies `n` elements of node `e` of `l` from `ptr`, and returns their new offset. */
  #list(l: Linked, e: number, ptr: number, n: number): number {
    const k = nodeAt(l, e);
    const size = l.data.getUint32(k + SIZE, true);
    const align = l.file[k + ALIGN]!;
    // A scalar has no pointers and no padding.
    if (l.file[k + KIND]! < STRING) return this.#bytes(ptr, n * size, n, align);
    const at = this.#dst.allocList(n, size, align);
    if (n > 0) this.push(l, e, ptr, at, n, size);
    return at;
  }

  #bytes(ptr: number, size: number, n: number, align: number): number {
    const at = this.#dst.allocList(n, n === 0 ? 0 : size / n, align);
    this.#move(this.#src, ptr, at, size);
    return at;
  }

  #move(src: Arena, off: number, at: number, n: number): void {
    const from = src.buffer;
    const to = this.#dst.buffer;
    if (n > 32) to.set(from.subarray(off, off + n), at);
    else for (let i = 0; i < n; i++) to[at + i] = from[off + i]!;
  }

  #put(at: number, ptr: number, n: number): void {
    this.#dst.data.setUint32(at, ptr, true);
    this.#dst.data.setUint32(at + 4, n, true);
  }
}
