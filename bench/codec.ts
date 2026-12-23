// JSON to values, and back.
import { Arena } from "../src/index.ts";
import { Decoder, encode } from "../src/json.ts";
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

const decoder = await Decoder.load();
const cases: Record<string, () => () => number> = {};
for (const [size, [name, value]] of Object.entries(inputs)) {
  const type = linked.type(name)!;
  const input = new TextEncoder().encode(JSON.stringify(value));
  const work = new Arena();
  const one = new Arena();
  cases[`${size}, decode`] = () => () => decoder.decode(type, input, new Arena()).$view.arena.length;
  cases[`${size}, decode into one arena`] = () => () => {
    one.reset();
    return decoder.decode(type, input, one).$view.arena.length;
  };
  cases[`${size}, encode`] = () => {
    const v = decoder.decode(type, input, one);
    return () => encode(work, v).length;
  };
  cases[`${size}, round trip`] = () => () => encode(work, decoder.decode(type, input, new Arena())).length;
}
await bench(cases);
