// Building, reading and copying values through generated code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Arena, box, Call, copy, copyAt, list, RESERVED, string, TooLargeError, u16, u32, u64, u8, validate, type Value } from "../src/index.ts";
import { Decoder } from "../src/json.ts";
import { implementPacker, Item, PackerClient, Parcel, Shelf } from "./gen/library.ts";
import { Book, Found, Keys, Pair, Perms, Rack, Status } from "./gen/shapes.ts";

const decoder = await Decoder.load();
const work = new Arena();
const foreign = { message: "laze: a handle of another arena" };

/** A rack with a value in every field. */
function rack(arena: Arena): Rack {
  const r = arena.new(Rack);
  r.label.value = arena.newString("front");
  using counts = arena.buildMap(string, u32);
  for (const [title, n] of [["Dune", 3], ["Emma", 1]] as const) counts.set(arena.newString(title), n);
  r.counts = counts.finish();
  r.dims.set(2, 40);
  const codes = arena.newList(r.codes.type, 1);
  codes.set(0, "internal");
  r.codes = codes;
  r.featured.init().title = arena.newString("Zoë 🐟");
  const books = arena.newList(Book, 2);
  books.at(1).price = 9;
  r.books = books;
  const next = arena.newBox(Rack);
  next.value.big = 1n;
  r.next.value = next;
  r.perms = Perms.bits.read | Perms.bits.write;
  r.big = 2n ** 64n - 1n;
  r.letter = "🐟";
  return r;
}

test("a value reads as it was written", () => {
  const r = rack(new Arena());
  assert.equal(r.label.value, "front");
  assert.deepEqual(Array.from(r.counts, (e) => [e.key, e.value]), [["Dune", 3], ["Emma", 1]]);
  assert.equal(r.counts.get("Emma"), 1);
  assert.equal(r.counts.get("Emm"), undefined);
  assert.deepEqual([...r.dims], [0, 0, 40]);
  assert.deepEqual([...r.codes], ["internal"]);
  assert.equal(r.featured.value!.title, "Zoë 🐟");
  assert.deepEqual(Array.from(r.books, (b) => b.price), [0, 9]);
  assert.equal(r.next.value!.value.big, 1n);
  assert.equal(r.next.value!.value.next.value, undefined);
  assert.deepEqual([r.perms, r.big, r.letter], [3, 2n ** 64n - 1n, "🐟"]);
  // The chars of the boxed rack and the first book's strings are zero.
  assert.equal(r.books.at(0).title, "");
  validate(work, r);
  r.label.clear();
  assert.equal(r.label.value, undefined);
  assert.throws(() => r.books.at(2), RangeError);
  assert.throws(() => (r.letter = "ab"), RangeError);
});

test("a variant, a result and a tuple", () => {
  const arena = new Arena();
  const s = arena.new(Status);
  assert.equal(s.$case, "active");
  s.moved = arena.newString("Paris");
  assert.deepEqual([s.$case, s.moved, s.held], ["moved", "Paris", undefined]);
  s.$init("held").price = 4;
  assert.deepEqual([s.$case, s.moved, s.held!.price], ["held", undefined, 4]);
  const f = arena.new(Found);
  f.error = "notFound";
  assert.deepEqual([f.$case, f.ok, f.error], ["error", undefined, "notFound"]);
  const p = arena.new(Pair);
  p[0] = arena.newString("x");
  p[1] = 255;
  assert.deepEqual([p[0], p[1]], ["x", 255]);
});

test("values of an imported type", () => {
  const arena = new Arena();
  const shelf = arena.new(Shelf);
  shelf.featured.init().title = arena.newString("Dune");
  assert.equal(shelf.featured.value!.title, "Dune");
  const item = arena.new(Item);
  item.$init("book").format = "ebook";
  assert.equal(item.book!.format, "ebook");
  validate(work, shelf);
  validate(work, item);
});

test("a string without its surrogate has U+FFFD in its place", () => {
  assert.equal(new Arena().newString("a\ud800b").toString(), "a\ufffdb");
});

test("setting a field to a handle of another arena throws, and leaves the value", () => {
  const arena = new Arena();
  const r = rack(arena);
  const bytes = arena.bytes.slice();
  const o = rack(new Arena());
  const other = o.$view.arena;
  assert.throws(() => (r.books.at(0).title = other.newString("x")), foreign);
  assert.throws(() => (r.books = o.books), foreign);
  assert.throws(() => (r.counts = o.counts), foreign);
  assert.throws(() => (r.label.value = other.newString("x")), foreign);
  assert.throws(() => (r.next.value = o.next.value!), foreign);
  using strings = arena.buildList(string);
  assert.throws(() => strings.push(other.newString("x")), foreign);
  assert.deepEqual(arena.bytes, bytes);
});

