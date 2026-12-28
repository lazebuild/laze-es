// laze/conformance/names: what a layout holds of a schema's names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Arena } from "../src/index.ts";
import { Layout } from "../src/gen/layout.ts";
import { encode } from "../src/json.ts";
import { nameHash } from "../src/codec/encode.ts";
import { build } from "./build.ts";
import { read } from "./suite.ts";

test("the hash of a name", () => {
  for (const { key, seed, hash } of read<{ cases: { key: string; seed: number; hash: number }[] }>("names", "hash.json").cases) {
    const k = new TextEncoder().encode(key);
    assert.equal(nameHash(k, 0, k.length, seed), hash, key);
  }
});

test("the JSON names of a layout", () => {
  for (const { name, schema, json } of read<{ cases: { name: string; schema: string; json: unknown[] }[] }>("names", "layouts.json").cases) {
    const { layout } = build(schema);
    const got = Array.from(Layout.read(layout.arena, layout.offset).types, ({ json: { value } }) =>
      value === undefined ? null : (JSON.parse(new TextDecoder().decode(encode(new Arena(), value.value))) as unknown),
    );
    assert.deepEqual(got, json, name);
  }
});

test("layout hashes", () => {
  interface Case {
    name: string;
    schema: string;
    imports?: Record<string, string>;
    hashes: Record<string, string>;
  }
  for (const { name, schema, imports, hashes } of read<{ cases: Case[] }>("names", "layout-hash.json").cases) {
    const l = build(schema, (package_) => imports?.[package_]);
    for (const [type, hash] of Object.entries(hashes)) {
      // A rule, an interface and a world are no types, and have no hash.
      assert.equal(l.layoutHash(type), hash === "0".repeat(64) ? undefined : hash, `${name}: ${type}`);
    }
  }
});
