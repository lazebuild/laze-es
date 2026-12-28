// What the encoders of JSON (laze spec/json.md) and of CBOR (laze spec/cbor.md) share: the walk of a valid
// value, which they read in place, with an explicit stack of open containers, and their output.
import type { Arena } from "../arena.ts";
import { TooLargeError } from "../errors.ts";
import { Out } from "../escape.ts";
import {
  NODE_JSON_CLASSES,
  NODE_JSON_FALLBACK,
  NODE_JSON_NAMES,
  NODE_JSON_PROBES,
  NODE_JSON_REST,
  NODE_JSON_SEED,
  NODE_JSON_SHIFT,
  NODE_JSON_SLOTS,
  NODE_JSON_TAG,
  NODE_JSON_UNTAGGED,
  NODE_KIND_BOX,
  NODE_KIND_ENUM,
  NODE_KIND_LIST,
  NODE_KIND_OPTION,
  NODE_KIND_STRING,
  NODE_KIND_VARIANT,
} from "../gen/layout.consts.ts";
import type { Words } from "../int64.ts";
import type { Sink } from "../link.ts";
import type { Value } from "../linked.ts";
import { bundlesOf, NONE, type Bundles } from "../load.ts";
import { compareBytes, encodeRune } from "../utf8.ts";

// The kinds that the walk tells apart, as constants of this module: V8 folds those into the code that
// reads them, and loads an imported one from memory each time. A switch over kinds has literals, which V8
// compiles to a jump table.
const KIND_STRING = NODE_KIND_STRING;
const KIND_LIST = NODE_KIND_LIST;
const KIND_ENUM = NODE_KIND_ENUM;
const KIND_OPTION = NODE_KIND_OPTION;
const KIND_BOX = NODE_KIND_BOX;

/** How deeply the containers of a value nest (laze spec/layout.md Validation). */
const MAX_DEPTH = 64;

/** The most boxes a chain follows without reading an item. */
const MAX_CHAIN = 1 << 16;

/** The bytes of output held before a piece of it is written. */
const PIECE = 4 << 10;

/** How much of a string or of base64 bytes is written at a time, a multiple of 3 so that base64 pads only its end. */
export const CHUNK = 3 << 8;

// The JSON classes of a string and of an array (laze spec/layout.md JSON).
export const CLASS_STRING = 3;
export const CLASS_ARRAY = 4;

// The words of the frame of an open container.
/** What the container is, of the values below. */
const OP = 0;
/** The data node of a record, a tuple or a payload, or of each item or entry, and the offset of the value, or of its first item. */
const NODE = 1;
const OFF = 2;
/** How many fields, items or entries are written, of COUNT. */
const NEXT = 3;
const COUNT = 4;
/** The size of an item or entry, or how many entries of a record's rest field are written. */
const SIZE = 5;
const ENTRY = 5;
/** The tagged variant that a record is the payload of, or NONE, and the field that is not written, or NONE. */
const VARIANT = 6;
const SKIP = 7;
const SIZEOF_FRAME = 8;

const LIST = 0;
const TUPLE = 1;
const RECORD = 2;
const MAP = 3;
const PAYLOAD = 4;

// Failures of an encode, as the specs name them.
export const UNREPRESENTABLE = "unrepresentable";
const DUPLICATE_KEY = "duplicate_key";
export const TOO_LARGE = "too_large";

// What `follow` returns for a value that is a null, and for one without an encoding.
const NULL = -1;
const NO_ENCODING = -2;

const EMPTY = new Uint8Array(0);
const EMPTY_DATA = new DataView(new ArrayBuffer(0));

/** Whether a value of `kind` holds no others: a primitive or an enum. */
export function isLeaf(kind: number): boolean {
  return kind <= KIND_STRING || kind === KIND_ENUM;
}

