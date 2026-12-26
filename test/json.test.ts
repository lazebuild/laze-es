// laze/conformance/json, and the JSON module beside it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Arena, RESERVED, u8, validate, ValidateError, View, type LinkedType, type Value } from "../src/index.ts";
import { Decoder, encode, encodeTo, find, JsonError, lineCol } from "../src/json.ts";
import { pointer } from "../src/json/text.ts";
import { build, buildFile } from "./build.ts";
import { files, hex, read, unhex } from "./suite.ts";
import { release } from "../tools/gen.ts";

interface Failure {
  code: string;
  pointer: string;
}

interface Case {
  type: string;
  input?: string;
  inputHex?: string;
  output?: string;
  encodeAs?: string;
  arena?: string;
  arenaBefore?: string;
  root?: number;
  error?: Failure;
  invalid?: { code: string; off: number };
}

const decoder = await Decoder.load();
const work = new Arena();
const utf8 = new TextEncoder();
const text = new TextDecoder();

/** `run`, or the JsonError that it throws. */
function attempt<T>(run: () => T): T | JsonError {
  try {
    return run();
  } catch (e) {
    if (e instanceof JsonError) return e;
    throw e;
  }
}

function failure({ code, pointer }: JsonError): Failure {
  return { code, pointer };
}

/** Gives the bytes of `input` one at a time. */
function bytewise(input: Uint8Array): () => Uint8Array | undefined {
  let i = 0;
  return () => (i < input.length ? input.subarray(i, ++i) : undefined);
}

/** Decodes `input` into `arena`. A value is valid, a failure leaves the arena as it was, and a source of the text gives the same. */
function decode(type: LinkedType, input: Uint8Array, arena: Arena): Value | JsonError {
  const before = arena.bytes.slice();
  const other = new Arena(before.slice(), arena.length + arena.free);
  const got = attempt(() => decoder.decode(type, input, arena));
  const sourced = attempt(() => decoder.decodeFrom(type, bytewise(input), other));
  assert.deepEqual(other.bytes, arena.bytes, "a source gives another value");
  if (got instanceof JsonError) {
    assert.ok(sourced instanceof JsonError);
    assert.deepEqual([sourced.code, sourced.offset, sourced.pointer], [got.code, got.offset, ""]);
    assert.deepEqual(arena.bytes, before, "a failed decode changes the arena");
    assert.equal(pointer(input, got.offset), got.pointer);
    return got;
  }
  assert.equal((sourced as Value).$view.offset, got.$view.offset);
  validate(work, got);
  return got;
}

/** The JSON of `value`, which a sink gets too. */
function encoded(value: Value): string | Failure {
  const got = attempt(() => text.decode(encode(work, value)));
  const pieces: string[] = [];
  const written = attempt(() => encodeTo(work, value, (b) => void pieces.push(text.decode(b))));
  if (got instanceof JsonError) {
    assert.deepEqual(written, got);
    return failure(got);
  }
  assert.equal(pieces.join(""), got);
  const gone = new Error("gone");
  let writes = 0;
  const refuse = (): never => {
    writes++;
    throw gone;
  };
  assert.throws(() => encodeTo(work, value, refuse), gone);
  assert.equal(writes, 1);
  return got;
}

