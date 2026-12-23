// Checks of the workloads of laze's benches/rules.rs: that the value is valid, then its rules.
import { Arena, string, type LinkedType, type Value } from "../src/index.ts";
import { Decoder } from "../src/json.ts";
import { Rules } from "../src/program.ts";
import { Author, Book } from "../examples/bookstore/gen/bookstore.ts";
import { build } from "../test/build.ts";
import { Shelf } from "../test/gen/library.ts";
import { bench } from "./measure.ts";

const linked = build(
  JSON.stringify({
    $schema: "laze:schema",
    $package: "example:bench",
    user: {
      $type: "record",
      name: {
        $type: "string",
        $rules: [
          { id: "string.min_len", expression: "size(this) >= 1" },
          { id: "string.max_len", message: "at most 5 characters", expression: "size(this) <= 5" },
        ],
      },
      password: "string",
      confirmPassword: "string",
      $rules: [{ id: "password.confirmation", message: "password and confirmation must match", expression: "this.password == this.confirmPassword" }],
    },
    getBookRequest: {
      $type: "record",
      path: { $type: "string", $rules: [{ id: "path.pattern", expression: "this.startsWith('publishers/') && this.contains('/books/')" }] },
    },
    email: { $type: "string", $rules: [{ id: "email", expression: "this.matches('^[a-z0-9.]+@[a-z0-9-]+(\\\\.[a-z0-9-]+)+$')" }] },
    scores: { $type: "list", of: "s64", $rules: [{ id: "scores.all", expression: "this.all(x, x >= 0)" }] },
    ids: { $type: "list", of: "s64", $rules: [{ id: "ids.in", expression: "999 in this" }] },
  }),
);

const decoder = await Decoder.load();

/** `item` n times, separated by commas, with {i} replaced by the index. */
const repeat = (n: number, item: string): string => Array.from({ length: n }, (_, i) => item.replaceAll("{i}", String(i))).join(",");

function check(value: Value): () => number {
  const rules = new Rules(value.$type);
  const work = new Arena();
  return () => {
    let n = 0;
    for (const _ of rules.check(work, value)) n++;
    return n;
  };
}

const json = (type: LinkedType, text: string) => () => check(decoder.decode({ linked: type.linked, index: type.index }, text, new Arena()));

await bench({
  book: () => {
    const a = new Arena();
    const book = a.new(Book);
    book.price = -1;
    const isbn = a.newList(string, 100);
    const authors = a.newList(Author, 100);
    for (let i = 0; i < 100; i++) {
      isbn.set(i, a.newString("978"));
      authors.at(i).givenName = a.newString("Terry");
    }
    book.isbn = isbn;
    book.author = authors;
    return check(book);
  },
  user: json(linked.type("user")!, `{"name":"","password":"x","confirmPassword":""}`),
  shelf: json(
    Shelf,
    `{"name":"fiction","books":[${repeat(100, `{"title":"Dune {i}","tags":["sf","classic"],"format":"paper"}`)}],"byIsbn":{"9780441013593":{"title":"Dune","tags":[],"format":"ebook"}},"short":"sf"}`,
  ),
  startsWith: json(linked.type("getBookRequest")!, `{"path":"publishers/penguin/books/dune"}`),
  matches: json(linked.type("email")!, `"ada.lovelace@analytical-engine.example.org"`),
  all1000: json(linked.type("scores")!, `[${repeat(1000, "{i}")}]`),
  in1000: json(linked.type("ids")!, `[${repeat(1000, "{i}")}]`),
});
