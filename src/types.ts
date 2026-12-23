import { View, type Arena } from "./arena.ts";
import { compareBytes } from "./utf8.ts";

const encoder = new TextEncoder();

declare const read: unique symbol;
declare const write: unique symbol;
declare const name: unique symbol;

/** A laze type that reads as the JavaScript value `R`, and whose fields are set to a `W`. */
export interface As<R, W = R> {
  readonly [read]: R;
  readonly [write]: W;
}

/** What a field of type `T` reads as. */
export type Read<T> = T extends { readonly [read]: infer R } ? R : T;

/** What a field of type `T` is set to. It is `never` for a value stored inline, which is written through its view. */
export type Write<T> = T extends { readonly [write]: infer W } ? W : T;

/** How to read a `T`, such as a generated class, at an offset of an arena. */
export interface Type<T> {
  readonly size: number;
  readonly align: number;
  /** Only TypeScript uses this, to find `T`. A class has it, and other types leave it out. */
  readonly prototype?: T;
  /** How map keys of the type are ordered, if not by their values. @internal */
  readonly order?: "bytes" | "scalar" | undefined;
  read(a: Arena, off: number): Read<T>;
}

/** A Type whose fields and elements are set whole: a scalar's, or that of a pointer. */
export interface Field<T> extends Type<T> {
  write(a: Arena, off: number, x: Write<T>): void;
}

interface Scalar<N extends string, J> extends As<J> {
  readonly [name]: N;
}

export interface U8 extends Scalar<"u8", number> {}
export interface S8 extends Scalar<"s8", number> {}
export interface U16 extends Scalar<"u16", number> {}
export interface S16 extends Scalar<"s16", number> {}
export interface U32 extends Scalar<"u32", number> {}
export interface S32 extends Scalar<"s32", number> {}
export interface U64 extends Scalar<"u64", bigint> {}
export interface S64 extends Scalar<"s64", bigint> {}
export interface F32 extends Scalar<"f32", number> {}
export interface F64 extends Scalar<"f64", number> {}
/** A Unicode scalar value, as a string of one. */
export interface Char extends Scalar<"char", string> {}

function scalar<T extends As<unknown>>(size: number, read: (a: Arena, off: number) => Read<T>, write: (a: Arena, off: number, x: Write<T>) => void): Field<T> {
  return { size, align: size, read, write };
}

export const bool: Field<boolean> = {
  size: 1,
  align: 1,
  read: (a, off) => a.data.getUint8(off) !== 0,
  write: (a, off, x) => a.data.setUint8(off, x ? 1 : 0),
};
export const u8 = scalar<U8>(1, (a, off) => a.data.getUint8(off), (a, off, x) => a.data.setUint8(off, x));
export const s8 = scalar<S8>(1, (a, off) => a.data.getInt8(off), (a, off, x) => a.data.setInt8(off, x));
export const u16 = scalar<U16>(2, (a, off) => a.data.getUint16(off, true), (a, off, x) => a.data.setUint16(off, x, true));
export const s16 = scalar<S16>(2, (a, off) => a.data.getInt16(off, true), (a, off, x) => a.data.setInt16(off, x, true));
export const u32 = scalar<U32>(4, (a, off) => a.data.getUint32(off, true), (a, off, x) => a.data.setUint32(off, x, true));
export const s32 = scalar<S32>(4, (a, off) => a.data.getInt32(off, true), (a, off, x) => a.data.setInt32(off, x, true));
export const u64 = scalar<U64>(8, (a, off) => a.data.getBigUint64(off, true), (a, off, x) => a.data.setBigUint64(off, x, true));
export const s64 = scalar<S64>(8, (a, off) => a.data.getBigInt64(off, true), (a, off, x) => a.data.setBigInt64(off, x, true));
export const f32 = scalar<F32>(4, (a, off) => a.data.getFloat32(off, true), (a, off, x) => a.data.setFloat32(off, x, true));
export const f64 = scalar<F64>(8, (a, off) => a.data.getFloat64(off, true), (a, off, x) => a.data.setFloat64(off, x, true));
export const char: Field<Char> = {
  size: 4,
  align: 4,
  order: "scalar",
  read: (a, off) => charOf(a.data.getUint32(off, true)),
  write: (a, off, x) => a.data.setUint32(off, scalarValue(x), true),
};

/** The char of the scalar value `c`. */
export function charOf(c: number): string {
  if (c >= 0xd800 && c <= 0xdfff) throw new RangeError("laze: a surrogate is not a char");
  return String.fromCodePoint(c);
}

