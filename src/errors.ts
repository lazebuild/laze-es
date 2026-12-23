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
