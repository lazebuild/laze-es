/**
 * Values as JSON (laze spec/json.md).
 *
 * @module
 */
import type { Arena } from "./arena.ts";
import { ModuleDecoder, type PlainType } from "./codec/decode.ts";
import { JsonError } from "./errors.ts";
import { Guest, moduleOf } from "./guest.ts";
import { JsonEncoder } from "./json/encode.ts";
import type { Sink, Source } from "./link.ts";
import type { DeclaredType, LinkedType, Value } from "./linked.ts";
import type { Read } from "./types.ts";

export { JsonError } from "./errors.ts";
export { find, lineCol } from "./json/text.ts";

const encoder = new TextEncoder();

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
  readonly #module: ModuleDecoder;

  /** @internal */
  constructor(guest: Guest) {
    this.#module = new ModuleDecoder(guest, "json", JsonError);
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
   * too, and the decoder keeps that memory for the next call. A max does not bound the time, because a text
   * can repeat a member. The time grows at most with the length of the text times the number of fields of
   * the widest record.
   */
  decode<T>(type: DeclaredType<T>, text: string | Uint8Array, arena: Arena): Read<T>;
  decode(type: PlainType, text: string | Uint8Array, arena: Arena): Value;
  decode(type: LinkedType, text: string | Uint8Array, arena: Arena): unknown {
    return this.#module.decode(type, typeof text === "string" ? encoder.encode(text) : text, arena);
  }

  /**
   * Decodes the JSON value that `source` gives up to its end, to the same value as `decode` does, or an
   * error of the same code and offset. It throws what `source` throws.
   */
  decodeFrom<T>(type: DeclaredType<T>, source: Source, arena: Arena): Read<T>;
  decodeFrom(type: PlainType, source: Source, arena: Arena): Value;
  decodeFrom(type: LinkedType, source: Source, arena: Arena): unknown {
    return this.#module.decodeFrom(type, source, arena);
  }
}

/** The encoder that `work` keeps. */
function encoderOf(work: Arena): JsonEncoder {
  return (work.jsonEncoder ??= new JsonEncoder(false));
}

/**
 * The compact JSON of `value`, which is valid. It throws a JsonError if the value has none, such as a
 * list of entries that repeats a key. Such a list sorts its keys in the free space of `work`, 4 bytes for
 * each entry, and a `work` without room for them is a TooLargeError.
 */
export function encode(work: Arena, value: Value): Uint8Array {
  return encoderOf(work).encode(work, value);
}

/**
 * Writes what `encode` gives to `sink`, in pieces of about 4 KiB. It throws what `sink` throws. On any
 * failure, what it wrote is the start of the text, which the caller discards. `sink` can't use `work`.
 */
export function encodeTo(work: Arena, value: Value, sink: Sink): void {
  encoderOf(work).encodeTo(work, value, sink);
}