/** The scalar value of the char `s`. */
export function scalarValue(s: string): number {
  const c = s.codePointAt(0);
  if (c === undefined || (c >= 0xd800 && c <= 0xdfff) || s.length !== (c > 0xffff ? 2 : 1)) {
    throw new RangeError("laze: a char is one Unicode scalar value");
  }
  return c;
}

/**
 * A string in an arena: the handle that `Arena.newString` gives, which a string field is set to. A
 * string field reads as a JavaScript string.
 */
export class Str implements As<string, Str> {
  declare readonly [read]: string;
  declare readonly [write]: Str;
  readonly arena: Arena;
  readonly offset: number;
  /** The string's length in bytes. */
  readonly length: number;

  constructor(arena: Arena, offset: number, length: number) {
    this.arena = arena;
    this.offset = offset;
    this.length = length;
  }

  /** The string's UTF-8, without copying. */
  get bytes(): Uint8Array {
    return this.arena.slice(this.offset, this.length);
  }

  toString(): string {
    return this.arena.text(this.offset, this.length);
  }
}

export const string: Field<Str> = {
  size: 8,
  align: 4,
  order: "bytes",
  read: (a, off) => a.values.text(a.data.getUint32(off, true), a.data.getUint32(off + 4, true)),
  write: (a, off, x) => a.put(off, x),
};

/** The text of a trusted type, whose fields are set to a `Ref`. Each trusted type has a class of its own, so one is never taken for another. */
export abstract class Trusted<Ref extends Str> {
  declare readonly [write]: Ref;
  readonly #text: string;

  protected constructor(text: string) {
    this.#text = text;
  }

  toString(): string {
    return this.#text;
  }
}

/** The type of an enum, whose values are the names of its cases. */
export interface EnumType<C extends string> extends Field<C> {
  readonly cases: readonly C[];
  /** The case with the index `i`. */
  at(i: number): C;
  /** The index of the case `c`. */
  indexOf(c: C): number;
}

/** The case of index `i` of an enum, a variant or a result. */
export function caseOf<C extends string>(cases: readonly C[], i: number): C {
  const c = cases[i];
  if (c === undefined) throw new RangeError(`laze: no case ${i} of ${cases.join(", ")}`);
  return c;
}

/** The type of an enum with `cases`, stored in `size` bytes. */
export function enumOf<C extends string>(size: number, cases: readonly C[]): EnumType<C> {
  const index = size === 1 ? u8 : size === 2 ? u16 : u32;
  const at = (i: number): C => caseOf(cases, i);
  const indexOf = (c: C): number => {
    const i = cases.indexOf(c);
    if (i < 0) throw new RangeError(`laze: an enum has no case ${JSON.stringify(c)}`);
    return i;
  };
  return {
    size,
    align: size,
    cases,
    at,
    indexOf,
    read: (a, off) => at(index.read(a, off)) as Read<C>,
    write: (a, off, x) => index.write(a, off, indexOf(x as C)),
  };
}

/** The type of a flags type, whose values are numbers that `bits` are combined into. */
export interface FlagsType<F extends string> extends Field<number> {
  /** The bit of each flag: `Perms.bits.read | Perms.bits.write`. */
  readonly bits: Readonly<Record<F, number>>;
}

/** The type of a flags type with `flags`, stored in `size` bytes. */
export function flagsOf<F extends string>(size: number, flags: readonly F[]): FlagsType<F> {
  const { read, write } = size === 1 ? u8 : size === 2 ? u16 : u32;
  const bits = Object.fromEntries(flags.map((f, i) => [f, 2 ** i])) as Record<F, number>;
  return { size, align: size, bits, read, write };
}

/** A value stored inline in an arena, read and written in place. Each generated class is one. */
export abstract class Struct {
  declare readonly [write]: never;
  protected readonly $arena: Arena;
  protected readonly $offset: number;

  constructor(arena: Arena, offset: number) {
    this.$arena = arena;
    this.$offset = offset;
  }

  /** Where the value is. */
  get $view(): View {
    return new View(this.$arena, this.$offset);
  }
}

/** Iterates over `n` elements of `type` from `off`. */
class Elements<T> implements IterableIterator<Read<T>> {
  readonly #type: Type<T>;
  readonly #arena: Arena;
  readonly #end: number;
  #off: number;

