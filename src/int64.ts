// 64-bit integers as two 32-bit words, `lo` and `hi`, each held as an unsigned number from 0 to
// 2^32 - 1. An int is the two's complement of the words, and a uint is their plain value. Every
// operation is exact and allocates nothing (laze spec/program.md Values).

/** A 64-bit integer as two unsigned 32-bit words. */
export interface Words {
  lo: number;
  hi: number;
}

const TWO32 = 4294967296;
const TWO53 = 9007199254740992;

/** The int `w` as a double, rounded to nearest, ties to even. */
export function intToDouble(w: Words): number {
  return (w.hi | 0) * TWO32 + w.lo;
}

/** The uint `w` as a double, rounded to nearest, ties to even. */
export function uintToDouble(w: Words): number {
  return w.hi * TWO32 + w.lo;
}

/** Sets `out` to the integer `d`, which has no fraction and lies in [-2^63, 2^64). */
export function setDouble(out: Words, d: number): void {
  const hi = Math.floor(d / TWO32);
  out.lo = d - hi * TWO32;
  out.hi = hi >>> 0;
}

/** Sets `out` to the int `n`, a safe integer. */
export function setInt(out: Words, n: number): void {
  setDouble(out, n);
}

/** Whether the int `w` is a safe integer, from -(2^53 - 1) to 2^53 - 1. */
function intIsSafe(w: Words): boolean {
  const h = w.hi | 0;
  return h >= -0x200000 && h < 0x200000 && !(h === -0x200000 && w.lo === 0);
}

/** Orders two ints. */
export function cmpInt(x: Words, y: Words): number {
  const a = x.hi | 0;
  const b = y.hi | 0;
  if (a !== b) return a < b ? -1 : 1;
  return x.lo === y.lo ? 0 : x.lo < y.lo ? -1 : 1;
}

/** Orders two uints. */
export function cmpUint(x: Words, y: Words): number {
  if (x.hi !== y.hi) return x.hi < y.hi ? -1 : 1;
  return x.lo === y.lo ? 0 : x.lo < y.lo ? -1 : 1;
}

/** Whether the int `w` is negative. */
function isNeg(w: Words): boolean {
  return w.hi >= 0x80000000;
}

/** Sets `out` to x + y, reporting false on overflow, as ints or with `unsigned` as uints. */
export function add(out: Words, x: Words, y: Words, unsigned: boolean): boolean {
  let lo = x.lo + y.lo;
  const carry = lo >= TWO32 ? 1 : 0;
  lo -= carry * TWO32;
  const sum = x.hi + y.hi + carry;
  const hi = sum >>> 0;
  const ok = unsigned ? sum < TWO32 : ((~(x.hi ^ y.hi) & (x.hi ^ hi)) >>> 31) === 0;
  out.lo = lo;
  out.hi = hi;
  return ok;
}

/** Sets `out` to x - y, reporting false on overflow, as ints or with `unsigned` as uints. */
export function sub(out: Words, x: Words, y: Words, unsigned: boolean): boolean {
  let lo = x.lo - y.lo;
  const borrow = lo < 0 ? 1 : 0;
  lo += borrow * TWO32;
  const diff = x.hi - y.hi - borrow;
  const hi = diff >>> 0;
  const ok = unsigned ? diff >= 0 : (((x.hi ^ y.hi) & (x.hi ^ hi)) >>> 31) === 0;
  out.lo = lo;
  out.hi = hi;
  return ok;
}

/** Sets `out` to -x, an int, reporting false for -2^63. */
export function neg(out: Words, x: Words): boolean {
  if (x.hi === 0x80000000 && x.lo === 0) return false;
  const lo = (TWO32 - x.lo) % TWO32;
  const hi = (~x.hi + (lo === 0 ? 1 : 0)) >>> 0;
  out.lo = lo;
  out.hi = hi;
  return true;
}

// Scratch for products and quotients: four 16-bit limbs of each operand, eight of the product.
const la = new Uint32Array(4);
const lb = new Uint32Array(4);
const lp = new Uint32Array(8);
const mag = { lo: 0, hi: 0 };
const mag2 = { lo: 0, hi: 0 };

function limbs(l: Uint32Array, w: Words): void {
  l[0] = w.lo & 0xffff;
  l[1] = w.lo >>> 16;
  l[2] = w.hi & 0xffff;
  l[3] = w.hi >>> 16;
}