test("two fields share what they are set to, which validate refuses and copy parts", () => {
  const arena = new Arena();
  const r = arena.new(Rack);
  const books = arena.newList(Book, 2);
  r.books = books;
  const title = arena.newString("Dune");
  for (const b of books) b.title = title;
  assert.throws(() => validate(work, r), { code: "overlap" });
  const other = copy(new Arena(), r);
  validate(work, other);
  assert.deepEqual(Array.from(other.books, (b) => b.title), ["Dune", "Dune"]);
});

test("only allocating fails, and it takes no bytes", () => {
  const arena = new Arena(undefined, 64);
  arena.new(Book);
  const { length } = arena;
  for (const allocate of [() => arena.newString("x".repeat(40)), () => arena.newString("é".repeat(20)), () => arena.newBytes(new Uint8Array(40)), () => arena.newList(u64, 9), () => arena.newBox(Rack), () => arena.new(Rack), () => copy(arena, rack(new Arena()))]) {
    assert.throws(allocate, TooLargeError);
    assert.equal(arena.length, length);
  }
  assert.throws(() => new Arena().newList(u8, 2 ** 28), TooLargeError);
  const empty = arena.newList(u64, 0);
  assert.deepEqual([empty.length, empty.offset], [0, 8]);
});

test("what a work arena has room to validate does not depend on what it validated before", () => {
  const value = new Arena();
  const r = value.new(Rack);
  r.label.value = value.newString("x".repeat(100_000));
  const small = new Arena(undefined, 20_000);
  validate(small, r);
  small.alloc(15_000, 1);
  assert.throws(() => validate(small, r), TooLargeError);
});

test("a copy into an empty arena holds the value alone", () => {
  const from = new Arena();
  from.newString("before");
  const r = rack(from);
  const arena = new Arena();
  const moved = copy(arena, r);
  assert.equal(moved.$view.offset, RESERVED);
  assert.ok(moved instanceof Rack);
  assert.equal(validate(work, moved) + RESERVED <= arena.length, true);
  assert.equal(moved.next.value!.value.big, 1n);
  // A value of a type found at run time copies the same.
  const value: Value = { $type: Rack.linked.type("rack")!, $view: r.$view };
  const other = new Arena();
  assert.equal(copy(other, value).$view.offset, RESERVED);
  assert.deepEqual(other.bytes, arena.bytes);
  // One can fill a value that is inside another too.
  const next = arena.newBox(Rack);
  copyAt(next.value, r);
  assert.equal(next.value.label.value, "front");
  assert.equal(next.value.featured.value!.title, "Zoë 🐟");
  validate(work, next.value);
});

test("a reset arena is empty, and a truncated one keeps the values before", () => {
  const arena = new Arena();
  arena.newString("kept");
  const { length } = arena;
  arena.newString("dropped");
  arena.truncate(length);
  assert.equal(arena.length, length);
  arena.reset();
  assert.equal(arena.length, RESERVED);
  assert.equal(arena.new(Book).price, 0);
});

test("an arena that was never used truncates to its length", () => {
  const arena = new Arena();
  arena.truncate(arena.length);
  assert.throws(() => arena.truncate(RESERVED - 1), RangeError);
  assert.equal(arena.newString("first").toString(), "first");
});

test("a builder stages elements as the arena grows, and allocates them once", () => {
  const arena = new Arena();
  using b = arena.buildList(Book);
  for (let i = 0; i < 200; i++) {
    const book = b.push();
    using tags = arena.buildList(string);
    for (let j = 0; j < i % 5; j++) tags.push(arena.newString(`t${j}`));
    book.tags = tags.finish();
    book.title = arena.newString("x".repeat(i));
    book.price = i;
  }
  const end = arena.length;
  const books = b.finish();
  assert.equal(arena.length - end, 200 * Book.size + (-end & (Book.align - 1)));
  for (const [i, book] of [...books].entries()) {
    assert.deepEqual([book.title.length, [...book.tags], book.price], [i, Array.from({ length: i % 5 }, (_, j) => `t${j}`), i]);
  }
});

test("builders end last in, first out", () => {
  const arena = new Arena();
  const outer = arena.buildList(u32);
  outer.push(1);
  const inner = arena.buildList(u16);
  inner.push(2);
  assert.throws(() => outer.push(3), /a builder that has ended/);
  inner[Symbol.dispose]();
  assert.throws(() => inner.push(2), /a builder that has ended/);
  outer.push(3);
  assert.deepEqual([...outer.finish()], [1, 3]);
  // An end of the outer one ends the inner ones, and a reset ends all.
  const a = arena.buildList(u32);
  const c = arena.buildList(u32);
  a[Symbol.dispose]();
  assert.throws(() => c.push(1), /a builder that has ended/);
  const d = arena.buildList(u32);
  arena.reset();
  assert.throws(() => d.push(1), /a builder that has ended/);
});

