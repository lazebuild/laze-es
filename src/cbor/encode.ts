// The CBOR encoder (laze spec/cbor.md) writes a value in the map form or in the array form.
import { CHUNK, CLASS_ARRAY, CLASS_STRING, Encoder, isLeaf, UNREPRESENTABLE } from "../codec/encode.ts";
import { CborError } from "../errors.ts";
import type { Out } from "../escape.ts";
import {
  NODE_JSON_ENTRIES,
  NODE_JSON_SHORTHAND,
  NODE_JSON_TAG,
  NODE_KIND_BOOL,
  NODE_KIND_BOX,
  NODE_KIND_CHAR,
  NODE_KIND_ENUM,
  NODE_KIND_F32,
  NODE_KIND_F64,
  NODE_KIND_FLAGS,
  NODE_KIND_LIST,
  NODE_KIND_MAP,
  NODE_KIND_OPTION,
  NODE_KIND_RECORD,
  NODE_KIND_RESULT,
  NODE_KIND_S16,
  NODE_KIND_S32,
  NODE_KIND_S64,
  NODE_KIND_S8,
  NODE_KIND_STRING,
  NODE_KIND_TRUSTED,
  NODE_KIND_TUPLE,
  NODE_KIND_U16,
  NODE_KIND_U32,
  NODE_KIND_U64,
  NODE_KIND_U8,
  NODE_KIND_VARIANT,
} from "../gen/layout.consts.ts";
import { NONE } from "../load.ts";
import { pointer } from "./pointer.ts";

// The first byte of an item, less the number that its low 5 bits hold.
const UINT = 0x00;
const NINT = 0x20;
const BYTES = 0x40;
const TEXT = 0x60;
const ARRAY = 0x80;
const MAP = 0xa0;

const FALSE = 0xf4;
const TRUE = 0xf5;
const NULL = 0xf6;
const F32 = 0xfa;
const F64 = 0xfb;

export class CborEncoder extends Encoder {
  /** Whether the message is in the map form, and otherwise in the array form. */
  readonly #isMap: boolean;

  constructor(isMap: boolean) {
    super();
    this.#isMap = isMap;
  }

  protected error(code: string, out: Out): Error {
    return new CborError(code, out.len, pointer(out.buf, out.len));
  }

  protected leaf(g: number, off: number): void {
    const { b, out } = this;
    switch (b.kind[g]) {
      case 0 satisfies typeof NODE_KIND_BOOL:
        out.byte(this.data.getUint8(off) !== 0 ? TRUE : FALSE);
        return;
      case 1 satisfies typeof NODE_KIND_S8:
      case 3 satisfies typeof NODE_KIND_S16:
      case 5 satisfies typeof NODE_KIND_S32: {
        const x = this.sint(off, b.size[g]!);
        if (x < 0) head(out, NINT, ~x);
        else head(out, UINT, x);
        return;
      }
      case 7 satisfies typeof NODE_KIND_S64: {
        const lo = this.u32(off);
        const hi = this.u32(off + 4);
        if (hi >= 0x80000000) wideHead(out, NINT, ~hi >>> 0, ~lo >>> 0);
        else wideHead(out, UINT, hi, lo);
        return;
      }
      case 2 satisfies typeof NODE_KIND_U8:
      case 4 satisfies typeof NODE_KIND_U16:
      case 6 satisfies typeof NODE_KIND_U32:
        head(out, UINT, this.uint(off, b.size[g]!));
        return;
      case 8 satisfies typeof NODE_KIND_U64:
        wideHead(out, UINT, this.u32(off + 4), this.u32(off));
        return;
      // A float keeps its bits, which a number of JavaScript may not.
      case 9 satisfies typeof NODE_KIND_F32:
        head32(out, F32, this.u32(off));
        return;
      case 10 satisfies typeof NODE_KIND_F64:
        head64(out, F64, this.u32(off + 4), this.u32(off));
        return;
      case 11 satisfies typeof NODE_KIND_CHAR:
        this.char(this.u32(off));
        return;
      case 12 satisfies typeof NODE_KIND_STRING:
        this.text(off);
        return;
    }
    // An enum is written as its case's name or index.
    const i = this.disc(g, off);
    if (this.#isMap) this.name(g, i);
    else head(out, UINT, i);
  }

  protected string(_s: Uint8Array, data: DataView, start: number, end: number): void {
    head(this.out, TEXT, end - start);
    this.#bytes(data, start, end);
  }

  /** Writes bytes start to end of s as they are. */
  #bytes(s: DataView, start: number, end: number): void {
    const { out } = this;
    if (this.sink === undefined || end - start <= CHUNK) {
      out.words(s, start, end);
      return;
    }
    for (; start < end; start += CHUNK) {
      out.words(s, start, Math.min(start + CHUNK, end));
      this.flush();
    }
  }

  protected null(): void {
    this.out.byte(NULL);
  }

