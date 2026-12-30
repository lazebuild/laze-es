// The calls that a render makes (laze spec/template.md Calls, spec/program.md Host calls).
import { Arena, RESERVED, View } from "./arena.ts";
import { copyTo } from "./copy.ts";
import { TooLargeError, ValidateError } from "./errors.ts";
import { Out, quote } from "./escape.ts";
import {
  NODE_KIND_BOOL,
  NODE_KIND_BOX,
  NODE_KIND_CHAR,
  NODE_KIND_ENUM,
  NODE_KIND_F32,
  NODE_KIND_F64,
  NODE_KIND_FLAGS,
  NODE_KIND_LIST,
  NODE_KIND_MAP,
  NODE_KIND_OPTION,
  NODE_KIND_S16,
  NODE_KIND_S32,
  NODE_KIND_S64,
  NODE_KIND_S8,
  NODE_KIND_STRING,
  NODE_KIND_TRUSTED,
  NODE_KIND_U64,
  NODE_KIND_U8,
} from "./gen/layout.consts.ts";
import { NodeKind } from "./gen/layout.ts";
import * as w from "./int64.ts";
import { le } from "./int64.ts";
import type { Limits } from "./limits.ts";
import { Call, CallError, isScalar, type Arg, type ArgKind, type Implementation, type Scalar, type Sink, type Values } from "./link.ts";
import { NONE, type Bundles } from "./load.ts";
import { decode, MAX_SOMES, STOP_ARENA, STOP_AT, STOP_CALL, STOP_COST, STOP_MEMORY, type Machine } from "./machine.ts";
import { CHUNK, Render } from "./render.ts";
import {
  cp,
  isMapKind,
  isNone,
  KIND_LIST_BUILT,
  KIND_LIST_MEM,
  KIND_MAP_BUILT,
  KIND_MAP_MEM,
  KIND_OBJECT,
  KIND_OPTIONAL,
  KIND_STR,
  KIND_UINT,
  memOf,
  set,
  Slot,
  SPACE_INLINE,
  SPACE_TEXT,
  tag,
} from "./slot.ts";
import { utf8Valid, validatorOf } from "./validate.ts";

/** The most lists and maps, one in another, of an argument that is built, as many as a value nests. */
const MAX_OPEN = 64;

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const scratch = new DataView(new ArrayBuffer(8));

/** A func that a set calls. */
export interface Callee {
  readonly implementation: Implementation;
  /** The member's index in the implementation's interface. */
  readonly member: number;
  /** The global id of each param before its sinks, as the set's interface declares it, and how it passes. */
  readonly params: readonly number[];
  readonly kinds: readonly ArgKind[];
  /** The global id of its result, or NONE for a func that renders, and whether that is a scalar. */
  readonly result: number;
  readonly scalar: boolean;
  /** Its name as an error gives it, such as "site.price". */
  readonly name: string;
}

/** Ends a call that writes past what it may. The render that made the call stops for the reason its sink keeps, whatever error the call fails with. */
class Refused extends Error {}

/** A list or map that a walk is in: the value, its data node, where its items go, and its next item of n. */
class Open {
  readonly s = new Slot();
  d = 0;
  at = 0;
  next = 0;
  n = 0;
}

/**
 * What a render writes to and calls through, with the arenas of its calls. The free space of the
 * render's work arena covers them: what the render, the arguments written, the callee and the results
 * kept hold is within its max together.
 */
export class Calls {
  readonly #m: Machine;
  readonly render: Render;
  readonly #call = new Call(new Arena());
  readonly #limits: { -readonly [K in keyof Limits]: Limits[K] } = { steps: 0, bytes: 0, output: 2 ** 32 - 1, depth: 64 };
  /** The arguments that the render writes. */
  readonly #written = new Arena();
  /** The results in memory, which only grow during a render, and the memory they are. */
  readonly #kept = new Arena();
  #memory = 0;
  /** The output of a call that is a value. */
  readonly #collected = new Out();
  /** Whether a call wrote past its limit, and the error that a sink of the render threw. */
  #over = false;
  #refused: { readonly error: unknown } | undefined;
  readonly #open: Open[] = [];
  readonly #v = new Slot();

  constructor(m: Machine) {
    this.#m = m;
    this.render = new Render(m);
  }

  /** Readies the calls of a render, whose results in memory are memory k. */
  start(k: number): void {
    this.#memory = k;
    this.#kept.restart(this.#m.rest);
    this.#m.shared = this.#kept.length;
    this.#m.setArena(k, this.#kept);
  }

