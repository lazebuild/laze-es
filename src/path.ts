// The paths of a check (laze spec/rules.md Paths), from its frames.
import { escapeToken } from "./codec/pointer.ts";
import {
  NODE_JSON_NAMES,
  NODE_JSON_REST,
  NODE_KIND_BOOL,
  NODE_KIND_BOX,
  NODE_KIND_CHAR,
  NODE_KIND_STRING,
} from "./gen/layout.consts.ts";
import * as w from "./int64.ts";
import { OPTION_U32 } from "./linked.ts";
import type { Bundles } from "./load.ts";
import { encodeRune } from "./utf8.ts";

// The steps from a value to a value inside it.
/** No step. */
export const STEP_SAME = 0;
/** A record's field, by its JSON name. */
export const STEP_FIELD = 1;
/** An item of a tuple or an element of a list, by its index. */
export const STEP_INDEX = 2;
/** A case, by its JSON name. */
export const STEP_CASE = 3;
/** An entry of a map, by its key. */
export const STEP_KEY = 4;
/** The frame of a rule's func. */
export const STEP_RULE = 5;

/**
 * A frame of a check: where its caller goes on, the bundle whose program runs in it, and its value with
 * the step to it (laze spec/program.md Checks). A rule's frame has no value of its own.
 */
export class CheckFrame {
  fn = 0;
  pc = 0;
  base = 0;
  sp = 0;
  bundle = 0;
  /** The value's data node and offset. An option's payload or a box's target replaces them. */
  node = 0;
  off = 0;
  step = STEP_SAME;
  /** The index of the field, item, case or element that the step is to. */
  index = 0;
  /** The value's offset when the frame was made, where a key step reads its key. */
  at = 0;
  /** The next element or entry that each checks, or in a rule's frame the rule. */
  next = 0;
  /** Whether local 0 holds the value. */
  read = false;
}

/** The text of a step, `bytes[start:start + length]`. */
const token: { bytes: Uint8Array; start: number; length: number } = { bytes: new Uint8Array(0), start: 0, length: 0 };

/** Holds the text of an index or of a key that is not a string. */
const digits = new Uint8Array(24);
const word: w.Words = { lo: 0, hi: 0 };

function digitsToken(unsigned: boolean): void {
  token.bytes = digits;
  token.start = 0;
  token.length = w.format(digits, 0, word, unsigned);
}

/**
 * Sets `token` to what frame f, just below `above`, adds to a path after a `/`, unescaped. It returns
 * false if it adds nothing. A field of a map's entry adds nothing, as the entry's key did, and neither
 * does the field that holds a record's other members.
 */
function step(b: Bundles, above: CheckFrame, f: CheckFrame, mem: DataView): boolean {
  if (above.step === STEP_KEY || f.step === STEP_SAME || f.step === STEP_RULE) return false;
  if (f.step === STEP_KEY) key(b, b.elem(above.node), f.at, mem);
  else if (f.step === STEP_INDEX) {
    word.lo = f.index;
    word.hi = 0;
    digitsToken(true);
  } else {
    const { data } = b.linked[b.owner[above.node]!]!;
    const json = b.json[above.node]!;
    if (f.step === STEP_FIELD && data.getUint8(json + NODE_JSON_REST) !== 0 && data.getUint32(json + NODE_JSON_REST + OPTION_U32, true) === f.index) return false;
    const at = data.getUint32(json + NODE_JSON_NAMES, true) + 8 * f.index;
    setString(data, at);
  }
  return true;
}

function setString(d: DataView, at: number): void {
  token.bytes = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  token.start = d.getUint32(at, true);
  token.length = d.getUint32(at + 4, true);
}

/** Sets `token` to the text of the key of the entry of data node g at off: a string's bytes, or the decimal text of a number, or true or false. */
function key(b: Bundles, g: number, off: number, mem: DataView): void {
  for (; b.kind[g] === NODE_KIND_BOX; g = b.elem(g)) off = mem.getUint32(off, true);
  off += b.fieldOffset(g, 0);
  g = b.fieldType(g, 0);
  for (; b.kind[g] === NODE_KIND_BOX; g = b.elem(g)) off = mem.getUint32(off, true);
  const kind = b.kind[g]!;
  if (kind === NODE_KIND_STRING) {
    setString(mem, off);
    return;
  }
  w.readInt(mem, off, b.size[g]!, w.isSigned(kind), word);
  digitsToken(!w.isSigned(kind));
  if (kind === NODE_KIND_BOOL) token.length = new TextEncoder().encodeInto(word.lo === 0 ? "false" : "true", digits).written;
  else if (kind === NODE_KIND_CHAR) token.length = encodeRune(digits, 0, word.lo);
}

/** The bytes of the path that the first n of `frames` lead to, before its ~ and / are escaped. It reads the length of each step's text and not its bytes. */
export function pathBytes(b: Bundles, frames: readonly CheckFrame[], n: number, mem: DataView): number {
  let bytes = 0;
  for (let i = 1; i < n; i++) if (step(b, frames[i - 1]!, frames[i]!, mem)) bytes += 1 + token.length;
  return bytes;
}

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** The RFC 6901 pointer that the first n of `frames` lead to. */
export function pathOf(b: Bundles, frames: readonly CheckFrame[], n: number, mem: DataView): string {
  let path = "";
  for (let i = 1; i < n; i++) {
    if (step(b, frames[i - 1]!, frames[i]!, mem)) path += `/${escapeToken(decoder.decode(token.bytes.subarray(token.start, token.start + token.length)))}`;
  }
  return path;
}