/** What an encoder keeps of a record type. */
interface Members {
  /** What `memberKey` writes for each field. */
  readonly keys: readonly DataView[];
  /** The rest field, or NONE. */
  readonly rest: number;
  /** The fields that may have another number of members than one: each option, and the rest field. */
  readonly varying: readonly number[];
}

/** What a tagged variant writes, as `Encoder.readTag` reads it. */
interface Tag {
  /** The name of the case is bytes `start` to `end` of `file`. */
  file: Uint8Array;
  data: DataView;
  start: number;
  end: number;
  /** The data node of the payload, a record, and its offset. A case without a payload has NONE. */
  node: number;
  off: number;
  /** The field of a fallback case that holds the name, or NONE. It is not written again. */
  skip: number;
}

/**
 * Encodes values, one at a time. A codec says how each part of a value is written. `value` writes a whole
 * value, or the start of one that holds others and opens it, and the encoder then walks those inside. An
 * encoder keeps its memory from one value to the next.
 */
export abstract class Encoder {
  protected b!: Bundles;
  /** The bytes that hold the value, and their numbers. */
  protected mem: Uint8Array = EMPTY;
  protected data: DataView = EMPTY_DATA;
  protected out = new Out();
  /** Where pieces of the output go, or undefined to keep them in `out`. */
  protected sink: Sink | undefined;
  /** The output of `encode` and of `write`. */
  readonly #piece = new Out();
  readonly #words: Words = { lo: 0, hi: 0 };
  readonly #rune = new Uint8Array(4);
  readonly #runeData = new DataView(this.#rune.buffer);

  // Results of the helpers that return two values: the offset that `deref`, `follow` and `items` reach, and
  // the package whose file has what `json` finds.
  protected at = 0;
  protected linked: { readonly file: Uint8Array; readonly data: DataView } = { file: EMPTY, data: EMPTY_DATA };
  /** The untagged variant that the value to write is the payload of, or NONE, and its case. */
  protected untagged = NONE;
  protected untaggedCase = 0;
  protected readonly tag: Tag = { file: EMPTY, data: EMPTY_DATA, start: 0, end: 0, node: NONE, off: 0, skip: NONE };

  /** The open containers, SIZEOF_FRAME words for each, and where the next one goes. */
  readonly #frames = new Uint32Array(MAX_DEPTH * SIZEOF_FRAME);
  #end = 0;

  /** Where the keys of an entries list sort, and the most bytes of it that they may take. */
  #sort = new Uint32Array(0);
  #free = 0;
  /** The record types met of `b`, by data node, and those of each of the bundles met. */
  #members: (Members | undefined)[] = [];
  readonly #membersOf = new WeakMap<Bundles, (Members | undefined)[]>();

  /** Writes the leaf of data node g at off. */
  protected abstract leaf(g: number, off: number): void;
  /**
   * Writes the value of data node g at off, or opens it. It is not an option, a box or an untagged variant.
   * It returns the code of a failure, or "" for none.
   */
  protected abstract value(g: number, off: number): string;
  protected abstract null(): void;
  /** Writes s[start:end], UTF-8, as a string. `data` has the numbers of s. */
  protected abstract string(s: Uint8Array, data: DataView, start: number, end: number): void;
  /** Writes what is before an item or a member. */
  protected abstract separate(): void;
  /** Writes the end of a container, whose parts are items or members. */
  protected abstract end(items: boolean): void;
  /** Writes the key of data node g at off, and what is before a member. */
  protected abstract key(g: number, off: number): void;
  /** Appends the name s[start:end] to out as the key of a member. */
  protected abstract memberKey(out: Out, s: Uint8Array, data: DataView, start: number, end: number): void;
  /** The error of an encode that failed with `code` after it wrote `out`. */
  protected abstract error(code: string, out: Out): Error;

  /** The encoding of `value`, which is valid. The keys of an entries list sort in the free space of `work`. */
  encode(work: Arena, value: Value): Uint8Array {
    work.borrow();
    try {
      const out = this.#piece;
      out.len = 0;
      const code = this.#whole(out, work, value);
      if (code !== "") throw this.#failure(code, out);
      return out.buf.slice(0, out.len);
    } finally {
      work.giveBack();
    }
  }

