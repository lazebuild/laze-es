// Generates the code checked in here with the release of laze in .laze: `npm run gen`. test/gencheck.test.ts
// generates it again and compares.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const root = resolve(import.meta.dirname, "..");

/** The release of laze that tools/laze.sh downloads. */
export const release = join(root, ".laze");

/** Runs the laze of the release. */
export function laze(...args: string[]): void {
  execFileSync(join(release, "bin/laze"), args, { stdio: ["ignore", "ignore", "pipe"] });
}

/** Generates the code of the package of `schema` into the directory `out`, for the runtime at `runtime` from there. `args` are more arguments of `laze gen`. */
export function views(out: string, runtime: string, schema: string, ...args: string[]): void {
  laze("gen", "-t", join(root, "templates/ts"), "-D", `runtime=${runtime}`, "-o", out, ...args, schema);
}

const conformance = join(release, "conformance/gen");
const schemas = join(root, "test/schemas");

/** Generates every file of generated code of the repository into the same place under `to`. */
export function generate(to: string): void {
  const packages = join(release, "spec");
  const own = join(to, "src/gen");
  const builtIn = ["schema", "layout", "program", "html"].flatMap((name) => ["-L", `laze:${name}=./${name}.ts`]);
  for (const name of ["schema", "layout", "program", "html"]) views(own, "../index.ts", join(packages, `${name}.json`), ...builtIn);
  views(own, "../index.ts", join(release, "lib.json"), ...builtIn);
  // The numbers that the runtime reads the built-in packages' values with.
  for (const name of ["schema", "layout", "program"]) laze("gen", "-t", join(root, "tools/consts"), "-o", own, join(packages, `${name}.json`));

  const test = join(to, "test/gen");
  const runtime = "../../src/index.ts";
  const html = ["-L", "laze:html=../../src/html.ts"];
  views(test, runtime, join(schemas, "shapes.json"));
  views(test, runtime, join(schemas, "library.json"), "-use", join(schemas, "api.json"));
  views(test, runtime, join(conformance, "catalog.json"), ...html);
  views(test, runtime, join(conformance, "set/pages/package.json"), "-use", join(conformance, "set/shop.json"), ...html);

  const examples = join(to, "examples");
  const hello = join(root, "examples/hello/schema.json");
  const pages = join(root, "examples/pages/templates");
  views(join(examples, "bookstore/gen"), "../../../src/index.ts", join(release, "examples/bookstore/schema.json"));
  views(join(examples, "hello/gen"), "../../../src/index.ts", hello);
  views(join(examples, "pages/gen"), "../../../src/index.ts", join(pages, "package.json"), "-use", hello, "-L", "laze:html=../../../src/html.ts");
  laze("compile", "--html", "-t", pages, "-use", hello, "-o", join(examples, "pages/pages.laze"));
}

if (import.meta.main) {
  for (const name of ["liblaze.wasm", "liblazec.wasm"]) {
    const module = join(release, name);
    copyFileSync(module, join(root, "src", name));
    writeFileSync(join(root, "src", `${name}.sha256`), `${createHash("sha256").update(readFileSync(module)).digest("hex")}\n`);
  }
  generate(root);
}
