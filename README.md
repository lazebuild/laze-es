<div align="center">

<img src="https://laze.build/laze.svg" alt="Laze" width="96">

# Laze for TypeScript

**Bounded, typed values, read and written in place.**

[Website](https://laze.build) · [Get started](#get-started) · [Guide](templates/ts/README.md) · [Examples](examples) · [npm](https://www.npmjs.com/package/@lazebuild/laze)

</div>

Laze keeps the values of a request in an arena, a buffer with a byte limit. A schema gives their types
and their rules, and generated code reads and writes each field where it is. A value decoded from JSON or
CBOR is checked and rendered as HTML as the bytes that it is, without a conversion.

laze-es has no dependencies. It runs in Node 22.18 or later, in browsers and in workers.

## Get started

Install the library, and the `laze` tool, which generates code:

```sh
npm install @lazebuild/laze
curl -fsSL "https://github.com/lazebuild/laze/releases/download/v0.1.0-rc.1/laze-$(uname -s)-$(uname -m).tar.gz" | tar -xz bin/laze
```

The tool is now `bin/laze`. With Rust, `cargo install lazebuild-cli@0.1.0-rc.1` installs it too.

Describe your types in `schema.json`:

```json
{
  "$schema": "laze:schema",
  "$package": "example:hello",
  "user": {
    "$type": "record",
    "name": { "$type": "string", "$rules": ["required", "maxLength(32)"] }
  },
  "reply": {
    "$type": "record",
    "greeting": "string"
  },
  "greeter": {
    "$type": "interface",
    "greet": { "$type": "func", "params": { "who": "user" }, "result": "reply" }
  },
  "guest": { "$type": "world", "exports": ["greeter"] }
}
```

Generate their TypeScript code, `gen/hello.ts`:

```sh
bin/laze gen -t node_modules/@lazebuild/laze/templates/ts -D runtime=@lazebuild/laze -o gen schema.json
```

Then decode a user, check it, and encode a reply:

```ts
import { Arena } from "@lazebuild/laze";
import { Decoder, encode } from "@lazebuild/laze/json";
import { Rules } from "@lazebuild/laze/program";
import { Reply, User } from "./gen/hello.ts";

const decoder = await Decoder.load();
const rules = new Rules(User);

// Kept between requests, to reuse their memory.
const arena = new Arena(); // the request and its reply
const work = new Arena(); // scratch space for the check and the encoder

export function greet(request: string): string {
  arena.reset();

  // Decode the JSON into the arena.
  const user = decoder.decode(User, request, arena);

  // Check the rules of the schema.
  for (const { path, message } of rules.check(work, user)) throw new Error(`${path}: ${message}`);

  // Build the reply. Allocate what a field points to, then set the field.
  const reply = arena.new(Reply);
  reply.greeting = arena.newString(`Hello, ${user.name}`);

  return new TextDecoder().decode(encode(work, reply));
}

console.log(greet('{"name": "Ada"}')); // {"greeting":"Hello, Ada"}
```

A user without a name fails with `/name: value is required`. While you build a value, only an allocation can
fail, with a `TooLargeError`, when its arena is full. `new Arena(undefined, 2 ** 20)` holds at most 1 MiB, which
bounds what a request and its reply can take.

## Lists

A list is allocated and then set, as a string is. A builder makes one of a length that is not known yet:

```ts
const tags = arena.newList(string, 1);
tags.set(0, arena.newString("fantasy"));
book.tags = tags;

using authors = arena.buildList(Author);
for (const name of ["Pratchett", "Gaiman"]) authors.push().familyName = arena.newString(name);
book.authors = authors.finish();

for (const { familyName } of book.authors) console.log(familyName);
```

[The guide](templates/ts/README.md) has every type of a schema, and how to read and write it.

## CBOR

`@lazebuild/laze/cbor` reads and writes a value as CBOR (RFC 8949), a compact binary format with libraries in
most languages. A string comes after its length and is copied whole, and a number is binary, so no digits are
parsed. It has a `Decoder`, `encode` and `encodeTo`, as `@lazebuild/laze/json` does:

```ts
import { Decoder, encode } from "@lazebuild/laze/cbor";

const decoder = await Decoder.load();
const book = decoder.decode(Book, message, arena);
const reply = encode(work, book, { form: "array" });
```

An encode writes one of two forms, and a decode takes both:

- `"map"`, the default, names each field, for a reader that may not have the schema. Other CBOR libraries can
  read it.
- `"array"` has the fields in order without their names, for when both sides have the schema. It is the
  smallest, and the fastest to write and to read.

A decode takes no CBOR tags. Some libraries write them by default, such as for a `Uint8Array` or a `Map`, so
turn them off to encode a message for Laze. Give a large integer key as a BigInt, because some libraries write a
large number as a float, which a key can't be.

## Interfaces

A schema declares funcs too, in interfaces. For `greeter`, the generated code has the interface `Greeter`,
which your code implements, and `GreeterClient`, which calls any implementation of it:

```ts
const greeter = implementGreeter({
  greet(who, out) {
    out.greeting = out.$view.arena.newString(`Hello, ${who.name}`);
  },
});

const client = new GreeterClient(greeter);
const call = new Call(new Arena());

for (const user of users) {
  call.out.reset();
  console.log(client.greet(user, call).greeting);
}
```

Reset the result arena before each call. A call adds its result to the arena, so earlier results stay until you
reset it.

The caller does not know what runs the func. It is host code here, and it may be a template.

## Templates

A template is a func of an interface whose code is text with expressions:

```html
{% define home %}
<h1>{{ reply.greeting }}</h1>
{% end %}
```

`laze compile` checks a set of templates against the schema that declares their funcs, and writes them to one
file, which a program loads:

```sh
bin/laze compile --html -t templates -use schema.json -o pages.laze
```

```ts
const set = TemplateSet.load(readFileSync("pages.laze"), compiled);
const pages = new PagesClient(instantiate(set).export("pages")!);

// The page goes to the response, so the call needs only scratch space.
const render = new Call(work);
pages.home(reply, (bytes) => response.write(bytes), (report) => console.warn(formatReport(report)), render);
```

A set of HTML templates escapes each value for its place in the page, and reports each one that it replaced. A
render that takes too many steps or too much memory stops at a limit. [`examples/pages`](examples/pages) is the
whole program.

## Schemas at run time

Nothing needs generated code. A `Compiler` builds a schema while the program runs, and everything takes its
types as it takes generated ones:

```ts
import { Compiler } from "@lazebuild/laze/schema";

const compiler = await Compiler.load();
const shop = compiler.build(compiler.parse(schemaJson));
const value = decoder.decode(shop.type("item")!, text, arena);
```

The `uses` of a parsed document names the packages that it needs. Loading them is up to the program.

## Documentation

The library documents each of its modules in its types, so an editor shows it:

- `@lazebuild/laze`: arenas, lists, validation, copies and interfaces
- `@lazebuild/laze/json`: the JSON codec
- `@lazebuild/laze/cbor`: the CBOR codec
- `@lazebuild/laze/program`: rules, templates and their limits
- `@lazebuild/laze/html`: text that is safe in a web page
- `@lazebuild/laze/schema`: the schema and template compilers

[The guide](templates/ts/README.md) describes the generated code, and
[the specification](https://github.com/lazebuild/laze/tree/main/spec) has schemas, layouts, JSON, CBOR, rules
and templates.

## Development

The tests need Node 24. `tools/laze.sh` downloads the release of
[laze](https://github.com/lazebuild/laze) that `laze.version` names into `.laze`, with the conformance suites
that the tests read and the tool that generates code.

```sh
tools/laze.sh
npm ci
npm test         # the suites, and that generated code is current
npm run check    # types
npm run build    # dist
npm run bench
npm run gen      # the wasm modules, and generated code
```

The decoder and the compiler are Laze's own, as the modules `liblaze.wasm` and `liblazec.wasm`.
`npm run gen` takes them from `.laze`.

## License

[MIT](LICENSE). [`LICENSE-THIRD-PARTY`](LICENSE-THIRD-PARTY) has the licenses of the parts that come from
other projects.