/** Sets out to the low 64 bits of the uint product x * y, reporting whether the high 64 are 0. */
function mulUnsigned(out: Words, x: Words, y: Words): boolean {
  limbs(la, x);
  limbs(lb, y);
  lp.fill(0);
  for (let i = 0; i < 4; i++) {
    let carry = 0;
    for (let j = 0; j < 4; j++) {
      const t = la[i]! * lb[j]! + lp[i + j]! + carry;
      lp[i + j] = t & 0xffff;
      carry = Math.floor(t / 65536);
    }
    lp[i + 4] = carry;
  }
  out.lo = lp[0]! + lp[1]! * 65536;
  out.hi = lp[2]! + lp[3]! * 65536;
  return lp[4] === 0 && lp[5] === 0 && lp[6] === 0 && lp[7] === 0;
}

/** Sets `out` to x * y, reporting false on overflow, as ints or with `unsigned` as uints. */
export function mul(out: Words, x: Words, y: Words, unsigned: boolean): boolean {
  if (unsigned) return mulUnsigned(out, x, y);
  if (intIsSafe(x) && intIsSafe(y)) {
    const p = intToDouble(x) * intToDouble(y);
    if (Math.abs(p) < TWO53) {
      setDouble(out, p === 0 ? 0 : p);
      return true;
    }
  }
  const nx = isNeg(x);
  const ny = isNeg(y);
  abs(mag, x);
  abs(mag2, y);
  const fits = mulUnsigned(out, mag, mag2);
  if (!fits) return false;
  if (nx !== ny) {
    // At most 2^63 in magnitude.
    if (out.hi > 0x80000000 || (out.hi === 0x80000000 && out.lo !== 0)) return false;
    if (out.hi !== 0x80000000) neg(out, out);
    return true;
  }
  return out.hi < 0x80000000;
}

/** Sets `out` to the magnitude of the int x, as a uint. */
function abs(out: Words, x: Words): void {
  if (!isNeg(x)) {
    out.lo = x.lo;
    out.hi = x.hi;
    return;
  }
  const lo = (TWO32 - x.lo) % TWO32;
  out.hi = (~x.hi + (lo === 0 ? 1 : 0)) >>> 0;
  out.lo = lo;
}

const rem = { lo: 0, hi: 0 };

/** Sets q to x / y and r to x % y, uints, y not 0, by a shift and subtract long division. */
function divUnsigned(q: Words, r: Words, x: Words, y: Words): void {
  if (x.hi < 0x200000 && y.hi < 0x200000) {
    const a = uintToDouble(x);
    const b = uintToDouble(y);
    const t = Math.floor(a / b);
    const m = a - t * b;
    setDouble(q, t);
    setDouble(r, m);
    return;
  }
  let qlo = 0;
  let qhi = 0;
  let rlo = 0;
  let rhi = 0;
  for (let i = 63; i >= 0; i--) {
    // r = r << 1 | bit i of x
    const bit = i >= 32 ? (x.hi >>> (i - 32)) & 1 : (x.lo >>> i) & 1;
    rhi = ((rhi << 1) | (rlo >>> 31)) >>> 0;
    rlo = ((rlo << 1) | bit) >>> 0;
    if (rhi > y.hi || (rhi === y.hi && rlo >= y.lo)) {
      let lo = rlo - y.lo;
      const borrow = lo < 0 ? 1 : 0;
      lo += borrow * TWO32;
      rhi = (rhi - y.hi - borrow) >>> 0;
      rlo = lo;
      if (i >= 32) qhi = (qhi | (1 << (i - 32))) >>> 0;
      else qlo = (qlo | (1 << i)) >>> 0;
    }
  }
  q.lo = qlo;
  q.hi = qhi;
  r.lo = rlo;
  r.hi = rhi;
}

const quo = { lo: 0, hi: 0 };

/**
 * Sets `out` to x / y, or with `mod` x % y, truncated toward zero, as ints or with `unsigned` as
 * uints. y is not 0, and for ints x / y is not -2^63 / -1.
 */