  protected value(g: number, off: number): string {
    const { b, out } = this;
    const k = b.kind[g]!;
    // The payload of an untagged variant is in the map form in both, because its type tells the case.
    const named = this.#isMap || this.untagged !== NONE;
    if (isLeaf(k)) {
      if (named && k === NODE_KIND_ENUM) this.name(g, this.disc(g, off));
      else this.leaf(g, off);
      return "";
    }
    switch (k) {
      case 21 satisfies typeof NODE_KIND_FLAGS: {
        const set = this.uint(off, b.size[g]!);
        if (!named) {
          head(out, UINT, set);
          return "";
        }
        head(out, ARRAY, ones(set));
        this.flagNames(g, set);
        return "";
      }
      case 13 satisfies typeof NODE_KIND_LIST:
      case 20 satisfies typeof NODE_KIND_MAP: {
        const el = b.elem(g);
        const n = this.items(g, off);
        const first = this.at;
        if (k === NODE_KIND_MAP || (named && this.has(g, NODE_JSON_ENTRIES))) {
          head(out, MAP, n);
          return this.openMap(g, first, n);
        }
        if (b.kind[el] === NODE_KIND_U8 && (this.untagged === NONE || this.#bytesCase(this.untagged) === this.untaggedCase)) {
          // An unvalidated value may point past its arena. A typed array would read it as nothing.
          if (first + n > this.mem.length) throw new RangeError("laze: a list past the end of its arena");
          head(out, BYTES, n);
          this.#bytes(this.data, first, first + n);
          return "";
        }
        head(out, ARRAY, n);
        return this.openList(el, first, n);
      }
      case 14 satisfies typeof NODE_KIND_RECORD: {
        if (named) {
          head(out, MAP, this.count(g, off, NONE));
          return this.openRecord(g, off, NONE, NONE);
        }
        let n = b.fieldCount[g]!;
        while (n > 0 && this.#isAbsent(g, off, n - 1)) n--;
        head(out, ARRAY, n);
        return this.openTuple(g, off, n);
      }
      case 15 satisfies typeof NODE_KIND_TUPLE: {
        const n = b.fieldCount[g]!;
        head(out, ARRAY, n);
        return this.openTuple(g, off, n);
      }
      case 16 satisfies typeof NODE_KIND_VARIANT:
      case 19 satisfies typeof NODE_KIND_RESULT: {
        if (named && this.has(g, NODE_JSON_TAG)) return this.#tagged(g, off);
        const i = this.disc(g, off);
        const p = b.caseOf(g, i);
        if (named) {
          head(out, MAP, 1);
          this.name(g, i);
          if (p === NONE) out.byte(NULL);
        } else {
          if (p !== NONE) head(out, ARRAY, 2);
          head(out, UINT, i);
        }
        return p === NONE ? "" : this.openPayload(p, off + b.align[g]!);
      }
      case 24 satisfies typeof NODE_KIND_TRUSTED:
        return UNREPRESENTABLE;
    }
    throw new Error("laze: an option or box not followed");
  }

  /** The case that a byte string decodes as in the untagged variant g: a list of the string class, or else the case of the array class. */
  #bytesCase(g: number): number {
    const { b } = this;
    const i = this.classCase(g, CLASS_STRING);
    if (i !== NONE) {
      let p = b.caseOf(g, i);
      while (b.kind[p] === NODE_KIND_BOX) p = b.elem(p);
      if (b.kind[p] === NODE_KIND_LIST) return i;
    }
    return this.classCase(g, CLASS_ARRAY);
  }

  /** Whether field i of the record of data node r at off is a none. */
  #isAbsent(r: number, off: number, i: number): boolean {
    const { b } = this;
    const t = this.deref(b.fieldType(r, i), off + b.fieldOffset(r, i));
    return b.kind[t] === NODE_KIND_OPTION && this.mem[this.at] === 0;
  }

  protected separate(): void {}

  protected end(): void {}

  protected key(g: number, off: number): void {
    this.leaf(g, off);
  }

  protected memberKey(out: Out, _s: Uint8Array, data: DataView, start: number, end: number): void {
    head(out, TEXT, end - start);
    out.words(data, start, end);
  }

  /** Writes a tagged variant as a map whose first member is the tag, or with the shorthand as the name alone when it would have no other member. */
  #tagged(g: number, off: number): string {
    const { tag } = this;
    const c = this.readTag(g, off);
    if (c !== "") return c;
    const n = tag.node === NONE ? 0 : this.count(tag.node, tag.off, tag.skip);
    const short = n === 0 && this.has(g, NODE_JSON_SHORTHAND);
    if (!short) {
      head(this.out, MAP, 1 + n);
      this.tagName(g);
    }
    this.string(tag.file, tag.data, tag.start, tag.end);
    return short ? "" : this.openRecord(tag.node, tag.off, g, tag.skip);
  }
}

/** Appends the shortest head of the major type `major` for n, which is under 2^32. */
function head(out: Out, major: number, n: number): void {
  if (n >= 0x10000) {
    head32(out, major | 26, n);
    return;
  }
  out.grow(3);
  const { data, len } = out;
  if (n < 24) {
    data.setUint8(len, major | n);
    out.len = len + 1;
  } else if (n < 0x100) {
    data.setUint16(len, ((major | 24) << 8) | n);
    out.len = len + 2;
  } else {
    data.setUint8(len, major | 25);
    data.setUint16(len + 1, n);
    out.len = len + 3;
  }
}

/** Appends the shortest head of the major type `major` for the integer of the words hi and lo. */
function wideHead(out: Out, major: number, hi: number, lo: number): void {
  if (hi === 0) head(out, major, lo);
  else head64(out, major | 27, hi, lo);
}

/** Appends the head of the byte `first` and the word x. */
function head32(out: Out, first: number, x: number): void {
  out.grow(5);
  const { data, len } = out;
  data.setUint8(len, first);
  data.setUint32(len + 1, x);
  out.len = len + 5;
}

/** Appends the head of the byte `first` and the words hi and lo. */
function head64(out: Out, first: number, hi: number, lo: number): void {
  out.grow(9);
  const { data, len } = out;
  data.setUint8(len, first);
  data.setUint32(len + 1, hi);
  data.setUint32(len + 5, lo);
  out.len = len + 9;
}

/** The number of bits set in x. */
function ones(x: number): number {
  let n = 0;
  for (; x !== 0; x &= x - 1) n++;
  return n;
}
