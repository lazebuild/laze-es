// laze/conformance/template: compiling, loading, linking and rendering template sets.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Limits } from "../src/limits.ts";
import { instantiate, RenderError, TemplateSet, type Instance } from "../src/program.ts";
import { formatDiagnostic, SchemaError, SetError } from "../src/schema.ts";
import { build, compiler } from "./build.ts";
import { answering, argsOf, render, type Json } from "./host.ts";
import { files, parseRaw } from "./suite.ts";
import { release } from "../tools/gen.ts";

interface SuiteSet {
  mode: "text" | "html";
  package: Json;
  sources: Record<string, string>;
}

interface Case {
  name: string;
  set: string;
  func: string;
  args?: Json[];
  answers?: Record<string, Json>;
  limits?: Partial<Limits>;
  filtered?: string[];
  output?: string;
  error?: string;
  steps?: number;
  bytes?: number;
}

interface Suite {
  sets: Record<string, SuiteSet>;
  cases: Case[];
}

const dir = join(release, "conformance/template");

/** The schema documents of the suite, by package. */
function documents(): Map<string, string> {
  const texts = readdirSync(join(dir, "schemas"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".json"))
    .map((f) => readFileSync(join(dir, "schemas", f), "utf8"));
  return new Map(texts.map((t) => [(JSON.parse(t) as { $package: string }).$package, t]));
}

/** A set compiled and loaded, or why it did not compile. */
type Compiled = TemplateSet | string;

function compile(s: SuiteSet, docs: Map<string, string>): Compiled {
  const root = JSON.stringify(s.package);
  try {
    const l = build(root, (name) => docs.get(name));
    const sources = Object.keys(s.sources)
      .sort()
      .map((label) => ({ label, text: s.sources[label]! }));
    const { file } = compiler.compileSet(s.mode, l, sources);
    return TemplateSet.load(file, l);
  } catch (e) {
    // A case records the first error.
    if (e instanceof SetError) return formatDiagnostic(e.diagnostics[0]!);
    if (e instanceof SchemaError) return e.message;
    throw e;
  }
}

/** What a case gives, as the suite writes it. */
function run(compiled: Compiled, c: Case): Partial<Case> {
  if (typeof compiled === "string") return { error: compiled };
  let instance: Instance;
  try {
    instance = instantiate(compiled, ...compiled.imports.map((x) => answering(x, c.answers ?? {})));
  } catch (e) {
    return { error: (e as Error).message };
  }
  const [name, func] = c.func.split(".") as [string, string];
  const x = instance.export(name)!;
  const member = x.interface.members.findIndex((m) => m.name === func);
  if (member < 0) return { error: `${name} has no func ${func}` };
  let args;
  try {
    args = argsOf(x.interface, member, c.args ?? []);
  } catch (e) {
    return { error: (e as Error).message };
  }
  // Each case that gives some limits is within those for no arguments in the rest.
  const limits = c.limits && { ...Limits.untrusted(0), ...c.limits };
  try {
    const { output, filtered, spent } = render(x, member, args, limits);
    return { output, ...(filtered.length > 0 && { filtered }), ...spent };
  } catch (e) {
    if (!(e instanceof RenderError)) throw e;
    return { error: e.message, ...e.spent };
  }
}

for (const file of files("template").filter((f) => f !== "escape-corpus.json")) {
  test(`template ${file}`, () => {
    // Arguments keep the text of their numbers.
    const source = readFileSync(join(dir, file), "utf8");
    const { cases } = JSON.parse(source) as Suite;
    const raw = parseRaw<Suite>(source);
    const docs = documents();
    const compiled = new Map<string, Compiled>();
    const wrong: string[] = [];
    for (const [i, c] of cases.entries()) {
      try {
        if (!compiled.has(c.set)) compiled.set(c.set, compile(raw.sets[c.set]!, docs));
        const { args, answers } = raw.cases[i]!;
        const { output, error, filtered, steps, bytes } = c;
        const want = Object.fromEntries(Object.entries({ output, error, filtered, steps, bytes }).filter(([, v]) => v !== undefined));
        assert.deepEqual(run(compiled.get(c.set)!, { ...c, ...(args && { args }), ...(answers && { answers }) }), want);
      } catch (e) {
        wrong.push(`${c.name}: ${(e as Error).stack?.slice(0, 700)}`);
      }
    }
    assert.equal(wrong.length, 0, `${wrong.length} of ${cases.length} cases fail:\n${wrong.slice(0, 20).join("\n")}`);
  });
}
