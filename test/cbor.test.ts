// laze/conformance/cbor, and the CBOR module beside it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CborError, Decoder, encode, encodeTo, type Form } from "../src/cbor.ts";
import { Arena, View, type LinkedType, type Value } from "../src/index.ts";
import * as json from "../src/json.ts";
import { build, buildFile } from "./build.ts";
import { Codec, work } from "./codec.ts";
import { files, hex, read, unhex } from "./suite.ts";

interface Failure {
  code: string;
  pointer: string;
}

interface Case {
  type: string;
  json?: string | Failure;
  map?: string | Failure;
  array?: string | Failure;
  arena?: string;
  root?: number;
  cbor?: string;
  error?: Failure & { offset: number };
}

const jsonDecoder = await json.Decoder.load();
const decoder = await Decoder.load();
const codec = new Codec(decoder, CborError);
const text = new TextDecoder();

function encoded(value: Value, form: Form): string | Failure {
  const got = codec.encode(
    () => encode(work, value, { form }),
    (sink) => encodeTo(work, value, sink, { form }),
  );
  return got instanceof CborError ? { code: got.code, pointer: got.pointer } : hex(got);
}

function encodedJson(value: Value): string | Failure {
  try {
    return text.decode(json.encode(work, value));
  } catch (e) {
    if (!(e instanceof json.JsonError)) throw e;
    return { code: e.code, pointer: e.pointer };
  }
}

/** The value of `message`, which decodes. */
function decoded(type: LinkedType, message: Uint8Array): Value {
  const got = codec.decode(type, message, new Arena());
  if (got instanceof CborError) throw got;
  return got;
}

/** Every proper prefix of `message` is cut short, and no byte may be after it. */
function checkEnds(type: LinkedType, message: Uint8Array): void {
  for (let i = 0; i < message.length; i++) {
    const got = codec.decode(type, message.subarray(0, i), new Arena());
    assert.ok(got instanceof CborError && got.code === "syntax", `the prefix of ${i} bytes: ${got}`);
  }
  const more = codec.decode(type, Uint8Array.of(...message, 0), new Arena());
  assert.ok(more instanceof CborError);
  assert.deepEqual([more.code, more.offset], ["syntax", message.length]);
}

function run(c: Case, type: LinkedType): void {
  if (c.cbor !== undefined) {
    const got = codec.decode(type, unhex(c.cbor), new Arena());
    if (got instanceof CborError) assert.deepEqual({ code: got.code, offset: got.offset, pointer: got.pointer }, c.error);
    else assert.equal(encoded(got, "array"), c.array);
    return;
  }
  const values: Value[] = [];
  if (c.arena !== undefined) values.push({ $type: type, $view: new View(new Arena(unhex(c.arena)), c.root!) });
  else {
    if (typeof c.json === "string") values.push(jsonDecoder.decode(type, c.json, new Arena()));
    if (typeof c.map === "string") values.push(decoded(type, unhex(c.map)));
    const places = values.map(({ $view }) => [$view.offset, hex($view.arena.bytes)]);
    assert.deepEqual(places.at(-1), places[0], "JSON and the map form leave other arenas");
    // The array form has some parts of a value in another order, and may leave them in other places.
    if (typeof c.array === "string") values.push(decoded(type, unhex(c.array)));
  }
  for (const value of values) {
    if (c.json !== undefined) assert.deepEqual(encodedJson(value), c.json);
    assert.deepEqual(encoded(value, "map"), c.map);
    assert.deepEqual(encoded(value, "array"), c.array);
  }
  for (const message of [c.map, c.array]) if (typeof message === "string") checkEnds(type, unhex(message));
}

for (const file of files("cbor").filter((f) => f !== "schema.json")) {
  test(`cbor ${file}`, () => {
    const { schema, imports, cases } = read<{ schema: string; imports?: Record<string, string>; cases: Case[] }>("cbor", file);
    const linked = buildFile("cbor", schema, imports);
    const wrong: string[] = [];
    for (const [i, c] of cases.entries()) {
      try {
        run(c, linked.type(c.type)!);
      } catch (e) {
        wrong.push(`case ${i} (${c.type}) ${JSON.stringify(c).slice(0, 300)}: ${(e as Error).message}`);
      }
    }
    assert.equal(wrong.length, 0, `${wrong.length} of ${cases.length} cases fail:\n${wrong.slice(0, 20).join("\n")}`);
  });
}

test("a long string and long bytes are written in pieces", () => {
  const linked = build(`{"$schema":"laze:schema","$package":"example:case",
    "both":{"$type":"record","text":"string","bytes":{"$type":"list","of":"u8"}}}`);
  const size = 1 << 16;
  const long = Buffer.concat([Uint8Array.of(0x82, 0x7a, 0, 1, 0, 0), Buffer.alloc(size, "laze"), Uint8Array.of(0x5a, 0, 1, 0, 0), Buffer.alloc(size, 0xff)]);
  const value = decoder.decode(linked.type("both")!, long, new Arena());
  const pieces: Uint8Array[] = [];
  encodeTo(work, value, (b) => void pieces.push(b.slice()), { form: "array" });
  assert.ok(long.equals(Buffer.concat(pieces)));
  assert.ok(Math.max(...pieces.map((p) => p.length)) <= 5 << 10);
});

test("a record of many fields is written in pieces", () => {
  const names = Array.from({ length: 40 }, (_, i) => `f${i}`);
  const fields = names.map((name, i) => `"${name}":${i % 2 === 0 ? '"string"' : '{"$type":"option","of":"string"}'}`);
  const type = build(`{"$schema":"laze:schema","$package":"example:case","many":{"$type":"record",${fields}}}`).type("many")!;
  const text = JSON.stringify(Object.fromEntries(names.map((name) => [name, "laze".repeat(150)])));
  const value = jsonDecoder.decode(type, text, new Arena());
  for (const form of ["map", "array"] as const) {
    const pieces: Uint8Array[] = [];
    encodeTo(work, value, (b) => void pieces.push(b.slice()), { form });
    assert.deepEqual(new Uint8Array(Buffer.concat(pieces)), encode(work, value, { form }));
    assert.ok(Math.max(...pieces.map((p) => p.length)) <= 5 << 10);
  }
});

test("an encode of a value that points past its arena throws", () => {
  const linked = build(`{"$schema":"laze:schema","$package":"example:case",
    "marks":{"$type":"list","of":"bool"},
    "sizes":{"$type":"list","of":{"$type":"enum","cases":["s","m","l"]}},
    "blob":{"$type":"list","of":"u8","$json":{"base64":"std"}},
    "other":{"$type":"record","kind":"string"},
    "event":{"$type":"variant","$json":{"tag":"kind","fallback":"other"},"none":null,"other":"other"}}`);
  // At 8, a list of 3 items at 1025, or case 1 of the variant with a string of 300 bytes at 3.
  const bytes = new Uint8Array(new Uint32Array([0, 0, 1025, 3, 300]).buffer);
  for (const name of ["marks", "sizes", "blob", "event"]) {
    const value = { $type: linked.type(name)!, $view: new View(new Arena(bytes), 8) };
    assert.throws(() => json.encode(work, value), RangeError, name);
    for (const form of ["map", "array"] as const) assert.throws(() => encode(work, value, { form }), RangeError, name);
  }
});
