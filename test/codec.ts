import assert from "node:assert/strict";
import { Arena, validate, type LinkedType, type Sink, type Source, type Value } from "../src/index.ts";
import type { CborError, Decoder as CborDecoder } from "../src/cbor.ts";
import type { Decoder as JsonDecoder, JsonError } from "../src/json.ts";

export const work = new Arena();

/** Gives the bytes of `message` one at a time. */
function bytewise(message: Uint8Array): Source {
  let i = 0;
  return () => (i < message.length ? message.subarray(i, ++i) : undefined);
}

/** A codec, with what the suites of JSON and of CBOR check of every decode and encode. */
export class Codec<E extends JsonError | CborError> {
  readonly #decoder: JsonDecoder | CborDecoder;
  readonly #error: new (code: string, offset: number, pointer: string) => E;

  constructor(decoder: JsonDecoder | CborDecoder, error: new (code: string, offset: number, pointer: string) => E) {
    this.#decoder = decoder;
    this.#error = error;
  }

  /** `run`, or the error of the codec that it throws. */
  #attempt<T>(run: () => T): T | E {
    try {
      return run();
    } catch (e) {
      if (e instanceof this.#error) return e;
      throw e;
    }
  }

  /** Decodes `message` into `arena`. A value is valid, a failure leaves the arena as it was, and a source of the message gives the same. */
  decode(type: LinkedType, message: Uint8Array, arena: Arena): Value | E {
    const before = arena.bytes.slice();
    const other = new Arena(before.slice(), arena.length + arena.free);
    const got = this.#attempt(() => this.#decoder.decode(type, message, arena));
    const sourced = this.#attempt(() => this.#decoder.decodeFrom(type, bytewise(message), other));
    assert.deepEqual(other.bytes, arena.bytes, "a source gives another value");
    if (got instanceof this.#error) {
      assert.ok(sourced instanceof this.#error);
      assert.deepEqual([sourced.code, sourced.offset, sourced.pointer], [got.code, got.offset, ""]);
      assert.deepEqual(arena.bytes, before, "a failed decode changes the arena");
      return got;
    }
    const value = got as Value;
    assert.equal((sourced as Value).$view.offset, value.$view.offset);
    validate(work, value);
    return value;
  }

  /** What `encode` gives, which `encodeTo` writes to a sink too. */
  encode(encode: () => Uint8Array, encodeTo: (sink: Sink) => void): Uint8Array | E {
    const got = this.#attempt(encode);
    const pieces: Uint8Array[] = [];
    const written = this.#attempt(() => encodeTo((b) => void pieces.push(b.slice())));
    if (got instanceof this.#error) {
      assert.deepEqual(written, got);
      return got;
    }
    assert.deepEqual(new Uint8Array(Buffer.concat(pieces)), got);
    const gone = new Error("gone");
    let writes = 0;
    const refuse = (): never => {
      writes++;
      throw gone;
    };
    assert.throws(() => encodeTo(refuse), gone);
    assert.equal(writes, 1);
    return got;
  }
}
