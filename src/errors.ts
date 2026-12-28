/**
 * An allocation without room in its arena, or a list or string of 2^28 bytes or more. An operation
 * whose work arena would pass its max throws it too, which says nothing about the value: a larger
 * work arena handles it.
 */
export class TooLargeError extends Error {
  readonly code = "too_large";

  constructor() {
    super("laze: too large");
  }
}

/** A value whose bytes are not a value of its type: a code, such as `out_of_bounds`, and the offset at fault. */
export class ValidateError extends Error {
  readonly code: string;
  readonly offset: number;

  constructor(code: string, offset: number) {
    super(`${code} at offset ${offset}`);
    this.code = code;
    this.offset = offset;
  }
}

/** What a codec could not decode or encode. */
class CodecError extends Error {
  /** The failure, such as `wrong_type`. */
  readonly code: string;
  /** The byte offset of the value at fault, in the message decoded, or in the one that an encode wrote. */
  readonly offset: number;
  /**
   * The RFC 6901 pointer of the value at fault. `decodeFrom` keeps no message to find it in, and leaves
   * it empty.
   */
  readonly pointer: string;

  constructor(code: string, offset: number, pointer: string) {
    super(`${code} at ${JSON.stringify(pointer)} (offset ${offset})`);
    this.code = code;
    this.offset = offset;
    this.pointer = pointer;
  }
}

/** A value that JSON can't be decoded to or encoded from. Its `code` is one of laze spec/json.md. */
export class JsonError extends CodecError {}

/** A value that CBOR can't be decoded to or encoded from. Its `code` is one of laze spec/cbor.md. */
export class CborError extends CodecError {}
