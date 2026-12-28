// The JSON encoder (laze spec/json.md) writes a value as compact JSON.
import { CHUNK, CLASS_STRING, Encoder, isLeaf, UNREPRESENTABLE } from "../codec/encode.ts";
import { JsonError } from "../errors.ts";
import { appendJSONString, appendJSONText, jsonStringLength, type Out } from "../escape.ts";
import {
  NODE_JSON_BASE64,
  NODE_JSON_ENTRIES,
  NODE_JSON_SHORTHAND,
  NODE_JSON_TAG,
  NODE_KIND_BOOL,
  NODE_KIND_CHAR,
  NODE_KIND_F32,
  NODE_KIND_F64,
  NODE_KIND_FLAGS,
  NODE_KIND_LIST,
  NODE_KIND_MAP,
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
import type { Sink } from "../link.ts";
import { NONE, type Bundles } from "../load.ts";
import { appendDigits, appendInt, floatText, isSafe } from "./num.ts";
import { pointer } from "./text.ts";

const ALPHABETS = ["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"];

export class JsonEncoder extends Encoder {
  /** Whether strings go through the script escapes, as in a template's JSON hole. */
  readonly #script: boolean;
  /** Whether to count the output in #counted, with each string written as `""`. */
  #count = false;
  #counted = 0;
  readonly #tally: Sink = (bytes) => void (this.#counted += bytes.length);

  constructor(script: boolean) {
    super();
    this.#script = script;
  }

  /** The length of what `append` writes, or the code of its failure. */
  length(b: Bundles, g: number, mem: Uint8Array, off: number, free: number): number | string {
    this.#count = true;
    this.#counted = 0;
    try {
      return this.write(this.#tally, b, g, mem, off, free) || this.#counted;
    } finally {
      this.#count = false;
    }
  }

  protected error(code: string, out: Out): Error {
    return new JsonError(code, out.len, pointer(out.buf, out.len));
  }

  protected leaf(g: number, off: number): void {
    const { b, out } = this;
    switch (b.kind[g]) {
      case 0 satisfies typeof NODE_KIND_BOOL:
        out.ascii(this.data.getUint8(off) !== 0 ? "true" : "false");
        return;
      case 1 satisfies typeof NODE_KIND_S8:
      case 3 satisfies typeof NODE_KIND_S16:
      case 5 satisfies typeof NODE_KIND_S32:
        out.int(this.sint(off, b.size[g]!));
        return;
      case 7 satisfies typeof NODE_KIND_S64:
        appendInt(out, this.word(off), false);
        return;
      case 2 satisfies typeof NODE_KIND_U8:
      case 4 satisfies typeof NODE_KIND_U16:
      case 6 satisfies typeof NODE_KIND_U32:
        out.int(this.uint(off, b.size[g]!));
        return;
      case 8 satisfies typeof NODE_KIND_U64:
        appendInt(out, this.word(off), true);
        return;
      case 9 satisfies typeof NODE_KIND_F32:
        out.ascii(floatText(this.data.getFloat32(off, true), 32));
        return;
      case 10 satisfies typeof NODE_KIND_F64:
        out.ascii(floatText(this.data.getFloat64(off, true), 64));
        return;
      case 11 satisfies typeof NODE_KIND_CHAR:
        this.char(this.u32(off));
        return;
      case 12 satisfies typeof NODE_KIND_STRING:
        this.text(off);
        return;
    }
    // An enum is written as its case's name.
    this.name(g, this.disc(g, off));
  }

  protected string(s: Uint8Array, _data: DataView, start: number, end: number): void {
    const { out } = this;
    if (this.#count) {
      this.#counted += jsonStringLength(s, start, end) - 2;
      out.ascii('""');
      return;
    }
    if (this.sink === undefined || end - start <= CHUNK) {
      appendJSONString(out, s, start, end, this.#script);
      return;
    }
    out.byte(34);
    for (; start < end; start += CHUNK) {
      appendJSONText(out, s, start, Math.min(start + CHUNK, end), false);
      this.flush();
    }
    out.byte(34);
  }

  protected null(): void {
    this.out.ascii("null");
  }

  protected value(g: number, off: number): string {
    const { b, out } = this;
    const k = b.kind[g]!;
    if (isLeaf(k)) {
      if (this.untagged !== NONE && this.#isQuoted(k, off)) return UNREPRESENTABLE;
      this.leaf(g, off);
      return "";
    }
    switch (k) {
      case 21 satisfies typeof NODE_KIND_FLAGS:
        out.byte(91);
        this.flagNames(g, this.uint(off, b.size[g]!));
        out.byte(93);
        return "";
      case 13 satisfies typeof NODE_KIND_LIST:
      case 20 satisfies typeof NODE_KIND_MAP: {
        const n = this.items(g, off);
        const first = this.at;
        if (k === NODE_KIND_MAP || this.has(g, NODE_JSON_ENTRIES)) {
          out.byte(123);
          return this.openMap(g, first, n);
        }
        if (this.has(g, NODE_JSON_BASE64)) {
          this.#base64(this.linked.file[b.json[g]! + NODE_JSON_BASE64 + 1]!, first, n);
          return "";
        }
        out.byte(91);
        return this.openList(b.elem(g), first, n);
      }
      case 14 satisfies typeof NODE_KIND_RECORD:
        out.byte(123);
        return this.openRecord(g, off, NONE, NONE);
      case 15 satisfies typeof NODE_KIND_TUPLE:
        out.byte(91);
        return this.openTuple(g, off, b.fieldCount[g]!);
      case 16 satisfies typeof NODE_KIND_VARIANT:
      case 19 satisfies typeof NODE_KIND_RESULT: {
        if (this.has(g, NODE_JSON_TAG)) return this.#tagged(g, off);
        const i = this.disc(g, off);
        const p = b.caseOf(g, i);
        out.byte(123);
        this.name(g, i);
        out.byte(58);
        if (p !== NONE) return this.openPayload(p, off + b.align[g]!);
        out.ascii("null}");
        return "";
      }
      case 24 satisfies typeof NODE_KIND_TRUSTED:
        return UNREPRESENTABLE;
    }
    throw new Error("laze: an option or box not followed");
  }

  /** Whether the leaf of kind k at off, the payload of an untagged variant, is a number whose text is a string, which decodes as another case or as none. */
  #isQuoted(k: number, off: number): boolean {
    switch (k) {
      case 7 satisfies typeof NODE_KIND_S64:
      case 8 satisfies typeof NODE_KIND_U64:
        return !isSafe(this.word(off), k === NODE_KIND_U64) && this.classCase(this.untagged, CLASS_STRING) !== this.untaggedCase;
      case 9 satisfies typeof NODE_KIND_F32:
        return !Number.isFinite(this.data.getFloat32(off, true));
      case 10 satisfies typeof NODE_KIND_F64:
        return !Number.isFinite(this.data.getFloat64(off, true));
    }
    return false;
  }

  protected separate(): void {
    const { buf, len } = this.out;
    const last = buf[len - 1];
    // A finished value never ends in `[` or `{`, so only the first item or member follows one.
    if (last !== 91 && last !== 123) this.out.byte(44);
  }

  protected end(items: boolean): void {
    this.out.byte(items ? 93 : 125);
  }

  protected key(g: number, off: number): void {
    const { out } = this;
    this.separate();
    const k = this.b.kind[g]!;
    switch (k) {
      case 12 satisfies typeof NODE_KIND_STRING:
      case 11 satisfies typeof NODE_KIND_CHAR:
        this.leaf(g, off);
        break;
      case 7 satisfies typeof NODE_KIND_S64:
      case 8 satisfies typeof NODE_KIND_U64:
        out.byte(34);
        appendDigits(out, this.word(off), k === NODE_KIND_U64);
        out.byte(34);
        break;
      default:
        out.byte(34);
        this.leaf(g, off);
        out.byte(34);
    }
    out.byte(58);
  }

  protected memberKey(out: Out, s: Uint8Array, _data: DataView, start: number, end: number): void {
    appendJSONString(out, s, start, end, this.#script);
    out.byte(58);
  }

  /** Writes a tagged variant as an object whose first member is the tag, or with the shorthand as the name alone when it would have no other member. */
  #tagged(g: number, off: number): string {
    const { tag, out } = this;
    const c = this.readTag(g, off);
    if (c !== "") return c;
    const short = this.has(g, NODE_JSON_SHORTHAND) && (tag.node === NONE || this.count(tag.node, tag.off, tag.skip) === 0);
    if (!short) {
      out.byte(123);
      this.tagName(g);
      out.byte(58);
    }
    this.string(tag.file, tag.data, tag.start, tag.end);
    return short ? "" : this.openRecord(tag.node, tag.off, g, tag.skip);
  }

  /** Writes the n bytes at ptr as a base64 string in alphabet a: std, rawStd, url or rawUrl. */
  #base64(a: number, ptr: number, n: number): void {
    const { data, out } = this;
    const chars = ALPHABETS[a >> 1]!;
    const pad = (a & 1) === 0;
    out.byte(34);
    let i = 0;
    for (; i + 3 <= n; i += 3) {
      this.flush();
      const v = (data.getUint8(ptr + i) << 16) | (data.getUint8(ptr + i + 1) << 8) | data.getUint8(ptr + i + 2);
      out.byte(chars.charCodeAt(v >>> 18));
      out.byte(chars.charCodeAt((v >>> 12) & 63));
      out.byte(chars.charCodeAt((v >>> 6) & 63));
      out.byte(chars.charCodeAt(v & 63));
    }
    const rem = n - i;
    if (rem > 0) {
      const v = (data.getUint8(ptr + i) << 16) | (rem === 2 ? data.getUint8(ptr + i + 1) << 8 : 0);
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
