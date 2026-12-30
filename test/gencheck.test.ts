// The generated code of templates/ts: that what is checked in is current, and that the code of many
// packages compiles, loads and depends on the runtime alone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { Arena, Call, string, type DeclaredType, type FixedList, type Implementation, type List, type Str, type U8 } from "../src/index.ts";
import { generate, release, root, views } from "../tools/gen.ts";
import { read } from "./suite.ts";

/** Runs `run` with a new directory in test, from which the runtime is `../../../src/index.ts` a level down. */
async function inDirectory(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(root, "test/.gen-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const RUNTIME = "../../../src/index.ts";

function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => relative(dir, join(f.parentPath, f.name)))
    .sort();
}

/** The errors of the TypeScript compiler in the code under `dir`. */
function compile(dir: string): string {
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: "../../tsconfig.json", include: ["**/*.ts"], exclude: [] }));
  try {
    execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", dir], { encoding: "utf8", stdio: "pipe" });
    return "";
  } catch (e) {
    return (e as { stdout: string }).stdout;
  }
}

test("the generated code is current: run `npm run gen`", async () => {
  await inDirectory((dir) => {
    generate(dir);
    const files = filesIn(dir);
    for (const f of files) assert.ok(readFileSync(join(dir, f)).equals(readFileSync(join(root, f))), f);
    for (const place of ["src/gen", "test/gen", "examples/bookstore/gen"]) assert.deepEqual(filesIn(join(root, place)), filesIn(join(dir, place)));
  });
});

test("the wasm modules are those of their hashes", () => {
  for (const name of ["liblaze.wasm", "liblazec.wasm"]) {
    const sum = createHash("sha256").update(readFileSync(join(root, "src", name))).digest("hex");
    assert.equal(sum, readFileSync(join(root, "src", `${name}.sha256`), "utf8").trim(), name);
  }
});

// Types whose layout is made of that of a type declared later, or of themselves: a chain of records,
// and an alias of each kind.
const FORWARD = {
  $schema: "laze:schema",
  $package: "example:forward",
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`d${i}`, { $type: "record", x: i < 9 ? `d${i + 1}` : "nick" }])),
  link: { $type: "box", of: { $type: "option", of: "link" } },
  nick: { $type: "option", of: "zone" },
  three: { $type: "list", of: "zone", len: 3 },
  tree: { $type: "option", of: { $type: "map", key: "string", value: "tree" } },
  zone: { $type: "list", of: "string" },
};

test("a member of an interface may have the name new", async () => {
  await inDirectory(async (dir) => {
    const input = join(dir, "s.json");
    writeFileSync(input, '{"$schema":"laze:schema","$package":"example:s","shop":{"$type":"interface","new":{"$type":"func","params":{"x":"u8"},"result":"u8"}}}');
    views(dir, "../../src/index.ts", input);
    assert.equal(compile(dir), "");
    const { implementShop, ShopClient } = (await import(join(dir, "s.ts"))) as { implementShop: (host: { new: (x: number) => number }) => Implementation; ShopClient: new (i: Implementation) => { new: (x: number, call: Call) => number } };
    assert.equal(new ShopClient(implementShop({ new: (x) => x + 1 })).new(1, new Call(new Arena())), 2);
  });
});

