// Numbers as laze's JSON mapping writes them (laze spec/json.md), for the JSON encoder and a
// template's JSON holes.

import type { Out } from "../escape.ts";
import * as w from "../int64.ts";

/** Appends x as a number if it is at most 2^53 - 1 in magnitude, and otherwise as a string. */
export function appendInt(out: Out, x: w.Words, unsigned: boolean): void {
  const safe = isSafe(x, unsigned);
  if (!safe) out.byte(34);
  appendDigits(out, x, unsigned);
  if (!safe) out.byte(34);
}

export function appendDigits(out: Out, x: w.Words, unsigned: boolean): void {
  out.grow(20);
  out.len = w.format(out.buf, out.len, x, unsigned);
}

/** Whether x is at most 2^53 - 1 in magnitude. */
export function isSafe(x: w.Words, unsigned: boolean): boolean {
  if (unsigned || x.hi < 0x80000000) return x.hi < 0x200000;
  // The least is -2^53 + 1, the bits after those of -2^53.
  return x.hi >= 0xffe00000 && (x.hi > 0xffe00000 || x.lo > 0);
}

const scratch = new Float32Array(1);
const scratchBits = new Uint32Array(scratch.buffer);

/** The least normal float32. Two decimals of at most 6 digits never read back as the same float32 from here up. */
const MIN_NORMAL = 2 ** -126;

/**
 * The text of x as ECMAScript's Number::toString writes it for its width, 32 or 64 bits, or a
 * quoted string for NaN or an infinity. A float32 is written with the fewest digits that read back
 * as it, the nearest of them to it, as for a double.
 */
export function floatText(x: number, bits: 32 | 64): string {
  if (x !== x) return `"NaN"`;
  if (x === Infinity) return `"Infinity"`;
  if (x === -Infinity) return `"-Infinity"`;
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  if (bits === 64) return String(x);
  scratch[0] = x;
  const power = (scratchBits[0]! & 0x7fffff) === 0;
  const sign = Math.sign(x);
  // toPrecision(p) is the decimal of p digits nearest x, so the first p that reads back is the
  // shortest. From 6 digits on it finds a shorter one too, with zeros after it. 9 always read back.
  for (let p = x * sign < MIN_NORMAL ? 1 : 6; p <= 9; p++) {
    const d = Number(x.toPrecision(p));
    if (Math.fround(d) === x) {
      const down = tiesDown(x, p) ? beside(d, p, -sign) : d;
      return String(Math.fround(down) === x ? down : d);
    }
    // The floats below a power of two are half as far apart as those above it, so the decimal next
    // above it may read back where the nearest, below it, doesn't.
    if (power && d * sign < x * sign) {
      const up = beside(d, p, sign);
      if (Math.fround(up) === x) return String(up);
    }
  }
  throw new Error("laze: a float32 without 9 digits that read back");
}

/** The decimal of p digits d with n added to its last digit. */
function beside(d: number, p: number, n: number): number {
  const [digits, e] = d.toExponential(p - 1).split("e") as [string, string];
  return Number(`${Number(digits.replace(".", "")) + n}e${Number(e) - p + 1}`);
}

/**
 * Whether x is halfway between two decimals of p digits, of which the one nearer zero is even.
 * toPrecision gives the other, and Go's shortest formatting the even one.
 */
function tiesDown(x: number, p: number): boolean {
  const near = x.toExponential(p);
  const end = near.indexOf("e");
  if (near[end - 1] !== "5" || Number(near[end - 2] === "." ? near[end - 3] : near[end - 2]) % 2 !== 0) return false;
  return x.toExponential(99).startsWith(near.slice(0, end) + "0".repeat(99 - p));
}
