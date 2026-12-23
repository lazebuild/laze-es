// laze/conformance/resolve. A case with `given` compiles one schema, which only the Rust crate offers.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Linked } from "../src/index.ts";
import { JsonError } from "../src/json.ts";
import { SchemaError } from "../src/schema.ts";
import { build } from "./build.ts";
import { files, hex, read } from "./suite.ts";

interface Case {
  name: string;
  package?: string;
  schema: string;
  imports?: Record<string, string>;
  given?: Record<string, string>;
  file?: string;
  error?: { package: string; code: string; pointer: string };
}

for (const file of files("resolve")) {
  test(`resolve ${file}`, () => {
    const cases = read<{ cases: Case[] }>("resolve", file).cases.filter((c) => c.given === undefined);
    const wrong: string[] = [];
    for (const c of cases) {
      let l: Linked | undefined;
      let error: Case["error"];
      try {
        l = build(c.schema, (name) => c.imports?.[name]);
      } catch (e) {
        if (e instanceof SchemaError) error = { package: e.package, code: e.code, pointer: e.pointer };
        else if (e instanceof JsonError) error = { package: c.package ?? "example:case", code: e.code, pointer: e.pointer };
        else throw e;
      }
      try {
        assert.deepEqual(error, c.error);
        if (l !== undefined) assert.ok(hex(l.file) === c.file, "another file");
      } catch (e) {
        wrong.push(`${c.name}: ${(e as Error).message}`);
      }
    }
    assert.equal(wrong.length, 0, `${wrong.length} of ${cases.length} cases fail:\n${wrong.slice(0, 20).join("\n")}`);
  });
}
