// Building, reading and copying values through generated code.
import { Arena, copy, list, string, u32, View, type List, type MapView, type Str, type U32 } from "../src/index.ts";
import { documentOf } from "../src/schema.ts";
import { compiler } from "../test/build.ts";
import { Author, Book, compiled } from "../examples/bookstore/gen/bookstore.ts";
import { bench } from "./measure.ts";

const N = 1000;

const books = Array.from({ length: N }, (_, i) => ({
  path: `publishers/lazebuild/books/book-${i}`,
  isbn: [`978-${i}`, `979-${i}`],
  price: 1000 + i,
  published: i % 2 === 0,
  edition: i % 7,
  author: [
    { givenName: i % 10 === 0 ? "Zoë" : "Terry", familyName: "Pratchett" },
    { givenName: "Neil", familyName: "Gaiman" },
  ],
}));

function allocate(a: Arena): List<Book> {
  const all = a.newList(Book, N);
  for (let i = 0; i < N; i++) {
    const o = books[i]!;
    const b = all.at(i);
    b.path = a.newString(o.path);
    const isbn = a.newList(string, o.isbn.length);
    for (let j = 0; j < o.isbn.length; j++) isbn.set(j, a.newString(o.isbn[j]!));
    b.isbn = isbn;
    b.price = o.price;
    b.published = o.published;
    b.edition = o.edition;
    const author = a.newList(Author, o.author.length);
    for (let j = 0; j < o.author.length; j++) {
      const au = author.at(j);
      au.givenName = a.newString(o.author[j]!.givenName);
      au.familyName = a.newString(o.author[j]!.familyName);
    }
    b.author = author;
  }
  return all;
}

function stage(a: Arena): List<Book> {
  const all = a.buildList(Book);
  for (const o of books) {
    const b = all.push();
    b.path = a.newString(o.path);
    const isbn = a.buildList(string);
    for (const s of o.isbn) isbn.push(a.newString(s));
    b.isbn = isbn.finish();
    b.price = o.price;
    const author = a.buildList(Author);
    for (const x of o.author) {
      const au = author.push();
      au.givenName = a.newString(x.givenName);
      au.familyName = a.newString(x.familyName);
    }
    b.author = author.finish();
  }
  return all.finish();
}

const keys = Array.from({ length: N }, (_, i) => `978-${(i * 7919) % N}`);

function stock(a: Arena): MapView<Str, U32> {
  const map = a.buildMap(string, u32);
  for (let i = 0; i < N; i++) map.set(a.newString(keys[i]!), i);
  return map.finish();
}

await bench({
  "build 1k books": () => () => allocate(new Arena()).length,
  "build 1k books in a reused arena": () => {
    const a = new Arena();
    return () => {
      a.reset();
      return allocate(a).length;
    };
  },
  "build 1k books by builder": () => () => stage(new Arena()).length,
  "build a list of 10k numbers": () => () => {
    const numbers = new Arena().buildList(u32);
    for (let i = 0; i < 10_000; i++) numbers.push(i);
    return numbers.finish().length;
  },
  "build a map of 1k strings": () => () => stock(new Arena()).length,
  "look up 1k strings in a map": () => {
    const map = stock(new Arena());
    return () => {
      let n = 0;
      for (const k of keys) n += map.get(k)!;
      return n;
    };
  },
  "read 1k books, every field": () => {
    const src = allocate(new Arena());
    return () => {
      let n = 0;
      for (let i = 0; i < src.length; i++) {
        const b = src.at(i);
        n += b.path.length + b.price + b.edition + (b.published ? 1 : 0);
        for (let j = 0; j < b.isbn.length; j++) n += b.isbn.at(j).length;
        for (let j = 0; j < b.author.length; j++) n += b.author.at(j).givenName.length + b.author.at(j).familyName.length;
      }
      return n;
    };
  },
  "read 1k books, scalars": () => {
    const src = allocate(new Arena());
    return () => {
      let n = 0;
      for (let i = 0; i < src.length; i++) {
        const b = src.at(i);
        n += b.price + b.edition + (b.published ? 1 : 0);
      }
      return n;
    };
  },
  "for..of 1k books": () => {
    const src = allocate(new Arena());
    return () => {
      let n = 0;
      for (const b of src) n += b.price;
      return n;
    };
  },
  "copy 1k books to a new arena": () => {
    const type = compiler.build(compiler.parse('{"$schema":"laze:schema","$package":"example:bench","$use":{"bookstore":"example:bookstore"},"books":{"$type":"list","of":"bookstore.book"}}'), documentOf(compiled)).type("books")!;
    const src = new Arena();
    const at = src.alloc(8, 4);
    list(Book).write(src, at, allocate(src));
    const value = { $type: type, $view: new View(src, at) };
    return () => copy(new Arena(), value).$view.arena.length;
  },
});
