// The JSON encoder (laze spec/json.md) reads a valid value in place and writes it as compact JSON,
// with an explicit stack of open arrays and objects.
import { appendJSONString, appendJSONText, jsonStringLength, Out } from "../escape.ts";
import * as w from "../int64.ts";
import { NONE, type Bundles } from "../load.ts";
import {
  NODE_JSON_BASE64,
  NODE_JSON_CLASSES,
  NODE_JSON_ENTRIES,
  NODE_JSON_FALLBACK,
  NODE_JSON_NAMES,
  NODE_JSON_PROBES,
  NODE_JSON_REST,
  NODE_JSON_SEED,
  NODE_JSON_SHIFT,
  NODE_JSON_SHORTHAND,
  NODE_JSON_SLOTS,
  NODE_JSON_TAG,
  NODE_JSON_UNTAGGED,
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
import { compareBytes, encodeRune } from "../utf8.ts";
import { appendInt, floatText, isSafe } from "./num.ts";

/** How deeply the arrays and objects of a value's JSON nest (laze spec/layout.md Validation). */
const MAX_DEPTH = 64;

/** The most boxes a chain follows without reading a token. */
const MAX_CHAIN = 1 << 16;

const EMPTY = new Uint8Array(0);
const EMPTY_DATA = new DataView(new ArrayBuffer(0));

// What an open frame writes.
const F_LIST = 0;
const F_TUPLE = 1;
const F_RECORD = 2;
const F_CASED = 3;
const F_MAP = 4;

/** A failure, as laze spec/json.md names it, of an encode. */
const UNREPRESENTABLE = "unrepresentable";
const DUPLICATE_KEY = "duplicate_key";
export const TOO_LARGE = "too_large";

const ALPHABETS = ["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"];

/** The bytes of output held before a piece of it is written, and before it is counted. */
const PIECE = 4 << 10;
const COUNT = 64;

/** How much of a string or of base64 bytes is written at a time, a multiple of 3 so that base64 pads only its end. */
const CHUNK = 3 << 8;

/** An encoder's working memory: the open frames, and the space that the keys of an entries list sort in. */
export class Encoder {
  #b!: Bundles;
  #mem: Uint8Array = EMPTY;
  #md: DataView = EMPTY_DATA;
  #out = new Out();
  /** Where pieces of the output go, or undefined to keep them in #out. */
  #sink: ((bytes: Uint8Array) => void) | undefined;
  /** Whether to count the output in #counted and write each string as `""`. */
  #count = false;
  #counted = 0;
  #hold = Infinity;
  /** The output of `write` and `length`, and of the `encode` of json.ts. */
  readonly piece = new Out();
  #script = false;
  /** The bytes that an entries list may sort in. */
  #free = 0;
  // The open frames, as parallel arrays.
  readonly #op = new Uint8Array(MAX_DEPTH);
  readonly #ty = new Uint32Array(MAX_DEPTH);
  readonly #off = new Uint32Array(MAX_DEPTH);
  readonly #i = new Uint32Array(MAX_DEPTH);
  readonly #n = new Uint32Array(MAX_DEPTH);
  readonly #j = new Uint32Array(MAX_DEPTH);
  readonly #aux = new Uint32Array(MAX_DEPTH);
  readonly #skip = new Uint32Array(MAX_DEPTH);
  readonly #rest = new Uint32Array(MAX_DEPTH);
  #depth = 0;
  #sort = new Uint32Array(0);
  readonly #wd: w.Words = { lo: 0, hi: 0 };
  readonly #rune = new Uint8Array(4);
  /** Each record's member keys, `"name":` as written, by data node, for the bundles and escapes they were made for. */
  #keys: (Uint8Array[] | undefined)[] = [];
  #keysOf: Bundles | undefined;
  #keysScript = false;

  /**
   * Appends the value of global id g at off of mem, valid, to out, and returns the failure's code,
   * or "" for none. On failure, out holds the text written before it. With `script`, strings go through
   * the script escapes, as in a template's JSON hole. The keys of an entries list sort in `free` bytes.
   */
  append(out: Out, b: Bundles, g: number, mem: Uint8Array, off: number, script: boolean, free: number): string {
    this.#hold = Infinity;
    return this.#encode(out, b, g, mem, off, script, free);
  }

  /** Whether a write is in progress, whose sink may run code that encodes. */
  get busy(): boolean {
    return this.#sink !== undefined;
  }

  /** Writes what append does to `sink`, in pieces. */
  write(sink: (bytes: Uint8Array) => void, b: Bundles, g: number, mem: Uint8Array, off: number, free: number): string {
    this.#hold = PIECE;
    this.#sink = sink;
    const out = this.piece;
    out.len = 0;
    try {
      const code = this.#encode(out, b, g, mem, off, false, free);
      if (code === "") sink(out.buf.subarray(0, out.len));
      return code;
    } finally {
      this.#sink = undefined;
    }
  }

  /** The length of what append writes with the script escapes, or the code of its failure. */
  length(b: Bundles, g: number, mem: Uint8Array, off: number, free: number): number | string {
    this.#hold = COUNT;
    this.#count = true;
    this.#counted = 0;
    const out = this.piece;
    out.len = 0;
    try {
      return this.#encode(out, b, g, mem, off, true, free) || this.#counted + out.len;
    } finally {
      this.#count = false;
    }
  }

  #encode(out: Out, b: Bundles, g: number, mem: Uint8Array, off: number, script: boolean, free: number): string {
    this.#b = b;
    this.#mem = mem;
    this.#md = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    this.#out = out;
    this.#script = script;
    this.#free = free;
    this.#depth = 0;
    if (this.#keysOf !== b || this.#keysScript !== script) {
      this.#keys = [];
      this.#keysOf = b;
      this.#keysScript = script;
    }
    let c = this.#begin(b.data[g]!, off);
    while (c === "" && this.#depth > 0) {
      const f = this.#depth - 1;
      switch (this.#op[f]) {
        case F_LIST:
          c = this.#listStep(f);
          break;
        case F_TUPLE:
          c = this.#tupleStep(f);
          break;
        case F_RECORD:
          c = this.#recordStep(f);
          break;
        case F_CASED:
          c = this.#casedStep(f);
          break;
        default:
          c = this.#mapStep(f);
      }
      if (out.len >= this.#hold) this.#drop();
    }
    this.#mem = EMPTY;
    this.#md = EMPTY_DATA;
    return c;
  }

  /** Writes or counts the output held and drops it, but its last byte, which #comma reads. */
  #drop(): void {
    const { buf, len } = this.#out;
    if (this.#count) this.#counted += len - 1;
    else this.#sink!(buf.subarray(0, len - 1));
    buf[0] = buf[len - 1]!;
    this.#out.len = 1;
  }

  #u32(off: number): number {
    return this.#md.getUint32(off, true);
  }

  #uint(off: number, size: number): number {
    switch (size) {
      case 1:
        return this.#mem[off]!;
      case 2:
        return this.#md.getUint16(off, true);
    }
    return this.#md.getUint32(off, true);
  }

  #disc(g: number, off: number): number {
    return this.#uint(off, this.#b.disc[g]!);
  }

  /** The data node and offset t at off reaches through boxes. */
  #deref(t: number, off: number): number {
    const b = this.#b;
    for (let k = 0; k < MAX_CHAIN; k++) {
      if (b.kind[t] !== NODE_KIND_BOX) {
        derefOff = off;
        return t;
      }
      off = this.#u32(off);
      t = b.elem(t);
    }
    throw new Error("laze: a cycle of boxes");
  }

  /** The file and nodeJson offset of data node g, or a json of 0 when it has none. */
  #json(g: number): number {
    const b = this.#b;
    jsonFile = b.linked[b.owner[g]!]!;
    return b.json[g]!;
  }

  /** Writes the value of data node g at off, or opens it. Inside a some, a none or a payload-less untagged case would write `null`, which decodes as the outer none, so it is unrepresentable. */
  #begin(g: number, off: number): string {
    const b = this.#b;
    let some = false;
    for (let k = 0; k <= this.#mem.length + MAX_CHAIN; k++) {
      switch (b.kind[g]) {
        case NODE_KIND_BOX:
          off = this.#u32(off);
          break;
        case NODE_KIND_OPTION: {
          const ok = this.#disc(g, off) !== 0;
          if (!ok && some) return UNREPRESENTABLE;
          if (!ok) {
            this.#out.ascii("null");
            return "";
          }
          some = true;
          off += b.align[g]!;
          break;
        }
        case NODE_KIND_VARIANT: {
          const j = this.#json(g);
          if (some && j !== 0 && jsonFile.file[j + NODE_JSON_UNTAGGED] !== 0 && b.caseOf(g, this.#disc(g, off)) === NONE) return UNREPRESENTABLE;
          return this.#value(g, off);
        }
        default:
          return this.#value(g, off);
      }
      g = b.elem(g);
    }
    throw new Error("laze: an option chain longer than the value");
  }

  /** Writes the value of the leaf g at off: a primitive or an enum's name. */
  #leaf(g: number, off: number): void {
    const b = this.#b;
    const out = this.#out;
    switch (b.kind[g]) {
      case NODE_KIND_BOOL:
        out.ascii(this.#mem[off] !== 0 ? "true" : "false");
        return;
      case NODE_KIND_S8:
      case NODE_KIND_S16:
      case NODE_KIND_S32: {
        const size = b.size[g]!;
        const shift = 32 - 8 * size;
        out.int((this.#uint(off, size) << shift) >> shift);
        return;
      }
      case NODE_KIND_S64:
        appendInt(out, this.#word(off), false);
        return;
      case NODE_KIND_U8:
      case NODE_KIND_U16:
      case NODE_KIND_U32:
        out.int(this.#uint(off, b.size[g]!));
        return;
      case NODE_KIND_U64:
        appendInt(out, this.#word(off), true);
        return;
      case NODE_KIND_F32:
        out.ascii(floatText(this.#md.getFloat32(off, true), 32));
        return;
      case NODE_KIND_F64:
        out.ascii(floatText(this.#md.getFloat64(off, true), 64));
        return;
      case NODE_KIND_CHAR:
        this.#string(this.#rune, 0, encodeRune(this.#rune, 0, this.#u32(off)));
        return;
      case NODE_KIND_STRING: {
        const p = this.#u32(off);
        const end = p + this.#u32(off + 4);
        // An unvalidated value may point past its arena. A typed array would read it as nothing.
        if (end > this.#mem.length) throw new RangeError("laze: a string past the end of its arena");
        this.#string(this.#mem, p, end);
        return;
      }
    }
    // An enum is written as its case's name.
    this.#name(g, this.#disc(g, off));
  }

  /** The 64-bit integer at off. */
  #word(off: number): w.Words {
    this.#wd.lo = this.#u32(off);
    this.#wd.hi = this.#u32(off + 4);
    return this.#wd;
  }

  /** Writes s[start:end], UTF-8, quoted as spec/json.md says. */
  #string(s: Uint8Array, start: number, end: number): void {
    const out = this.#out;
    if (this.#count) {
      this.#counted += jsonStringLength(s, start, end) - 2;
      out.ascii('""');
      return;
    }
    if (this.#sink === undefined || end - start <= CHUNK) {
      appendJSONString(out, s, start, end, this.#script);
      return;
    }
    out.byte(34);
    for (; start < end; start += CHUNK) {
      appendJSONText(out, s, start, Math.min(start + CHUNK, end), false);
      if (out.len >= PIECE) this.#drop();
    }
    out.byte(34);
  }

  /** Writes name i of data node g, a field's JSON name, a case's or a flag's, as a string. */
  #name(g: number, i: number): void {
    const j = this.#json(g);
    const d = jsonFile.data;
    const at = d.getUint32(j + NODE_JSON_NAMES, true) + 8 * i;
    const p = d.getUint32(at, true);
    this.#string(jsonFile.file, p, p + d.getUint32(at + 4, true));
  }

  #value(g: number, off: number): string {
    const b = this.#b;
    const k = b.kind[g]!;
    if (k <= NODE_KIND_STRING || k === NODE_KIND_ENUM) {
      this.#leaf(g, off);
      return "";
    }
    const j = this.#json(g);
    const f = jsonFile.file;
    switch (k) {
      case NODE_KIND_FLAGS:
        this.#flags(g, off);
        return "";
      case NODE_KIND_LIST:
      case NODE_KIND_MAP: {
        if (k === NODE_KIND_MAP || (j !== 0 && f[j + NODE_JSON_ENTRIES] !== 0)) return this.#openMap(g, off);
        let ptr = off;
        let n = b.length[g]!;
        if (n === 0) {
          ptr = this.#u32(off);
          n = this.#u32(off + 4);
        }
        if (j !== 0 && f[j + NODE_JSON_BASE64] !== 0) {
          this.#base64(f[j + NODE_JSON_BASE64 + 1]!, ptr, n);
          return "";
        }
        const el = b.elem(g);
        this.#open(91, F_LIST, g, ptr, n, el, b.size[el]!, NONE);
        return "";
      }
      case NODE_KIND_RECORD:
        this.#open(123, F_RECORD, g, off, b.fieldCount[g]!, NONE, NONE, this.#restOf(g));
        return "";
      case NODE_KIND_TUPLE:
        this.#open(91, F_TUPLE, g, off, b.fieldCount[g]!, 0, 0, NONE);
        return "";
      case NODE_KIND_VARIANT:
      case NODE_KIND_RESULT: {
        if (j !== 0 && f[j + NODE_JSON_UNTAGGED] !== 0) return this.#untagged(g, off);
        if (j !== 0 && f[j + NODE_JSON_TAG] !== 0) return this.#tagged(g, off);
        this.#open(123, F_CASED, g, off, 0, 0, 0, NONE);
        this.#comma();
        this.#name(g, this.#disc(g, off));
        this.#out.byte(58);
        return "";
      }
      case NODE_KIND_TRUSTED:
        return UNREPRESENTABLE;
    }
    throw new Error("laze: an option or box not followed");
  }

  /** The rest field of record g, or NONE. */
  #restOf(g: number): number {
    const j = this.#json(g);
    if (j === 0 || jsonFile.file[j + NODE_JSON_REST] === 0) return NONE;
    return jsonFile.data.getUint32(j + NODE_JSON_REST + 4, true);
  }

  /** Opens a frame. Each is a level of the value, so a valid value takes at most MAX_DEPTH. */
  #open(c: number, op: number, ty: number, off: number, n: number, aux: number, skip: number, rest: number): void {
    const d = this.#depth;
    // An unvalidated value may nest deeper. A typed array would drop the frame.
    if (d === MAX_DEPTH) throw new RangeError("laze: a value nested more than 64 levels deep");
    this.#out.byte(c);
    this.#op[d] = op;
    this.#ty[d] = ty;
    this.#off[d] = off;
    this.#i[d] = 0;
    this.#n[d] = n;
    this.#j[d] = 0;
    this.#aux[d] = aux;
    this.#skip[d] = skip;
    this.#rest[d] = rest;
    this.#depth = d + 1;
  }

  #close(c: number): string {
    this.#out.byte(c);
    this.#depth--;
    return "";
  }

  /** Writes a comma unless this is the container's first item. A finished value never ends in `[` or `{`. */
  #comma(): void {
    const last = this.#out.buf[this.#out.len - 1];
    if (last !== 91 && last !== 123) this.#out.byte(44);
  }

  /** Writes the next element, or every element when they are leaves, which need no frame. */
  #listStep(f: number): string {
    const b = this.#b;
    const i = this.#i[f]!;
    const n = this.#n[f]!;
    if (i === n) return this.#close(93);
    const el = this.#aux[f]!;
    const size = this.#skip[f]!;
    const off = this.#off[f]!;
    const k = b.kind[el]!;
    if (k <= NODE_KIND_STRING || k === NODE_KIND_ENUM) {
      for (let x = i; x < n; x++) {
        if (x > 0) this.#out.byte(44);
        this.#leaf(el, off + x * size);
        if (this.#out.len >= this.#hold) this.#drop();
      }
      this.#i[f] = n;
      return this.#close(93);
    }
    this.#i[f] = i + 1;
    this.#comma();
    return this.#begin(el, off + i * size);
  }

  #tupleStep(f: number): string {
    const b = this.#b;
    const i = this.#i[f]!;
    if (i === this.#n[f]) return this.#close(93);
    this.#i[f] = i + 1;
    this.#comma();
    const g = this.#ty[f]!;
    return this.#begin(b.fieldType(g, i), this.#off[f]! + b.fieldOffset(g, i));
  }

  #casedStep(f: number): string {
    const b = this.#b;
    if (this.#i[f] === 1) return this.#close(125);
    this.#i[f] = 1;
    const g = this.#ty[f]!;
    const off = this.#off[f]!;
    const p = b.caseOf(g, this.#disc(g, off));
    if (p !== NONE) return this.#begin(p, off + b.align[g]!);
    this.#out.ascii("null");
    return "";
  }

  #openMap(g: number, off: number): string {
    const b = this.#b;
    const el = b.elem(g);
    const size = b.size[el]!;
    const ptr = this.#u32(off);
    const n = this.#u32(off + 4);
    this.#open(123, F_MAP, g, ptr, n, el, size, NONE);
    if (b.kind[g] === NODE_KIND_LIST) return this.#entriesUnique(el, ptr, n, size);
    return "";
  }

  #mapStep(f: number): string {
    const i = this.#i[f]!;
    if (i === this.#n[f]) return this.#close(125);
    this.#i[f] = i + 1;
    return this.#entry(this.#aux[f]!, this.#off[f]! + i * this.#skip[f]!, false, 0, NONE);
  }

  /** Reads the key of the entry of type el at off, which is field 0, through boxes, into keyKind, keyLo and keyHi, or keyPtr and keyLen for a string. */
  #key(el: number, off: number): void {
    const b = this.#b;
    let t = el;
    for (let k = 0; k < MAX_CHAIN; k++) {
      switch (b.kind[t]) {
        case NODE_KIND_BOX:
          off = this.#u32(off);
          t = b.elem(t);
          continue;
        case NODE_KIND_RECORD:
        case NODE_KIND_TUPLE:
          off += b.fieldOffset(t, 0);
          t = b.fieldType(t, 0);
          continue;
      }
      const kind = b.kind[t]!;
      keyKind = kind;
      if (kind === NODE_KIND_STRING) {
        keyPtr = this.#u32(off);
        keyLen = this.#u32(off + 4);
        return;
      }
      const size = b.size[t]!;
      if (size === 8) {
        keyLo = this.#u32(off);
        keyHi = this.#u32(off + 4);
      } else {
        const shift = 32 - 8 * size;
        const v = this.#uint(off, size);
        const signed = kind === NODE_KIND_S8 || kind === NODE_KIND_S16 || kind === NODE_KIND_S32;
        keyLo = signed ? ((v << shift) >> shift) >>> 0 : v;
        keyHi = signed && ((v << shift) >> shift) < 0 ? 0xffffffff : 0;
      }
      return;
    }
    throw new Error("laze: a cycle of boxes");
  }

  /** Orders the keys of the entries of type el at a and c. */
  #keyCmp(el: number, a: number, c: number): number {
    this.#key(el, a);
    const kind = keyKind;
    if (kind === NODE_KIND_STRING) {
      const p = keyPtr;
      const n = keyLen;
      this.#key(el, c);
      return compareBytes(this.#mem, p, n, this.#mem, keyPtr, keyLen);
    }
    const lo = keyLo;
    const hi = keyHi;
    this.#key(el, c);
    if (hi !== keyHi) {
      const signed = kind === NODE_KIND_S8 || kind === NODE_KIND_S16 || kind === NODE_KIND_S32 || kind === NODE_KIND_S64;
      return signed ? ((hi | 0) < (keyHi | 0) ? -1 : 1) : hi < keyHi ? -1 : 1;
    }
    return lo === keyLo ? 0 : lo < keyLo ? -1 : 1;
  }

  /** Writes the member key of the key last read by #key, then `:`. */
  #keyText(): void {
    this.#comma();
    const out = this.#out;
    switch (keyKind) {
      case NODE_KIND_STRING:
        this.#string(this.#mem, keyPtr, keyPtr + keyLen);
        break;
      case NODE_KIND_BOOL:
        out.ascii(keyLo !== 0 ? '"true"' : '"false"');
        break;
      case NODE_KIND_CHAR:
        this.#string(this.#rune, 0, encodeRune(this.#rune, 0, keyLo));
        break;
      default: {
        const x = this.#wd;
        x.lo = keyLo;
        x.hi = keyHi;
        out.byte(34);
        out.grow(21);
        out.len = w.format(out.buf, out.len, x, !(keyKind === NODE_KIND_S8 || keyKind === NODE_KIND_S16 || keyKind === NODE_KIND_S32 || keyKind === NODE_KIND_S64));
        out.byte(34);
      }
    }
    out.byte(58);
  }

  /**
   * Checks an entries list for a repeated key before any member is written. It takes one ascending
   * pass, or else sorts its entries' offsets. The repeat reported is the first entry, in list
   * order, to repeat an earlier key, written as the next member.
   */
  #entriesUnique(el: number, ptr: number, n: number, size: number): string {
    let ascending = true;
    for (let i = 1; i < n && ascending; i++) ascending = this.#keyCmp(el, ptr + (i - 1) * size, ptr + i * size) < 0;
    if (ascending) return "";
    if (4 * n > this.#free) return TOO_LARGE;
    if (this.#sort.length < n) this.#sort = new Uint32Array(n);
    const words = this.#sort.subarray(0, n);
    for (let i = 0; i < n; i++) words[i] = ptr + i * size;
    words.sort((a, c) => this.#keyCmp(el, a, c) || a - c);
    let best = 0;
    let found = false;
    for (let i = 1; i < n; i++) {
      if (this.#keyCmp(el, words[i - 1]!, words[i]!) === 0 && (!found || words[i]! < best)) {
        best = words[i]!;
        found = true;
      }
    }
    if (!found) return "";
    this.#key(el, best);
    this.#keyText();
    return DUPLICATE_KEY;
  }

  /**
   * Writes the member of the entry of type el at off. As a rest entry of record rec, its key is
   * checked first, against the record's names and the tag of variant, if it has one.
   */
  #entry(el: number, off: number, rest: boolean, rec: number, variant: number): string {
    const b = this.#b;
    this.#key(el, off);
    const at = this.#out.len;
    this.#keyText();
    if (rest) {
      // The key's text: a string's bytes, a char's UTF-8, or else as written between its quotes.
      let ks: Uint8Array = this.#out.buf;
      let kp = at + (this.#out.buf[at] === 44 ? 2 : 1);
      let kn = this.#out.len - 2 - kp;
      if (keyKind === NODE_KIND_STRING) {
        ks = this.#mem;
        kp = keyPtr;
        kn = keyLen;
      } else if (keyKind === NODE_KIND_CHAR) {
        ks = this.#rune;
        kp = 0;
        kn = encodeRune(this.#rune, 0, keyLo);
      }
      let clash = false;
      if (variant !== NONE) {
        const j = this.#json(variant);
        clash = equalAt(jsonFile.file, jsonFile.data.getUint32(j + NODE_JSON_TAG + 4, true), jsonFile.data.getUint32(j + NODE_JSON_TAG + 8, true), ks, kp, kn);
      }
      if (clash || this.#find(rec, ks, kp, kn) >= 0) return DUPLICATE_KEY;
    }
    const r = this.#deref(el, off);
    const ro = derefOff;
    return this.#begin(b.fieldType(r, 1), ro + b.fieldOffset(r, 1));
  }

  /** The index of the name s[start:start + n] of data node g (laze spec/layout.md Lookup), or -1. */
  #find(g: number, s: Uint8Array, start: number, n: number): number {
    const j = this.#json(g);
    if (j === 0) return -1;
    const f = jsonFile.file;
    const d = jsonFile.data;
    const slots = d.getUint32(j + NODE_JSON_SLOTS, true);
    const count = d.getUint32(j + NODE_JSON_SLOTS + 4, true);
    if (count === 0) return -1;
    const names = d.getUint32(j + NODE_JSON_NAMES, true);
    let x = nameHash(s, start, n, d.getUint32(j + NODE_JSON_SEED, true)) >>> f[j + NODE_JSON_SHIFT]!;
    for (let p = d.getUint32(j + NODE_JSON_PROBES, true); p > 0; p--) {
      const slot = d.getUint32(slots + 4 * x, true);
      if (slot === 0) return -1;
      const at = names + 8 * (slot - 1);
      if (equalAt(f, d.getUint32(at, true), d.getUint32(at + 4, true), s, start, n)) return slot - 1;
      x = (x + 1) & (count - 1);
    }
    throw new Error("laze: a lookup probe without an empty slot");
  }

  /** Writes the next member of a record: a present field, or the next entry of a rest field. Fields that write nothing, none options and finished rest fields, are passed over. */
  #recordStep(f: number): string {
    const b = this.#b;
    let i = this.#i[f]!;
    let j = this.#j[f]!;
    const n = this.#n[f]!;
    if (i === n) return this.#close(125);
    const r = this.#ty[f]!;
    const rest = this.#rest[f]!;
    const skip = this.#skip[f]!;
    for (; i < n; i++, j = 0) {
      if (i === skip) continue;
      const t = this.#deref(b.fieldType(r, i), this.#off[f]! + b.fieldOffset(r, i));
      const at = derefOff;
      if (i !== rest) {
        const kind = b.kind[t]!;
        if (kind === NODE_KIND_OPTION && this.#disc(t, at) === 0) continue;
        this.#comma();
        const k = (this.#keys[r] ??= this.#memberKeys(r))[i]!;
        this.#out.bytes(k, 0, k.length);
        // A leaf is written here, and the fields after it go on without a return to the frame loop.
        if (kind <= NODE_KIND_STRING || kind === NODE_KIND_ENUM) {
          this.#leaf(t, at);
          continue;
        }
        this.#i[f] = i + 1;
        return this.#begin(t, at);
      }
      const el = b.elem(t);
      const ptr = this.#u32(at);
      const length = this.#u32(at + 4);
      const size = b.size[el]!;
      if (j < length) {
        if (j === 0 && b.kind[t] === NODE_KIND_LIST) {
          const c = this.#entriesUnique(el, ptr, length, size);
          if (c !== "") return c;
        }
        this.#i[f] = i;
        this.#j[f] = j + 1;
        return this.#entry(el, ptr + j * size, true, r, this.#aux[f]!);
      }
    }
    this.#i[f] = i;
    return this.#close(125);
  }

  /** The member keys of record r's fields, each `"name":` as #name and a colon write it. */
  #memberKeys(r: number): Uint8Array[] {
    const f = this.#b.linked[this.#b.owner[r]!]!;
    const names = f.data.getUint32(this.#b.json[r]! + NODE_JSON_NAMES, true);
    return Array.from({ length: this.#b.fieldCount[r]! }, (_, i) => {
      const out = new Out();
      const start = f.data.getUint32(names + 8 * i, true);
      appendJSONString(out, f.file, start, start + f.data.getUint32(names + 8 * i + 4, true), this.#script);
      out.byte(58);
      return out.buf.slice(0, out.len);
    });
  }

  /** Writes a tagged variant as a shorthand string when the payload writes no member, and otherwise as an object whose first member is the tag, then the payload record's members. */
  #tagged(g: number, off: number): string {
    const b = this.#b;
    const j = this.#json(g);
    const vf = jsonFile;
    const tagPtr = vf.data.getUint32(j + NODE_JSON_TAG + 4, true);
    const tagLen = vf.data.getUint32(j + NODE_JSON_TAG + 8, true);
    const i = this.#disc(g, off);
    const p = b.caseOf(g, i);
    // The case's name: its JSON name, or a fallback case's tag field's value, in nameFile.
    let nameFile = vf.file;
    const names = vf.data.getUint32(j + NODE_JSON_NAMES, true);
    let namePtr = vf.data.getUint32(names + 8 * i, true);
    let nameLen = vf.data.getUint32(names + 8 * i + 4, true);
    let skip = NONE;
    let r = 0;
    let roff = 0;
    if (p !== NONE) {
      r = this.#deref(p, off + b.align[g]!);
      roff = derefOff;
      if (vf.file[j + NODE_JSON_FALLBACK] !== 0 && vf.data.getUint32(j + NODE_JSON_FALLBACK + 4, true) === i) {
        const fi = this.#find(r, vf.file, tagPtr, tagLen);
        this.#deref(b.fieldType(r, fi), roff + b.fieldOffset(r, fi));
        const so = derefOff;
        nameFile = this.#mem;
        namePtr = this.#u32(so);
        nameLen = this.#u32(so + 4);
        skip = fi;
        if (this.#find(g, nameFile, namePtr, nameLen) >= 0) return UNREPRESENTABLE;
      }
    }
    if (vf.file[j + NODE_JSON_SHORTHAND] !== 0 && (p === NONE || this.#bare(r, roff, skip))) {
      this.#string(nameFile, namePtr, namePtr + nameLen);
      return "";
    }
    if (p !== NONE) this.#open(123, F_RECORD, r, roff, b.fieldCount[r]!, g, skip, this.#restOf(r));
    else this.#open(123, F_RECORD, NONE, 0, 0, g, skip, NONE);
    this.#comma();
    this.#string(vf.file, tagPtr, tagPtr + tagLen);
    this.#out.byte(58);
    this.#string(nameFile, namePtr, namePtr + nameLen);
    return "";
  }

  /** Whether the record r at off writes no member, leaving out field skip. */
  #bare(r: number, off: number, skip: number): boolean {
    const b = this.#b;
    const rest = this.#restOf(r);
    for (let i = 0; i < b.fieldCount[r]!; i++) {
      if (i === skip) continue;
      const t = this.#deref(b.fieldType(r, i), off + b.fieldOffset(r, i));
      const at = derefOff;
      if (i === rest) {
        if (this.#u32(at + 4) !== 0) return false;
        continue;
      }
      if (b.kind[t] !== NODE_KIND_OPTION || this.#disc(t, at) !== 0) return false;
    }
    return true;
  }

  /** Writes an untagged payload. It is unrepresentable where its JSON would be a string that decodes as another case, or as none. */
  #untagged(g: number, off: number): string {
    const b = this.#b;
    const i = this.#disc(g, off);
    const p = b.caseOf(g, i);
    if (p === NONE) {
      this.#out.ascii("null");
      return "";
    }
    const po = off + b.align[g]!;
    const u = this.#deref(p, po);
    const uo = derefOff;
    const j = this.#json(g);
    // The case the string class takes, class 3.
    const cl = jsonFile.data.getUint32(j + NODE_JSON_CLASSES, true) + 3 * 8;
    const c = jsonFile.file[cl] !== 0 ? jsonFile.data.getUint32(cl + 4, true) : NONE;
    const other = c !== NONE && c !== i;
    let quoted = false;
    switch (b.kind[u]) {
      case NODE_KIND_S64:
      case NODE_KIND_U64:
        quoted = other && !isSafe(this.#word(uo), b.kind[u] === NODE_KIND_U64);
        break;
      case NODE_KIND_F32:
        quoted = !Number.isFinite(this.#md.getFloat32(uo, true));
        break;
      case NODE_KIND_F64:
        quoted = !Number.isFinite(this.#md.getFloat64(uo, true));
        break;
    }
    if (quoted) return UNREPRESENTABLE;
    return this.#begin(p, po);
  }

  #flags(g: number, off: number): void {
    const b = this.#b;
    const size = b.size[g]!;
    const j = this.#json(g);
    const count = j === 0 ? 0 : jsonFile.data.getUint32(j + NODE_JSON_NAMES + 4, true);
    this.#out.byte(91);
    for (let i = 0; i < count; i++) {
      const word = i < 32 ? this.#uint(off, Math.min(size, 4)) : this.#u32(off + 4);
      if (((word >>> (i & 31)) & 1) === 1) {
        this.#comma();
        this.#name(g, i);
      }
    }
    this.#out.byte(93);
  }

  /** Writes the n bytes at ptr as a base64 string in alphabet a: std, rawStd, url or rawUrl. */
  #base64(a: number, ptr: number, n: number): void {
    const chars = ALPHABETS[a >> 1]!;
    const pad = (a & 1) === 0;
    const out = this.#out;
    const mem = this.#mem;
    out.byte(34);
    let i = 0;
    for (; i + 3 <= n; i += 3) {
      if (out.len >= this.#hold) this.#drop();
      const v = (mem[ptr + i]! << 16) | (mem[ptr + i + 1]! << 8) | mem[ptr + i + 2]!;
      out.byte(chars.charCodeAt(v >>> 18));
      out.byte(chars.charCodeAt((v >>> 12) & 63));
      out.byte(chars.charCodeAt((v >>> 6) & 63));
      out.byte(chars.charCodeAt(v & 63));
    }
    const rem = n - i;
    if (rem > 0) {
      const v = (mem[ptr + i]! << 16) | (rem === 2 ? mem[ptr + i + 1]! << 8 : 0);
      out.byte(chars.charCodeAt(v >>> 18));
      out.byte(chars.charCodeAt((v >>> 12) & 63));
      if (rem === 2) out.byte(chars.charCodeAt((v >>> 6) & 63));
      if (pad) {
        if (rem === 1) out.byte(61);
        out.byte(61);
      }
    }
    out.byte(34);
  }
}

// Results of the helpers that return two values: #deref's offset, #json's model, and #key's key.
let derefOff = 0;
let jsonFile: { file: Uint8Array; data: DataView } = { file: EMPTY, data: EMPTY_DATA };
let keyKind = 0;
let keyLo = 0;
let keyHi = 0;
let keyPtr = 0;
let keyLen = 0;

function equalAt(a: Uint8Array, ap: number, an: number, c: Uint8Array, cp: number, cn: number): boolean {
  if (an !== cn) return false;
  for (let i = 0; i < an; i++) if (a[ap + i] !== c[cp + i]) return false;
  return true;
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
