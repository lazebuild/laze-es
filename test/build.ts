import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Linked } from "../src/index.ts";
import { JsonError } from "../src/json.ts";
import { Compiler, type Document } from "../src/schema.ts";
import { release } from "../tools/gen.ts";

export const compiler = await Compiler.load();

/**
 * Builds the document `root` as a host does: it loads, through `load`, the document of each name that a
 * document uses and none it has holds. One that `load` has none of, or that does not decode, is left out,
 * so the build fails `load` at its entry.
 */
export function build(root: string | Uint8Array, load: (name: string) => string | Uint8Array | undefined = () => undefined): Linked {
  const docs: Document[] = [compiler.parse(root)];
  const held = new Set([docs[0]!.package]);
  for (const doc of docs) {
    for (const name of doc.uses) {
      if (held.has(name)) continue;
      held.add(name);
      const text = load(name);
      if (text === undefined) continue;
      try {
        const d = compiler.parse(text);
        held.add(d.package);
        docs.push(d);
      } catch (e) {
        if (!(e instanceof JsonError)) throw e;
      }
    }
  }
  return compiler.build(docs[0]!, ...docs.slice(1));
}

const built = new Map<string, Linked>();

/** The package of the file `path` of a suite, which uses the packages of the files that `imports` names, beside `dir`. */
export function buildFile(dir: string, path: string, imports: Record<string, string> = {}): Linked {
  const at = (file: string): string => join(release, "conformance", dir, file);
  const key = at(path);
  let l = built.get(key);
  if (l === undefined) {
    l = build(readFileSync(key), (name) => (name in imports ? readFileSync(at(imports[name]!)) : undefined));
    built.set(key, l);
  }
  return l;
}
