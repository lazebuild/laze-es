import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { serve } from "../examples/bookstore/bookstore.ts";
import { greet } from "../examples/hello/hello.ts";
import { render } from "../examples/pages/pages.ts";
import { release } from "../tools/gen.ts";

test("the bookstore serves the requests of laze's example", () => {
  const requests = readFileSync(join(release, "examples/bookstore/requests.jsonl"), "utf8").trim().split("\n");
  assert.deepEqual(requests.map(serve), [
    '{"ok":{"path":"publishers/lazebuild/books/good-omens","isbn":["978-0060853983"],"price":1099,"published":true,"edition":1,"author":[{"givenName":"Terry","familyName":"Pratchett"},{"givenName":"Neil","familyName":"Gaiman"}]}}',
    '{"error":{"code":"notFound","message":"publishers/lazebuild/books/missing not found"}}',
    '{"error":{"code":"permissionDenied","message":"no access to publishers/restricted/books/secret"}}',
    "path must be publishers/{publisher_id}/books/{book_id}",
  ]);
});

test("hello greets a user, and refuses one without a name", () => {
  assert.equal(greet('{"name": "Ada"}'), '{"greeting":"Hello, Ada"}');
  assert.throws(() => greet('{"name": ""}'), new Error("/name: value is required"));
});

test("pages escapes a greeting", () => {
  assert.equal(render("Hello, <Ada>"), "<h1>Hello, &lt;Ada&gt;</h1>\n");
});
