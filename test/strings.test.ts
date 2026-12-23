// The string functions that the suites reach only in part.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bundlesOf } from "../src/load.ts";
import { matchRegex, scratchWords } from "../src/regex.ts";
import { index, lastIndex, parseDouble } from "../src/strings.ts";
import { build } from "./build.ts";

const encoder = new TextEncoder();

test("the search finds what indexOf does, for every needle and haystack of two letters", () => {
  const words = (most: number): string[] => {
    const out: string[] = [];
    for (let n = 1; n <= most; n++) for (let bits = 0; bits < 1 << n; bits++) out.push(Array.from({ length: n }, (_, i) => "ab"[(bits >> i) & 1]).join(""));
    return out;
  };
  const haystacks = words(9).map((h) => [h, encoder.encode(h)] as const);
  for (const n of words(4)) {
    const needle = encoder.encode(n);
    for (const [h, bytes] of haystacks) {
      assert.equal(index(bytes, 0, h.length, needle, 0, n.length), h.indexOf(n), `${n} in ${h}`);
      assert.equal(lastIndex(bytes, 0, h.length, needle, 0, n.length), h.lastIndexOf(n), `the last ${n} in ${h}`);
    }
  }
});

test("a double parses to the nearest, and one past the largest does not", () => {
  // 2^1024 - 2^970, the least decimal that rounds past the largest finite double.
  const most = String(2n ** 1024n - 2n ** 970n);
  const head = most.slice(0, 308);
  for (const s of [`0.${most}e309`, `0.${head}1e309`, `0.${head}e309`, most, `${most}.0`, `${head}1`, head, `1${head}e-1`, `000${most.slice(0, 30)}e278`, "1e309", "1e308", "0e999999999999", "1e-999999999999", "-1.7976931348623159e308", ".5e1"]) {
    const want = Number(s);
    const bytes = encoder.encode(s);
    assert.equal(parseDouble(bytes, 0, bytes.length), Number.isFinite(want) ? want : undefined, s.slice(0, 40));
  }
});

test("a pattern matches what RegExp does", () => {
  const patterns = ["[a-z0-9.]+", "^[a-z0-9.]+$", "[^a-c]", "^[^a-c]*$", "[α-ωa-c]x", "\\bfoo\\b", "\\Bo", "a|b|", "(a|ab)(c|bcd)$", "x*y", "^$", "[!-/]{2}", "é+", "(?:aa)+b"];
  const subjects = ["", "a", "abc", "abcd", "foo", "a foo.", "food", "!!", "!a!", "A", "ωx", "αy", "bx", "ééé", "xxxy", "aab", "aaab", "Zoë.1", "\u{1f41f}", "a\u{1f41f}x"];
  const rules = patterns.map((p, i) => ({ id: `p${i}`, expression: `this.matches('${p.replaceAll("\\", "\\\\")}')` }));
  const { regexes } = bundlesOf(build(JSON.stringify({ $schema: "laze:schema", $package: "example:patterns", s: { $type: "string", $rules: rules } }))).programs[0]!;
  assert.equal(regexes.length, patterns.length);
  const found = patterns.map((p) => new RegExp(p, "u"));
  for (const [i, re] of regexes.entries()) {
    // What one match leaves in the scratch does not change the next.
    const scratch = new Uint32Array(scratchWords(re.code.length / 2));
    for (const s of subjects) {
      const bytes = encoder.encode(s);
      assert.equal(matchRegex(re, bytes, 0, bytes.length, scratch), found[i]!.test(s), `${patterns[i]} in ${JSON.stringify(s)}`);
    }
  }
});
