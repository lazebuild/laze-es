// Serves the requests of laze's bookstore example, JSON lines on stdin, from an implementation of the
// interface `bookstore` in TypeScript, and writes each result as JSON.
import { createInterface } from "node:readline/promises";
import { Arena, Call, copyAt, string } from "../../src/index.ts";
import { Decoder, encode } from "../../src/json.ts";
import { Rules } from "../../src/program.ts";
import { Author, Book, BookstoreClient, GetBookRequest, implementBookstore } from "./gen/bookstore.ts";

/** Makes the store's one book. Each string and list is allocated in the book's arena, then set. */
function goodOmens(arena: Arena): Book {
  const book = arena.new(Book);
  book.path = arena.newString("publishers/lazebuild/books/good-omens");
  book.price = 1099;
  book.published = true;
  book.edition = 1;
  const isbn = arena.newList(string, 1);
  isbn.set(0, arena.newString("978-0060853983"));
  book.isbn = isbn;
  using authors = arena.buildList(Author);
  for (const [given, family] of [["Terry", "Pratchett"], ["Neil", "Gaiman"]] as const) {
    const author = authors.push();
    author.givenName = arena.newString(given);
    author.familyName = arena.newString(family);
  }
  book.author = authors.finish();
  return book;
}

const book = goodOmens(new Arena());

const bookstore = implementBookstore({
  getBook({ path }, out) {
    const { arena } = out.$view;
    if (path === book.path) {
      copyAt(out.$init("ok"), book);
      return;
    }
    const error = out.$init("error");
    const restricted = path.startsWith("publishers/restricted/");
    error.code = restricted ? "permissionDenied" : "notFound";
    error.message = arena.newString(restricted ? `no access to ${path}` : `${path} not found`);
  },
});

const client = new BookstoreClient(bookstore);
const decoder = await Decoder.load();
const rules = new Rules(GetBookRequest);

// The arenas are reused for each request, and their limits bound what a hostile one can take.
const input = new Arena(undefined, 2 ** 20);
const work = new Arena(undefined, 2 ** 20);
const call = new Call(new Arena(undefined, 2 ** 20));

/** Answers a request with the result as JSON, or with the message of the first rule that it breaks. */
export function serve(json: string): string {
  input.reset();
  call.out.reset();
  const request = decoder.decode(GetBookRequest, json, input);
  for (const { message } of rules.check(work, request)) return message;
  return new TextDecoder().decode(encode(work, client.getBook(request, call)));
}

if (import.meta.main) {
  for await (const line of createInterface({ input: process.stdin })) console.log(`${line} -> ${serve(line)}`);
}
