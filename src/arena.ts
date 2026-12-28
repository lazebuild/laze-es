import { ListBuilder, MapBuilder } from "./builder.ts";
import { TooLargeError } from "./errors.ts";
import type { CborEncoder } from "./cbor/encode.ts";
import type { JsonEncoder } from "./json/encode.ts";
import { Box, List, Str, u8, type Read, type Type, type U8 } from "./types.ts";
import { utf8Length } from "./utf8.ts";
import type { Validator } from "./validate.ts";

/** The bytes at the start of every arena that never hold a value, so offset 0 can mean null. */
export const RESERVED = 8;

/** The most bytes an arena can hold. */
export const MAX_SIZE = 2 ** 32 - 1;

/** The most bytes of the elements of a list, or of a string. */
export const MAX_LIST_BYTES = 2 ** 28 - 1;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A position in an arena. It stays valid when the arena grows. */
export class View {
  readonly arena: Arena;
  readonly offset: number;

  constructor(arena: Arena, offset: number) {
    this.arena = arena;
    this.offset = offset;
  }
}

/**
 * A growable buffer of values.
 *
 * A value is written in two steps. First what a field points to is allocated: a value with `new`, a
 * string with `newString`, a list with `newList` or a builder, a map with a builder, a box with
 * `newBox`. Then the field is set to it:
 *
 * ```ts
 * const arena = new Arena();
 * const book = arena.new(Book);
 * book.title = arena.newString("Dune");
 * book.price = 9;
 * ```
 *
 * Only allocating can fail. It throws a TooLargeError when the arena has no room, and then takes no
 * bytes. Setting a field throws only for a handle of another arena, which is a mistake in the
 * program. Two fields may be set to one handle, and share what it points to. Sharing is for values in
 * memory: `validate` fails a value that shares, with `overlap`, and `copy` gives each field bytes of
 * its own.
 *
 * Reads outside the arena's buffer throw a RangeError. The buffer is zero past the values, so what
 * `truncate` or `reset` dropped reads as zeros until the arena uses its bytes again.
 */
export class Arena {
  /** The arena's buffer, for generated code. It is replaced when the arena grows. */
  data: DataView;

  /** The arena that pointers lead into: this one, or for the staged elements of a builder the arena it builds in. */
  readonly values: Arena;

  /** The builder started last of those still open, on the arena of staged elements. @internal */
  builder: ListBuilder<unknown> | undefined;

  /** What validating with this work arena keeps from one call to the next. @internal */
  validator: Validator | undefined;

  /** What encoding with this work arena keeps from one call to the next, for JSON and for each form of CBOR. @internal */
  jsonEncoder: JsonEncoder | undefined;
  /** @internal */
  mapEncoder: CborEncoder | undefined;
  /** @internal */
  arrayEncoder: CborEncoder | undefined;

  /** What running programs in this work arena keeps from one run to the next. @internal */
  program: unknown;

  #buffer: Uint8Array;
  #length: number;
  readonly #base: number;
  #max: number;
  #top: Arena | undefined;
  /** The length of the values that a call in progress protects, or 0. */
  #held = 0;
  /** Whether the arena is the work arena of an operation in progress. */
  #borrowed = false;

