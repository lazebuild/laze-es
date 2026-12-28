/**
 * Values as CBOR (laze spec/cbor.md), a binary format of RFC 8949. Its `Decoder`, `encode` and `encodeTo`
 * work as those of the JSON module do, and an encode also takes `EncodeOptions`.
 *
 * @module
 */
import type { Arena } from "./arena.ts";
import { CborEncoder } from "./cbor/encode.ts";
import { ModuleDecoder, type PlainType } from "./codec/decode.ts";
import { CborError } from "./errors.ts";
import { Guest, moduleOf } from "./guest.ts";
import type { Sink, Source } from "./link.ts";
import type { DeclaredType, LinkedType, Value } from "./linked.ts";
import type { Read } from "./types.ts";

export { CborError } from "./errors.ts";

/**
 * How a message holds a value. A decoder takes both forms.
 *
 * - `"map"` writes a record as a map from the names of its fields to their values, for a reader that may
 *   not have the schema.
 * - `"array"` writes a record as an array of its fields in order, without names, when both sides have the
 *   schema. It is smaller, and faster to write and to read.
 */
export type Form = "map" | "array";

/** How an encode writes a value. */
export interface EncodeOptions {
  /** The form of the message, `"map"` by default. */
  readonly form?: Form;
}

/**
 * Decodes CBOR as values, with laze's core as a wasm module. A decoder makes one call at a time, and
 * keeps the module's memory from one to the next, so keep one:
 *
 * ```ts
 * const decoder = await Decoder.load();
 * const book = decoder.decode(Book, data, arena);
 * ```
 *
 * An error that is not a CborError or one that a source threw is a fault of the module or of its use, and
 * says nothing about the message. After a fault of the module every call throws `the instance is broken`,
 * and only a new decoder decodes again.
 */
export class Decoder {
  readonly #module: ModuleDecoder;

  private constructor(guest: Guest) {
    this.#module = new ModuleDecoder(guest, "cbor", CborError);
  }

  /**
   * Loads a decoder. `module` is `liblaze.wasm` compiled, for a host that can't compile wasm as it runs.
   * Without it, the file beside this one is loaded.
   */
  static async load(module?: WebAssembly.Module): Promise<Decoder> {
    return new Decoder(new Guest(module ?? (await moduleOf("liblaze.wasm"))));
  }

  /**
   * Decodes the CBOR message `data` into `arena` as one of `type`, and returns it: what a field of a type
   * of generated code reads as, or a plain Value of any other type. The message may be in either form. It
   * throws a CborError, whose code is `too_large` if `arena` has no room for the value, and then leaves
   * `arena` as it was. A message of 2^28 bytes or more is `too_large` at offset 0. `decodeFrom` takes a
   * longer one.
   *
   * A short message can hold a value far larger than itself. So decode the message of an untrusted sender
   * into an arena with a max. The module makes the value before `arena` takes it, in memory that the max
   * bounds too, and the decoder keeps that memory for the next call. A max does not bound the time, because
   * a message can repeat a member. The time grows at most with the length of the message times the number of
   * fields of the widest record.
   */
  decode<T>(type: DeclaredType<T>, data: Uint8Array, arena: Arena): Read<T>;
  decode(type: PlainType, data: Uint8Array, arena: Arena): Value;
  decode(type: LinkedType, data: Uint8Array, arena: Arena): unknown {
    return this.#module.decode(type, data, arena);
  }

  /**
   * Decodes the message that `source` gives up to its end, to the same value as `decode` does, or an
   * error of the same code and offset. It throws what `source` throws.
   */
  decodeFrom<T>(type: DeclaredType<T>, source: Source, arena: Arena): Read<T>;
  decodeFrom(type: PlainType, source: Source, arena: Arena): Value;
  decodeFrom(type: LinkedType, source: Source, arena: Arena): unknown {
    return this.#module.decodeFrom(type, source, arena);
  }
}

/** The encoder of a form that `work` keeps. */
function encoderOf(work: Arena, { form }: EncodeOptions): CborEncoder {
  return form === "array" ? (work.arrayEncoder ??= new CborEncoder(false)) : (work.mapEncoder ??= new CborEncoder(true));
}

/**
 * The CBOR of `value`, which is valid. It throws a CborError if the value has none, such as a list of
 * entries that repeats a key. Such a list sorts its keys in the free space of `work`, 4 bytes for each
 * entry, and a `work` without room for them is a TooLargeError.
 *
 * ```ts
 * const message = encode(work, book, { form: "array" });
 * ```
 */
export function encode(work: Arena, value: Value, options: EncodeOptions = {}): Uint8Array {
  return encoderOf(work, options).encode(work, value);
}

/**
 * Writes what `encode` gives to `sink`, in pieces of about 4 KiB. It throws what `sink` throws. On any
 * failure, what it wrote is the start of the message, which the caller discards. `sink` can't use `work`.
 */
export function encodeTo(work: Arena, value: Value, sink: Sink, options: EncodeOptions = {}): void {
  encoderOf(work, options).encodeTo(work, value, sink);
}
