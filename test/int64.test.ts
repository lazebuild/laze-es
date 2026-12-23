// The word arithmetic of src/int64.ts against bigint: every pair of an edge set, then seeded
// random pairs biased to the edges.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as w from "../src/int64.ts";

const M64 = (1n << 64n) - 1n;
const edges = [0n, 1n, 2n, 10n, (1n << 31n) - 1n, 1n << 31n, (1n << 31n) + 1n, (1n << 32n) - 1n, 1n << 32n, (1n << 32n) + 1n];
for (const e of [(1n << 53n) - 1n, 1n << 53n, (1n << 53n) + 1n, (1n << 62n), (1n << 63n) - 1n]) edges.push(e);
const ints = [...edges, ...edges.map((e) => -e), -(1n << 63n)];
const uints = [...edges, 1n << 63n, (1n << 63n) + 1n, M64 - 1n, M64];

function words(x: bigint): w.Words {
  const u = BigInt.asUintN(64, x);
  return { lo: Number(u & 0xffffffffn), hi: Number(u >> 32n) };
}

function int(v: w.Words): bigint {
  return BigInt.asIntN(64, (BigInt(v.hi) << 32n) | BigInt(v.lo));
}

function uint(v: w.Words): bigint {
  return (BigInt(v.hi) << 32n) | BigInt(v.lo);
}

// A seeded xorshift, so a failure reproduces.
let seed = 0x9e3779b9;
function rand32(): number {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed >>> 0;
}

function randomOf(set: bigint[], signed: boolean): bigint {
  const r = rand32() % 4;
  if (r === 0) return set[rand32() % set.length]!;
  const bits = (BigInt(rand32()) << 32n) | BigInt(rand32());
  const shift = BigInt(rand32() % 64);
  const v = bits >> shift;
  return signed ? BigInt.asIntN(64, rand32() & 1 ? -v : v) : BigInt.asUintN(64, v);
}

function check(signed: boolean, x: bigint, y: bigint): void {
  const wrap = signed ? (v: bigint) => BigInt.asIntN(64, v) : (v: bigint) => BigInt.asUintN(64, v);
  const read = signed ? int : uint;
  const fits = (v: bigint) => wrap(v) === v;
  const out = { lo: 0, hi: 0 };
  const ctx = `${signed ? "int" : "uint"} ${x} ${y}`;
  for (const [name, f, want] of [
    ["add", w.add, x + y],
    ["sub", w.sub, x - y],
    ["mul", w.mul, x * y],
  ] as const) {
    const ok = f(out, words(x), words(y), !signed);
    assert.equal(ok, fits(want), `${name} ${ctx}`);
    if (ok) assert.equal(read(out), want, `${name} ${ctx}`);
  }
  if (y !== 0n && !(signed && x === -(1n << 63n) && y === -1n)) {
    w.div(out, words(x), words(y), !signed, false);
    assert.equal(read(out), x / y, `div ${ctx}`);
    w.div(out, words(x), words(y), !signed, true);
    assert.equal(read(out), x % y, `mod ${ctx}`);
  }
  const c = x < y ? -1 : x > y ? 1 : 0;
  assert.equal(signed ? w.cmpInt(words(x), words(y)) : w.cmpUint(words(x), words(y)), c, `cmp ${ctx}`);
}

function convert(signed: boolean, x: bigint): void {
  const d = signed ? w.intToDouble(words(x)) : w.uintToDouble(words(x));
  assert.equal(d, Number(x), `to double ${x}`);
  const buf = new Uint8Array(24);
  const end = w.format(buf, 0, words(x), !signed);
  const text = new TextDecoder().decode(buf.subarray(0, end));
  assert.equal(text, String(x), `format ${x}`);
  const out = { lo: 0, hi: 0 };
  assert.ok((signed ? w.parseInt : w.parseUint)(out, buf, 0, end), `parse ${x}`);
  assert.equal((signed ? int : uint)(out), x, `parse ${x}`);
  if (signed && x !== -(1n << 63n)) {
    assert.ok(w.neg(out, words(x)));
    assert.equal(int(out), -x);
  }
}

test("ints and uints: every pair of the edges", () => {
  for (const x of ints) for (const y of ints) check(true, x, y);
  for (const x of uints) for (const y of uints) check(false, x, y);
});

test("ints and uints: seeded random pairs", () => {
  for (let i = 0; i < 200_000; i++) {
    check(true, randomOf(ints, true), randomOf(ints, true));
    check(false, randomOf(uints, false), randomOf(uints, false));
  }
});

test("conversions to double, decimal text and back", () => {
  for (const x of ints) convert(true, x);
  for (const x of uints) convert(false, x);
  for (let i = 0; i < 100_000; i++) {
    convert(true, randomOf(ints, true));
    convert(false, randomOf(uints, false));
  }
});

test("doubles to words", () => {
  const out = { lo: 0, hi: 0 };
  for (const d of [0, -0, 1, -1, 2 ** 53, -(2 ** 53), 2 ** 63 - 1024, -(2 ** 63), 2 ** 64 - 2048, 4294967296.0, -4294967296.0, -4294967297.0]) {
    w.setDouble(out, d);
    const want = BigInt(d === 0 ? 0 : d);
    assert.equal(d < 0 ? int(out) : uint(out), want, `${d}`);
  }
  assert.ok(!w.parseUint(out, new TextEncoder().encode("18446744073709551616"), 0, 20));
  assert.ok(!w.parseInt(out, new TextEncoder().encode("9223372036854775808"), 0, 19));
  assert.ok(w.parseInt(out, new TextEncoder().encode("-9223372036854775808"), 0, 20));
  assert.equal(int(out), -(1n << 63n));
  assert.ok(!w.parseUint(out, new Uint8Array(), 0, 0));
  assert.ok(!w.parseInt(out, new TextEncoder().encode("+"), 0, 1));
});
