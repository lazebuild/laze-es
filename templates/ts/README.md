# TypeScript code

```sh
laze gen -t node_modules/@lazebuild/laze/templates/ts -D runtime=@lazebuild/laze -o gen schema.json
```

writes `gen/NAME.ts` for the input package and for each package it uses that is not built in.
`NAME` is the package's name after its `:`, without a version. `runtime` is what the code imports
`@lazebuild/laze` as. The code imports that and the code of the packages it uses, and nothing else.

`-use file` gives the document of a package that the input uses. `-L name=module` gives the module of a
package whose code is somewhere else, which the run does not write, such as that of `laze:html`:

```sh
laze gen -t node_modules/@lazebuild/laze/templates/ts -D runtime=@lazebuild/laze \
  -use ../api/schema.json -L example:api=@example/api -L laze:html=@lazebuild/laze/html -o gen schema.json
```

`main.tmpl` holds the module, `defs.tmpl` its types, `interfaces.tmpl` the code of interfaces, and
`names.tmpl` the names.

The module holds the compiled package, its `.laze` file, in base64. It reads no file and makes no
request, so it runs the same in Node, a browser, a worker or a bundle.

## Types

| Schema | Reads as | Is set to |
| --- | --- | --- |
| `bool` | `boolean` | `boolean` |
| `s8` to `u32`, `f32`, `f64` | `number` | `number` |
| `s64`, `u64` | `bigint` | `bigint` |
| `char` | `string` | a `string` of one scalar value |
| `string` | `string` | a `Str`, from `arena.newString` |
| enum | its cases, as `"paper" \| "ebook"` | the same |
| flags | a `number`, whose bits are `Perms.bits.read` | the same |
| list | `List<T>` | a `List<T>`, from `arena.newList` or a builder |
| map | `MapView<K, V>`, sorted by key | one from `arena.buildMap` |
| box | `Box<T>`, with its `value` | one from `arena.newBox` |
| record, tuple, variant, result | a class, such as `Book` | written in place |
| option | `Option<T>` | written in place |
| list with a `len` | `FixedList<T>` | written in place |
| a trusted type, as `laze:html`'s | its class, such as `Html` | its handle, such as `HtmlRef` |
| any name for one of these | a type and a constant with the name | |

A value written in place is in the bytes of the one that holds it. Reading the field gives it, and it is
written through that:

```ts
shelf.featured.init().title = arena.newString("Dune"); // an option, which is then set
shelf.featured.value?.title; // "Dune"
shelf.featured.clear();
shelf.dims.set(0, 9);
status.$case; // "active"
status.moved = arena.newString("Paris"); // sets the case and its payload
status.$init("held").price = 4; // makes it the case `held`, with a zero payload, and gives that
status.moved; // undefined
```

A record has a property for each field, a tuple one for each index, as `pair[0]`, and a variant one for
each case with a payload, undefined for any other case. A case without a payload is set with `$init`.
A result has the cases `ok` and `error`.

`arena.new(Book)` allocates a zero value. Members of the library start with `$`, which no schema name
has: `$type` and `$view`, the type of the value and the place of its bytes, `$case` and `$init`.

Two fields set to one handle share what it points to. `validate` fails such a value with `overlap`, and
`copy(arena, book)` gives each field bytes of its own. Setting a field to a handle of another arena throws an
`Error`.

A value from anywhere else than `Decoder` or your own code is not to be read before `validate(work, book)` or
`rules.check(work, book)` has passed it. A check validates the value first.

`using` ends a builder that did not finish. It is JavaScript in Node 24, and TypeScript compiles it for older
ones.

## Names

Schema names are camelCase. A property, case and flag is the schema's name. A type is the name in
PascalCase, as `GetBookRequest`, and a type without a name has that of its path: `drawing.layers` is
`DrawingLayers`, `t1[].tab` is `T1ItemTab` and `t1.0` is `T1_0`. A `$doc` is the doc comment.

When two names of a schema make one TypeScript name, the output holds a line with both, which does not
compile:

```text
laze gen: the client of "book" and type "bookClient" make the TypeScript name BookClient
```

## Packages

`compiled` is the package as a `Linked`, whose type holds its hash. Code that imports the code of
another package names the hash it was generated with, so it does not compile with any other. Generate
it again. A type of another package is that package's class.

Each declared type is also its own `LinkedType`, so a class is what `Decoder.decode`, `new Rules` and
`arena.new` take. `documentOf(compiled)` is the package's document, for a `Compiler` that builds a schema which
uses it.

## Interfaces

For an interface `catalog`:

| TypeScript | Is |
| --- | --- |
| `Catalog` | the interface for host code, with a method for each member, and the `Interface` as a constant |
| `implementCatalog(host)` | an `Implementation` that calls `host` |
| `CatalogClient` | a client over any `Implementation` of the interface |

```ts
export interface Catalog {
  find(title: string, out: Book): void;
  count(format: Format, shelf: Shelf, inStock: boolean): number;
  title(book: Book, arena: $.Arena): $.Str;
}
```

A param is what a field of its type reads as, except that a list of `u8` is a `Uint8Array`, a sink of
`u8` a func that takes a `Uint8Array`, any other sink one that takes a value, and a source one that
gives a `Uint8Array`, or undefined at its end. A param whose name is taken gets `_` after it.

A method returns a scalar. It writes a record, variant, option or fixed list to its last param, `out`,
and allocates what that points to in `out.$view.arena`. It allocates a string, list, map or box in its
last param, `arena`, and returns it. A value member is a method without params.

`implementCatalog` checks the arguments before it calls host code, and validates those in memory. A
client method takes a `Call` last, and returns what a field of the result's type reads as:

```ts
call.out.reset();
const book = client.find("Dune", call);
```

Reset `call.out` before each call. A call adds a result in memory to `out`, so earlier results stay until you
reset it. Host code that resets `out` throws.

Calls are synchronous. What a call may spend is `call.limits`, which are `Limits.untrusted` of the size of its
arguments if undefined. Each call has all of them, and `call.spent` is what the last one spent. What host code
throws reaches the caller unchanged, and arguments that are not of their types throw a `CallError`.

## Templates

An export of a template set is an `Implementation`, so a client calls it, and so does another set.
`export.render` renders a func by its index, without generated code.

The bytes that a sink takes are valid until it returns. A failed render throws a `RenderError` with its place in
the source, and what it wrote is the start of the output. A check, render or call that takes too much work stops,
and its `CheckError`, `RenderError` or `CallError` has the `limit` it passed, `cost_limit` or `memory_limit`.