export function div(out: Words, x: Words, y: Words, unsigned: boolean, mod: boolean): void {
  if (unsigned) {
    divUnsigned(quo, rem, x, y);
    const w = mod ? rem : quo;
    out.lo = w.lo;
    out.hi = w.hi;
    return;
  }
  if (intIsSafe(x) && intIsSafe(y)) {
    const a = intToDouble(x);
    const b = intToDouble(y);
    const t = Math.trunc(a / b);
    const v = mod ? a - t * b : t;
    setDouble(out, v === 0 ? 0 : v);
    return;
  }
  const nx = isNeg(x);
  const ny = isNeg(y);
  abs(mag, x);
  abs(mag2, y);
  divUnsigned(quo, rem, mag, mag2);
  const w = mod ? rem : quo;
  out.lo = w.lo;
  out.hi = w.hi;
  if (mod ? nx : nx !== ny) neg(out, out);
}

// Digits are written backwards into this buffer. A uint has at most 20, and an int a sign and 19.
const digits = new Uint8Array(20);

/**
 * Writes the decimal digits of `w`, an int or with `unsigned` a uint, into `dst` at `at`, and
 * returns the offset past them. `dst` has room for 20 bytes from `at`.
 */
export function format(dst: Uint8Array, at: number, w: Words, unsigned: boolean): number {
  let neg = false;
  if (unsigned) {
    mag.lo = w.lo;
    mag.hi = w.hi;
  } else {
    neg = isNeg(w);
    abs(mag, w);
  }
  let n = 0;
  let hi = mag.hi;
  let lo = mag.lo;
  while (hi !== 0) {
    // Divide the 64-bit value by 10 in two halves: (hi * 2^32 + lo) / 10.
    const qh = Math.floor(hi / 10);
    const t = (hi - qh * 10) * TWO32 + lo;
    const ql = Math.floor(t / 10);
    digits[n++] = 48 + (t - ql * 10);
    hi = qh + Math.floor(ql / TWO32);
    lo = ql % TWO32;
  }
  do {
    const q = Math.floor(lo / 10);
    digits[n++] = 48 + (lo - q * 10);
    lo = q;
  } while (lo !== 0);
  if (neg) dst[at++] = 45;
  while (n > 0) dst[at++] = digits[--n]!;
  return at;
}

/** Sets `out` to the uint `[0-9]+` of `s` from `start` to `end`, reporting false if it is not one or out of range. */
export function parseUint(out: Words, s: Uint8Array, start: number, end: number): boolean {
  let lo = 0;
  let hi = 0;
  for (let i = start; i < end; i++) {
    const c = s[i]!;
    if (c < 48 || c > 57) return false;
    const l = lo * 10 + (c - 48);
    const carry = Math.floor(l / TWO32);
    lo = l - carry * TWO32;
    hi = hi * 10 + carry;
    if (hi >= TWO32) return false;
  }
  out.lo = lo;
  out.hi = hi;
  return end > start;
}

/** Sets `out` to the int `[+-]?[0-9]+` of `s` from `start` to `end`, reporting false if it is not one or out of range. */
export function parseInt(out: Words, s: Uint8Array, start: number, end: number): boolean {
  const neg = end > start && s[start] === 45;
  if (end > start && (s[start] === 43 || s[start] === 45)) start++;
  if (!parseUint(out, s, start, end)) return false;
  if (neg) {
    if (out.hi > 0x80000000 || (out.hi === 0x80000000 && out.lo !== 0)) return false;
    if (out.hi !== 0x80000000) neg_(out);
    return true;
  }
  return out.hi < 0x80000000;
}

function neg_(w: Words): void {
  neg(w, w);
}

/** The value of 1, 2 or 4 little-endian bytes at off. */
export function le(d: DataView, off: number, size: number): number {
  return size === 1 ? d.getUint8(off) : size === 2 ? d.getUint16(off, true) : d.getUint32(off, true);
}

/** Whether a node of kind is a signed integer. */
export function isSigned(kind: number): boolean {
  // The kinds of the integers alternate: s8, u8, s16, u16, up to s64 and u64.
  return kind >= 1 && kind <= 7 && kind % 2 === 1;
}

/** Sets out to the integer of size bytes at off, extended to 64 bits. */
export function readInt(d: DataView, off: number, size: number, signed: boolean, out: Words): void {
  if (size === 8) {
    out.lo = d.getUint32(off, true);
    out.hi = d.getUint32(off + 4, true);
    return;
  }
  const shift = 32 - 8 * size;
  const v = le(d, off, size);
  const x = signed ? (v << shift) >> shift : v;
  out.lo = x >>> 0;
  out.hi = x < 0 ? 0xffffffff : 0;
}