test("a staged element is zero at first, copies as a value, and is none yet", () => {
  const arena = new Arena();
  using books = arena.buildList(Book);
  books.push().price = 7;
  const book = books.push();
  assert.deepEqual([book.title, book.price, book.tags.length], ["", 0, 0]);
  book.title = arena.newString("Dune");
  using tags = arena.buildList(string);
  tags.push(arena.newString("new"));
  book.tags = tags.finish();
  const moved = copy(new Arena(), book);
  assert.deepEqual([moved.title, ...moved.tags], ["Dune", "new"]);
  assert.throws(() => validate(work, book), /not a value of the arena yet/);
});

test("a builder without room throws, and what it had staged stays", () => {
  const arena = new Arena(undefined, 100);
  using b = arena.buildList(u64);
  for (let i = 0n; i < 5n; i++) b.push(i);
  assert.throws(() => {
    for (;;) b.push(9n);
  }, TooLargeError);
  assert.throws(() => arena.newString("x".repeat(60)), TooLargeError);
  assert.throws(() => b.finish(), TooLargeError);
  assert.equal(arena.length, RESERVED);
  assert.equal(arena.newList(u64, 11).length, 11);
});

test("a map builder sorts by key, and keeps the last of a repeated key whole", () => {
  const arena = new Arena();
  const k = arena.new(Keys);
  const u8s = <T extends { finish(): unknown }>(b: T, each: (b: T) => void): ReturnType<T["finish"]> => {
    each(b);
    return b.finish() as ReturnType<T["finish"]>;
  };
  k.b = u8s(arena.buildMap(k.b.type.key, u8), (m) => [true, false, true].forEach((x, i) => m.set(x, i)));
  k.s8 = u8s(arena.buildMap(k.s8.type.key, u8), (m) => [5, -128, 127, -1].forEach((x, i) => m.set(x, i)));
  k.s64 = u8s(arena.buildMap(k.s64.type.key, u8), (m) => [5n, -(2n ** 63n), 2n ** 53n + 1n, 2n ** 53n].forEach((x, i) => m.set(x, i)));
  k.u64 = u8s(arena.buildMap(k.u64.type.key, u8), (m) => [2n ** 63n, 1n].forEach((x, i) => m.set(x, i)));
  // Chars are in the order of their scalar values, and strings in that of their UTF-8, which UTF-16's is not.
  k.c = u8s(arena.buildMap(k.c.type.key, u8), (m) => ["🐟", "\uffff", "a"].forEach((x, i) => m.set(x, i)));
  k.s = u8s(arena.buildMap(string, u8), (m) => ["🐟", "\uffff", "a", "", "🐟"].forEach((x, i) => m.set(arena.newString(x), i)));
  const r = arena.buildMap(string, Book);
  for (const price of [1, 2]) r.insert(arena.newString("x")).price = price;
  k.r = r.finish();
  const pairs = (m: Iterable<{ key: unknown; value: unknown }>): unknown[] => Array.from(m, (e) => [e.key, e.value]);
  assert.deepEqual(pairs(k.b), [[false, 1], [true, 2]]);
  assert.deepEqual(pairs(k.s8), [[-128, 1], [-1, 3], [5, 0], [127, 2]]);
  assert.deepEqual(pairs(k.s64), [[-(2n ** 63n), 1], [5n, 0], [2n ** 53n, 3], [2n ** 53n + 1n, 2]]);
  assert.deepEqual(pairs(k.u64), [[1n, 1], [2n ** 63n, 0]]);
  assert.deepEqual(pairs(k.c), [["a", 2], ["\uffff", 1], ["🐟", 0]]);
  assert.deepEqual(pairs(k.s), [["", 3], ["a", 2], ["\uffff", 1], ["🐟", 4]]);
  assert.deepEqual([k.r.length, k.r.get("x")!.price], [1, 2]);
  assert.deepEqual([k.s8.get(-1), k.s64.get(2n ** 53n), k.c.get("\uffff"), k.s.get("🐟"), k.u64.get(2n)], [3, 3, 1, 4, undefined]);
  validate(work, k);
  // JSON gives the same value.
  k.r.get("x")!.title = arena.newString("y");
  const json = '{"b":{"false":1,"true":2},"s8":{},"u16":{},"s64":{},"u64":{},"c":{},"s":{},"r":{}}';
  assert.deepEqual(pairs(decoder.decode(Keys, json, new Arena()).b), pairs(k.b));
});

test("a box that is not set throws when it is read", () => {
  const arena = new Arena();
  const t = box(u32);
  assert.throws(() => t.read(arena, arena.alloc(4, 4)), RangeError);
  assert.equal(list(t).read(arena, arena.alloc(8, 4)).length, 0);
});

test("an imported list of fixed length lies in place, as a field, an argument and a result", () => {
  const parcel = decoder.decode(Parcel, `{"dims":[1,2,3],"labels":["box"]}`, new Arena());
  const packer = new PackerClient(
    implementPacker({
      pack: (dims, labels, out) => out.set(0, out.$view.arena.newString(`${labels.at(0)}${[...dims]}`)),
    }),
  );
  assert.deepEqual([...packer.pack(parcel.dims, parcel.labels, new Call(new Arena()))], ["box1,2,3"]);
});