  constructor(type: Type<T>, arena: Arena, off: number, n: number) {
    this.#type = type;
    this.#arena = arena;
    this.#off = off;
    this.#end = off + n * type.size;
  }

  next(): IteratorResult<Read<T>> {
    const off = this.#off;
    if (off >= this.#end) return { done: true, value: undefined };
    this.#off = off + this.#type.size;
    return { done: false, value: this.#type.read(this.#arena, off) };
  }

  [Symbol.iterator](): this {
    return this;
  }
}

function indexError(i: number, n: number): RangeError {
  return new RangeError(`laze: no element ${i} in a list of ${n}`);
}

/**
 * The elements of a list in an arena: the handle that `Arena.newList` and a ListBuilder give, which
 * a list field reads as and is set to.
 */
export class List<T> implements Iterable<Read<T>> {
  readonly type: Type<T>;
  readonly arena: Arena;
  readonly offset: number;
  readonly length: number;

  /** The `length` elements of `type` at `offset`, which must be in the arena. */
  constructor(type: Type<T>, arena: Arena, offset: number, length: number) {
    if (length > 0) arena.bounds(offset, length * type.size);
    this.type = type;
    this.arena = arena;
    this.offset = offset;
    this.length = length;
  }

  /** Element `i`. */
  at(i: number): Read<T> {
    if (!(i >= 0 && i < this.length)) throw indexError(i, this.length);
    return this.type.read(this.arena, this.offset + i * this.type.size);
  }

  /** Sets element `i`. An element stored inline is written through what `at` gives. */
  set(i: number, x: Write<T>): void {
    if (!(i >= 0 && i < this.length)) throw indexError(i, this.length);
    (this.type as Field<T>).write(this.arena, this.offset + i * this.type.size, x);
  }

  /** The bytes of a list of u8, without copying. */
  bytes(this: List<U8>): Uint8Array {
    return this.arena.slice(this.offset, this.length);
  }

  [Symbol.iterator](): IterableIterator<Read<T>> {
    return new Elements(this.type, this.arena, this.offset, this.length);
  }
}

/** The type of a list. */
export interface ListType<T> extends Field<List<T>> {
  /** The list that `x` is. */
  of(x: { readonly arena: Arena; readonly offset: number; readonly length: number }): List<T>;
}

/** The type of a list of `type`. */
export function list<T>(type: Type<T>): ListType<T> {
  return {
    size: 8,
    align: 4,
    of: (x) => new List(type, x.arena, x.offset, x.length),
    read: (a, off) => new List(type, a.values, a.data.getUint32(off, true), a.data.getUint32(off + 4, true)) as Read<List<T>>,
    write: (a, off, x) => a.put(off, x as List<T>),
  };
}

/** A list of a fixed length, stored inline. */
export class FixedList<T> extends Struct implements Iterable<Read<T>> {
  readonly type: Type<T>;
  readonly length: number;

  constructor(type: Type<T>, length: number, arena: Arena, offset: number) {
    super(arena, offset);
    this.type = type;
    this.length = length;
  }

  /** Element `i`. */
  at(i: number): Read<T> {
    if (!(i >= 0 && i < this.length)) throw indexError(i, this.length);
    return this.type.read(this.$arena, this.$offset + i * this.type.size);
  }

  /** Sets element `i`. An element stored inline is written through what `at` gives. */
  set(i: number, x: Write<T>): void {
    if (!(i >= 0 && i < this.length)) throw indexError(i, this.length);
    (this.type as Field<T>).write(this.$arena, this.$offset + i * this.type.size, x);
  }

  [Symbol.iterator](): IterableIterator<Read<T>> {
    return new Elements(this.type, this.$arena, this.$offset, this.length);
  }
}

/**
 * The type of a list of `length` elements of `type`. Its `write` takes no value: the list is written
 * through what it reads as. Generated code names it for a type of another package that may be any list.
 */
export function fixed<T>(type: Type<T>, length: number): Field<FixedList<T>> {
  return deferred(type, () => ({
    size: length * type.size,
    align: type.align,
    read: (a, off) => new FixedList(type, length, a, off) as Read<FixedList<T>>,
    write: (_a: Arena, _off: number, x: never) => x,
  })) as Field<FixedList<T>>;
}

/** An option, stored inline. */
export class Option<T> extends Struct {
  readonly type: Type<T>;

  constructor(type: Type<T>, arena: Arena, offset: number) {
    super(arena, offset);
    this.type = type;
  }

  /** What the option holds, or undefined for none. */
  get value(): Read<T> | undefined {
    if (this.$arena.data.getUint8(this.$offset) === 0) return undefined;
    return this.type.read(this.$arena, this.$offset + this.type.align);
  }

  /** Makes the option hold `x`. A value stored inline is made by `init`, and written through what that gives. */
  set value(x: Write<T>) {
    (this.type as Field<T>).write(this.$arena, this.$offset + this.type.align, x);
    this.$arena.data.setUint8(this.$offset, 1);
  }

  /** Makes the option hold a zero value, and returns it. */
  init(): Read<T> {
    this.clear();
    this.$arena.data.setUint8(this.$offset, 1);
    return this.type.read(this.$arena, this.$offset + this.type.align);
  }

  /** Makes the option none. */
  clear(): void {
    this.$arena.clear(this.$offset, round(this.type.align + this.type.size, this.type.align));
  }
}

/** The type of an option of `type`. */
export function option<T>(type: Type<T>): Type<Option<T>> {
  return deferred(type, () => ({
    size: round(type.align + type.size, type.align),
    align: type.align,
    read: (a, off) => new Option(type, a, off) as Read<Option<T>>,
  }));
}

/** What a box holds: the handle that `Arena.newBox` gives, which a box field reads as and is set to. */
export class Box<T> {
  readonly type: Type<T>;
  readonly arena: Arena;
  readonly offset: number;

  constructor(type: Type<T>, arena: Arena, offset: number) {
    this.type = type;
    this.arena = arena;
    this.offset = offset;
  }

  get value(): Read<T> {
    return this.type.read(this.arena, this.offset);
  }

  set value(x: Write<T>) {
    (this.type as Field<T>).write(this.arena, this.offset, x);
  }
}

/** The type of a box. */
export interface BoxType<T> extends Field<Box<T>> {
  /** The box that holds what is at `x`. */
  of(x: { readonly arena: Arena; readonly offset: number }): Box<T>;
}

/** The type of a box of `type`. */
export function box<T>(type: Type<T>): BoxType<T> {
  return {
    size: 4,
    align: 4,
    of: (x) => new Box(type, x.arena, x.offset),
    read: (a, off) => {
      const at = a.data.getUint32(off, true);
      if (at === 0) throw new RangeError("laze: a box that is not set");
      a.values.bounds(at, type.size);
      return new Box(type, a.values, at) as Read<Box<T>>;
    },
    write: (a, off, x) => a.putBox(off, x as Box<T>),
  };
}

/** An entry of a map. Its key can't be set, since a map is sorted by its keys. */
export class Entry<K, V> extends Struct {
  readonly #type: EntryType<K, V>;

  constructor(type: EntryType<K, V>, arena: Arena, offset: number) {
    super(arena, offset);
    this.#type = type;
  }

  get key(): Read<K> {
    return this.#type.key.read(this.$arena, this.$offset);
  }

  get value(): Read<V> {
    return this.#type.value.read(this.$arena, this.$offset + this.#type.at);
  }

  set value(x: Write<V>) {
    (this.#type.value as Field<V>).write(this.$arena, this.$offset + this.#type.at, x);
  }
}

/** The type of a map's entries. */
export class EntryType<K, V> implements Type<Entry<K, V>> {
  readonly key: Field<K>;
  readonly value: Type<V>;
  /** Where an entry's value starts in it. */
  readonly at: number;
  readonly align: number;
  readonly size: number;

  constructor(key: Type<K>, value: Type<V>) {
    this.key = key as Field<K>;
    this.value = value;
    this.at = round(key.size, value.align);
    this.align = Math.max(key.align, value.align);
    this.size = round(this.at + value.size, this.align);
  }

  read(a: Arena, off: number): Read<Entry<K, V>> {
    return new Entry(this, a, off) as Read<Entry<K, V>>;
  }

  /**
   * Orders the keys at `x` and `y` of `a`: strings by their bytes, chars by their scalar values, and
   * others by their values. @internal
   */
  compare(a: Arena, x: number, y: number): number {
    const key = this.key;
    if (key.order === "bytes") {
      const b = a.values.buffer;
      const d = a.data;
      return compareBytes(b, d.getUint32(x, true), d.getUint32(x + 4, true), b, d.getUint32(y, true), d.getUint32(y + 4, true));
    }
    const by = key.order === "scalar" ? u32 : key;
    const k = by.read(a, x) as number;
    const l = by.read(a, y) as number;
    return k < l ? -1 : k > l ? 1 : 0;
  }
}

/**
 * The entries of a map in an arena, in ascending order of their keys: the handle that a MapBuilder
 * gives, which a map field reads as and is set to.
 */
export class MapView<K, V> implements Iterable<Entry<K, V>> {
  readonly type: EntryType<K, V>;
  readonly arena: Arena;
  readonly offset: number;
  /** The number of entries. */
  readonly length: number;

  /** The `length` entries of `type` at `offset`, which must be in the arena. @internal */
  constructor(type: EntryType<K, V>, arena: Arena, offset: number, length: number) {
    if (length > 0) arena.bounds(offset, length * type.size);
    this.type = type;
    this.arena = arena;
    this.offset = offset;
    this.length = length;
  }

  /** Entry `i`. */
  at(i: number): Entry<K, V> {
    if (!(i >= 0 && i < this.length)) throw indexError(i, this.length);
    return new Entry(this.type, this.arena, this.offset + i * this.type.size);
  }

  /** The value of the entry with the key `k`, or undefined if there is none. */
  get(k: Read<K>): Read<V> | undefined {
    const { key, size, at, value } = this.type;
    const a = this.arena;
    const bytes = key.order === "bytes" ? encoder.encode(k as string) : undefined;
    const by = key.order === "scalar" ? u32 : key;
    const want = key.order === "scalar" ? scalarValue(k as string) : (k as number);
    let lo = 0;
    let hi = this.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const off = this.offset + mid * size;
      let c: number;
      if (bytes !== undefined) {
        const ptr = a.data.getUint32(off, true);
        const n = a.data.getUint32(off + 4, true);
        c = compareBytes(a.buffer, ptr, n, bytes, 0, bytes.length);
      } else {
        const x = by.read(a, off) as number;
        c = x < want ? -1 : x > want ? 1 : 0;
      }
      if (c === 0) return value.read(a, off + at);
      if (c < 0) lo = mid + 1;
      else hi = mid;
    }
    return undefined;
  }

  [Symbol.iterator](): IterableIterator<Entry<K, V>> {
    return new Elements(this.type, this.arena, this.offset, this.length) as IterableIterator<Entry<K, V>>;
  }
}

/** The type of a map. */
export interface MapType<K, V> extends Field<MapView<K, V>> {
  /** The map whose entries `x` is. */
  of(x: { readonly arena: Arena; readonly offset: number; readonly length: number }): MapView<K, V>;
}

/** The type of a map from `key`, a scalar or string type, to `value`. */
export function map<K, V>(key: Type<K>, value: Type<V>): MapType<K, V> {
  let type: EntryType<K, V> | undefined;
  const entries = () => (type ??= new EntryType(key, value));
  return {
    size: 8,
    align: 4,
    of: (x) => new MapView(entries(), x.arena, x.offset, x.length),
    read: (a, off) => new MapView(entries(), a.values, a.data.getUint32(off, true), a.data.getUint32(off + 4, true)) as Read<MapView<K, V>>,
    write: (a, off, x) => a.put(off, x as MapView<K, V>),
  };
}

/** A Type made on first use. */
class Lazy<T> implements Field<T> {
  private readonly make: () => Type<T>;
  private made: Type<T> | undefined;

  constructor(make: () => Type<T>) {
    this.make = make;
  }

  private get type(): Type<T> {
    return (this.made ??= this.make());
  }

  get order(): Type<T>["order"] {
    return this.type.order;
  }

  get size(): number {
    return this.type.size;
  }

  get align(): number {
    return this.type.align;
  }

  read(a: Arena, off: number): Read<T> {
    return this.type.read(a, off);
  }

  write(a: Arena, off: number, x: Write<T>): void {
    (this.type as Field<T>).write(a, off, x);
  }
}

/** The type `make` gives, made on first use. Generated code names a type that is declared later with it. */
export function lazy<T>(make: () => Type<T>): Field<T> {
  return new Lazy(make);
}

/** The type that `make` makes from `part`, on first use if `part` is lazy, as its size may not be known yet. */
function deferred<T>(part: Type<unknown>, make: () => Type<T>): Type<T> {
  return part instanceof Lazy ? new Lazy(make) : make();
}

/** `n` rounded up to a multiple of `align`, a power of two. */
function round(n: number, align: number): number {
  return n + (-n & (align - 1));
}
