// What a render writes (laze spec/program.md Templates): its output through the escapers, its JSON
// holes, and the reports of its filters.
import type { View } from "./arena.ts";
import { TOO_LARGE } from "./codec/encode.ts";
import { append, appendJSONString, appendScript, jsonStringLength, length, most, Out, quote, scriptLength } from "./escape.ts";
import {
  BUILTIN_TO_DOUBLE,
  BUILTIN_TO_INT,
  BUILTIN_TO_UINT,
  ERROR_CASE_UNSET,
  ERROR_COMPARE_DEPTH,
  ERROR_CONVERSION,
  ERROR_DIVISION_BY_ZERO,
  ERROR_INDEX_OUT_OF_BOUNDS,
  ERROR_INDEX_OUT_OF_RANGE,
  ERROR_INT_OVERFLOW,
  ERROR_MODULUS_BY_ZERO,
  ERROR_NO_SUCH_KEY,
  ERROR_NONE_DEREFERENCE,
  ERROR_SUBSTRING_RANGE,
  ERROR_UINT_OVERFLOW,
  ESCAPER_JSON,
  ESCAPER_VERBATIM,
} from "./gen/program.consts.ts";
import * as w from "./int64.ts";
import { JsonEncoder } from "./json/encode.ts";
import { appendInt, floatText } from "./json/num.ts";
import type { Sink, Values } from "./link.ts";
import { STOP_ARENA, STOP_REFUSED, STOP_RENDER, type Machine } from "./machine.ts";
import {
  isMapKind,
  KIND_BOOL,
  KIND_DOUBLE,
  KIND_ERROR,
  KIND_INT,
  KIND_LIST_BUILT,
  KIND_LIST_MEM,
  KIND_MAP_BUILT,
  KIND_MAP_MEM,
  KIND_NONE,
  KIND_OBJECT,
  KIND_STR,
  KIND_UINT,
  memOf,
  set,
  Slot,
  SPACE_TEXT,
} from "./slot.ts";
import { formatDouble } from "./strings.ts";
import { validatorOf } from "./validate.ts";

/** The most bytes of one write of a render to its sink of output. */
export const CHUNK = 16 << 10;

/** The mark of a define call that writes into the output. */
const STREAMED = -1;

// What put writes beside the escapers: JSON text through the script escapes, and a string as JSON
// through them.
const WRITE_SCRIPT = ESCAPER_JSON + 1;
const WRITE_JSON_STRING = ESCAPER_JSON + 2;

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const COMMA = Uint8Array.of(44);
const COLON = Uint8Array.of(58);
const ENDS = { list: Uint8Array.of(93), map: Uint8Array.of(125) };

/** The reports of a set's holes, by the func and pc of their emit. */
export type Holes = ReadonlyMap<number, ReadonlyMap<number, View>>;

/** Where a render writes, and what it has written. */
export class Render {
  readonly #m: Machine;
  /** The pending bytes of the output, then those of each open define call that is a value. */
  readonly out = new Out();
  sink!: Sink;
  /** The sink of reports, or undefined for a set of text. */
  reports: Values | undefined;
  holes!: Holes;
  /** The most bytes of output, and the bytes of it so far. */
  output = 0;
  written = 0;
  /** The define calls open whose output is held, as a value. */
  held = 0;
  readonly #encoder = new JsonEncoder(true);
  /** The text of a number, with its quotes. */
  readonly #text = new Out();
  readonly #value = new Slot();

  constructor(m: Machine) {
    this.#m = m;
  }

  /** Readies a render. */
  start(sink: Sink, reports: Values | undefined, holes: Holes): void {
    this.sink = sink;
    this.reports = reports;
    this.holes = holes;
    this.out.len = 0;
    this.output = 0;
    this.written = 0;
    this.held = 0;
  }

  /** Marks where the output of a define call starts, which writes into the output with `stream`, and otherwise is a value. */
  open(stream: boolean): number {
    if (stream) return STREAMED;
    this.held++;
    return this.out.len;
  }

