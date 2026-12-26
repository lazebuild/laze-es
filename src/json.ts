/**
 * Values as JSON (laze spec/json.md).
 *
 * @module
 */
import { MAX_LIST_BYTES, RESERVED, View, type Arena } from "./arena.ts";
import { TooLargeError } from "./errors.ts";
import { Out } from "./escape.ts";
import { DecodeResult } from "./gen/lib.ts";
import { fd, Guest, moduleOf, type Region } from "./guest.ts";
import { Encoder, TOO_LARGE } from "./json/encode.ts";
import { pointer } from "./json/text.ts";
import type { Sink, Source } from "./link.ts";
import type { DeclaredType, LinkedType, Value } from "./linked.ts";
import { bundlesOf } from "./load.ts";
import type { Read } from "./types.ts";

/**
 * A value that JSON can't be decoded to or encoded from. `code` is the failure as laze spec/json.md
 * names it, such as `wrong_type`. `offset` and `pointer` are the byte offset and the RFC 6901 pointer of
 * the value at fault, in the text decoded, or in the text that an encode wrote. `decodeFrom` keeps no
 * text to find a pointer in, and leaves it empty.
 */
export class JsonError extends Error {
  readonly code: string;
  readonly offset: number;
  readonly pointer: string;

  constructor(code: string, offset: number, pointer: string) {
    super(`${code} at ${JSON.stringify(pointer)} (offset ${offset})`);
    this.code = code;
    this.offset = offset;
    this.pointer = pointer;
  }
}

const encoder = new TextEncoder();

/** A type that no generated code declares, such as one that `Linked.type` finds. */
type PlainType = LinkedType & { readonly read?: undefined };

/**
 * Decodes JSON as values, with laze's core as a wasm module. A decoder makes one call at a time, and
 * keeps the module's memory from one to the next, so keep one:
 *
 * ```ts
 * const decoder = await Decoder.load();
 * const book = decoder.decode(Book, text, arena);
 * ```
 *
 * An error that is not a JsonError or one that a source threw is a fault of the module or of its use, and says nothing about the text. After a fault of the module every call throws
 * `the instance is broken`, and only a new decoder decodes again.
 */
export class Decoder {
  readonly #guest: Guest;
  /** The `typeRef` of a call, which the module holds. */
  readonly #type: Region;

  /** @internal */
  constructor(guest: Guest) {
    this.#guest = guest;
    this.#type = guest.region(new Uint8Array(RESERVED + 8));
  }

  /**
   * Loads a decoder. `module` is `liblaze.wasm` compiled, for a host that can't compile wasm as it runs.
   * Without it, the file beside this one is loaded.
   */
  static async load(module?: WebAssembly.Module): Promise<Decoder> {
    return new Decoder(new Guest(module ?? (await moduleOf("liblaze.wasm"))));
  }

  /**
   * Decodes the JSON value `text` into `arena` as one of `type`, and returns it: what a
   * field of a type of generated code reads as, or a plain Value of any other type. It throws a JsonError,
   * whose code is `too_large` if `arena` has no room for the value, and then leaves `arena` as it was. A
   * text of 2^28 bytes or more is `too_large` at offset 0. `decodeFrom` takes a longer one.
   *
   * A short text can hold a value far larger than itself. So decode the text of an untrusted sender into
   * an arena with a max. The module makes the value before `arena` takes it, in memory that the max bounds
   * too, and the decoder keeps that memory for the next call.
   */
  decode<T>(type: DeclaredType<T>, text: string | Uint8Array, arena: Arena): Read<T>;
  decode(type: PlainType, text: string | Uint8Array, arena: Arena): Value;
  decode(type: LinkedType, text: string | Uint8Array, arena: Arena): unknown {
    const bytes = typeof text === "string" ? encoder.encode(text) : text;
    if (bytes.length > MAX_LIST_BYTES) throw new JsonError("too_large", 0, "");
    const region = this.#guest.region(bytes);
    try {
      return this.#decode("json#decode", type, [region, arena.length, arena.length + arena.free], [], arena);
    } finally {
      this.#guest.free(region);
    }
  }

  /**
   * Decodes the JSON value that `source` gives up to its end, to the same value as `decode` does, or an
   * error of the same code and offset. It throws what `source` throws.
   */
  decodeFrom<T>(type: DeclaredType<T>, source: Source, arena: Arena): Read<T>;
  decodeFrom(type: PlainType, source: Source, arena: Arena): Value;
  decodeFrom(type: LinkedType, source: Source, arena: Arena): unknown {
    return this.#decode("json#decode-from", type, [fd(0), arena.length, arena.length + arena.free], [source], arena);
  }

  #decode(name: string, type: LinkedType, params: readonly (number | Region)[], ports: readonly Source[], arena: Arena): unknown {
    const { region, count } = this.#guest.schemas(type.linked);
    const ref = this.#type.ptr + RESERVED;
    this.#guest.data.setUint32(ref, count - 1, true);
    this.#guest.data.setUint32(ref + 4, type.index, true);
    return this.#guest.call(name, [region, this.#type, ...params], ports, (result) => {
      const r = DecodeResult.read(result, RESERVED);
      const { ok } = r;
      if (ok === undefined) {
        const { code, offset, pointer } = r.error!;
        throw new JsonError(code, offset, pointer);
      }
      const tail = ok.tail.bytes();
      const at = arena.alloc(tail.length, 1);
      arena.buffer.set(tail, at);
      const { read } = type as Partial<DeclaredType<unknown>>;
      return read === undefined ? { $type: type, $view: new View(arena, ok.off) } : read.call(type, arena, ok.off);
    });
  }
}

export { find, lineCol } from "./json/text.ts";

/** The encoder that `work` keeps. */
function encoderOf(work: Arena): Encoder {
  return (work.encoder ??= new Encoder());
}

/**
 * The compact JSON of `value`, which is valid. It throws a JsonError if the value has none, such as a
 * list of entries that repeats a key. Such a list sorts its keys in the free space of `work`, 4 bytes for
 * each entry, and a `work` without room for them is a TooLargeError.
 */
export function encode(work: Arena, value: Value): Uint8Array {
  work.borrow();
  try {
    const out = encoderOf(work).piece;
    out.len = 0;
    const code = append(work, value, out);
    if (code !== "") throw failure(code, out);
    return out.buf.slice(0, out.len);
  } finally {
    work.giveBack();
  }
}

/**
 * Writes what `encode` gives to `sink`, in pieces of about 4 KiB. It throws what `sink` throws. On any
 * failure, what it wrote is the start of the text, which the caller discards. `sink` can't use `work`.
 */
export function encodeTo(work: Arena, value: Value, sink: Sink): void {
  const { $type: type, $view: view } = value;
  const b = bundlesOf(type.linked);
  work.borrow();
  try {
    const code = encoderOf(work).write(sink, b, b.id(type), view.arena.bytes, view.offset, work.free);
    if (code === "") return;
    // The error's pointer is found in the text, which only a failure encodes again.
    const out = new Out();
    throw failure(append(work, value, out), out);
  } finally {
    work.giveBack();
  }
}

function append(work: Arena, { $type: type, $view: view }: Value, out: Out): string {
  const b = bundlesOf(type.linked);
  return encoderOf(work).append(out, b, b.id(type), view.arena.bytes, view.offset, false, work.free);
}

/** The error of an encode that failed with `code` after it wrote `out`. */
function failure(code: string, out: Out): Error {
  return code === TOO_LARGE ? new TooLargeError() : new JsonError(code, out.len, pointer(out.buf, out.len));
}