  /** Writes the output of a call in a hole into the render's own, within the bytes of output left and in writes of at most CHUNK bytes. */
  readonly #through: Sink = (bytes) => {
    const { render } = this;
    if (bytes.length > render.output - render.written) this.#stopWrite();
    this.#pass(() => {
      for (let at = 0; at < bytes.length; at += CHUNK) render.sink(bytes.subarray(at, at + CHUNK));
    });
    render.written += bytes.length;
  };

  /** Gathers the output of a call that is a value, within the bytes left. */
  readonly #collect: Sink = (bytes) => {
    if (this.#collected.len + bytes.length > this.#limits.bytes) this.#stopWrite();
    this.#collected.bytes(bytes, 0, bytes.length);
  };

  readonly #reports: Values = (report) => this.#pass(() => this.render.reports!(report));

  #stopWrite(): never {
    this.#over = true;
    throw new Refused("the render takes no more output");
  }

  #pass(give: () => void): void {
    try {
      give();
    } catch (error) {
      this.#refused = { error };
      throw error;
    }
  }

  /**
   * Makes the host call that the run paused at, and puts its result on the stack. Each argument is
   * walked, and pays for its values. What the implementation spends comes out of what is left. A result
   * in memory moves to the end of the results kept, and is read there in place. A func that renders
   * writes into the output if the call streams, and its result is then an empty string. Else its output is
   * the result. It returns false if the run stopped.
   */
  run(callees: readonly Callee[]): boolean {
    const m = this.#m;
    try {
      if (this.#run(callees[m.host]!)) return true;
    } catch (e) {
      if (!(e instanceof TooLargeError)) throw e;
      m.stop = STOP_ARENA;
    }
    // From the instruction after the call back into the call.
    m.pc--;
    return false;
  }

  #run(c: Callee): boolean {
    const m = this.#m;
    const { render } = this;
    const out = this.#call.out;
    const written = this.#written;
    const renders = c.result === NONE;
    const stream = m.stream && render.held === 0 && renders;
    if (stream && !render.flush(true)) return false;
    written.restart(m.rest);
    const args: Arg[] = [];
    for (let i = 0; i < c.params.length; i++) if (!this.#walk(m.slots[m.sp + i]!, m.b.data[c.params[i]!]!)) return false;
    for (let i = 0; i < c.params.length; i++) {
      const a = this.#arg(c, i, m.slots[m.sp + i]!);
      if (a === undefined) return false;
      args.push(a);
    }
    out.restart(written.free);
    const limits = this.#limits;
    limits.steps = m.limits.steps - m.steps;
    limits.bytes = m.limits.bytes - m.bytes;
    this.#over = false;
    this.#refused = undefined;
    this.#collected.len = 0;
    if (renders) {
      args.push({ kind: "sink", value: stream ? this.#through : this.#collect });
      if (render.reports !== undefined) args.push({ kind: "values", value: this.#reports });
    }
    const call = this.#call;
    call.limits = limits;
    call.clear();
    let result: Scalar = 0;
    let failed: { readonly error: unknown } | undefined;
    try {
      result = c.implementation.call(c.member, args, call);
    } catch (error) {
      failed = { error };
    }
    // What it spent, also if it failed, is the run's own.
    if (!m.pay(call.spent.steps) || !m.alloc(call.spent.bytes)) return false;
    if (this.#over) {
      m.stop = stream ? STOP_AT : STOP_MEMORY;
      m.message = render.larger;
      return false;
    }
    if (this.#refused !== undefined) return render.refuse((this.#refused as { readonly error: unknown }).error);
    if (failed !== undefined) return this.#failed(failed.error);
    const to = m.slots[m.sp]!;
    if (stream) set(to, KIND_STR, 0, 0, SPACE_TEXT);
    else if (renders) {
      const { buf, len } = this.#collected;
      if (!utf8Valid(buf, 0, len)) return this.#stop("call_failed", "it wrote text that is not UTF-8");
      if (!this.#giveText(buf, 0, len, to)) return false;
    } else if (!this.#result(c, result, to)) return false;
    m.sp++;
    return true;
  }

  /** Stops the run at the call, with a code and a message, and the error that the call threw, if it did. */
  #stop(code: string, message: string, error?: unknown): false {
    const m = this.#m;
    m.stop = STOP_CALL;
    m.code = code;
    m.message = message;
    m.error = error;
    return false;
  }

  /** Stops the run for the error that a call threw. */
  #failed(error: unknown): false {
    const m = this.#m;
    const e = callErrorOf(error);
    switch (e.code) {
      case "cost_limit":
        m.stop = STOP_COST;
        return false;
      case "memory_limit":
        m.stop = STOP_MEMORY;
        return false;
      case "too_large":
        m.stop = STOP_ARENA;
        return false;
      case "busy":
        return this.#stop(e.code, "the implementation is in another call", error);
      case "refused":
        return this.#stop(e.code, "a sink or a source refused", error);
    }
    return this.#stop(e.code, e.detail, error);
  }

  /**
   * Walks s, an argument of a call whose param is of data node d, and pays for passing it (laze
   * spec/program.md Host calls): a step for each value in it, and a step per 64 bytes of each string and
   * of the span of each object. A list or map in memory of the param's elements pays a step per 64 bytes
   * of their span, and is not entered.
   */
  #walk(s: Slot, d: number): boolean {
    const m = this.#m;
    const { b } = m;
    const v = this.#v;
    m.nframes = 0;
    if (!m.pay(1)) return false;
    const kind = tag(s);
    if (((kind === KIND_LIST_MEM && b.kind[d] === NODE_KIND_LIST) || (kind === KIND_MAP_MEM && b.kind[d] === NODE_KIND_MAP)) && s.hi === b.elem(d)) {
      const { linked, index } = b.typeOf(d);
      const measure = validatorOf(m.work);
      measure.list(linked, index, m.mems[memOf(s)]!, s.lo, s.a);
      return m.payBytes(measure.span);
    }
    cp(v, s);
    if (!this.#enter(v)) return false;
    while (m.nframes > 0) {
      const f = m.frames[m.nframes - 1]!;
      const { x } = f;
      if (f.i === width(x)) {
        m.nframes--;
        continue;
      }
      const i = f.i++;
      if (!m.pay(1)) return false;
      if (tag(x) === KIND_OPTIONAL) {
        cp(v, x);
        v.somes--;
      } else if (!isMapKind(x.kind)) {
        if (!m.item(x, i, v)) return false;
      } else if (i % 2 === 0) m.key(x, i / 2, v);
      else if (!m.value(x, (i - 1) / 2, v)) return false;
      if (!this.#enter(v)) return false;
    }
    return true;
  }

  /** Pays for the bytes of a value of the walk, and opens it if the walk goes into it. */
  #enter(s: Slot): boolean {
    const m = this.#m;
    switch (tag(s)) {
      case KIND_STR:
        return m.payBytes(s.a);
      case KIND_OBJECT: {
        const { linked, index } = m.b.typeOf(s.a);
        const measure = validatorOf(m.work);
        measure.value(linked, index, m.mems[memOf(s)]!, s.lo);
        return m.payBytes(measure.span);
      }
    }
    return width(s) === 0 || m.pushFrame(s);
  }

  /**
   * Argument i of a call of c, which is s, a value of its param's type. A string or bytes in memory, or an
   * object or a list or map in memory of the param's layout, passes in place. Another value is written to
   * the arena of written arguments. It returns undefined if the run stopped.
   */
  #arg(c: Callee, i: number, s: Slot): Arg | undefined {
    const m = this.#m;
    const { b } = m;
    const written = this.#written;
    let d = b.data[c.params[i]!]!;
    const kind = c.kinds[i]!;
    switch (kind) {
      case "scalar": {
        const value = this.#scalar(s, d, i);
        return value === undefined ? undefined : { kind, value };
      }
      case "text":
        return { kind, value: this.#bytesOf(s) };
      case "bytes": {
        const e = b.elem(d);
        if (s.kind === KIND_LIST_MEM && s.hi === e) return { kind, value: m.mems[memOf(s)]!.subarray(s.lo, s.lo + s.a) };
        const at = written.allocList(s.a, 1, 1);
        for (let j = 0; j < s.a; j++) {
          m.look(s, j, this.#v);
          const x = this.#scalar(this.#v, e, i);
          if (x === undefined) return undefined;
          written.data.setUint8(at + j, x as number);
        }
        return { kind, value: written.slice(at, s.a) };
      }
      case "list": {
        const arena = m.arenas[memOf(s)];
        if ((s.kind === KIND_LIST_MEM || s.kind === KIND_MAP_MEM) && s.hi === b.elem(d) && arena !== undefined) {
          return { kind, value: { arena, offset: s.lo, length: s.a } };
        }
        const at = this.#encode(s, d, i);
        if (at < 0) return undefined;
        const { data } = written;
        return { kind, value: { arena: written, offset: data.getUint32(at, true), length: data.getUint32(at + 4, true) } };
      }
      case "box":
      case "value": {
        if (kind === "box") d = b.elem(d);
        const arena = m.arenas[memOf(s)];
        const same = s.kind === KIND_OBJECT ? b.sameLayout(s.a, d) : s.kind === KIND_LIST_MEM && b.length[d] === s.a && s.a > 0 && b.elem(d) === s.hi;
        if (same && arena !== undefined) return { kind, value: new View(arena, s.lo) };
        const at = this.#encode(s, d, i);
        return at < 0 ? undefined : { kind, value: new View(written, at) };
      }
    }
    throw new Error(`laze: a call passes no ${kind}`);
  }

  /** The bytes of the string s, which a later write to m's buffer of inline strings leaves. */
  #bytesOf(s: Slot): Uint8Array {
    const m = this.#m;
    const start = m.textStart(s);
    const text = m.text(s, m.ib0).subarray(start, start + s.a);
    return s.hi === SPACE_INLINE ? text.slice() : text;
  }

  /** Stops the run for argument i. */
  #range(i: number, message: string): undefined {
    this.#stop("argument_range", `argument ${i + 1}: ${message}`);
  }

  /** s as a scalar of data node d, for argument i, or undefined if it is not one and the run stopped. */
  #scalar(s: Slot, d: number, i: number): Scalar | undefined {
    const m = this.#m;
    const { b } = m;
    const kind = b.kind[d]!;
    switch (kind) {
      case NODE_KIND_BOOL:
        return s.lo;
      case NODE_KIND_S64:
        return BigInt.asIntN(64, (BigInt(s.hi) << 32n) | BigInt(s.lo));
      case NODE_KIND_U64:
        return (BigInt(s.hi) << 32n) | BigInt(s.lo);
      case NODE_KIND_F32:
        return Math.fround(s.d);
      case NODE_KIND_F64:
        return s.d;
      case NODE_KIND_FLAGS:
        return le(m.datas[memOf(s)]!, s.lo, b.size[d]!);
      case NODE_KIND_CHAR:
      case NODE_KIND_ENUM: {
        const text = decoder.decode(this.#bytesOf(s));
        if (kind === NODE_KIND_CHAR) {
          const c = text.codePointAt(0);
          if (c !== undefined && text.length === (c > 0xffff ? 2 : 1)) return c;
        } else {
          for (let j = 0; j < b.length[d]!; j++) if (decoder.decode(this.#bytesOf(b.name(d, j))) === text) return j;
        }
        return this.#range(i, `${quote(text)} is not a ${NodeKind.at(kind)}`);
      }
    }
    const unsigned = s.kind === KIND_UINT;
    const v = unsigned ? w.uintToDouble(s) : w.intToDouble(s);
    const bits = 8 * b.size[d]!;
    const signed = kind === NODE_KIND_S8 || kind === NODE_KIND_S16 || kind === NODE_KIND_S32;
    const most = 2 ** (signed ? bits - 1 : bits);
    if (v >= (signed ? -most : 0) && v < most) return v;
    return this.#range(i, `${decoder.decode(m.digits.subarray(0, w.format(m.digits, 0, s, unsigned)))} is not a ${NodeKind.at(kind)}`);
  }

  /** Writes s, argument i, to the written arguments as a value of data node d, and returns its offset, or -1 if it is not one and the run stopped. An object in it is copied, with all it points to. */
  #encode(s: Slot, d: number, i: number): number {
    const m = this.#m;
    const { b } = m;
    const written = this.#written;
    const v = this.#v;
    const root = written.alloc(b.size[d]!, b.align[d]!);
    let off = root;
    let depth = 0;
    cp(v, s);
    for (;;) {
      // Where the next value is another list's item, unless v goes on into what it holds.
      let more = false;
      const kind = b.kind[d]!;
      const listed = kind === NODE_KIND_LIST && (v.kind === KIND_LIST_MEM || v.kind === KIND_LIST_BUILT);
      if (kind <= NODE_KIND_CHAR || kind === NODE_KIND_ENUM) {
        const x = this.#scalar(v, d, i);
        if (x === undefined) return -1;
        putScalar(written.data, off, kind, b.size[d]!, x);
      } else if (kind === NODE_KIND_STRING || kind === NODE_KIND_TRUSTED) {
        const text = this.#bytesOf(v);
        const at = written.allocList(text.length, 1, 1);
        written.buffer.set(text, at);
        written.data.setUint32(off, at, true);
        written.data.setUint32(off + 4, text.length, true);
      } else if (kind === NODE_KIND_OPTION) {
        more = !isNone(v);
        if (more) {
          putInt(written.data, off, b.disc[d]!, 1);
          if (v.somes > 0) v.somes--;
        }
        off += b.align[d]!;
        d = b.elem(d);
      } else if (kind === NODE_KIND_BOX) {
        d = b.elem(d);
        const at = written.alloc(b.size[d]!, b.align[d]!);
        written.data.setUint32(off, at, true);
        off = at;
        more = true;
      } else if (listed || (kind === NODE_KIND_MAP && (v.kind === KIND_MAP_MEM || v.kind === KIND_MAP_BUILT))) {
        const e = b.elem(d);
        const size = b.size[e]!;
        const n = v.a;
        const fixed = b.length[d]!;
        let at = off;
        if (fixed === 0) {
          at = written.allocList(n, size, b.align[e]!);
          written.data.setUint32(off, at, true);
          written.data.setUint32(off + 4, n, true);
        } else if (n !== fixed) {
          this.#range(i, `a list of ${n} is not a list of ${fixed}`);
          return -1;
        }
        if ((v.kind === KIND_LIST_MEM || v.kind === KIND_MAP_MEM) && v.hi === e) {
          // Elements of one layout copy as they are, with what they point to. An argument that is bytes has no arena.
          const from = m.arenas[memOf(v)];
          if (b.kind[e] === NODE_KIND_U8) written.buffer.set(m.mems[memOf(v)]!.subarray(v.lo, v.lo + n), at);
          else for (let j = 0; j < n; j++) copyTo(written, at + j * size, b.typeOf(e), from!, v.lo + j * size);
        } else if (n > 0) {
          if (depth === MAX_OPEN) {
            this.#range(i, "a value nests too deep");
            return -1;
          }
          const o = (this.#open[depth++] ??= new Open());
          cp(o.s, v);
          o.d = d;
          o.at = at;
          o.next = 0;
          o.n = kind === NODE_KIND_MAP ? 2 * n : n;
        }
      } else if (v.kind === KIND_OBJECT && b.sameLayout(v.a, d)) {
        copyTo(written, off, b.typeOf(v.a), m.arenas[memOf(v)]!, v.lo);
      } else {
        this.#range(i, `a value is not of type ${NodeKind.at(kind)}`);
        return -1;
      }
      if (more) continue;
      while (depth > 0 && this.#open[depth - 1]!.next === this.#open[depth - 1]!.n) depth--;
      if (depth === 0) return root;
      const o = this.#open[depth - 1]!;
      const j = o.next++;
      const e = b.elem(o.d);
      const size = b.size[e]!;
      m.look(o.s, j, v);
      if (b.kind[o.d] === NODE_KIND_MAP) {
        d = b.fieldType(e, j & 1);
        off = o.at + (j >>> 1) * size + b.fieldOffset(e, j & 1);
      } else {
        d = e;
        off = o.at + j * size;
      }
    }
  }

  /**
   * Sets to to the result of a call of c: x, or the value at RESERVED of the callee's out, which is
   * validated first. A value in memory moves to the results kept. A scalar or a text is given as itself, a
   * string copied in. It returns false if the run stopped.
   */
  #result(c: Callee, x: Scalar, to: Slot): boolean {
    const m = this.#m;
    const { b } = m;
    const { out } = this.#call;
    const kept = this.#kept;
    const d = b.data[c.result]!;
    const kind = b.kind[d]!;
    const { linked, index } = b.typeOf(d);
    // Flags are an object, which is read in memory.
    if (c.scalar && kind !== NODE_KIND_FLAGS) return scalarSlot(b, d, x, to) ? this.#given(0) : this.#stop("call_failed", "its result is not a value of its type");
    if (c.scalar) storeScalar(b, d, x, out);
    const mem = out.bytes;
    // A result in memory is held with the results kept until it moves there.
    if (!m.fits(mem.length)) return false;
    const v = validatorOf(m.work);
    let size: number;
    try {
      size = v.value(linked, index, mem, RESERVED, m.rest);
    } catch (e) {
      if (e instanceof ValidateError) return this.#stop("call_failed", `its result is not valid: ${e.message}`);
      throw e;
    }
    const { span } = v;
    if (kind === NODE_KIND_STRING || kind === NODE_KIND_TRUSTED) {
      const at = out.data.getUint32(RESERVED, true);
      const n = out.data.getUint32(RESERVED + 4, true);
      // The result and its copy are both held until the call ends.
      return m.fits(mem.length + n) && this.#giveText(mem, at, n, to);
    }
    // The result moves to the end of the results kept, as a copy of its bytes.
    kept.setMax(m.rest - out.length + kept.length);
    const at = kept.alloc(b.size[d]!, b.align[d]!);
    copyTo(kept, at, { linked, index }, out, RESERVED);
    m.shared = kept.length;
    if (!m.fits(0)) return false;
    m.setArena(this.#memory, kept);
    m.peek(this.#memory, d, at, to);
    const { somes } = to;
    switch (to.kind) {
      case KIND_STR: {
        const text = this.#bytesOf(to);
        if (!this.#givenSomes(somes) || !this.#giveText(text, 0, text.length, to)) return false;
        to.somes = somes;
        return true;
      }
      case KIND_LIST_MEM:
      case KIND_MAP_MEM:
      case KIND_OBJECT:
        return this.#given(somes) && m.payBytes(span) && m.alloc(size - m.around);
    }
    return this.#given(somes);
  }

  /** Pays for a value that a call gives in somes optionals: a step and 8 bytes for it and for each of them. More than a slot counts stop with cost_limit. */
  #given(somes: number): boolean {
    return this.#givenSomes(somes) && this.#m.pay(1) && this.#m.alloc(8);
  }

  #givenSomes(somes: number): boolean {
    for (let i = 0; i < somes; i++) if (!this.#m.pay(1) || !this.#m.alloc(8)) return false;
    if (somes <= MAX_SOMES) return true;
    this.#m.stop = STOP_COST;
    return false;
  }

  /** Gives the n bytes of text at `at`, copied into the run's memory. It pays for a value, a step per 64 bytes and its bytes. */
  #giveText(text: Uint8Array, at: number, n: number, to: Slot): boolean {
    const m = this.#m;
    if (!this.#given(0) || !m.payBytes(n) || !m.alloc(n) || !m.room(n)) return false;
    m.texts.set(text.subarray(at, at + n), m.textsLen);
    m.take(n, to);
    return true;
  }
}

/** `e`, which a call threw, as a CallError. */
export function callErrorOf(e: unknown): CallError {
  if (e instanceof CallError) return e;
  if (e instanceof TooLargeError) return new CallError("too_large");
  return new CallError("call_failed", e instanceof Error ? e.message : String(e), { cause: e });
}

/** The number of values in s that a walk goes into. */
function width(s: Slot): number {
  switch (tag(s)) {
    case KIND_OPTIONAL:
      return isNone(s) ? 0 : 1;
    case KIND_LIST_MEM:
    case KIND_LIST_BUILT:
      return s.a;
    case KIND_MAP_MEM:
    case KIND_MAP_BUILT:
      return 2 * s.a;
  }
  return 0;
}

/** Sets out to x, a scalar of data node d. It returns false if x is not a value of it. */
export function scalarSlot(b: Bundles, d: number, x: Scalar, out: Slot): boolean {
  if (!isScalar(b.typeOf(d), x)) return false;
  if (b.kind[d] === NODE_KIND_ENUM) cp(out, b.name(d, x as number));
  else {
    putScalar(scratch, 0, b.kind[d]!, b.size[d]!, x);
    decode(scratch, 0, b.load[d]!, d, 0, out);
  }
  return true;
}

/** Makes x, a scalar of data node d, the one value of out. */
export function storeScalar(b: Bundles, d: number, x: Scalar, out: Arena): void {
  out.reset();
  const at = out.alloc(b.size[d]!, b.align[d]!);
  putScalar(out.data, at, b.kind[d]!, b.size[d]!, x);
}

/** Writes x, a scalar of a node of kind and size, at off. */
function putScalar(data: DataView, off: number, kind: number, size: number, x: Scalar): void {
  if (typeof x === "bigint") data.setBigUint64(off, x, true);
  else if (kind === NODE_KIND_F32) data.setFloat32(off, x, true);
  else if (kind === NODE_KIND_F64) data.setFloat64(off, x, true);
  else putInt(data, off, size, x);
}

function putInt(data: DataView, off: number, size: number, x: number): void {
  if (size === 1) data.setUint8(off, x);
  else if (size === 2) data.setUint16(off, x, true);
  else data.setUint32(off, x, true);
}