function run(c: Case, typeOf: (name: string) => LinkedType): void {
  const type = typeOf(c.type);
  const want = c.error ?? c.output;
  // An output decodes and encodes to itself.
  const again = (): void => {
    if (c.output === undefined || c.encodeAs !== undefined) return;
    const value = decode(type, utf8.encode(c.output), new Arena());
    assert.ok(!(value instanceof JsonError), `the output does not decode: ${value}`);
    assert.equal(encoded(value), c.output);
  };
  if (c.input === undefined && c.inputHex === undefined && c.arena !== undefined) {
    const value = { $type: type, $view: new View(new Arena(unhex(c.arena)), c.root!) };
    if (c.invalid !== undefined) {
      const { code, off } = c.invalid;
      assert.throws(() => validate(work, value), (e) => e instanceof ValidateError && e.code === code && e.offset === off);
      return;
    }
    validate(work, value);
    assert.deepEqual(encoded(value), want);
    again();
    return;
  }
  const input = c.inputHex === undefined ? utf8.encode(c.input ?? "") : unhex(c.inputHex);
  const arena = new Arena();
  const value = decode(type, input, arena);
  if (value instanceof JsonError) {
    assert.deepEqual(failure(value), want);
    assert.equal(c.encodeAs, undefined);
  } else assert.deepEqual(encoded(c.encodeAs === undefined ? value : { $type: typeOf(c.encodeAs), $view: value.$view }), want);
  if (c.arena !== undefined) {
    const into = new Arena(c.arenaBefore === undefined ? undefined : unhex(c.arenaBefore));
    const { $view } = decode(type, input, into) as Value;
    assert.deepEqual([$view.offset, hex(into.bytes)], [c.root, c.arena]);
  }
  again();
  if (c.error?.code === "syntax" || c.error?.code === "too_large") return;
  // Every proper prefix of a list, an object or a string fails.
  const whole = text.decode(input).trimEnd();
  if (!/^\s*[[{"]/.test(whole)) return;
  for (let i = 0; i < utf8.encode(whole).length; i++) {
    assert.ok(decode(type, input.subarray(0, i), arena) instanceof JsonError, `the prefix of ${i} bytes decodes`);
  }
}

for (const file of files("json").filter((f) => f !== "schema.json")) {
  test(`json ${file}`, () => {
    const { schema, imports, cases } = read<{ schema: string; imports?: Record<string, string>; cases: Case[] }>("json", file);
    const linked = buildFile("json", schema, imports);
    const wrong: string[] = [];
    for (const [i, c] of cases.entries()) {
      try {
        run(c, (name) => linked.type(name)!);
      } catch (e) {
        wrong.push(`case ${i} (${c.type}) ${c.input?.slice(0, 200)}: ${(e as Error).message}`);
      }
    }
    assert.equal(wrong.length, 0, `${wrong.length} of ${cases.length} cases fail:\n${wrong.slice(0, 20).join("\n")}`);
  });
}

test("the inputs of the JSON bench decode, and encode to themselves", () => {
  for (const { name, schema, type, input, values } of read<{ name: string; schema: string; type: string; input: string; values?: string }[]>("bench/json", "workloads.json")) {
    const cases = values === undefined ? [{ linked: buildFile("bench/json", schema), type, input: readFileSync(join(release, "conformance/bench/json", input), "utf8") }] : [];
    if (values !== undefined) {
      const { schemas, values: all } = read<{ schemas: string[]; values: { schema: number; type: string; input: string }[] }>("bench/json", values);
      const linked = schemas.map((s) => build(s));
      for (const v of all) cases.push({ linked: linked[v.schema]!, type: v.type, input: v.input });
    }
    for (const c of cases) {
      const type = c.linked.type(c.type)!;
      const once = text.decode(encode(work, decoder.decode(type, c.input, new Arena())));
      assert.equal(text.decode(encode(work, decoder.decode(type, once, new Arena()))), once);
      if (name !== "40 fields, shuffled" && !input?.startsWith("../")) assert.equal(once, c.input, name);
    }
  }
});

test("a text too long for the module is too large, and leaves the decoder whole", () => {
  const type = build(`{"$schema":"laze:schema","$package":"example:case","flag":"bool"}`).type("flag")!;
  const long = new Uint8Array(2 ** 28).fill(32);
  assert.throws(() => decoder.decode(type, long, new Arena()), { name: "Error", code: "too_large", offset: 0, pointer: "" });
  decoder.decode(type, "true", new Arena());
});

test("a value takes no more than its arena has room for", () => {
  const type = build(`{"$schema":"laze:schema","$package":"example:case","rs":{"$type":"list","of":{"$type":"record","n":{"$type":"option","of":"u64"}}}}`).type("rs")!;
  const input = `[${"{},".repeat(99)}{}]`;
  // The list's pointer and length, and as much again as its elements, which a builder stages.
  const max = RESERVED + 8 + 2 * 1600;
  const arena = new Arena(undefined, max);
  decoder.decode(type, input, arena);
  arena.reset();
  arena.buildList(u8).push(1);
  const e = decode(type, utf8.encode(input), arena);
  assert.ok(e instanceof JsonError && e.code === "too_large", String(e));
});

test("a decode or an encode during another of the same decoder or work arena throws, and leaves the other whole", () => {
  const type = build(`{"$schema":"laze:schema","$package":"example:case","texts":{"$type":"list","of":"string"}}`).type("texts")!;
  // The text of the inner decode would grow the module's memory.
  const long = `["${"x".repeat(2 ** 26)}"]`;
  const pieces = [`["a","`, `b"]`].map((s) => utf8.encode(s));
  const value = decoder.decodeFrom(type, () => {
    assert.throws(() => decoder.decode(type, long, new Arena()), /during another/);
    return pieces.shift();
  }, new Arena());
  const written: string[] = [];
  encodeTo(work, value, (b) => {
    assert.throws(() => encode(work, value), /a work arena used while an operation runs in it/);
    written.push(text.decode(b));
  });
  assert.equal(written.join(""), `["a","b"]`);
});

test("a long string and long bytes are written in pieces", () => {
  const linked = build(`{"$schema":"laze:schema","$package":"example:case",
    "both":{"$type":"record","text":"string","bytes":"blob"},
    "blob":{"$type":"list","of":"u8","$json":{"base64":"std"}}}`);
  const input = `{"text":"${'\\u0001é\\"'.repeat(9000)}","bytes":"${"YWJj".repeat(9000)}YQ=="}`;
  const value = decoder.decode(linked.type("both")!, input, new Arena());
  const pieces: Uint8Array[] = [];
  encodeTo(work, value, (b) => void pieces.push(b.slice()));
  assert.equal(Buffer.concat(pieces).toString(), input);
  assert.ok(Math.max(...pieces.map((p) => p.length)) <= 10 << 10);
});

test("an entries list sorts its keys in the free space of the work arena", () => {
  const linked = build(`{"$schema":"laze:schema","$package":"example:case",
    "entry":{"$type":"record","key":"string","value":"u8"},
    "entries":{"$type":"list","of":"entry","$json":{"entries":true}}}`);
  const n = 1000;
  const object = (keys: number[]): string => `{${keys.map((k) => `"${k}":1`).join(",")}}`;
  const down = decoder.decode(linked.type("entries")!, object(Array.from({ length: n }, (_, i) => n - i)), new Arena());
  assert.throws(() => encode(new Arena(undefined, 8 + 4 * n - 1), down), { code: "too_large" });
  encode(new Arena(undefined, 8 + 4 * n), down);
});

test("find and lineCol give the place of an error", () => {
  const json = utf8.encode('{\n  "a/b": [1, {"c~": "é]"}],\n  "d": true\n}');
  assert.equal(find(json, ""), 0);
  assert.deepEqual(lineCol(json, find(json, "/a~1b/1/c~0")!), { line: 2, col: 21 });
  assert.deepEqual(lineCol(json, find(json, "/d")!), { line: 3, col: 8 });
  assert.equal(find(json, "/a~1b/2"), undefined);
  assert.equal(find(json, "/d/x"), undefined);
  assert.equal(find(utf8.encode('{"a":[1,2'), "/a/5"), undefined);
});
