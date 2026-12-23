// The suites of laze/conformance, which each test runs whole.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { release } from "../tools/gen.ts";

/** The files of the suite `dir` whose names end in `.json`. */
export function files(dir: string): string[] {
  const found = readdirSync(join(release, "conformance", dir)).filter((f) => f.endsWith(".json"));
  if (found.length === 0) throw new Error(`no suite in ${dir}`);
  return found;
}

/** The JSON of a file of a suite. */
export function read<T>(...path: string[]): T {
  return JSON.parse(readFileSync(join(release, "conformance", ...path), "utf8")) as T;
}

export function unhex(s: string): Uint8Array {
  return Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(2 * i, 2 * i + 2), 16));
}

export function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Parses JSON whose numbers `JSON.stringify` then writes as they were. TypeScript has no types for this yet. */
export function parseRaw<T>(text: string): T {
  const { rawJSON } = JSON as unknown as { rawJSON: (text: string) => unknown };
  const { parse } = JSON as unknown as { parse: (text: string, revive: (key: string, value: unknown, context: { source: string }) => unknown) => unknown };
  return parse(text, (_, value, { source }) => (typeof value === "number" ? rawJSON(source) : value)) as T;
}
