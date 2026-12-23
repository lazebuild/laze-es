/// <reference lib="esnext.disposable" preserve="true" />
import { MAX_LIST_BYTES, type Arena } from "./arena.ts";
import { TooLargeError } from "./errors.ts";
import { EntryType, List, MapView, type Entry, type Field, type Read, type Type, type Write } from "./types.ts";

let finishMap: <K, V>(b: ListBuilder<Entry<K, V>>, type: EntryType<K, V>) => MapView<K, V>;

/**
 * Builds a list whose length is not known yet. `push` stages its elements outside the arena's values,
 * and `finish` copies them into one allocation, whose handle a list field is set to:
 *
 * ```ts
 * using tags = arena.buildList(string);
 * for (const s of found) tags.push(arena.newString(s));
 * book.tags = tags.finish();
 * ```
 *
 * Builders nest last in, first out. A builder of a list in a staged element, or any other started
 * after this one, ends before this one's next call, which throws if it has not. A staged element is
 * read and written like any value until its builder ends, and is stale after.
 *
 * `using` ends a builder that did not finish, and so does `[Symbol.dispose]()`. It drops what the
 * builder staged, and what any still open builder started after it did.
 */
export class ListBuilder<T> {
  readonly #type: Type<T>;
  readonly #top: Arena;
  /** The builder that was open, and the end of what was staged, when this one started. */
  readonly #outer: ListBuilder<unknown> | undefined;
  readonly #base: number;
  #length = 0;

  /** @internal */
  constructor(arena: Arena, type: Type<T>) {
    this.#type = type;
    this.#top = arena.top;
    this.#outer = this.#top.builder;
    this.#base = this.#top.length;
    this.#top.builder = this;
  }

  /** Stages a zero element after the others, and returns it. */
  push(): Read<T>;
  /** Stages `x` after the others. */
  push(x: Write<T>): void;
  push(...x: [Write<T>?]): Read<T> | void {
    this.#check();
    const type = this.#type;
    const top = this.#top;
    if ((this.#length + 1) * type.size > MAX_LIST_BYTES) throw new TooLargeError();
    const off = top.alloc(type.size, 1);
    this.#length++;
    if (x.length === 0) return type.read(top, off);
    (type as Field<T>).write(top, off, x[0]!);
  }

  /** Allocates the list of the staged elements, and ends the builder, also if the arena has no room for it. */
  finish(): List<T> {
    this.#check();
    const { size, align } = this.#type;
    const arena = this.#top.values;
    const n = this.#length;
    try {
      const at = arena.allocList(n, size, align);
      if (n > 0) arena.buffer.set(this.#top.buffer.subarray(this.#base, this.#base + n * size), at);
      return new List(this.#type, arena, at, n);
    } finally {
      this[Symbol.dispose]();
    }
  }

  static {
    finishMap = (b, type) => b.#finishMap(type);
  }

  #finishMap<K, V>(type: EntryType<K, V>): MapView<K, V> {
    this.#check();
    const top = this.#top;
    const arena = top.values;
    const base = this.#base;
    const { size, align } = type;
    let n = this.#length;
    try {
      // The offsets of the entries in order of their keys, and of those with equal keys the last.
      let order: Uint32Array | undefined;
      let sorted = 1;
      while (sorted < n && type.compare(top, base + (sorted - 1) * size, base + sorted * size) < 0) sorted++;
      if (sorted < n) {
        if (4 * n > arena.free) throw new TooLargeError();
        order = new Uint32Array(n);
        for (let i = 0; i < n; i++) order[i] = base + i * size;
        order.sort((x, y) => type.compare(top, x, y) || x - y);
        let kept = 0;
        for (let i = 0; i < n; i++) if (i + 1 === n || type.compare(top, order[i]!, order[i + 1]!) !== 0) order[kept++] = order[i]!;
        n = kept;
      }
      const at = arena.allocList(n, size, align);
      const from = top.buffer;
      const to = arena.buffer;
      if (order === undefined) to.set(from.subarray(base, base + n * size), at);
      else for (let i = 0; i < n; i++) to.set(from.subarray(order[i]!, order[i]! + size), at + i * size);
      return new MapView(type, arena, at, n);
    } finally {
      this[Symbol.dispose]();
    }
  }

  /** Ends the builder without a list. After `finish` it does nothing. */
  [Symbol.dispose](): void {
    let b = this.#top.builder;
    while (b !== undefined && b !== this) b = b.#outer;
    if (b === undefined) return;
    this.#top.builder = this.#outer;
    this.#top.rewind(this.#base);
  }

  #check(): void {
    if (this.#top.builder !== this) throw new Error("laze: a builder that has ended, or has one open that started after it");
  }
}

/**
 * Builds a map, as a ListBuilder builds a list. Its entries are staged in any order, and `finish`
 * sorts them by key. Of entries with equal keys it keeps the last, whole.
 *
 * ```ts
 * using stock = arena.buildMap(string, u32);
 * for (const [name, n] of counts) stock.set(arena.newString(name), n);
 * shop.stock = stock.finish();
 * ```
 */
export class MapBuilder<K, V> {
  readonly #type: EntryType<K, V>;
  readonly #entries: ListBuilder<Entry<K, V>>;
  readonly #top: Arena;

  /** @internal */
  constructor(arena: Arena, key: Type<K>, value: Type<V>) {
    this.#type = new EntryType(key, value);
    this.#entries = new ListBuilder(arena, this.#type);
    this.#top = arena.top;
  }

  /** Stages an entry of `key` and a zero value, and returns the value. */
  insert(key: Write<K>): Read<V> {
    const { $view } = this.#entries.push() as Entry<K, V>;
    this.#type.key.write(this.#top, $view.offset, key);
    return this.#type.value.read(this.#top, $view.offset + this.#type.at);
  }

  /** Stages an entry of `key` and `value`. */
  set(key: Write<K>, value: Write<V>): void {
    const { $view } = this.#entries.push() as Entry<K, V>;
    this.#type.key.write(this.#top, $view.offset, key);
    (this.#type.value as Field<V>).write(this.#top, $view.offset + this.#type.at, value);
  }

  /** Allocates the map of the staged entries, and ends the builder, also if the arena has no room for it. */
  finish(): MapView<K, V> {
    return finishMap(this.#entries, this.#type);
  }

  /** Ends the builder without a map. After `finish` it does nothing. */
  [Symbol.dispose](): void {
    this.#entries[Symbol.dispose]();
  }
}
