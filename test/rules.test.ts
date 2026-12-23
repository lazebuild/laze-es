// laze/conformance/rules, from schema documents and JSON values.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Arena, View } from "../src/index.ts";
import { Decoder } from "../src/json.ts";
import { Rules } from "../src/rules.ts";
import { build } from "./build.ts";
import { check, type Checked } from "./check.ts";
import { files, read } from "./suite.ts";

interface Case extends Partial<Checked> {
  name: string;
  schema: string;
  imports?: Record<string, string>;
  type: string;
  input: string;
  pad?: [number, number];
}

const decoder = await Decoder.load();

for (const file of files("rules")) {
  test(`rules ${file}`, () => {
    const { cases } = read<{ cases: Case[] }>("rules", file);
    const wrong: string[] = [];
    const work = new Arena();
    for (const c of cases) {
      try {
        const type = build(c.schema, (name) => c.imports?.[name]).type(c.type)!;
        const arena = new Arena();
        arena.alloc(c.pad?.[0] ?? 0, 1);
        const value = decoder.decode(type, c.input, arena);
        arena.alloc(c.pad?.[1] ?? 0, 1);
        const { violations = [], error, steps = 0, bytes = 0 } = c;
        assert.deepEqual(check(new Rules(type), work, value), { violations, ...(error && { error }), steps, bytes });
      } catch (e) {
        wrong.push(`${c.name}: ${(e as Error).message}`);
      }
    }
    assert.equal(wrong.length, 0, `${wrong.length} of ${cases.length} cases fail:\n${wrong.slice(0, 20).join("\n")}`);
  });
}

test("a list that a rule builds takes no objects of the heap for its items", () => {
  const type = build(`{"$schema":"laze:schema","$package":"example:case",
    "bytes":{"$type":"list","of":"u8","$rules":[{"id":"built","expression":"this.map(x, x).size() > 0"}]}}`).type("bytes")!;
  const arena = new Arena();
  const at = arena.alloc(8, 4);
  arena.put(at, arena.newBytes(new Uint8Array(500_000)));
  const work = new Arena();
  const before = process.memoryUsage().heapUsed;
  assert.deepEqual([...new Rules(type).check(work, { $type: type, $view: new View(arena, at) })], []);
  // An object an item takes 50 MB.
  assert.ok(process.memoryUsage().heapUsed - before < 20e6);
});