test("the code of every package compiles, loads and imports the runtime alone", async () => {
  await inDirectory(async (dir) => {
    const out = (name: string): string => {
      mkdirSync(join(dir, name));
      return join(dir, name);
    };
    const { schemas } = read<{ schemas: string[] }>("values", "schemas.json");
    for (const [i, text] of [...schemas, JSON.stringify(FORWARD)].entries()) {
      const input = join(out(`s${i}`), "schema.json");
      writeFileSync(input, text);
      views(join(dir, `s${i}`), RUNTIME, input);
    }
    const inputs = join(release, "conformance/gen");
    views(out("basecase"), RUNTIME, join(inputs, "basecase/schema.json"));
    views(out("extra"), RUNTIME, join(inputs, "extra.json"));
    views(out("trusted"), RUNTIME, join(inputs, "trusted.json"));
    const [api, library] = ["api", "library"].flatMap((n) => [join(inputs, "linked", `${n}.json`)]) as [string, string];
    views(out("branch"), RUNTIME, join(inputs, "linked/branch.json"), "-use", api, "-use", library);
    views(out("cycle"), RUNTIME, join(inputs, "linked/cycle.json"), "-use", api);
    const lists = join(out("lists"), "lists.json");
    writeFileSync(lists, '{"$schema":"laze:schema","$package":"example:lists","dims":{"$type":"list","of":"u8","len":3},"one":{"$type":"list","of":"string","len":1},"tags":{"$type":"list","of":"string"}}');
    const user = join(dir, "lists/user.json");
    const names = ["dims", "one", "tags"];
    const fields = Object.fromEntries(names.map((n) => [n, `lists.${n}`]));
    const funcs = Object.fromEntries(names.map((n) => [n, { $type: "func", params: { x: `lists.${n}` }, result: "u8" }]));
    writeFileSync(user, JSON.stringify({ $schema: "laze:schema", $package: "example:user", $use: { lists: "example:lists" }, r: { $type: "record", ...fields }, x: { $type: "interface", ...funcs } }));
    views(join(dir, "lists"), RUNTIME, user, "-use", lists);
    assert.equal(compile(dir), "");
    for (const f of filesIn(dir).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(join(dir, f), "utf8");
      assert.doesNotMatch(text, /^\/\/ laze gen: /m, f);
      for (const [, from] of text.matchAll(/^import .* from "(.*)";$/gm)) assert.ok(from === RUNTIME || /^\.\/[a-z-]+\.ts$/.test(from!), `${f} imports ${from}`);
      await import(join(dir, f));
    }
    const { R } = (await import(join(dir, "lists/user.ts"))) as { R: DeclaredType<{ dims: FixedList<U8>; one: FixedList<Str>; tags: List<Str> }> };
    const arena = new Arena();
    const r = arena.new(R);
    r.dims.set(2, 7);
    r.one.set(0, arena.newString("x"));
    r.tags = arena.newList(string, 1);
    assert.deepEqual([[...r.dims], [...r.one], [...r.tags]], [[0, 0, 7], ["x"], [""]]);
    const { D0, Link, Three, Tree } = (await import(join(dir, `s${schemas.length}`, "forward.ts"))) as Record<string, { size: number; align: number }>;
    assert.deepEqual(
      [D0, Link, Three, Tree].map((t) => [t!.size, t!.align]),
      [[12, 4], [4, 4], [24, 4], [12, 4]],
    );
  });
});

test("a $doc is no directive of the compiler", async () => {
  await inDirectory((dir) => {
    const input = join(dir, "s.json");
    writeFileSync(input, '{"$schema":"laze:schema","$package":"example:s","r":{"$type":"record","$doc":"@ts-expect-error","x":{"$type":"u8","$doc":" @ts-expect-error"}}}');
    views(dir, "../../src/index.ts", input);
    assert.equal(compile(dir), "");
  });
});

test("code does not compile with a package that it was not generated with", async () => {
  await inDirectory((dir) => {
    const schemas = join(root, "test/schemas");
    const api = join(dir, "api.json");
    const text = readFileSync(join(schemas, "api.json"), "utf8");
    writeFileSync(api, text);
    mkdirSync(join(dir, "gen"));
    views(join(dir, "gen"), RUNTIME, api);
    views(join(dir, "gen"), RUNTIME, join(schemas, "library.json"), "-use", api, "-L", "example:api=./api.ts");
    assert.equal(compile(dir), "");
    writeFileSync(api, text.replace('"isbn": "u64"', '"isbn": "u64", "pages": "u32"'));
    views(join(dir, "gen"), RUNTIME, api);
    assert.match(compile(dir), /gen\/library\.ts.*sha256:/s);
  });
});

test("the alias of an import is apart from the names of the generated code", async () => {
  await inDirectory((dir) => {
    const api = join(root, "test/schemas/api.json");
    views(dir, "../../src/index.ts", api);
    // The variant is node 0 of its package.
    const input = join(dir, "user.json");
    writeFileSync(input, '{"$schema":"laze:schema","$package":"example:user","$use":{"cases0":"example:api"},"a":{"$type":"variant","of":"cases0.book","none":null}}');
    views(dir, "../../src/index.ts", input, "-use", api);
    assert.equal(compile(dir), "");
  });
});

test("two schema names that make one TypeScript name are told", async () => {
  await inDirectory((dir) => {
    for (const [i, [declarations, want]] of (
      [
        ['"r": {"$type": "record", "x": {"$type": "record", "y": "u8"}}, "rX": "u8"', "RX"],
        ['"compiled": "u8"', undefined],
        ['"t1": {"$type": "tuple", "items": [{"$type": "record", "a": "u8"}]}, "t10": {"$type": "record", "b": "u8"}', undefined],
        ['"book": {"$type": "interface", "n": "u8"}, "bookClient": "u8"', "BookClient"],
      ] as const
    ).entries()) {
      const out = join(dir, String(i));
      mkdirSync(out);
      const input = join(out, "s.json");
      writeFileSync(input, `{"$schema": "laze:schema", "$package": "example:s", ${declarations}}`);
      views(out, RUNTIME, input);
      const told = readFileSync(join(out, "s.ts"), "utf8").match(/^.*laze gen: .*$/gm);
      if (want === undefined) assert.equal(told, null, declarations);
      else assert.ok(told?.some((t) => t.includes(want)), `${declarations}: ${told}`);
    }
  });
});
