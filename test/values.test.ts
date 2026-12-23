// laze/conformance/values: validation and copying.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Arena, copy, validate, ValidateError, View, type Value } from "../src/index.ts";
import { validatorOf } from "../src/validate.ts";
import { build } from "./build.ts";
import { hex, read, unhex } from "./suite.ts";

interface Case {
  schema: number;
  type: string;
  arena: string;
  root: number;
  invalid?: { code: string; off: number };
  copy?: { arenaBefore: string; arena: string; root: number };
}

test("values", () => {
  const schemas = read<{ schemas: string[] }>("values", "schemas.json").schemas.map((s) => build(s));
  const { cases } = read<{ cases: Case[] }>("values", "cases.json");
  const work = new Arena();
  for (const [i, c] of cases.entries()) {
    const what = `case ${i} (${c.type})`;
    const type = schemas[c.schema]!.type(c.type)!;
    const bytes = unhex(c.arena);
    if (c.invalid !== undefined) {
      const { code, off: offset } = c.invalid;
      // An Arena can't be shorter than its reserved bytes, as some of these are.
      const run = (): number => validatorOf(work).value(type.linked, type.index, bytes, c.root, work.free);
      assert.throws(run, (e) => e instanceof ValidateError && e.code === code && e.offset === offset, what);
      continue;
    }
    const value: Value = { $type: type, $view: new View(new Arena(bytes), c.root) };
    validate(work, value);
    const arena = new Arena(unhex(c.copy!.arenaBefore));
    const { $view } = copy(arena, value);
    assert.deepEqual([$view.offset, hex(arena.bytes)], [c.copy!.root, c.copy!.arena], what);
  }
});