  /**
   * An arena that is empty, or holds the values in `bytes`, and grows to at most `max` bytes. It
   * takes `bytes` without copying them, and writes to them until it outgrows them.
   */
  constructor(bytes?: Uint8Array, max?: number);
  /** @internal */
  constructor(bytes: Uint8Array, max: number, values: Arena);
  constructor(bytes?: Uint8Array, max = MAX_SIZE, values?: Arena) {
    const length = bytes?.length ?? RESERVED;
    if (length < RESERVED && values === undefined) throw new RangeError("laze: an arena shorter than its reserved bytes");
    if (!(length <= max && max <= MAX_SIZE)) throw new RangeError("laze: an arena's max is out of range");
    this.#buffer = bytes ?? new Uint8Array(Math.min(max, 256));
    this.#length = length;
    this.#base = length;
    this.#max = max;
    this.data = new DataView(this.#buffer.buffer, this.#buffer.byteOffset, this.#buffer.length);
    this.values = values ?? this;
  }

  /** The end of the values. */
  get length(): number {
    return this.#length;
  }

  /** The arena's bytes up to `length`, without copying. They stop being the arena's when it grows. */
  get bytes(): Uint8Array {
    if (this.values !== this) throw new Error("laze: an element that a builder stages is not a value of the arena yet");
    return this.#buffer.subarray(0, this.#length);
  }

  /** The whole buffer, zero past `length`. @internal */
  get buffer(): Uint8Array {
    return this.#buffer;
  }

  /** The bytes that a run may use beside the values and what builders staged. @internal */
  get free(): number {
    return this.#max - this.#length - (this.#top === undefined ? 0 : this.#top.#length);
  }

  /** The staged elements of builders. @internal */
  get top(): Arena {
    return (this.#top ??= new Arena(new Uint8Array(0), MAX_SIZE, this));
  }

  /** Allocates a zero value of `type`, such as a generated class. */
  new<T>(type: Type<T>): Read<T> {
    return type.read(this, this.alloc(type.size, type.align));
  }

  /** Allocates a copy of `s`, with U+FFFD for each lone surrogate. */
  newString(s: string): Str {
    let n = s.length;
    if (n === 0) return new Str(this, 1, 0);
    // An ASCII string fits n bytes. Another is encoded again, into its exact length.
    const from = this.#length;
    let at = this.allocList(n, 1, 1);
    let i = 0;
    if (n <= 32) {
      const b = this.#buffer;
      for (; i < n; i++) {
        const c = s.charCodeAt(i);
        if (c > 0x7f) break;
        b[at + i] = c;
      }
    } else i = encoder.encodeInto(s, this.#buffer.subarray(at, at + n)).read;
    if (i < n) {
      this.rewind(from);
      n = utf8Length(s);
      at = this.allocList(n, 1, 1);
      encoder.encodeInto(s, this.#buffer.subarray(at, at + n));
    }
    return new Str(this, at, n);
  }

  /** Allocates a copy of `bytes`, as a list of u8. */
  newBytes(bytes: Uint8Array): List<U8> {
    const at = this.allocList(bytes.length, 1, 1);
    this.#buffer.set(bytes, at);
    return new List(u8, this, at, bytes.length);
  }

  /** Allocates a list of `n` zero elements of `type`. */
  newList<T>(type: Type<T>, n: number): List<T> {
    return new List(type, this, this.allocList(n, type.size, type.align), n);
  }

  /** Allocates a zero value of `type` for a box to hold. */
  newBox<T>(type: Type<T>): Box<T> {
    return new Box(type, this, this.alloc(type.size, type.align));
  }

  /** Starts a builder of a list whose length is not known yet. */
  buildList<T>(type: Type<T>): ListBuilder<T> {
    return new ListBuilder(this, type);
  }

  /** Starts a builder of a map. */
  buildMap<K, V>(key: Type<K>, value: Type<V>): MapBuilder<K, V> {
    return new MapBuilder(this, key, value);
  }

  /**
   * Allocates `size` zero bytes aligned to `align`, a power of two, and returns their offset. The
   * other allocations are easier to use.
   */
  alloc(size: number, align: number): number {
    const at = this.#length + (-this.#length & (align - 1));
    const end = at + size;
    const v = this.values;
    v.lendable();
    if (end + (v !== this ? v.#length : this.#top === undefined ? 0 : this.#top.#length) > v.#max) throw new TooLargeError();
    if (end > this.#buffer.length) {
      const buffer = new Uint8Array(Math.min(v.#max, Math.max(end, this.#buffer.length * 2)));
      buffer.set(this.#buffer.subarray(0, this.#length));
      this.#buffer = buffer;
      this.data = new DataView(buffer.buffer);
    }
    this.#length = end;
    return at;
  }

  /** Allocates `n` zero elements of `size` bytes, and returns their offset, which is `align` for none. @internal */
  allocList(n: number, size: number, align: number): number {
    if (n === 0) return align;
    if (n * size > MAX_LIST_BYTES) throw new TooLargeError();
    return this.alloc(n * size, align);
  }

  /**
   * Drops every value but those the arena was made with, and ends every open builder. The buffer stays.
   * It throws if the arena is the `out` of a call in progress, or the work arena of an operation in progress.
   */
  reset(): void {
    this.lendable();
    if (this.#held !== 0) throw new Error("laze: a reset of the arena that a call appends to");
    this.rewind(this.#base);
    if (this.#top !== undefined) {
      this.#top.rewind(0);
      this.#top.builder = undefined;
    }
  }

  /** Empties the arena, and makes its max `max`. A buffer larger than that goes. It throws a TooLargeError if `max` can't hold the reserved bytes. @internal */
  restart(max: number): void {
    this.reset();
    this.setMax(max);
    if (this.#buffer.length > max) {
      this.#buffer = new Uint8Array(Math.min(max, 256));
      this.data = new DataView(this.#buffer.buffer);
    }
  }

  /** Makes the arena's max `max`. It throws a TooLargeError if its values are larger. @internal */
  setMax(max: number): void {
    if (max < this.#length) throw new TooLargeError();
    this.#max = max;
  }

  /**
   * Drops the values from `length` on, an earlier length of the arena. It throws if the arena is the work
   * arena of an operation in progress, or the `out` of a call in progress and `length` is below its length
   * at the start of the call.
   */
  truncate(length: number): void {
    this.lendable();
    if (!(length >= Math.max(this.#held, this.#base) && length <= this.#length)) throw new RangeError("laze: a truncation out of range");
    this.rewind(length);
  }

  /** The builder started last of those open. @internal */
  get open(): ListBuilder<unknown> | undefined {
    return this.#top?.builder;
  }

  /**
   * Protects the arena's values from `reset` and `truncate` until `release`. It returns the length that it
   * replaces, for `release` to restore. @internal
   */
  hold(): number {
    const outer = this.#held;
    this.#held = this.#length;
    return outer;
  }

  /** Ends a hold, restores `outer`, and ends the builders that were started after `open`. @internal */
  release(outer: number, open: ListBuilder<unknown> | undefined): void {
    this.#held = outer;
    for (let b = this.open; b !== undefined && b !== open; b = this.open) b[Symbol.dispose]();
  }

  /**
   * Marks the arena as the work arena of an operation. Until `giveBack`, allocating in it, dropping its
   * values or borrowing it again throws. @internal
   */
  borrow(): void {
    this.lendable();
    this.#borrowed = true;
  }

  /** Ends what `borrow` started. @internal */
  giveBack(): void {
    this.#borrowed = false;
  }

  /** Throws if the arena is borrowed. @internal */
  lendable(): void {
    if (this.#borrowed) throw new Error("laze: a work arena used while an operation runs in it");
  }

  /** Ends the values at `length`. @internal */
  rewind(length: number): void {
    this.#buffer.fill(0, length, this.#length);
    this.#length = length;
  }

  /** Throws unless the `n` bytes at `off` are in the arena. */
  bounds(off: number, n: number): void {
    if (!(off >= 0 && off + n <= this.#length)) throw new RangeError(`laze: ${n} bytes at ${off} are not in the arena`);
  }

  /** The `n` bytes at `off`, without copying. */
  slice(off: number, n: number): Uint8Array {
    this.bounds(off, n);
    return this.#buffer.subarray(off, off + n);
  }

  /** Zeroes the `n` bytes at `off`. */
  clear(off: number, n: number): void {
    this.bounds(off, n);
    this.#buffer.fill(0, off, off + n);
  }

  /** The string of the `n` bytes at `off`. */
  text(off: number, n: number): string {
    this.bounds(off, n);
    const b = this.#buffer;
    const end = off + n;
    if (n > 16) return decoder.decode(b.subarray(off, end));
    let s = "";
    for (let i = off; i < end; i++) {
      const c = b[i]!;
      if (c > 0x7f) return decoder.decode(b.subarray(off, end));
      s += String.fromCharCode(c);
    }
    return s;
  }

  /** Points the pointer and length at `off` to `x`, a handle of this arena. */
  put(off: number, x: { readonly arena: Arena; readonly offset: number; readonly length: number }): void {
    if (x.arena !== this.values) throw new Error("laze: a handle of another arena");
    this.data.setUint32(off, x.offset, true);
    this.data.setUint32(off + 4, x.length, true);
  }

  /** Points the box at `off` to what `x`, a handle of this arena, holds. */
  putBox(off: number, x: { readonly arena: Arena; readonly offset: number }): void {
    if (x.arena !== this.values) throw new Error("laze: a handle of another arena");
    this.data.setUint32(off, x.offset, true);
  }
}
