// JSON and both forms of CBOR to values, and back.
import * as cbor from "../src/cbor.ts";
import { Arena, type Value } from "../src/index.ts";
import * as json from "../src/json.ts";
import { build } from "../test/build.ts";
import { bench } from "./measure.ts";

const linked = build(
  JSON.stringify({
    $schema: "laze:schema",
    $package: "example:bench",
    author: { $type: "record", givenName: "string", familyName: "string" },
    book: {
      $type: "record",
      path: "string",
      isbn: { $type: "list", of: "string" },
      price: "s32",
      published: "bool",
      edition: "s32",
      author: { $type: "list", of: "author" },
    },
    batchCreateBooksRequest: { $type: "record", parent: "string", books: { $type: "list", of: "book" } },
    createBookRequest: { $type: "record", parent: "string", bookId: "string", book: "book" },
    texts: { $type: "record", xs: { $type: "list", of: "string" } },
    numbers: { $type: "record", ints: { $type: "list", of: "s64" }, reals: { $type: "list", of: "f64" }, smalls: { $type: "list", of: "s32" } },
  }),
);

let seed = 1;
const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 8) % n;
const pick = <T>(xs: readonly T[]) => xs[rand(xs.length)]!;
const words = ["omens", "kafka", "colour", "light", "blindness", "magic", "night", "watch"];
const given = ["Ursula", "Terry", "Zoë", "Octavia", "Neil"];
const family = ["Le Guin", "Pratchett", "Butler", "Brontë", "Gaiman"];

const book = (i: number) => ({
  path: `${pick(words)}-${pick(words)}-${i}`,
  isbn: Array.from({ length: 1 + rand(2) }, () => `978-${1000000000 + rand(20000000)}`),
  price: rand(10000),
  published: rand(2) === 1,
  edition: 1 + rand(5),
  author: Array.from({ length: 1 + rand(2) }, () => ({ givenName: pick(given), familyName: pick(family) })),
});

const batch = (n: number) => ({ parent: "publishers/lazebuild", books: Array.from({ length: n }, (_, i) => book(i)) });

const inputs: Record<string, [string, unknown]> = {
  small: ["createBookRequest", { parent: "publishers/lazebuild", bookId: "good-omens", book: book(0) }],
  medium: ["batchCreateBooksRequest", batch(32)],
  large1k: ["batchCreateBooksRequest", batch(1000)],
  strings: ["texts", { xs: Array.from({ length: 1000 }, (_, i) => `${pick(words)} "${pick(given)}" ${pick(family)}\t<${i}> ${pick(words)}`) }],
  numbers: [
    "numbers",
    {
      ints: Array.from({ length: 1000 }, (_, i) => (i % 2 ? -1 : 1) * rand(1 << 30) * 4096),
      reals: Array.from({ length: 1000 }, () => rand(1 << 30) / 977),
      smalls: Array.from({ length: 1000 }, () => rand(100000)),
    },
  ],
};

const decoder = await json.Decoder.load();
const cborDecoder = await cbor.Decoder.load();
const codecs: Record<string, { decoder: json.Decoder | cbor.Decoder; encode: (work: Arena, value: Value) => Uint8Array }> = {
  JSON: { decoder, encode: json.encode },
  "CBOR map": { decoder: cborDecoder, encode: (work, value) => cbor.encode(work, value, "map") },
  "CBOR array": { decoder: cborDecoder, encode: (work, value) => cbor.encode(work, value, "array") },
};

const cases: Record<string, () => () => number> = {};
for (const [size, [name, value]] of Object.entries(inputs)) {
  const type = linked.type(name)!;
  const text = JSON.stringify(value);
  for (const [codec, { decoder: d, encode }] of Object.entries(codecs)) {
    const work = new Arena();
    const one = new Arena();
    const message = (): Uint8Array => encode(work, decoder.decode(type, text, new Arena()));
    cases[`${size}, ${codec}, decode`] = () => {
      const input = message();
      return () => d.decode(type, input, new Arena()).$view.arena.length;
    };
    cases[`${size}, ${codec}, decode into one arena`] = () => {
      const input = message();
      return () => {
        one.reset();
        return d.decode(type, input, one).$view.arena.length;
      };
    };
    cases[`${size}, ${codec}, encode`] = () => {
      const v = decoder.decode(type, text, one);
      return () => encode(work, v).length;
    };
    cases[`${size}, ${codec}, round trip`] = () => {
      const input = message();
      return () => encode(work, d.decode(type, input, new Arena())).length;
    };
  }
}
await bench(cases);