  /** Writes what `encode` gives to `sink`, in pieces. */
  encodeTo(work: Arena, value: Value, sink: Sink): void {
    const { $type: type, $view: view } = value;
    const b = bundlesOf(type.linked);
    work.borrow();
    try {
      if (this.write(sink, b, b.id(type), view.arena.bytes, view.offset, work.free) === "") return;
      // The error's pointer is found in the output, which only a failure encodes again.
      const out = new Out();
      throw this.#failure(this.#whole(out, work, value), out);
    } finally {
      work.giveBack();
    }
  }

  #whole(out: Out, work: Arena, { $type: type, $view: view }: Value): string {
    const b = bundlesOf(type.linked);
    return this.append(out, b, b.id(type), view.arena.bytes, view.offset, work.free);
  }

  #failure(code: string, out: Out): Error {
    return code === TOO_LARGE ? new TooLargeError() : this.error(code, out);
  }

  /** Writes what `append` does to `sink`, in pieces. */
  write(sink: Sink, b: Bundles, g: number, mem: Uint8Array, off: number, free: number): string {
    this.sink = sink;
    const out = this.#piece;
    out.len = 0;
    try {
      const code = this.append(out, b, g, mem, off, free);
      if (code === "") sink(out.buf.subarray(0, out.len));
      return code;
    } finally {
      this.sink = undefined;
    }
  }

  /**
   * Appends the value of global id g at off of mem, valid, to out, and returns the failure's code, or ""
   * for none. On failure, out holds what was written before it. The keys of an entries list sort in
   * `free` bytes.
   */
  append(out: Out, b: Bundles, g: number, mem: Uint8Array, off: number, free: number): string {
    if (this.b !== b) {
      this.b = b;
      this.#members = this.#membersOf.get(b) ?? [];
      this.#membersOf.set(b, this.#members);
    }
    this.mem = mem;
    this.data = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    this.out = out;
    this.#free = free;
    this.#end = 0;
    try {
      let c = this.#begin(b.data[g]!, off);
      while (c === "" && this.#end > 0) {
        const f = this.#end - SIZEOF_FRAME;
        switch (this.#frames[f + OP]) {
          case LIST:
            c = this.#listStep(f);
            break;
          case TUPLE:
            c = this.#tupleStep(f);
            break;
          case RECORD:
            c = this.#recordStep(f);
            break;
          case MAP:
            c = this.#mapStep(f);
            break;
          default:
            c = this.#payloadStep(f);
        }
        this.flush();
      }
      return c;
    } finally {
      // The encoder outlives the value, and must not keep its arena.
      this.mem = this.tag.file = EMPTY;
      this.data = this.tag.data = EMPTY_DATA;
    }
  }

  /**
   * Gives the sink the output held, once it is a piece, but its last byte, which `separate` may read. The
   * loops over fields call it only if there is a sink, because V8 inlines a limited amount of code in them.
   */
  protected flush(): void {
    const { sink, out } = this;
    if (sink === undefined || out.len < PIECE) return;
    const { buf, len } = out;
    sink(buf.subarray(0, len - 1));
    buf[0] = buf[len - 1]!;
    out.len = 1;
  }

  protected u32(off: number): number {
    return this.data.getUint32(off, true);
  }

  /** The unsigned integer of `size` bytes at off, at most 4. */
  protected uint(off: number, size: number): number {
    switch (size) {
      case 1:
        return this.data.getUint8(off);
      case 2:
        return this.data.getUint16(off, true);
    }
    return this.data.getUint32(off, true);
  }

  /** The 8 bytes at off, until the next ones are read. */
  protected word(off: number): Words {
    const words = this.#words;
    words.lo = this.u32(off);
    words.hi = this.u32(off + 4);
    return words;
  }

  /** The signed integer of `size` bytes at off, at most 4. */
  protected sint(off: number, size: number): number {
    const shift = 32 - 8 * size;
    return (this.uint(off, size) << shift) >> shift;
  }

  protected disc(g: number, off: number): number {
    return this.uint(off, this.b.disc[g]!);
  }

  /** The data node that t at off reaches through boxes, with its offset in `at`. */
  protected deref(t: number, off: number): number {
    const { b } = this;
    for (let k = 0; k < MAX_CHAIN; k++) {
      if (b.kind[t] !== KIND_BOX) {
        this.at = off;
        return t;
      }
      off = this.u32(off);
      t = b.elem(t);
    }
    throw new Error("laze: a cycle of boxes");
  }

  /** The number of items of the list or map of data node g at off, with the offset of the first in `at`. */
  protected items(g: number, off: number): number {
    const n = this.b.length[g]!;
    this.at = n === 0 ? this.u32(off) : off;
    return n === 0 ? this.u32(off + 4) : n;
  }

  /** The offset of data node g's nodeJson in the file of `linked`, or 0 when it has none. */
  protected json(g: number): number {
    const { b } = this;
    this.linked = b.linked[b.owner[g]!]!;
    return b.json[g]!;
  }

  /** Whether data node g has the `$json` option at `option` of a nodeJson. */
  protected has(g: number, option: number): boolean {
    const j = this.json(g);
    return j !== 0 && this.linked.file[j + option] !== 0;
  }

  /** The case of the untagged variant of data node g that JSON class c selects (laze spec/layout.md JSON), or NONE. */
  protected classCase(g: number, c: number): number {
    const j = this.json(g);
    const { file, data } = this.linked;
    const at = data.getUint32(j + NODE_JSON_CLASSES, true) + 8 * c;
    return file[at] === 0 ? NONE : data.getUint32(at + 4, true);
  }

  /** The index in the `$json` option at `option` of data node g, or NONE. */
  protected index(g: number, option: number): number {
    return this.has(g, option) ? this.linked.data.getUint32(this.b.json[g]! + option + 4, true) : NONE;
  }

  /** The end of the string whose pointer and length are at off, with its start in `at`. */
  #span(off: number): number {
    this.at = this.u32(off);
    const end = this.at + this.u32(off + 4);
    // An unvalidated value may point past its arena. A typed array would read it as nothing.
    if (end > this.mem.length) throw new RangeError("laze: a string past the end of its arena");
    return end;
  }

  /** Writes the string whose pointer and length are at off. */
  protected text(off: number): void {
    const end = this.#span(off);
    this.string(this.mem, this.data, this.at, end);
  }

  /** Writes the char c as a string. */
  protected char(c: number): void {
    this.string(this.#rune, this.#runeData, 0, encodeRune(this.#rune, 0, c));
  }

  /** Writes name i of data node g, a case's or a flag's, as a string. */
  protected name(g: number, i: number): void {
    const j = this.json(g);
    const { file, data } = this.linked;
    const at = data.getUint32(j + NODE_JSON_NAMES, true) + 8 * i;
    const p = data.getUint32(at, true);
    this.string(file, data, p, p + data.getUint32(at + 4, true));
  }

  /** Writes the names of the flags of data node g whose bits `set` has, each an item. */
  protected flagNames(g: number, set: number): void {
    for (let i = 0; i < this.b.length[g]!; i++) {
      if (((set >>> i) & 1) === 0) continue;
      this.separate();
      this.name(g, i);
    }
  }

  /** Writes the tag of data node g, a tagged variant, as a string. */
  protected tagName(g: number): void {
    const j = this.json(g);
    const { file, data } = this.linked;
    const p = data.getUint32(j + NODE_JSON_TAG + 4, true);
    this.string(file, data, p, p + data.getUint32(j + NODE_JSON_TAG + 8, true));
  }

  #begin(g: number, off: number): string {
    const t = this.#follow(g, off);
    if (t >= 0) return this.value(t, this.at);
    if (t === NO_ENCODING) return UNREPRESENTABLE;
    this.null();
    return "";
  }

  /**
   * The data node that g at off reaches through options, boxes and untagged variants, with its offset in
   * `at`. It is NULL for a none and for an untagged case without a payload, and NO_ENCODING if one of them
   * is in a some, where it would decode as the outer none.
   */
  #follow(g: number, off: number): number {
    const { b } = this;
    let some = false;
    this.untagged = NONE;
    for (let k = 0; k <= this.mem.length + MAX_CHAIN; k++) {
      switch (b.kind[g]) {
        case 22 satisfies typeof NODE_KIND_BOX:
          off = this.u32(off);
          g = b.elem(g);
          continue;
        case 18 satisfies typeof NODE_KIND_OPTION:
          if (this.mem[off] === 0) return some ? NO_ENCODING : NULL;
          some = true;
          off += b.align[g]!;
          g = b.elem(g);
          continue;
        case 16 satisfies typeof NODE_KIND_VARIANT: {
          if (!this.has(g, NODE_JSON_UNTAGGED)) break;
          const i = this.disc(g, off);
          const p = b.caseOf(g, i);
          if (p === NONE) return some ? NO_ENCODING : NULL;
          this.untagged = g;
          this.untaggedCase = i;
          off += b.align[g]!;
          g = p;
          continue;
        }
      }
      this.at = off;
      return g;
    }
    throw new Error("laze: an option chain longer than the value");
  }

  /** Opens a container. Each is a level of the value, so a valid value has at most MAX_DEPTH open. */
  #open(op: number, node: number, off: number, n: number, size: number): string {
    const frames = this.#frames;
    const f = this.#end;
    // An unvalidated value may nest deeper. A typed array would drop the frame.
    if (f === frames.length) throw new RangeError("laze: a value nested more than 64 levels deep");
    frames[f + OP] = op;
    frames[f + NODE] = node;
    frames[f + OFF] = off;
    frames[f + NEXT] = 0;
    frames[f + COUNT] = n;
    frames[f + SIZE] = size;
    this.#end = f + SIZEOF_FRAME;
    return "";
  }

  /** Opens the n items of data node el at off. */
  protected openList(el: number, off: number, n: number): string {
    return this.#open(LIST, el, off, n, this.b.size[el]!);
  }

  /** Opens the first n fields of the tuple or record of data node g at off as items. */
  protected openTuple(g: number, off: number, n: number): string {
    return this.#open(TUPLE, g, off, n, 0);
  }

  /**
   * Opens the record of data node r at off as members, without field `skip`, or ends one without fields if
   * r is NONE. `variant` is the tagged variant that it is the payload of. Each may be NONE.
   */
  protected openRecord(r: number, off: number, variant: number, skip: number): string {
    if (r === NONE) {
      this.end(false);
      return "";
    }
    const f = this.#end;
    this.#frames[f + VARIANT] = variant;
    this.#frames[f + SKIP] = skip;
    return this.#open(RECORD, r, off, this.b.fieldCount[r]!, 0);
  }

  /** Opens the n entries at off of data node g, a map or an entries list, as members. */
  protected openMap(g: number, off: number, n: number): string {
    const el = this.b.elem(g);
    const size = this.b.size[el]!;
    this.#open(MAP, el, off, n, size);
    return this.b.kind[g] === KIND_LIST ? this.#unique(el, off, n, size) : "";
  }

  /** Opens the payload of data node p at off as the value of the one member or as the last item. */
  protected openPayload(p: number, off: number): string {
    return this.#open(PAYLOAD, p, off, 1, 0);
  }

  #close(items: boolean): string {
    this.end(items);
    this.#end -= SIZEOF_FRAME;
    return "";
  }

  /** Writes the next item, or every item when they are leaves. */
  #listStep(f: number): string {
    const frames = this.#frames;
    const el = frames[f + NODE]!;
    const off = frames[f + OFF]!;
    const n = frames[f + COUNT]!;
    const size = frames[f + SIZE]!;
    let i = frames[f + NEXT]!;
    if (i < n && isLeaf(this.b.kind[el]!)) {
      for (; i < n; i++) {
        this.separate();
        this.leaf(el, off + i * size);
        this.flush();
      }
    }
    if (i === n) return this.#close(true);
    frames[f + NEXT] = i + 1;
    this.separate();
    return this.#begin(el, off + i * size);
  }

  /** Writes the next items, up to one that opens another container. */
  #tupleStep(f: number): string {
    const { b, sink } = this;
    const frames = this.#frames;
    const g = frames[f + NODE]!;
    const off = frames[f + OFF]!;
    const n = frames[f + COUNT]!;
    for (let i = frames[f + NEXT]!; i < n; i++) {
      const t = b.fieldType(g, i);
      const at = off + b.fieldOffset(g, i);
      this.separate();
      if (isLeaf(b.kind[t]!)) this.leaf(t, at);
      else {
        frames[f + NEXT] = i + 1;
        const c = this.#begin(t, at);
        if (c !== "" || this.#end > f + SIZEOF_FRAME) return c;
      }
      if (sink !== undefined) this.flush();
    }
    return this.#close(true);
  }

  #payloadStep(f: number): string {
    const frames = this.#frames;
    if (frames[f + NEXT] === 1) return this.#close(false);
    frames[f + NEXT] = 1;
    return this.#begin(frames[f + NODE]!, frames[f + OFF]!);
  }

  #mapStep(f: number): string {
    const frames = this.#frames;
    const i = frames[f + NEXT]!;
    if (i === frames[f + COUNT]) return this.#close(false);
    frames[f + NEXT] = i + 1;
    return this.#entry(frames[f + NODE]!, frames[f + OFF]! + i * frames[f + SIZE]!, NONE, NONE);
  }

  /** Writes the next members, up to one that opens another container. A none has no member, and the rest field has one for each entry. */
  #recordStep(f: number): string {
    const { b, sink } = this;
    const frames = this.#frames;
    const r = frames[f + NODE]!;
    const off = frames[f + OFF]!;
    const n = frames[f + COUNT]!;
    const skip = frames[f + SKIP]!;
    const { keys, rest } = (this.#members[r] ??= this.#newMembers(r));
    for (let i = frames[f + NEXT]!; i < n; i++) {
      if (i === skip) continue;
      const t = this.deref(b.fieldType(r, i), off + b.fieldOffset(r, i));
      const { at } = this;
      const kind = b.kind[t]!;
      if (i === rest) {
        const j = frames[f + ENTRY]!;
        const count = this.u32(at + 4);
        if (j === count) continue;
        const el = b.elem(t);
        const size = b.size[el]!;
        const first = this.u32(at);
        if (j === 0 && kind === KIND_LIST) {
          const c = this.#unique(el, first, count, size);
          if (c !== "") return c;
        }
        frames[f + NEXT] = i;
        frames[f + ENTRY] = j + 1;
        return this.#entry(el, first + j * size, r, frames[f + VARIANT]!);
      }
      if (kind === KIND_OPTION && this.mem[at] === 0) continue;
      this.separate();
      const key = keys[i]!;
      this.out.words(key, 0, key.byteLength);
      if (isLeaf(kind)) this.leaf(t, at);
      else {
        frames[f + NEXT] = i + 1;
        const c = this.#begin(t, at);
        if (c !== "" || this.#end > f + SIZEOF_FRAME) return c;
      }
      if (sink !== undefined) this.flush();
    }
    return this.#close(false);
  }

  #newMembers(r: number): Members {
    const { b } = this;
    const rest = this.index(r, NODE_JSON_REST);
    const { file, data } = this.linked;
    const names = data.getUint32(b.json[r]! + NODE_JSON_NAMES, true);
    const keys: DataView[] = [];
    const varying: number[] = [];
    for (let i = 0; i < b.fieldCount[r]!; i++) {
      const out = new Out();
      const start = data.getUint32(names + 8 * i, true);
      this.memberKey(out, file, data, start, start + data.getUint32(names + 8 * i + 4, true));
      keys.push(new DataView(out.buf.slice(0, out.len).buffer));
      let t = b.fieldType(r, i);
      while (b.kind[t] === KIND_BOX) t = b.elem(t);
      if (i === rest || b.kind[t] === KIND_OPTION) varying.push(i);
    }
    return { keys, rest, varying };
  }

  /** How many members the record of data node r at off has, without field `skip`, which has one. */
  protected count(r: number, off: number, skip: number): number {
    const { b } = this;
    const { rest, varying } = (this.#members[r] ??= this.#newMembers(r));
    let n = b.fieldCount[r]!;
    if (skip !== NONE) n--;
    for (let k = 0; k < varying.length; k++) {
      const i = varying[k]!;
      this.deref(b.fieldType(r, i), off + b.fieldOffset(r, i));
      if (i === rest) n += this.u32(this.at + 4) - 1;
      else if (this.mem[this.at] === 0) n--;
    }
    return n;
  }

  /** Reads the case of data node g, a tagged variant, at off into `tag`. It returns the code of a failure, or "" for none. */
  protected readTag(g: number, off: number): string {
    const { b, tag } = this;
    const i = this.disc(g, off);
    const p = b.caseOf(g, i);
    const j = this.json(g);
    const { file, data } = this.linked;
    const name = data.getUint32(j + NODE_JSON_NAMES, true) + 8 * i;
    tag.file = file;
    tag.data = data;
    tag.start = data.getUint32(name, true);
    tag.end = tag.start + data.getUint32(name + 4, true);
    tag.node = p;
    tag.skip = NONE;
    if (p === NONE) return "";
    tag.node = this.deref(p, off + b.align[g]!);
    tag.off = this.at;
    if (this.index(g, NODE_JSON_FALLBACK) !== i) return "";
    tag.skip = this.#find(tag.node, file, data.getUint32(j + NODE_JSON_TAG + 4, true), data.getUint32(j + NODE_JSON_TAG + 8, true));
    this.deref(b.fieldType(tag.node, tag.skip), tag.off + b.fieldOffset(tag.node, tag.skip));
    tag.file = this.mem;
    tag.data = this.data;
    tag.end = this.#span(this.at);
    tag.start = this.at;
    return this.#find(g, tag.file, tag.start, tag.end - tag.start) >= 0 ? UNREPRESENTABLE : "";
  }

  /** The data node of the key of the entry of data node el at off, with its offset in `at`. */
  #keyOf(el: number, off: number): number {
    const r = this.deref(el, off);
    return this.deref(this.b.fieldType(r, 0), this.at + this.b.fieldOffset(r, 0));
  }

  /** Orders the entries of data node el at x and y by their keys, which are strings. */
  #compareKeys(el: number, x: number, y: number): number {
    this.#keyOf(el, x);
    const p = this.u32(this.at);
    const n = this.u32(this.at + 4);
    this.#keyOf(el, y);
    return compareBytes(this.mem, p, n, this.mem, this.u32(this.at), this.u32(this.at + 4));
  }

  /**
   * Checks an entries list for a repeated key before any member is written. It takes one ascending
   * pass, or else sorts its entries' offsets. The repeat reported is the first entry, in list
   * order, to repeat an earlier key, written as the next member.
   */
  #unique(el: number, first: number, n: number, size: number): string {
    let ascending = true;
    for (let i = 1; i < n && ascending; i++) ascending = this.#compareKeys(el, first + (i - 1) * size, first + i * size) < 0;
    if (ascending) return "";
    if (4 * n > this.#free) return TOO_LARGE;
    if (this.#sort.length < n) this.#sort = new Uint32Array(n);
    const words = this.#sort.subarray(0, n);
    for (let i = 0; i < n; i++) words[i] = first + i * size;
    words.sort((x, y) => this.#compareKeys(el, x, y) || x - y);
    let repeat = NONE;
    for (let i = 1; i < n; i++) {
      if (words[i]! < repeat && this.#compareKeys(el, words[i - 1]!, words[i]!) === 0) repeat = words[i]!;
    }
    if (repeat === NONE) return "";
    const k = this.#keyOf(el, repeat);
    this.key(k, this.at);
    return DUPLICATE_KEY;
  }

  /** Writes the member of the entry of data node el at off. An entry of the rest field of a record has that record, and the tagged variant that the record is the payload of, or NONE. */
  #entry(el: number, off: number, record: number, variant: number): string {
    const { b } = this;
    const r = this.deref(el, off);
    const { at } = this;
    const k = this.deref(b.fieldType(r, 0), at + b.fieldOffset(r, 0));
    const keyAt = this.at;
    this.key(k, keyAt);
    if (record !== NONE && this.#collides(keyAt, record, variant)) return DUPLICATE_KEY;
    return this.#begin(b.fieldType(r, 1), at + b.fieldOffset(r, 1));
  }

  /** Whether the string at off is a name of data node `record`, or the tag of `variant`. */
  #collides(off: number, record: number, variant: number): boolean {
    const p = this.u32(off);
    const n = this.u32(off + 4);
    if (variant !== NONE) {
      const j = this.json(variant);
      const { file, data } = this.linked;
      if (compareBytes(file, data.getUint32(j + NODE_JSON_TAG + 4, true), data.getUint32(j + NODE_JSON_TAG + 8, true), this.mem, p, n) === 0) return true;
    }
    return this.#find(record, this.mem, p, n) >= 0;
  }

  /** The index of the name s[start:start + n] of data node g (laze spec/layout.md Lookup), or -1. */
  #find(g: number, s: Uint8Array, start: number, n: number): number {
    const j = this.json(g);
    const { file, data } = this.linked;
    const slots = data.getUint32(j + NODE_JSON_SLOTS, true);
    const count = data.getUint32(j + NODE_JSON_SLOTS + 4, true);
    if (count === 0) return -1;
    const names = data.getUint32(j + NODE_JSON_NAMES, true);
    let x = nameHash(s, start, n, data.getUint32(j + NODE_JSON_SEED, true)) >>> file[j + NODE_JSON_SHIFT]!;
    for (let p = data.getUint32(j + NODE_JSON_PROBES, true); p > 0; p--) {
      const slot = data.getUint32(slots + 4 * x, true);
      if (slot === 0) return -1;
      const at = names + 8 * (slot - 1);
      if (compareBytes(file, data.getUint32(at, true), data.getUint32(at + 4, true), s, start, n) === 0) return slot - 1;
      x = (x + 1) & (count - 1);
    }
    throw new Error("laze: a lookup probe without an empty slot");
  }
}

/** The hash of laze spec/layout.md Hash, in rounds over the 4-byte words of k, then its tail. */
export function nameHash(k: Uint8Array, start: number, n: number, seed: number): number {
  let h = (seed ^ n) >>> 0;
  const round = (x: number) => {
    h = Math.imul(((h << 5) | (h >>> 27)) ^ x, 0x9e3779b1) >>> 0;
  };
  const le = (i: number) => (k[i]! | (k[i + 1]! << 8) | (k[i + 2]! << 16) | (k[i + 3]! << 24)) >>> 0;
  let i = 0;
  for (; i + 4 <= n; i += 4) round(le(start + i));
  if (i === n) return h;
  if (n < 4) round((k[start]! | (k[start + (n >> 1)]! << 8) | (k[start + n - 1]! << 16)) >>> 0);
  else round(le(start + n - 4));
  return h;
}
