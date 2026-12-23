// laze/conformance/program, but its template.json, which template.test.ts runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Arena, link, View, type Linked } from "../src/index.ts";
import { Rules } from "../src/rules.ts";
import { check, type Checked } from "./check.ts";
import { files, read, unhex } from "./suite.ts";

interface Suite {
  bundles: { imports?: number[]; file: string }[];
  cases: (Partial<Checked> & { bundle: number; type: string; arena: string; root: number; file?: string })[];
}

for (const file of files("program").filter((f) => f !== "template.json")) {
  test(`program ${file}`, () => {
    const { bundles, cases } = read<Suite>("program", file);
    const linked: Linked[] = [];
    for (const b of bundles) linked.push(link(unhex(b.file), (b.imports ?? []).map((i) => linked[i]!)));
    const work = new Arena();
    const wrong: unknown[] = [];
    for (const [i, c] of cases.entries()) {
      try {
        if (c.file !== undefined) {
          const load = (): Linked => link(unhex(c.file!), []);
          if (c.error === undefined) load();
          else assert.throws(load, new RegExp(c.error.code));
          continue;
        }
        const type = linked[c.bundle]!.type(c.type)!;
        const value = { $type: type, $view: new View(new Arena(unhex(c.arena)), c.root) };
        const { violations = [], error, steps = 0, bytes = 0 } = c;
        assert.deepEqual(check(new Rules(type), work, value), { violations, ...(error && { error }), steps, bytes });
      } catch (e) {
        wrong.push(`case ${i}: ${(e as Error).message}`);
      }
    }
    assert.equal(wrong.length, 0, `${wrong.length} of ${cases.length} cases fail:\n${wrong.slice(0, 20).join("\n")}`);
  });
}