  /** Ends the define call that open gave `mark`, and sets out to its result: what it wrote, or "" if that is in the output. */
  close(mark: number, out: Slot): boolean {
    const m = this.#m;
    if (mark === STREAMED) {
      set(out, KIND_STR, 0, 0, SPACE_TEXT);
      return true;
    }
    this.held--;
    const n = this.out.len - mark;
    // Its bytes were paid for as they were written.
    if (!m.alloc(8) || !m.room(n)) return false;
    m.texts.set(this.out.buf.subarray(mark, mark + n), m.textsLen);
    m.take(n, out);
    this.out.len = mark;
    return true;
  }

  /** Writes the full pieces of the output, and with all the rest too, unless a call that is a value is writing. */
  flush(all: boolean): boolean {
    const { out } = this;
    if (this.held > 0 || (!all && out.len < CHUNK)) return true;
    let at = 0;
    try {
      for (; out.len - at >= CHUNK || (all && at < out.len); at = Math.min(at + CHUNK, out.len)) this.sink(out.buf.subarray(at, Math.min(at + CHUNK, out.len)));
    } catch (e) {
      return this.refuse(e);
    }
    out.buf.copyWithin(0, at, out.len);
    out.len -= at;
    return true;
  }

  /** Stops the run for the error of a sink. */
  refuse(error: unknown): boolean {
    this.#m.stop = STOP_REFUSED;
    this.#m.error = error;
    return false;
  }

  /** Stops the run with message. */
  #stop(message: string): boolean {
    this.#m.stop = STOP_RENDER;
    this.#m.message = message;
    return false;
  }

  /** Stops the run for the error e. */
  fail(e: Slot): boolean {
    return this.#stop(errorText(this.#m, e));
  }

  /** The error of output past its limit. */
  get larger(): string {
    return `the output is larger than ${this.output} bytes`;
  }

  /**
   * Pays for n bytes about to be written, against the output limit, or against the bytes counter in a
   * call that is a value, whose output is counted where it is written.
   */
  #pay(n: number): boolean {
    if (this.held > 0) return this.#m.alloc(n);
    if (this.written + n > this.output) return this.#stop(this.larger);
    this.written += n;
    return true;
  }

  /**
   * Writes s[start:end] through `how` to the output, and pays for it before it is written. It is measured
   * first unless the most it may write fits both what is left and the work arena. It sets `filtered`.
   */
  #put(how: number, s: Uint8Array, start: number, end: number): boolean {
    const m = this.#m;
    const { out } = this;
    const left = this.held > 0 ? m.limits.bytes - m.bytes : this.output - this.written;
    const bound = most(how, end - start);
    if (bound > left || bound > m.rest) {
      const n = how === WRITE_SCRIPT ? scriptLength(s, start, end) : how === WRITE_JSON_STRING ? jsonStringLength(s, start, end) : length(how, s, start, end);
      if ((bound > left && !this.#pay(n)) || !m.fits(n)) return false;
    }
    const from = out.len;
    if (how === WRITE_SCRIPT) appendScript(out, s, start, end);
    else if (how === WRITE_JSON_STRING) appendJSONString(out, s, start, end, true);
    else this.#filtered = append(out, how, s, start, end);
    return bound > left || this.#pay(out.len - from);
  }

  /** Whether the last put replaced its value by a filter. */
  #filtered = false;

  /** Writes the string constant s, and pays a step per 64 of its bytes. */
  text(s: Slot): boolean {
    const m = this.#m;
    if (!m.payBytes(s.a)) return false;
    const start = m.textStart(s);
    return this.#put(ESCAPER_VERBATIM, m.text(s, m.ib0), start, start + s.a) && this.flush(false);
  }

  /** Writes v through escaper esc, at pc of func fn. */
  emit(esc: number, v: Slot, fn: number, pc: number): boolean {
    const m = this.#m;
    if (v.kind === KIND_ERROR) return this.fail(v);
    if (esc === ESCAPER_JSON) return this.#json(v);
    let ok: boolean;
    if (v.kind === KIND_STR) {
      if (!m.payBytes(v.a)) return false;
      const start = m.textStart(v);
      ok = this.#put(esc, m.text(v, m.ib0), start, start + v.a);
    } else ok = this.#put(esc, m.digits, 0, w.format(m.digits, 0, v, v.kind === KIND_UINT));
    if (!ok) return false;
    if (this.#filtered && this.reports !== undefined) {
      try {
        this.reports(this.holes.get(fn)!.get(pc)!);
      } catch (e) {
        return this.refuse(e);
      }
    }
    return this.flush(false);
  }

  /** Writes s, JSON text, through the script escapes, and writes the full pieces. */
  #putJSON(s: Uint8Array, n: number): boolean {
    return this.#put(WRITE_SCRIPT, s, 0, n) && this.flush(false);
  }

  #putString(s: Slot): boolean {
    const m = this.#m;
    if (!m.payBytes(s.a)) return false;
    const start = m.textStart(s);
    return this.#put(WRITE_JSON_STRING, m.text(s, m.ib0), start, start + s.a) && this.flush(false);
  }

  /**
   * Writes a JSON hole: v, not an error, as compact JSON (laze spec/json.md) through the script escapes,
   * a value of the walk at a time. Each value pays a step, then stops with its own error, then a string
   * or an object pays its bytes, then it pays for what it writes and writes it. The walk is inside at
   * most 512 lists and maps, as the checker gives a hole's value at most that many levels.
   */
  #json(v: Slot): boolean {
    const m = this.#m;
    m.nframes = 0;
    const next = this.#value;
    if (!m.pay(1) || !this.#jsonValue(v)) return false;
    while (m.nframes > 0) {
      const f = m.frames[m.nframes - 1]!;
      const s = f.x;
      const i = f.i;
      const map = isMapKind(s.kind);
      if (i === s.a) {
        m.nframes--;
        if (!this.#putJSON(map ? ENDS.map : ENDS.list, 1)) return false;
        continue;
      }
      f.i++;
      if (i > 0 && !this.#putJSON(COMMA, 1)) return false;
      if (map) {
        m.key(s, i, next);
        if (next.kind === KIND_STR ? !this.#putString(next) : !this.#putScalar(next, true)) return false;
        if (!this.#putJSON(COLON, 1)) return false;
      }
      if (!m.pay(1) || !(map ? m.value(s, i, next) : m.item(s, i, next)) || !this.#jsonValue(next)) return false;
    }
    return true;
  }

  /** Writes none, a bool or a number, a map's key in quotes. */
  #putScalar(s: Slot, key: boolean): boolean {
    const t = this.#text;
    t.len = 0;
    if (key) t.byte(34);
    if (s.kind === KIND_NONE) t.ascii("null");
    else if (s.kind === KIND_BOOL) t.ascii(s.lo !== 0 ? "true" : "false");
    else if (s.kind === KIND_DOUBLE) t.ascii(floatText(s.d, 64));
    else if (key) {
      t.grow(21);
      t.len = w.format(t.buf, t.len, s, s.kind === KIND_UINT);
    } else appendInt(t, s, s.kind === KIND_UINT);
    if (key) t.byte(34);
    return this.#putJSON(t.buf, t.len);
  }

  /** Writes one value of the walk: a scalar or object, or a list or map opened. An optional is its value, or null for none. */
  #jsonValue(s: Slot): boolean {
    const m = this.#m;
    switch (s.kind) {
      case KIND_STR:
        return this.#putString(s);
      case KIND_OBJECT:
        return this.#object(s);
      case KIND_LIST_MEM:
      case KIND_LIST_BUILT:
      case KIND_MAP_MEM:
      case KIND_MAP_BUILT:
        this.#text.len = 0;
        this.#text.byte(isMapKind(s.kind) ? 123 : 91);
        return m.pushFrame(s) && this.#putJSON(this.#text.buf, 1);
      case KIND_ERROR:
        return this.fail(s);
      case KIND_DOUBLE:
        if (!Number.isFinite(s.d)) return this.#stop("JSON has no NaN or infinity");
    }
    return this.#putScalar(s, false);
  }

  /** Writes an object. Its text is measured first, which gives the object's own error, and written once the object has paid its bytes and its text's. */
  #object(s: Slot): boolean {
    const m = this.#m;
    const { b } = m;
    const k = memOf(s);
    const mem = m.mems[k]!;
    const n = this.#encoder.length(b, s.a, mem, s.lo, m.rest);
    if (typeof n === "string") {
      if (n !== TOO_LARGE) return this.#stop(`can't write JSON: ${n}`);
      m.stop = STOP_ARENA;
      return false;
    }
    const { linked, index } = b.typeOf(s.a);
    const size = validatorOf(m.work).value(linked, index, mem, s.lo);
    if (!m.payBytes(size) || !this.#pay(n) || !m.fits(n)) return false;
    this.#encoder.append(this.out, b, s.a, mem, s.lo, m.rest);
    return this.flush(false);
  }
}

/** The text of the error e (laze spec/program.md Errors). */
function errorText(m: Machine, e: Slot): string {
  const text = (s: Slot): string => {
    const start = m.textStart(s);
    return decoder.decode(m.text(s, m.ib0).subarray(start, start + s.a));
  };
  const number = (s: Slot, unsigned: boolean): string => decoder.decode(m.digits.subarray(0, w.format(m.digits, 0, s, unsigned)));
  switch (e.mark) {
    case ERROR_DIVISION_BY_ZERO:
      return "division by zero";
    case ERROR_MODULUS_BY_ZERO:
      return "modulus by zero";
    case ERROR_INT_OVERFLOW:
      return "integer overflow";
    case ERROR_UINT_OVERFLOW:
      return "unsigned integer overflow";
    case ERROR_INDEX_OUT_OF_BOUNDS:
      return `index out of bounds: ${number(e, false)}`;
    case ERROR_NO_SUCH_KEY: {
      // The key is the error's detail.
      let key = "value";
      if (e.somes === KIND_BOOL) key = String(e.lo !== 0);
      else if (e.somes === KIND_INT || e.somes === KIND_UINT) key = number(e, e.somes === KIND_UINT);
      else if (e.somes === KIND_DOUBLE) key = decoder.decode(m.digits.subarray(0, formatDouble(m.digits, e.d)));
      else if (e.somes === KIND_STR) key = text(e);
      return `no such key: ${key}`;
    }
    case ERROR_CASE_UNSET: {
      const name = (i: number): string => quote(text(m.b.name(e.hi, i)));
      return `case ${name(e.a)} isn't set, the value is ${name(e.lo)}`;
    }
    case ERROR_NONE_DEREFERENCE:
      return "optional.none() dereference";
    case ERROR_CONVERSION: {
      const to = e.a === BUILTIN_TO_INT ? "int" : e.a === BUILTIN_TO_UINT ? "uint" : e.a === BUILTIN_TO_DOUBLE ? "double" : "bool";
      return `type conversion error from 'string' to '${to}'`;
    }
    case ERROR_COMPARE_DEPTH:
      return "values nest too deeply to compare";
    case ERROR_INDEX_OUT_OF_RANGE:
      return `index out of range: ${number(e, false)}`;
    case ERROR_SUBSTRING_RANGE: {
      // The end is in 48 bits, two's complement.
      const end = e.somes * 2 ** 32 + e.a;
      return `invalid substring range. start: ${number(e, false)}, end: ${end >= 2 ** 47 ? end - 2 ** 48 : end}`;
    }
  }
  throw new Error(`laze: no error ${e.mark}`);
}
