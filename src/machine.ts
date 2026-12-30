// The machine (laze spec/program.md) is one loop that runs a program's funcs over slots, with the
// operand stack, the built values, the equality walk and the counters it charges.
import type { Arena } from "./arena.ts";
import {
  NODE_KIND_BOOL,
  NODE_KIND_BOX,
  NODE_KIND_CHAR,
  NODE_KIND_ENUM,
  NODE_KIND_FLAGS,
  NODE_KIND_LIST,
  NODE_KIND_OPTION,
  NODE_KIND_RECORD,
  NODE_KIND_RESULT,
  NODE_KIND_STRING,
  NODE_KIND_TUPLE,
  NODE_KIND_VARIANT,
} from "./gen/layout.consts.ts";
import {
  ERROR_CASE_UNSET,
  ERROR_COMPARE_DEPTH,
  ERROR_DIVISION_BY_ZERO,
  ERROR_INDEX_OUT_OF_BOUNDS,
  ERROR_INT_OVERFLOW,
  ERROR_MODULUS_BY_ZERO,
  ERROR_NO_SUCH_KEY,
  ERROR_UINT_OVERFLOW,
  LOAD_BOOL,
  LOAD_CHAR,
  LOAD_F32,
  LOAD_F64,
  LOAD_GENERAL,
  LOAD_LIST,
  LOAD_MAP,
  LOAD_NONE,
  LOAD_S16,
  LOAD_S32,
  LOAD_S64,
  LOAD_S8,
  LOAD_STRING,
  LOAD_U16,
  LOAD_U32,
  LOAD_U64,
  LOAD_U8,
  OPCODE_ADD,
  OPCODE_ALL_JOIN,
  OPCODE_AND_JOIN,
  OPCODE_AND_LEFT,
  OPCODE_BIND,
  OPCODE_BRANCH,
  OPCODE_CALL,
  OPCODE_CALL_DEFINE,
  OPCODE_CALL_HOST,
  OPCODE_CHAIN_END,
  OPCODE_CHECK,
  OPCODE_CHECK_CASE,
  OPCODE_CHECK_END,
  OPCODE_CONST,
  OPCODE_DIV,
  OPCODE_EACH,
  OPCODE_EMIT,
  OPCODE_END,
  OPCODE_EQ,
  OPCODE_EXISTS_JOIN,
  OPCODE_EXIT_IF_ERROR,
  OPCODE_FOR_INIT,
  OPCODE_FOR_NEXT,
  OPCODE_GE,
  OPCODE_GT,
  OPCODE_HAS_SEL,
  OPCODE_IN,
  OPCODE_INDEX,
  OPCODE_ITER_INIT,
  OPCODE_ITER_LIST,
  OPCODE_ITER_LISTS,
  OPCODE_ITER_NEXT,
  OPCODE_JUMP,
  OPCODE_JUMP_UNLESS_FALSE,
  OPCODE_JUMP_UNLESS_TRUE,
  OPCODE_LE,
  OPCODE_LIST_NEW,
  OPCODE_LIST_PUSH,
  OPCODE_LIST_PUSH_OPT,
  OPCODE_LOAD,
  OPCODE_LT,
  OPCODE_MAP_NEW,
  OPCODE_MAP_PUT,
  OPCODE_MAP_PUT_AT,
  OPCODE_MAP_PUT_OPT,
  OPCODE_MAP_SEAL,
  OPCODE_MATCHES,
  OPCODE_MOD,
  OPCODE_MUL,
  OPCODE_NE,
  OPCODE_NEG,
  OPCODE_NONE,
  OPCODE_NONE_FALSE,
  OPCODE_NOT,
  OPCODE_OPT_OR,
  OPCODE_OPT_OR_VALUE,
  OPCODE_OR_JOIN,
  OPCODE_OR_LEFT,
  OPCODE_PUSH_ACC,
  OPCODE_RET,
  OPCODE_RULE,
  OPCODE_SEL,
  OPCODE_STORE,
  OPCODE_SUB,
  OPCODE_TEST,
  OPCODE_TEXT,
  OPCODE_VALUE,
} from "./gen/program.consts.ts";
import * as w from "./int64.ts";
import { isSigned, le, readInt } from "./int64.ts";
import { MAX_LIMIT_BYTES, type Limit, type Limits, type Spent } from "./limits.ts";
import { NONE, type Bound, type Bundles, type Check, type Sizes } from "./load.ts";
import { CheckFrame, pathBytes, STEP_CASE, STEP_FIELD, STEP_INDEX, STEP_KEY, STEP_RULE, STEP_SAME } from "./path.ts";
import { matchRegex, scratchWords } from "./regex.ts";
import type { Calls } from "./call.ts";
import type { Render } from "./render.ts";
import {
  CELL,
  Cells,
  cp,
  is,
  isList,
  isListKind,
  isMapKind,
  isNone,
  KIND_BOOL,
  KIND_DOUBLE,
  KIND_EMPTY,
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
  setBool,
  setDouble,
  setErr,
  setErrAt,
  setMem,
  setNone,
  Slot,
  SPACE_INLINE,
  SPACE_MEMS,
  SPACE_PROGRAM,
  SPACE_TEXT,
  tag,
} from "./slot.ts";
import { ARITY, call } from "./strings.ts";
import { compareBytes, decodeRune, encodeRune, runeLen } from "./utf8.ts";

/**
 * The most frames that an equality walk or an argument's walk enters: lists, maps, objects and optionals
 * nested in each other (laze spec/program.md Equality).
 */
const MAX_COMPARE_DEPTH = 512;

/** The most optionals around a value, which laze spec/program.md Values counts in 16 bits. */
export const MAX_SOMES = 0xffff;

/** The most frames of a check: two for each level a value nests, as a map's entry takes one without a level of its own, the root's, and a rule's. */
const MAX_CHECKS = 2 * 64 + 2;

/**
 * The bit of an instruction's a that marks an optional step, the pair form, a call that writes into the
 * output, or a variant whose case adds no step to a path.
 */
const FLAG = 1 << 23;

/** The mark of a map literal's key whose entry removes it, until the map is sealed. */
const REMOVE = 0x40;

/** The bits of a mark that hold a memory. */
const MARK_MEM = 0x1e;

/** The numbers that `#calls` keeps of a define call. */
const CALL_WORDS = 5;

// Why a run stopped short of a result.
export const STOP_NONE = 0;
/** The steps limit. */
export const STOP_COST = 1;
/** The bytes limit. */
export const STOP_MEMORY = 2;
/** The work arena can't hold what the run needs. */
export const STOP_ARENA = 3;
/** Host function `host`, called at `pos`, failed with `code` and `message`, and `error` if it threw one. */
export const STOP_CALL = 4;
/** A render stopped with `message` at the instruction running. */
export const STOP_RENDER = 5;
/** A render stopped with `message` at source position `pos`. */
export const STOP_AT = 6;
/** A sink or a source threw `error`. */
export const STOP_REFUSED = 7;

// Why exec returns.
/** The run stopped, for the reason `stop` gives. */
const EXIT_STOP = 0;
/** The func it started at ended. */
export const EXIT_DONE = 1;
/** It paused for a host call. */
export const EXIT_HOST = 2;
/** It paused at a rule that a value broke. */
export const EXIT_RULE = 3;

// How a select or index step ends.
const FOUND = 0;
const ABSENT = 1;
const FAIL = 2;
const STOPPED = -1;

/** The step to each element that `each` checks, by its second word. */
const EACH_STEPS = [STEP_INDEX, STEP_KEY, STEP_SAME];

/** A frame of a walk: a pair of lists, maps or objects that equality compares, or a list, map or optional `x`, and its next item. */
class Frame {
  readonly x = new Slot();
  readonly y = new Slot();
  i = 0;
}

const EMPTY = new Uint8Array(0);
const EMPTY_DATA = new DataView(new ArrayBuffer(0));

/**
 * What runs programs, and its memory: the operand stack, the values it builds and the frames of its
 * walks. A work arena keeps one, which counts what it holds against the free space of the arena.
 *
 * Memory 0 holds a template instance's values, or the value that a check reads. Memories 1 to 9 hold
 * the arguments of a render that are in memory, then the results of its calls. Each has validated, so an
 * offset in it needs no check (laze spec/layout.md Validation).
 */
export class Machine {
  b!: Bundles;
  /** The program running. */
  p!: Bound;
  readonly mems: Uint8Array[] = new Array<Uint8Array>(SPACE_MEMS).fill(EMPTY);
  readonly datas: DataView[] = new Array<DataView>(SPACE_MEMS).fill(EMPTY_DATA);
  /** The arena of each memory, or undefined for the bytes of a string or a list of u8. */
  readonly arenas: (Arena | undefined)[] = new Array<Arena | undefined>(SPACE_MEMS).fill(undefined);
  /** The slots of a template instance's values. */
  values: readonly Slot[] = [];
  /** The number of values that each host function takes, before its sinks. */
  hosts: readonly number[] = [];
  /** Where a render writes. */
  render: Render | undefined;
  /** What a render calls through, which the machine keeps from one render to the next. */
  calls: Calls | undefined;

  /** Locals, then operands, of every func running. */
  readonly slots: Slot[] = [];
  /** The most slots that the run has used. */
  #height = 0;
  /** Built list and map blocks: a header, a slot whose a is the items in use and lo the capacity, then the items. */
  readonly heap = new Cells();
  #heapLen = 0;
  /** Built strings. */
  texts: Uint8Array = EMPTY;
  textsLen = 0;
  readonly frames: Frame[] = [];
  nframes = 0;
  readonly checks: CheckFrame[] = [];
  nchecks = 0;
  /** The define calls that are open, each as its caller's func, pc, base and stack pointer, and where its output starts. */
  readonly #calls: number[] = [];
  #ncalls = 0;
  #regex = new Uint32Array(0);

  steps = 0;
  bytes = 0;
  /** The most bytes between two resets. */
  #most = 0;
  limits: Limits = { steps: 0, bytes: 0, output: 0, depth: 0 };
  /** The arena that the run works in the free space of. */
  work!: Arena;
  /** The bytes that the run and the arenas of its calls may hold together, and those that the arenas hold. */
  #budget = 0;
  shared = 0;
  /** The bytes that a run holds from its start. */
  #fixed = 0;

  /** Whether a run is using it. */
  busy = false;
  stop = STOP_NONE;
  message = "";
  pos = 0;
  code = "";
  error: unknown;
  /** The func running and the slot of its first local, or on a stop the func and pc of the instruction. */
  fn = 0;
  pc = 0;
  // Where the run paused: its stack pointer, with the args of a host call from it, and its pc in `pc`.
  sp = 0;
  #base = 0;
  host = 0;
  stream = false;
  rule = 0;
  failed = false;

  /** A buffer for the digits of a number. */
  readonly digits = new Uint8Array(24);
  /** Three buffers for inline strings. */
  readonly ib0 = new Uint8Array(4);
  readonly ib1 = new Uint8Array(4);
  readonly ib2 = new Uint8Array(4);
  // Scratch slots, each of one method.
  readonly #r = new Slot();
  readonly #as = new Slot();
  readonly #ex = new Slot();
  readonly #ey = new Slot();
  readonly #nextKey = new Slot();
  readonly #inItem = new Slot();
  readonly #inItems = new Slot();
  readonly #header = new Slot();
  readonly #cell = new Slot();
  readonly #other = new Slot();
  readonly #word: w.Words = { lo: 0, hi: 0 };

  /**
   * Readies a run of programs of `b` of at most `sizes` in the free space of `work`, with `args`
   * arguments on the stack, or for a check with its frames. It returns false if the work arena can't
   * hold what the run starts with.
   */
  ready(b: Bundles, sizes: Sizes, work: Arena, args: number, check: boolean): boolean {
    this.b = b;
    this.#height = args + sizes.stack + sizes.locals;
    this.#growSlots();
    const words = scratchWords(sizes.regex);
    this.#fixed = 4 * words + (check ? 3 * CELL * MAX_CHECKS : 0);
    this.#heapLen = 0;
    this.textsLen = 0;
    this.nframes = 0;
    this.nchecks = 0;
    this.#calls.length = 0;
    this.#ncalls = 0;
    this.work = work;
    this.#budget = work.free;
    this.shared = 0;
    this.stop = STOP_NONE;
    if (!this.fits(0)) return false;
    if (this.#regex.length < words) this.#regex = new Uint32Array(words);
    return true;
  }

  /** Ends a run. It drops what the run read, and keeps its memory. */
  release(): void {
    this.busy = false;
    for (let k = 0; k < SPACE_MEMS; k++) {
      if (this.mems[k] === EMPTY) continue;
      this.mems[k] = EMPTY;
      this.datas[k] = EMPTY_DATA;
      this.arenas[k] = undefined;
    }
    this.render = undefined;
    this.error = undefined;
  }

  /** Makes `bytes`, those of a string or a list of u8, memory k. */
  setBytes(k: number, bytes: Uint8Array): void {
    this.mems[k] = bytes;
    this.datas[k] = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.arenas[k] = undefined;
  }

  /** Makes the values of `arena` memory k, until it grows. */
  setArena(k: number, arena: Arena): void {
    this.mems[k] = arena.buffer;
    this.datas[k] = arena.data;
    this.arenas[k] = arena;
  }

  /** The bytes that the run holds. */
  get #held(): number {
    const out = this.render === undefined ? 0 : this.render.out.len;
    return this.#fixed + CELL * (this.#height + this.#heapLen + 3 * this.nframes + 2 * this.#ncalls) + this.textsLen + out;
  }

  /** The bytes that neither the run nor the arenas of its calls hold. */
  get rest(): number {
    return Math.max(this.#budget - this.#held - this.shared, 0);
  }

  /** Whether the run may hold n bytes more, or a stop. */
  fits(n: number): boolean {
    if (this.#held + this.shared + n <= this.#budget) return true;
    this.stop = STOP_ARENA;
    return false;
  }

  /** Counts what is spent from here on, within l. */
  limit(l: Limits): void {
    this.limits = l.bytes > MAX_LIMIT_BYTES ? { ...l, bytes: MAX_LIMIT_BYTES } : l;
    this.steps = 0;
    this.bytes = 0;
    this.#most = 0;
  }

  /** The limit that stopped the run, if one did. */
  get limited(): Limit | undefined {
    return this.stop === STOP_COST ? "cost_limit" : this.stop === STOP_MEMORY ? "memory_limit" : undefined;
  }

  get spent(): Spent {
    return { steps: this.steps, bytes: Math.max(this.bytes, this.#most) };
  }

  /** Empties the built values and the bytes counter. */
  #reset(): void {
    this.#heapLen = 0;
    this.textsLen = 0;
    this.#most = Math.max(this.#most, this.bytes);
    this.bytes = 0;
  }

  /** Pays n steps, or stops with cost_limit without paying. */
  pay(n: number): boolean {
    const s = this.steps + n;
    if (s > this.limits.steps) {
      this.stop = STOP_COST;
      return false;
    }
    this.steps = s;
    return true;
  }

  /** Pays a step per 64 bytes of n. */
  payBytes(n: number): boolean {
    return this.pay(Math.ceil(n / 64));
  }

  /** Pays n bytes of new storage, or stops with memory_limit without paying. */
  alloc(n: number): boolean {
    const s = this.bytes + n;
    if (s > this.limits.bytes) {
      this.stop = STOP_MEMORY;
      return false;
    }
    this.bytes = s;
    return true;
  }

  /** Pays for building a string of n bytes: a step per 64 bytes, and its bytes. */
  out(n: number): boolean {
    return this.payBytes(n) && this.alloc(8 + n);
  }

  /** Wraps v in one more optional, or stops with cost_limit if it is in the most there may be. */
  some(v: Slot): boolean {
    if (v.somes === MAX_SOMES) {
      this.stop = STOP_COST;
      return false;
    }
    v.somes++;
    return true;
  }

  /** Makes room for a string of n bytes at textsLen, which `take` then adds. */
  room(n: number): boolean {
    if (!this.fits(n)) return false;
    const need = this.textsLen + n;
    if (need > this.texts.length) {
      const grown = new Uint8Array(Math.max(need, Math.min(2 * this.texts.length, this.#budget), 64));
      grown.set(this.texts.subarray(0, this.textsLen));
      this.texts = grown;
    }
    return true;
  }

  /** Adds the string of n bytes written at textsLen to the built strings, as out. */
  take(n: number, out: Slot): void {
    set(out, KIND_STR, n, this.textsLen, SPACE_TEXT);
    this.textsLen += n;
  }

  #growSlots(): void {
    for (let i = this.slots.length; i < this.#height; i++) this.slots.push(new Slot());
  }

  /** Makes func f of the program running the one that runs, with its locals from slot `base`. It returns false if the stack has no room for it. */
  enter(f: number, base: number): boolean {
    const { locals, stack } = this.p.funcs[f]!;
    this.fn = f;
    this.#base = base;
    this.pc = 0;
    this.sp = base + locals;
    const end = this.sp + stack;
    if (end <= this.#height) return true;
    if (!this.fits(CELL * (end - this.#height))) return false;
    this.#height = end;
    this.#growSlots();
    return true;
  }

  /** Starts the check `c` of the value at `off` of memory 0. */
  enterRoot(c: Check, off: number): boolean {
    this.p = this.b.programs[c.bundle]!;
    this.#pushCheck(c, off, STEP_SAME, 0, 0, 0);
    return this.enter(c.func, 0);
  }

  /** Pushes the frame of check c of the value at off, a step from the value being checked, that returns to sp and pc of the func running. */
  #pushCheck(c: Check, off: number, step: number, index: number, sp: number, pc: number): void {
    const f = (this.checks[this.nchecks++] ??= new CheckFrame());
    f.fn = this.fn;
    f.pc = pc;
    f.base = this.#base;
    f.sp = sp;
    f.step = step;
    f.index = index;
    this.#setCheck(f, c, off);
    f.at = off;
    f.next = 0;
    f.read = false;
  }

  #setCheck(f: CheckFrame, c: Check, off: number): void {
    f.bundle = c.bundle;
    f.node = c.node;
    f.off = off;
  }

  /**
   * The one loop that runs funcs: a check's, which ends at checkEnd, or a render's, which ends at the end
   * of its first func. It goes on in the func that `enter` started, from `pc` with the stack pointer
   * `sp`: at its start, or where the run paused, past the result of a call. A render pauses at a host
   * call, which its caller makes, and a check at a rule that a value broke. It returns an exit. On a stop
   * or a host call, `fn` and `pc` are those of the instruction.
   *
   * The cases are literals, each checked against its opcode's constant, because V8 compiles a switch
   * over imported or module constants to a chain of compares, and only one over literals to a jump table.
   */
  exec(): number {
    const S = this.slots;
    const R = this.#r;
    const { programs } = this.b;
    const render = this.render!;
    const maxSteps = this.limits.steps;
    let p = this.p;
    let code = p.funcs[this.fn]!.code;
    let B = this.#base;
    let sp = this.sp;
    let pc = this.pc;
    let at = pc;
    run: for (;;) {
      at = pc;
      const word = code[pc++]!;
      const a = word >>> 8;
      const op = word & 0xff;
      if (op < OPCODE_RULE) {
        if (this.steps >= maxSteps) {
          this.stop = STOP_COST;
          break;
        }
        this.steps++;
      }
      switch (op) {
        case 0 satisfies typeof OPCODE_RET: {
          // A rule's func is the only one that returns. What it built goes with it.
          const c = this.checks[--this.nchecks]!;
          const r = S[sp - 1]!;
          const ok = is(r, true);
          this.fn = c.fn;
          this.#base = B = c.base;
          code = p.funcs[c.fn]!.code;
          sp = c.sp;
          pc = c.pc;
          this.#reset();
          if (ok) break;
          if (!this.pay(pathBytes(this.b, this.checks, this.nchecks, this.datas[0]!))) break run;
          this.rule = c.next;
          this.failed = r.kind === KIND_ERROR;
          this.sp = sp;
          this.pc = pc;
          return EXIT_RULE;
        }
        case 1 satisfies typeof OPCODE_JUMP:
          pc = a;
          break;
        case 2 satisfies typeof OPCODE_JUMP_UNLESS_TRUE:
        case 3 satisfies typeof OPCODE_JUMP_UNLESS_FALSE:
          if (!is(S[--sp]!, op === OPCODE_JUMP_UNLESS_TRUE)) pc = a;
          break;
        case 4 satisfies typeof OPCODE_BRANCH: {
          const c = S[sp - 1]!;
          if (is(c, true)) {
            sp--;
            pc++;
          } else if (is(c, false)) {
            sp--;
            pc = a;
          } else pc = code[pc]!;
          break;
        }
        case 5 satisfies typeof OPCODE_AND_LEFT:
        case 6 satisfies typeof OPCODE_OR_LEFT:
          if (is(S[sp - 1]!, op === OPCODE_OR_LEFT)) pc = a;
          break;
        case 7 satisfies typeof OPCODE_AND_JOIN:
        case 8 satisfies typeof OPCODE_OR_JOIN:
          sp--;
          join(S[sp - 1]!, S[sp]!, op === OPCODE_OR_JOIN);
          break;
        case 9 satisfies typeof OPCODE_OPT_OR:
        case 10 satisfies typeof OPCODE_OPT_OR_VALUE: {
          const t = S[sp - 1]!;
          if (isNone(t)) {
            sp--;
            break;
          }
          if (t.kind !== KIND_ERROR && op === OPCODE_OPT_OR_VALUE) t.somes--;
          pc = a;
          break;
        }
        case 11 satisfies typeof OPCODE_LOAD:
          cp(S[sp++]!, S[B + a]!);
          break;
        case 12 satisfies typeof OPCODE_STORE:
          cp(S[B + a]!, S[--sp]!);
          break;
        case 13 satisfies typeof OPCODE_CONST:
          cp(S[sp++]!, p.consts[a]!);
          break;
        case 14 satisfies typeof OPCODE_NONE:
          setNone(S[sp++]!);
          break;
        case 15 satisfies typeof OPCODE_SEL: {
          const s = p.sites[a & ~FLAG]!;
          const v = S[sp - 1]!;
          const some = open(v);
          const mark = (v.mark & 1) | (a >>> 23);
          let how = ABSENT;
          if (some) {
            if (v.kind === KIND_ERROR) {
              cp(R, v);
              how = FAIL;
            } else if (v.kind !== KIND_OBJECT) how = this.#index(v, s.name, mark !== 0, R);
            else if (s.load === LOAD_NONE) how = this.#field(v, s.field, mark !== 0, R);
            else how = this.load(memOf(v), s.load, s.node, v.lo + s.offset, R) ? FOUND : STOPPED;
            if (how === STOPPED) break run;
          }
          if (settle(v, R, how, mark)) pc++;
          else pc = code[pc]!;
          break;
        }
        case 16 satisfies typeof OPCODE_INDEX: {
          const k = S[--sp]!;
          const v = S[sp - 1]!;
          const some = open(v);
          const mark = (v.mark & 1) | (a >>> 23);
          let how = ABSENT;
          if (k.kind === KIND_ERROR || (some && v.kind === KIND_ERROR)) {
            cp(R, k.kind === KIND_ERROR ? k : v);
            how = FAIL;
          } else if (some) {
            how = this.#index(v, k, mark !== 0, R);
            if (how === STOPPED) break run;
          }
          if (settle(v, R, how, mark)) pc++;
          else pc = code[pc]!;
          break;
        }
        case 17 satisfies typeof OPCODE_HAS_SEL: {
          const v = S[sp - 1]!;
          if (!open(v)) setBool(v, false);
          else if (!this.#hasSel(v, a)) break run;
          break;
        }
        case 18 satisfies typeof OPCODE_CHAIN_END: {
          const v = S[sp - 1]!;
          if (v.kind !== KIND_ERROR && (v.mark & 1) !== 0) {
            v.mark &= ~1;
            if (!this.some(v)) break run;
          }
          break;
        }
        case 19 satisfies typeof OPCODE_NONE_FALSE:
          if (isNone(S[sp - 1]!)) setBool(S[sp - 1]!, false);
          break;
        case 20 satisfies typeof OPCODE_EQ:
        case 21 satisfies typeof OPCODE_NE:
        case 22 satisfies typeof OPCODE_LT:
        case 23 satisfies typeof OPCODE_LE:
        case 24 satisfies typeof OPCODE_GT:
        case 25 satisfies typeof OPCODE_GE:
        case 26 satisfies typeof OPCODE_ADD:
        case 27 satisfies typeof OPCODE_SUB:
        case 28 satisfies typeof OPCODE_MUL:
        case 29 satisfies typeof OPCODE_DIV:
        case 30 satisfies typeof OPCODE_MOD:
        case 33 satisfies typeof OPCODE_IN: {
          const y = S[--sp]!;
          const x = S[sp - 1]!;
          const k = a & 0xf;
          // Two scalars of one kind, which the hint names, are the most common and compare without a call.
          if (op <= OPCODE_GE && a === k * 0x11 && k !== 0 && k <= KIND_DOUBLE && x.kind === k && y.kind === k && x.somes === 0 && y.somes === 0) {
            setBool(x, holds(op, k === KIND_INT ? w.cmpInt(x, y) : k === KIND_DOUBLE ? compareDoubles(x.d, y.d) : w.cmpUint(x, y)));
            break;
          }
          hinted(op, k, x);
          hinted(op, (a >>> 4) & 0xf, y);
          if (x.kind === KIND_ERROR) break;
          if (y.kind === KIND_ERROR) {
            cp(x, y);
            break;
          }
          if (!this.#binary(op, x, y, R)) break run;
          cp(x, R);
          break;
        }
        case 31 satisfies typeof OPCODE_NEG: {
          const x = S[sp - 1]!;
          hinted(op, a, x);
          if (x.kind === KIND_INT) {
            if (!w.neg(x, x)) setErr(x, ERROR_INT_OVERFLOW);
          } else if (x.kind === KIND_DOUBLE) x.d = -x.d;
          break;
        }
        case 32 satisfies typeof OPCODE_NOT: {
          const x = S[sp - 1]!;
          hinted(op, a, x);
          if (x.kind !== KIND_ERROR) setBool(x, x.lo === 0);
          break;
        }
        case 34 satisfies typeof OPCODE_ITER_INIT: {
          const v = S[sp - 1]!;
          if (v.kind === KIND_ERROR) {
            pc = code[pc]!;
            break;
          }
          sp--;
          pc++;
          this.#startLoop(B + a, v);
          break;
        }
        case 35 satisfies typeof OPCODE_ITER_NEXT: {
          const r = B + (a & ~FLAG);
          const pos = S[r + 1]!;
          const i = pos.lo;
          if (i === pos.a) {
            pc = code[pc]!;
            break;
          }
          pc++;
          if (!this.#next(S[r]!, i, S[r + 2]!) || (a >= FLAG && !this.#next(S[r + 3]!, i, S[r + 4]!))) break run;
          pos.lo = i + 1;
          break;
        }
        case 36 satisfies typeof OPCODE_ITER_LIST: {
          const list = S[sp - 1]!;
          if (!isList(list) || S[sp - 2]!.kind === KIND_ERROR) {
            pc = code[pc]!;
            break;
          }
          sp--;
          pc++;
          this.#startLoop(B + a, list);
          break;
        }
        case 37 satisfies typeof OPCODE_ITER_LISTS: {
          const x = S[sp - 2]!;
          const y = S[sp - 1]!;
          if (!isList(x) || !isList(y)) pc = code[pc]!;
          else if (x.a !== y.a) {
            sp--;
            setBool(x, a >= FLAG);
            pc = code[pc + 1]!;
          } else {
            sp -= 2;
            pc += 2;
            const r = B + (a & ~FLAG);
            this.#startLoop(r, x);
            this.#items(y, S[r + 3]!);
          }
          break;
        }
        case 38 satisfies typeof OPCODE_ALL_JOIN:
        case 39 satisfies typeof OPCODE_EXISTS_JOIN: {
          const or = op === OPCODE_EXISTS_JOIN;
          const acc = S[B + a + 3]!;
          join(acc, S[--sp]!, or);
          if (is(acc, or)) pc++;
          else pc = code[pc]!;
          break;
        }
        case 40 satisfies typeof OPCODE_PUSH_ACC: {
          const acc = S[B + a + 3]!;
          const e = S[--sp]!;
          if (acc.kind !== KIND_ERROR) {
            if (e.kind === KIND_ERROR) cp(acc, e);
            else if (!this.#push(acc, e, e, 1)) break run;
          }
          pc = code[pc]!;
          break;
        }
        case 41 satisfies typeof OPCODE_LIST_NEW:
          // The capacity hint is not reserved, because a literal that ends early would leave scratch the
          // bytes counter never paid for.
          if (!this.alloc(8) || !this.block(KIND_LIST_BUILT, 0, 0, 1, S[sp]!)) break run;
          sp++;
          break;
        case 42 satisfies typeof OPCODE_LIST_PUSH:
        case 43 satisfies typeof OPCODE_LIST_PUSH_OPT: {
          const e = S[--sp]!;
          const list = S[sp - 1]!;
          if (list.kind === KIND_ERROR) break;
          if (e.kind === KIND_ERROR) {
            cp(list, e);
            break;
          }
          if (op === OPCODE_LIST_PUSH_OPT) {
            if (isNone(e)) break;
            e.somes--;
          }
          if (!this.#push(list, e, e, 1)) break run;
          break;
        }
        case 44 satisfies typeof OPCODE_MAP_NEW:
          if (!this.alloc(8 + 16 * a) || !this.block(KIND_MAP_BUILT, a, a, 2, S[sp]!)) break run;
          sp++;
          break;
        case 45 satisfies typeof OPCODE_MAP_PUT:
        case 46 satisfies typeof OPCODE_MAP_PUT_OPT: {
          sp -= 2;
          const e = firstError(S, sp - 1, 3);
          const mp = S[sp - 1]!;
          if (e !== undefined) {
            cp(mp, e);
            break;
          }
          const k = S[sp]!;
          const v = S[sp + 1]!;
          if (op === OPCODE_MAP_PUT_OPT) {
            if (isNone(v)) {
              k.mark = REMOVE;
              set(v, KIND_EMPTY, 0, 0, 0);
            } else v.somes--;
          }
          if (!this.#push(mp, k, v, 2)) break run;
          break;
        }
        case 47 satisfies typeof OPCODE_MAP_PUT_AT: {
          const key = p.consts[code[pc++]!]!;
          const v = S[--sp]!;
          const mp = S[sp - 1]!;
          if (mp.kind === KIND_ERROR) break;
          if (v.kind === KIND_ERROR) {
            cp(mp, v);
            break;
          }
          const h = mp.lo + 1 + 2 * a;
          this.heap.store(h, key);
          this.heap.store(h + 1, v);
          break;
        }
        case 48 satisfies typeof OPCODE_MAP_SEAL: {
          const mp = S[sp - 1]!;
          if (mp.kind !== KIND_ERROR && !this.#seal(mp)) break run;
          break;
        }
        case 49 satisfies typeof OPCODE_CALL: {
          const n = ARITY[a & 0xff]!;
          sp -= n - 1;
          const e = firstError(S, sp - 1, n);
          if (e === undefined) {
            hinted(op, a >>> 8, S[sp - 1]!);
            if (!call(this, a & 0xff, S, sp - 1, R)) break run;
          }
          cp(S[sp - 1]!, e ?? R);
          break;
        }
        case 50 satisfies typeof OPCODE_MATCHES: {
          const x = S[sp - 1]!;
          if (x.kind === KIND_ERROR) break;
          // A rule's param that is a pattern holds its regex's index.
          const re = p.regexes[a >= FLAG ? S[B + (a & ~FLAG)]!.lo : a]!;
          if (!this.pay(((x.a + 1) * re.code.length) / 2)) break run;
          const start = this.textStart(x);
          setBool(x, matchRegex(re, this.text(x, this.ib0), start, start + x.a, this.#regex));
          break;
        }
        case 51 satisfies typeof OPCODE_CALL_HOST: {
          const pos = code[pc++]!;
          const host = a & ~FLAG;
          const n = this.hosts[host]!;
          sp -= n;
          const e = firstError(S, sp, n);
          if (e !== undefined) {
            cp(S[sp++]!, e);
            break;
          }
          this.sp = sp;
          this.pc = pc;
          this.pos = pos;
          this.host = host;
          this.stream = a >= FLAG;
          return EXIT_HOST;
        }
        case 52 satisfies typeof OPCODE_CALL_DEFINE: {
          const pos = code[pc++]!;
          const f = a & ~FLAG;
          const n = p.funcs[f]!.params;
          sp -= n;
          const e = firstError(S, sp, n);
          if (e !== undefined) {
            cp(S[sp++]!, e);
            break;
          }
          if (this.#ncalls + 1 >= this.limits.depth) {
            this.stop = STOP_AT;
            this.pos = pos;
            this.message = `define calls nest more than ${this.limits.depth} deep`;
            break run;
          }
          if (!this.fits(2 * CELL)) break run;
          this.#ncalls++;
          this.#calls.push(this.fn, pc, B, sp, render.open(a >= FLAG));
          if (!this.enter(f, sp)) return this.#stopAt(at, this.#calls[this.#calls.length - CALL_WORDS]!);
          B = sp;
          sp = this.sp;
          pc = 0;
          code = p.funcs[f]!.code;
          break;
        }
        case 53 satisfies typeof OPCODE_EXIT_IF_ERROR: {
          const v = S[sp - 1]!;
          if (v.kind !== KIND_ERROR && !(a >= FLAG && (v.mark & 1) === 0 && isNone(v))) {
            pc++;
            break;
          }
          sp -= a & ~FLAG;
          cp(S[sp - 1]!, v);
          pc = code[pc]!;
          break;
        }
        case 54 satisfies typeof OPCODE_TEXT:
          if (!render.text(p.consts[a]!)) break run;
          break;
        case 55 satisfies typeof OPCODE_EMIT:
          if (!render.emit(a, S[--sp]!, this.fn, at)) break run;
          break;
        case 56 satisfies typeof OPCODE_TEST: {
          const c = S[--sp]!;
          if (c.kind === KIND_ERROR) {
            render.fail(c);
            break run;
          }
          if (is(c, false)) pc = a;
          break;
        }
        case 57 satisfies typeof OPCODE_BIND: {
          const v = S[--sp]!;
          if (v.kind === KIND_ERROR) {
            render.fail(v);
            break run;
          }
          cp(S[B + a]!, v);
          break;
        }
        case 58 satisfies typeof OPCODE_VALUE:
          cp(S[sp++]!, this.values[a]!);
          break;
        case 59 satisfies typeof OPCODE_FOR_INIT: {
          const l = S[--sp]!;
          if (l.kind === KIND_ERROR) {
            render.fail(l);
            break run;
          }
          this.#startLoop(B + a, l);
          break;
        }
        case 60 satisfies typeof OPCODE_FOR_NEXT: {
          const r = B + (a & ~FLAG);
          const pos = S[r + 1]!;
          const i = pos.lo;
          if (i === pos.a) {
            pc++;
            break;
          }
          if (!this.#next(S[r]!, i, S[r + 2]!)) break run;
          if (a >= FLAG) set(S[r + 3]!, KIND_INT, 0, i, 0);
          pos.lo = i + 1;
          pc = code[pc]!;
          break;
        }
        case 61 satisfies typeof OPCODE_END: {
          const calls = this.#calls;
          if (this.#ncalls === 0) {
            if (!render.flush(true)) break run;
            return EXIT_DONE;
          }
          if (!render.close(calls.pop()!, R)) break run;
          this.#ncalls--;
          sp = calls.pop()!;
          this.#base = B = calls.pop()!;
          pc = calls.pop()!;
          this.fn = calls.pop()!;
          code = p.funcs[this.fn]!.code;
          cp(S[sp++]!, R);
          break;
        }
        case 62 satisfies typeof OPCODE_RULE: {
          const top = this.checks[this.nchecks - 1]!;
          if (!top.read) {
            if (!this.read(0, top.node, top.off, S[B]!)) break run;
            top.read = true;
          }
          const r = p.rules[a]!;
          const c = (this.checks[this.nchecks++] ??= new CheckFrame());
          c.fn = this.fn;
          c.pc = pc;
          c.base = B;
          c.sp = sp;
          c.bundle = top.bundle;
          c.step = STEP_RULE;
          c.next = a;
          if (!this.enter(r.func, sp)) return this.#stopAt(at, c.fn);
          cp(S[sp]!, S[B]!);
          for (let i = 0; i < r.args.length; i++) cp(S[sp + 1 + i]!, r.args[i]!);
          B = sp;
          sp = this.sp;
          pc = 0;
          code = p.funcs[r.func]!.code;
          break;
        }
        case 63 satisfies typeof OPCODE_CHECK: {
          const top = this.checks[this.nchecks - 1]!;
          const c = p.checks[a]!;
          const x = code[pc++]!;
          const i = x >>> 2;
          const { node, off } = top;
          if ((x & 3) <= 1) this.#pushCheck(c, off + this.b.fieldOffset(node, i), (x & 3) === 0 ? STEP_FIELD : STEP_INDEX, i, sp, pc);
          else {
            // An option's payload and a box's target take the frame of their value, as tail calls.
            const option = (x & 3) === 2;
            if (option && this.disc(node, 0, off) !== 1) break;
            this.#setCheck(top, c, option ? off + this.b.align[node]! : this.datas[0]!.getUint32(off, true));
            if (top.read && option) S[B]!.somes--;
            sp = B;
          }
          this.p = p = programs[c.bundle]!;
          if (!this.enter(c.func, sp)) return EXIT_STOP;
          B = sp;
          sp = this.sp;
          pc = 0;
          code = p.funcs[c.func]!.code;
          break;
        }
        case 64 satisfies typeof OPCODE_CHECK_CASE: {
          const { node, off } = this.checks[this.nchecks - 1]!;
          const i = this.disc(node, 0, off);
          const n = a & ~FLAG;
          const to = i < n ? code[pc + i]! : 0;
          pc += n;
          if (to === 0) break;
          const c = p.checks[to - 1]!;
          this.#pushCheck(c, off + this.b.align[node]!, a >= FLAG ? STEP_SAME : STEP_CASE, i, sp, pc);
          this.p = p = programs[c.bundle]!;
          if (!this.enter(c.func, sp)) return EXIT_STOP;
          B = sp;
          sp = this.sp;
          pc = 0;
          code = p.funcs[c.func]!.code;
          break;
        }
        case 65 satisfies typeof OPCODE_EACH: {
          // checkEnd goes on with the next element, so the check returns to the pc of the each.
          const top = this.checks[this.nchecks - 1]!;
          const fixed = this.b.length[top.node]!;
          const d = this.datas[0]!;
          if (fixed === 0 && d.getUint32(top.off + 4, true) === 0) {
            pc++;
            break;
          }
          top.next = 1;
          const c = p.checks[a]!;
          this.#pushCheck(c, fixed > 0 ? top.off : d.getUint32(top.off, true), EACH_STEPS[code[pc]!]!, 0, sp, at);
          this.p = p = programs[c.bundle]!;
          if (!this.enter(c.func, sp)) return EXIT_STOP;
          B = sp;
          sp = this.sp;
          pc = 0;
          code = p.funcs[c.func]!.code;
          break;
        }
        case 66 satisfies typeof OPCODE_CHECK_END: {
          const c = this.checks[this.nchecks - 1]!;
          if (this.nchecks === 1) {
            this.nchecks = 0;
            return EXIT_DONE;
          }
          const below = this.checks[this.nchecks - 2]!;
          p = programs[below.bundle]!;
          sp = c.sp;
          pc = c.pc;
          code = p.funcs[c.fn]!.code;
          if ((code[pc]! & 0xff) === OPCODE_EACH) {
            const x = p.checks[code[pc]! >>> 8]!;
            if (this.#nextElement(below, c, x)) {
              // The next element takes the frame of the last, whose stack holds its func's slots.
              this.p = p = programs[x.bundle]!;
              if (!this.enter(x.func, sp)) return EXIT_STOP;
              B = sp;
              sp = this.sp;
              pc = 0;
              code = p.funcs[x.func]!.code;
              break;
            }
            pc += 2;
          }
          this.nchecks--;
          this.p = p;
          this.fn = c.fn;
          this.#base = B = c.base;
          break;
        }
      }
    }
    return this.#stopAt(at, this.fn);
  }

  /** Ends exec at a stop of the instruction at pc of func f. */
  #stopAt(pc: number, f: number): number {
    this.fn = f;
    this.pc = pc;
    return EXIT_STOP;
  }

  /** Makes c, the frame of an element of the list or map of f, the frame of the next one, whose check is x. It returns false if there is none. */
  #nextElement(f: CheckFrame, c: CheckFrame, x: Check): boolean {
    const d = this.datas[0]!;
    const fixed = this.b.length[f.node]!;
    const i = f.next;
    if (i === (fixed > 0 ? fixed : d.getUint32(f.off + 4, true))) return false;
    f.next = i + 1;
    const off = (fixed > 0 ? f.off : d.getUint32(f.off, true)) + i * x.size;
    this.#setCheck(c, x, off);
    c.index = i;
    c.at = off;
    c.next = 0;
    c.read = false;
    return true;
  }

  /** Starts a loop over the list or map v, with its items at slot r, and at r + 1 its position, whose a is their count. */
  #startLoop(r: number, v: Slot): void {
    this.#items(v, this.slots[r]!);
    set(this.slots[r + 1]!, KIND_INT, v.a, 0, 0);
  }

  /**
   * Sets out to what a loop over the list or map v reads its items from, which #next takes. a is the
   * size of an item, and lo is where the first is. Built items are a KIND_LIST_BUILT, in the heap. Items
   * in memory are a KIND_LIST_MEM, with the load of one in the mark, their memory in somes, and its data
   * node in hi. A map's items are its keys.
   */
  #items(v: Slot, out: Slot): void {
    if (v.kind === KIND_LIST_BUILT || v.kind === KIND_MAP_BUILT) {
      set(out, KIND_LIST_BUILT, v.kind === KIND_MAP_BUILT ? 2 : 1, v.lo + 1, 0);
      return;
    }
    const b = this.b;
    const e = v.hi;
    const map = v.kind === KIND_MAP_MEM;
    const t = map ? b.fieldType(e, 0) : e;
    const k = memOf(v);
    set(out, KIND_LIST_MEM, b.size[e]!, map ? v.lo + b.fieldOffset(e, 0) : v.lo, b.loadNode[t]!);
    out.mark = b.load[t]!;
    out.somes = k;
  }

  /** Sets out to item i of a loop's items, which pays as read does. It returns false if the run stopped. */
  #next(items: Slot, i: number, out: Slot): boolean {
    if (items.kind === KIND_LIST_MEM) return this.load(items.somes, items.mark, items.hi, items.lo + i * items.a, out);
    this.heap.load(items.lo + i * items.a, out);
    return true;
  }

  /** Looks up v[k], neither an error: an item of a list by an int, or the value of a key of a map. */
  #index(v: Slot, k: Slot, opt: boolean, out: Slot): number {
    if (isListKind(v.kind)) {
      if (k.hi === 0 && k.lo < v.a) return this.item(v, k.lo, out) ? FOUND : STOPPED;
      if (opt) return ABSENT;
      setErrAt(out, ERROR_INDEX_OUT_OF_BOUNDS, 0, 0, k.lo, k.hi);
      return FAIL;
    }
    if (k.kind === KIND_STR && !this.payBytes(k.a)) return STOPPED;
    const i = this.#find(v, k);
    if (i >= 0) return this.value(v, i, out) ? FOUND : STOPPED;
    if (opt) return ABSENT;
    setErrAt(out, ERROR_NO_SUCH_KEY, k.kind, k.a, k.lo, k.hi);
    out.d = k.d;
    return FAIL;
  }

  /** Sets v, an object or a map, to whether it has the name of select i, unless it is an error. It returns false if the run stopped. */
  #hasSel(v: Slot, i: number): boolean {
    const { field, name } = this.p.sites[i]!;
    if (v.kind === KIND_ERROR) return true;
    if (v.kind === KIND_OBJECT) {
      // A field or flag is always there, and a case only if it is the one set.
      const kind = this.b.kind[v.a];
      const cases = kind === NODE_KIND_VARIANT || kind === NODE_KIND_RESULT;
      setBool(v, !cases || this.disc(v.a, memOf(v), v.lo) === field);
      return true;
    }
    if (!this.payBytes(name.a)) return false;
    setBool(v, this.#find(v, name) >= 0);
    return true;
  }

  /** Looks up field, case or flag i of the object v. */
  #field(v: Slot, i: number, opt: boolean, out: Slot): number {
    const b = this.b;
    const t = v.a;
    const k = memOf(v);
    switch (b.kind[t]) {
      case NODE_KIND_RECORD:
        return this.read(k, b.fieldType(t, i), v.lo + b.fieldOffset(t, i), out) ? FOUND : STOPPED;
      case NODE_KIND_VARIANT:
      case NODE_KIND_RESULT: {
        const d = this.disc(t, k, v.lo);
        if (d === i) return this.read(k, b.caseOf(t, i), v.lo + b.align[t]!, out) ? FOUND : STOPPED;
        if (opt) return ABSENT;
        setErrAt(out, ERROR_CASE_UNSET, 0, i, d, t);
        return FAIL;
      }
    }
    setBool(out, ((le(this.datas[k]!, v.lo, b.size[t]!) >>> i) & 1) === 1);
    return FOUND;
  }

  /** Runs a binary operator on operands that are not errors, of types it takes, into out. It returns false if the run stopped. */
  #binary(op: number, x: Slot, y: Slot, out: Slot): boolean {
    const tx = tag(x);
    const ty = tag(y);
    if (tx === KIND_STR && ty === KIND_STR && op <= OPCODE_GE) {
      if (!this.payBytes(x.a + y.a)) return false;
      setBool(out, holds(op, this.#compareText(x, y)));
      return true;
    }
    switch (op) {
      case OPCODE_EQ:
        return this.#eq(x, y, out);
      case OPCODE_NE:
        if (!this.#eq(x, y, out)) return false;
        setBool(out, !is(out, true));
        return true;
      case OPCODE_LT:
      case OPCODE_LE:
      case OPCODE_GT:
      case OPCODE_GE:
        setBool(out, holds(op, tx === KIND_BOOL ? w.cmpUint(x, y) : compareNumbers(x, y)));
        return true;
      case OPCODE_ADD:
        if (tx === KIND_STR) {
          const n = x.a + y.a;
          if (!this.payBytes(n) || !this.payBytes(n) || !this.alloc(8 + n) || !this.room(n)) return false;
          this.#copyText(x, this.textsLen);
          this.#copyText(y, this.textsLen + x.a);
          this.take(n, out);
          return true;
        }
        if (isListKind(tx)) {
          if (x.a === 0 || y.a === 0) {
            cp(out, x.a === 0 ? y : x);
            return true;
          }
          const n = x.a + y.a;
          if (!this.pay(n) || !this.alloc(8 + 8 * n) || !this.block(KIND_LIST_BUILT, n, n, 1, out)) return false;
          const e = this.#cell;
          for (let i = 0; i < n; i++) {
            if (!(i < x.a ? this.item(x, i, e) : this.item(y, i - x.a, e))) return false;
            this.heap.store(out.lo + 1 + i, e);
          }
          return true;
        }
        break;
      case OPCODE_IN: {
        if (isMapKind(ty)) {
          if (tx === KIND_STR && !this.payBytes(x.a)) return false;
          setBool(out, this.#find(y, x) >= 0);
          return true;
        }
        const items = this.#inItems;
        const e = this.#inItem;
        this.#items(y, items);
        for (let i = 0; i < y.a; i++) {
          if (!this.pay(1) || !this.#next(items, i, e) || !this.#eq(x, e, out)) return false;
          if (is(out, true)) return true;
        }
        setBool(out, false);
        return true;
      }
    }
    if (tx === KIND_DOUBLE) {
      const a = x.d;
      const b = y.d;
      setDouble(out, op === OPCODE_ADD ? a + b : op === OPCODE_SUB ? a - b : op === OPCODE_MUL ? a * b : a / b);
    } else arith(op, x, y, tx === KIND_UINT, out);
    return true;
  }

  /** Copies the bytes of the string s to the built strings at `at`, where there is room. */
  #copyText(s: Slot, at: number): void {
    const from = this.text(s, this.ib2);
    const start = this.textStart(s);
    if (s.a < 32) for (let i = 0; i < s.a; i++) this.texts[at + i] = from[start + i]!;
    else this.texts.set(from.subarray(start, start + s.a), at);
  }

  /** Orders the strings x and y by their bytes. */
  #compareText(x: Slot, y: Slot): number {
    return compareBytes(this.text(x, this.ib0), this.textStart(x), x.a, this.text(y, this.ib1), this.textStart(y), y.a);
  }

  /** Grows the heap by n empty slots. */
  #grow(n: number): boolean {
    if (!this.fits(CELL * n)) return false;
    this.heap.clear(this.#heapLen, this.#heapLen + n, this.#budget);
    this.#heapLen += n;
    return true;
  }

  /** Sets the header of the block at h. */
  #setHeader(h: number, used: number, capacity: number): void {
    set(this.#header, KIND_EMPTY, used, capacity, 0);
    this.heap.store(h, this.#header);
  }

  /** Sets out to a new block of capacity items of width slots, `used` of them in use, as a value of kind. */
  block(kind: number, used: number, capacity: number, width: number, out: Slot): boolean {
    const h = this.#heapLen;
    if (!this.#grow(1 + width * capacity)) return false;
    this.#setHeader(h, used, capacity);
    set(out, kind, used, h, 0);
    return true;
  }

  /**
   * Appends to the built list or map l the item e, or with width 2 the entry of key e and value v. It
   * appends in place when nothing shares the block past l's end, and otherwise in a copy with room to
   * grow. It returns false if the run stopped.
   */
  #push(l: Slot, e: Slot, v: Slot, width: number): boolean {
    if (!this.alloc(8 * width)) return false;
    const heap = this.heap;
    const h = l.lo;
    const n = l.a;
    heap.load(h, this.#header);
    const { a: used, lo: capacity } = this.#header;
    if (n === used && (n < capacity || h + 1 + width * capacity === this.#heapLen)) {
      let room = capacity;
      if (n === capacity) {
        // The block is the last of the heap, so it grows in place.
        room = Math.max(2 * capacity, 4);
        if (!this.#grow(width * (room - capacity))) return false;
      }
      this.#setHeader(h, n + 1, room);
      l.a = n + 1;
    } else {
      if (!this.block(l.kind, n + 1, Math.max(2 * (n + 1), 4), width, l)) return false;
      heap.copy(l.lo + 1, h + 1, width * n);
    }
    const at = l.lo + 1 + width * n;
    heap.store(at, e);
    if (width === 2) heap.store(at + 1, v);
    return true;
  }

  /** Puts the entries of the map literal mp in key order, the last of each key kept and removals dropped. It returns false if the run stopped. */
  #seal(mp: Slot): boolean {
    const n = mp.a;
    if (!this.pay(n)) return false;
    const heap = this.heap;
    const at = mp.lo + 1;
    const k = this.#header;
    let keys = 0;
    for (let i = 0; i < n; i++) {
      heap.load(at + 2 * i, k);
      if (k.kind === KIND_STR) keys += k.a;
    }
    if (!this.payBytes(keys) || !this.#sortEntries(at, n)) return false;
    let kept = 0;
    for (let i = 0; i < n; i++) {
      if (i + 1 < n && this.#cellOrder(at + 2 * i, at + 2 * i + 2) === 0) continue;
      heap.load(at + 2 * i, k);
      if (k.mark !== REMOVE) heap.copy(at + 2 * kept++, at + 2 * i, 2);
    }
    heap.load(at - 1, k);
    this.#setHeader(at - 1, kept, k.lo);
    mp.a = kept;
    return true;
  }

  /** Sorts the n entries of a map at heap index at by key, keeping the order of equal keys. It is a merge sort, bottom up, through scratch past the heap's end. */
  #sortEntries(at: number, n: number): boolean {
    const end = this.#heapLen;
    if (!this.#grow(2 * n)) return false;
    const heap = this.heap;
    let src = at;
    let dst = end;
    for (let width = 1; width < n; width *= 2) {
      for (let lo = 0; lo < n; lo += 2 * width) {
        const mid = Math.min(lo + width, n);
        const hi = Math.min(lo + 2 * width, n);
        let i = lo;
        let j = mid;
        for (let k = lo; k < hi; k++) {
          const right = j < hi && (i >= mid || this.#cellOrder(src + 2 * j, src + 2 * i) < 0);
          heap.copy(dst + 2 * k, src + 2 * (right ? j++ : i++), 2);
        }
      }
      [src, dst] = [dst, src];
    }
    if (src !== at) heap.copy(at, src, 2 * n);
    this.#heapLen = end;
    return true;
  }

  /** The discriminant of the value of data node g at off of memory k. */
  disc(g: number, k: number, off: number): number {
    return le(this.datas[k]!, off, this.b.disc[g]!);
  }

  /**
   * Sets out to the value of data node t at off of memory k. Each box and option that it follows costs
   * a step, paid before it is followed. An option that is set adds one to somes (laze spec/program.md
   * Reading from memory). With bits an enum or char reads as its bits, a uint, as equality compares the
   * fields of objects. It returns false if the run stopped.
   */
  read(k: number, t: number, off: number, out: Slot, bits = false): boolean {
    const b = this.b;
    let somes = 0;
    for (;;) {
      const kind = b.kind[t];
      if (kind === NODE_KIND_OPTION) {
        if (this.disc(t, k, off) === 0) {
          setNone(out);
          break;
        }
        if (!this.pay(1)) return false;
        if (somes === MAX_SOMES) {
          this.stop = STOP_COST;
          return false;
        }
        somes++;
        off += b.align[t]!;
      } else if (kind === NODE_KIND_BOX) {
        if (!this.pay(1)) return false;
        off = this.datas[k]!.getUint32(off, true);
      } else {
        this.#valueAt(k, t, off, bits, out);
        break;
      }
      t = b.elem(t);
    }
    out.somes = somes;
    return true;
  }

  /**
   * The bytes of the value that `peek` read last that are not the object's, or the elements' of the list
   * or map, that it gives: those of the boxes and options around it, and a list's or map's pointer and
   * length.
   */
  around = 0;

  /**
   * Sets out to what read gives, without paying, because the caller is not a run, or the run has paid
   * to read the value. Its somes may be more than MAX_SOMES.
   */
  peek(k: number, t: number, off: number, out: Slot): void {
    const b = this.b;
    let around = b.size[t]!;
    let somes = 0;
    for (;;) {
      const kind = b.kind[t];
      if (kind === NODE_KIND_OPTION) {
        if (this.disc(t, k, off) === 0) {
          setNone(out);
          break;
        }
        off += b.align[t]!;
        t = b.elem(t);
        somes++;
      } else if (kind === NODE_KIND_BOX) {
        off = this.datas[k]!.getUint32(off, true);
        t = b.elem(t);
        around += b.size[t]!;
      } else {
        this.#valueAt(k, t, off, false, out);
        if (out.kind === KIND_OBJECT || (out.kind === KIND_LIST_MEM && b.length[t]! > 0)) around -= b.size[t]!;
        break;
      }
    }
    out.somes = somes;
    this.around = around;
  }

  /** Sets out to the value at off of memory k that load `how` reads with data node t, as read does. It returns false if the run stopped. */
  load(k: number, how: number, t: number, off: number, out: Slot): boolean {
    if (how === LOAD_GENERAL) return this.read(k, t, off, out);
    this.#decode(k, how, t, off, out);
    return true;
  }

  /** Sets out to the value at off of memory k of data node t, no box or option. */
  #valueAt(k: number, t: number, off: number, bits: boolean, out: Slot): void {
    const b = this.b;
    const kind = b.kind[t];
    if (bits && (kind === NODE_KIND_ENUM || kind === NODE_KIND_CHAR)) set(out, KIND_UINT, 0, le(this.datas[k]!, off, b.size[t]!), 0);
    else if (kind === NODE_KIND_ENUM) cp(out, b.name(t, this.disc(t, k, off)));
    else if (kind === NODE_KIND_LIST && b.length[t]! > 0) setMem(out, KIND_LIST_MEM, k, b.length[t]!, off, b.elem(t));
    else this.#decode(k, b.load[t]!, b.loadNode[t]!, off, out);
  }

  /** Sets out to the value at off of memory k that its bytes alone give, by any load but LOAD_GENERAL. */
  #decode(k: number, how: number, t: number, off: number, out: Slot): void {
    decode(this.datas[k]!, k, how, t, off, out);
  }

  /** The bytes of the string s, from textStart(s). An inline string is copied to buf. */
  text(s: Slot, buf: Uint8Array): Uint8Array {
    const space = s.hi;
    if (space < SPACE_MEMS) return this.mems[space]!;
    if (space === SPACE_TEXT) return this.texts;
    if (space === SPACE_INLINE) {
      const v = s.lo;
      buf[0] = v & 0xff;
      buf[1] = (v >>> 8) & 0xff;
      buf[2] = (v >>> 16) & 0xff;
      buf[3] = v >>> 24;
      return buf;
    }
    return space === this.p.space ? this.p.mem : this.b.programs[space - SPACE_PROGRAM]!.mem;
  }

  /** Where the bytes of the string s start in what text returns. */
  textStart(s: Slot): number {
    return s.hi === SPACE_INLINE ? 0 : s.lo;
  }

  /** Sets out to item i of a list, which pays as read does. It returns false if the run stopped. */
  item(s: Slot, i: number, out: Slot): boolean {
    if (s.kind === KIND_LIST_MEM) return this.read(memOf(s), s.hi, s.lo + i * this.b.size[s.hi]!, out);
    this.heap.load(s.lo + 1 + i, out);
    return true;
  }

  /** Sets out to item i of the list s, or of a map to its key i / 2 or value, by i's parity, without paying, as peek does. */
  look(s: Slot, i: number, out: Slot): void {
    if (s.kind === KIND_LIST_BUILT || s.kind === KIND_MAP_BUILT) this.heap.load(s.lo + 1 + i, out);
    else if (s.kind === KIND_LIST_MEM) this.peek(memOf(s), s.hi, s.lo + i * this.b.size[s.hi]!, out);
    else {
      const b = this.b;
      this.peek(memOf(s), b.fieldType(s.hi, i & 1), s.lo + (i >>> 1) * b.size[s.hi]! + b.fieldOffset(s.hi, i & 1), out);
    }
  }

  /** Sets out to the key of entry i of a map. A key in memory is a scalar or a string, so it is read for nothing. */
  key(s: Slot, i: number, out: Slot): void {
    this.look(s, 2 * i, out);
  }

  /** Sets out to the value of entry i of a map, which pays as read does. It returns false if the run stopped. */
  value(s: Slot, i: number, out: Slot): boolean {
    if (s.kind === KIND_MAP_MEM) {
      const b = this.b;
      return this.read(memOf(s), b.fieldType(s.hi, 1), s.lo + i * b.size[s.hi]! + b.fieldOffset(s.hi, 1), out);
    }
    this.heap.load(s.lo + 2 + 2 * i, out);
    return true;
  }

  /**
   * The entry of key k in the map s, or -1. The keys of a map are of one kind, and a number k is
   * converted to it. A k that does not convert without loss is in no entry.
   */
  #find(s: Slot, k: Slot): number {
    if (s.a === 0) return -1;
    if (s.kind === KIND_MAP_MEM) return this.#findMem(s, k);
    const at = s.lo + 1;
    const e = this.#cell;
    this.heap.load(at, e);
    const t = tag(e);
    if (t === KIND_INT || t === KIND_UINT) {
      if (!numberAs(k, t, this.#as)) return -1;
      k = this.#as;
    } else if (tag(k) !== t) return -1;
    let lo = 0;
    let hi = s.a;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      this.heap.load(at + 2 * mid, e);
      const c = this.#keyOrder(e, k);
      if (c === 0) return mid;
      if (c < 0) lo = mid + 1;
      else hi = mid;
    }
    return -1;
  }

  /** As #find, in a map in memory. */
  #findMem(s: Slot, k: Slot): number {
    const b = this.b;
    const kt = b.fieldType(s.hi, 0);
    const kind = b.kind[kt]!;
    const size = b.size[kt]!;
    const signed = isSigned(kind);
    const d = this.datas[memOf(s)]!;
    const x = this.#as;
    let str: Uint8Array = this.ib0;
    let start = 0;
    if (kind === NODE_KIND_STRING || kind === NODE_KIND_CHAR) {
      if (tag(k) !== KIND_STR) return -1;
      str = this.text(k, this.ib0);
      start = this.textStart(k);
      if (kind === NODE_KIND_CHAR) {
        x.lo = decodeRune(str, start, start + k.a);
        x.hi = 0;
        if (k.a === 0 || runeLen !== k.a) return -1;
      }
    } else if (kind === NODE_KIND_BOOL) {
      if (tag(k) !== KIND_BOOL) return -1;
      cp(x, k);
    } else if (!numberAs(k, signed ? KIND_INT : KIND_UINT, x)) return -1;
    const stride = b.size[s.hi]!;
    const first = s.lo + b.fieldOffset(s.hi, 0);
    const key = this.#word;
    let lo = 0;
    let hi = s.a;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const off = first + mid * stride;
      let c: number;
      if (kind === NODE_KIND_STRING) c = compareBytes(this.mems[memOf(s)]!, d.getUint32(off, true), d.getUint32(off + 4, true), str, start, k.a);
      else {
        readInt(d, off, size, signed, key);
        c = signed ? w.cmpInt(key, x) : w.cmpUint(key, x);
      }
      if (c === 0) return mid;
      if (c < 0) lo = mid + 1;
      else hi = mid;
    }
    return -1;
  }

  /** Orders two keys of a map, which are of one kind: ints as signed, strings by their bytes. */
  #keyOrder(x: Slot, y: Slot): number {
    if (x.kind === KIND_STR) return this.#compareText(x, y);
    return x.kind === KIND_INT ? w.cmpInt(x, y) : w.cmpUint(x, y);
  }

  /** Orders the keys in cells i and j of the heap. */
  #cellOrder(i: number, j: number): number {
    this.heap.load(i, this.#cell);
    this.heap.load(j, this.#other);
    return this.#keyOrder(this.#cell, this.#other);
  }

  /** The frame past the top of the walk, pushed. It returns undefined if the run stopped. */
  pushFrame(x: Slot, y?: Slot): boolean {
    if (!this.fits(3 * CELL)) return false;
    const f = (this.frames[this.nframes++] ??= new Frame());
    cp(f.x, x);
    if (y !== undefined) cp(f.y, y);
    f.i = 0;
    return true;
  }

  /**
   * Sets out to whether x equals y, neither an error, as cel-go's types.Equal does. The result is a
   * bool, or compareDepth if a comparison outside any list or map nests more than 512 deep. A list or
   * map ignores an item whose comparison nests too deeply at any depth below it. It returns false if the
   * run stopped.
   */
  #eq(x: Slot, y: Slot, out: Slot): boolean {
    // Scalars and strings compare without a walk.
    if (x.kind <= KIND_STR && y.kind <= KIND_STR && x.somes === 0 && y.somes === 0) {
      const how = this.#compare(x, y);
      setBool(out, how === EQUAL);
      return how !== STOPPED;
    }
    const ex = this.#ex;
    const ey = this.#ey;
    cp(ex, x);
    cp(ey, y);
    this.nframes = 0;
    let pair = true;
    for (;;) {
      if (pair) {
        const how = this.#compare(ex, ey);
        if (how === STOPPED) return false;
        if (how === UNEQUAL) {
          setBool(out, false);
          return true;
        }
        if (how === ENTER) {
          if (this.nframes < MAX_COMPARE_DEPTH) {
            if (!this.pushFrame(ex, ey)) return false;
          } else {
            // Too deep, so the innermost list or map ignores the item it is comparing.
            while (this.nframes > 0 && this.frames[this.nframes - 1]!.x.kind === KIND_OBJECT) this.nframes--;
            if (this.nframes === 0) {
              setErr(out, ERROR_COMPARE_DEPTH);
              return true;
            }
          }
        }
      }
      if (this.nframes === 0) {
        setBool(out, true);
        return true;
      }
      const next = this.#nextPair(ex, ey);
      if (next === STOPPED) return false;
      if (next === UNEQUAL) {
        setBool(out, false);
        return true;
      }
      if (next === DONE) this.nframes--;
      pair = next !== DONE;
    }
  }

  /** Sets x and y to the next pair of the frame on top, and moves past it. Each pair costs a step, then what its values cost to read. */
  #nextPair(x: Slot, y: Slot): number {
    const top = this.frames[this.nframes - 1]!;
    const fx = top.x;
    const fy = top.y;
    const i = top.i;
    if (fx.kind !== KIND_OBJECT) {
      if (i === fx.a) return DONE;
      top.i++;
      if (!this.pay(1)) return STOPPED;
      if (isListKind(fx.kind)) return this.item(fx, i, x) && this.item(fy, i, y) ? ENTER : STOPPED;
      const k = this.#nextKey;
      this.key(fx, i, k);
      if (k.kind === KIND_STR && !this.payBytes(k.a)) return STOPPED;
      const j = this.#find(fy, k);
      if (j < 0) return UNEQUAL;
      return this.value(fx, i, x) && this.value(fy, j, y) ? ENTER : STOPPED;
    }
    const b = this.b;
    const t = fx.a;
    const kind = b.kind[t];
    let ft = NONE;
    let o = b.align[t]!;
    if (kind === NODE_KIND_RECORD || kind === NODE_KIND_TUPLE) {
      if (i < b.fieldCount[t]!) {
        ft = b.fieldType(t, i);
        o = b.fieldOffset(t, i);
      }
    } else if (i === 0) ft = b.caseOf(t, this.disc(t, memOf(fx), fx.lo));
    if (ft === NONE) return DONE;
    top.i++;
    if (!this.pay(1)) return STOPPED;
    return this.read(memOf(fx), ft, fx.lo + o, x, true) && this.read(memOf(fy), ft, fy.lo + o, y, true) ? ENTER : STOPPED;
  }

  /** How x and y compare without looking inside lists, maps or objects. ENTER says that their items decide. */
  #compare(x: Slot, y: Slot): number {
    if (x.somes !== y.somes) return UNEQUAL;
    const kx = x.kind;
    const ky = y.kind;
    if (kx === KIND_NONE || ky === KIND_NONE) return kx === ky ? EQUAL : UNEQUAL;
    let eq = false;
    if (kx === KIND_BOOL && ky === KIND_BOOL) eq = x.lo === y.lo;
    else if (kx === KIND_STR && ky === KIND_STR) {
      if (!this.payBytes(x.a + y.a)) return STOPPED;
      eq = x.a === y.a && this.#compareText(x, y) === 0;
    } else if (isNumber(kx) && isNumber(ky)) eq = compareNumbers(x, y) === 0;
    else if ((isListKind(kx) && isListKind(ky)) || (isMapKind(kx) && isMapKind(ky))) {
      if (x.a === y.a && x.a > 0) return ENTER;
      eq = x.a === y.a;
    } else if (kx === KIND_OBJECT && ky === KIND_OBJECT && x.a === y.a) {
      const b = this.b;
      const t = x.a;
      const kind = b.kind[t];
      if (kind === NODE_KIND_FLAGS) {
        const size = b.size[t]!;
        eq = le(this.datas[memOf(x)]!, x.lo, size) === le(this.datas[memOf(y)]!, y.lo, size);
      } else if (kind === NODE_KIND_VARIANT || kind === NODE_KIND_RESULT) {
        const d = this.disc(t, memOf(x), x.lo);
        eq = d === this.disc(t, memOf(y), y.lo);
        if (eq && b.caseOf(t, d) !== NONE) return ENTER;
      } else {
        if (b.fieldCount[t]! > 0) return ENTER;
        eq = true;
      }
    }
    return eq ? EQUAL : UNEQUAL;
  }
}

/** Sets out to the value at off of `md`, memory k, that its bytes alone give, by any load but LOAD_GENERAL, with data node t. */
export function decode(md: DataView, k: number, how: number, t: number, off: number, out: Slot): void {
  switch (how) {
    case 2 satisfies typeof LOAD_BOOL:
      setBool(out, md.getUint8(off) === 1);
      break;
    case 3 satisfies typeof LOAD_S8:
      setSigned(out, md.getInt8(off));
      break;
    case 4 satisfies typeof LOAD_U8:
      set(out, KIND_UINT, 0, md.getUint8(off), 0);
      break;
    case 5 satisfies typeof LOAD_S16:
      setSigned(out, md.getInt16(off, true));
      break;
    case 6 satisfies typeof LOAD_U16:
      set(out, KIND_UINT, 0, md.getUint16(off, true), 0);
      break;
    case 7 satisfies typeof LOAD_S32:
      setSigned(out, md.getInt32(off, true));
      break;
    case 8 satisfies typeof LOAD_U32:
      set(out, KIND_UINT, 0, md.getUint32(off, true), 0);
      break;
    case 9 satisfies typeof LOAD_S64:
      set(out, KIND_INT, 0, md.getUint32(off, true), md.getUint32(off + 4, true));
      break;
    case 10 satisfies typeof LOAD_U64:
      set(out, KIND_UINT, 0, md.getUint32(off, true), md.getUint32(off + 4, true));
      break;
    case 11 satisfies typeof LOAD_F32:
      setDouble(out, md.getFloat32(off, true));
      break;
    case 12 satisfies typeof LOAD_F64:
      setDouble(out, md.getFloat64(off, true));
      break;
    case 13 satisfies typeof LOAD_CHAR: {
      const n = encodeRune(rune, 0, md.getUint32(off, true));
      set(out, KIND_STR, n, (rune[0]! | (rune[1]! << 8) | (rune[2]! << 16) | (rune[3]! << 24)) >>> 0, SPACE_INLINE);
      break;
    }
    case 14 satisfies typeof LOAD_STRING:
      set(out, KIND_STR, md.getUint32(off + 4, true), md.getUint32(off, true), k);
      break;
    case 15 satisfies typeof LOAD_LIST:
      setMem(out, KIND_LIST_MEM, k, md.getUint32(off + 4, true), md.getUint32(off, true), t);
      break;
    case 16 satisfies typeof LOAD_MAP:
      setMem(out, KIND_MAP_MEM, k, md.getUint32(off + 4, true), md.getUint32(off, true), t);
      break;
    default:
      setMem(out, KIND_OBJECT, k, t, off, 0);
  }
}

const rune = new Uint8Array(4);

// How a pair compares, and what the next item of a frame is.
const EQUAL = 0;
const UNEQUAL = 1;
/** Their items decide, or the frame gave a pair. */
const ENTER = 2;
/** The frame has no items left. */
const DONE = 3;

/** What compareNumbers gives for a NaN, which is in no order. */
const NO_ORDER = 2;

/**
 * Opens v, the operand of a chain step, as the step reads it. An optional that no earlier step opened
 * loses one of its somes and is marked. It returns false for none, which is absent.
 */
function open(v: Slot): boolean {
  if (v.kind === KIND_ERROR || (v.mark & 1) !== 0) return true;
  if (v.somes > 0) {
    v.somes--;
    v.mark |= 1;
    return true;
  }
  return v.kind !== KIND_NONE;
}

/** Sets d to the value that a chain step leaves, the found value r with the chain's mark. It returns false if the step exits the chain. */
function settle(d: Slot, r: Slot, how: number, mark: number): boolean {
  if (how === ABSENT) {
    setNone(d);
    return false;
  }
  cp(d, r);
  if (how === FAIL) return false;
  d.mark = (r.mark & MARK_MEM) | mark;
  return true;
}

/** Sets d to d && y, or with or d || y, of two evaluated terms: the deciding bool, and otherwise the first error, or the other bool. */
function join(d: Slot, y: Slot, or: boolean): void {
  if (is(d, or)) return;
  if (is(y, or) || d.kind !== KIND_ERROR) cp(d, y);
}

/** The first error of the n slots of S from `first`, if any. */
function firstError(S: readonly Slot[], first: number, n: number): Slot | undefined {
  for (let i = first; i < first + n; i++) if (S[i]!.kind === KIND_ERROR) return S[i];
  return undefined;
}

/** The hint of a slot of each kind, or 0 for a kind that no hint names. */
const HINTS = [0, 1, 2, 3, 4, 5, 6, 6, 7, 7, 0, 0];

/** Throws unless x, an operand of op, is an error or of the kind that hint names, if it names one. An operand of another kind is a compiler bug. */
function hinted(op: number, hint: number, x: Slot): void {
  if (hint !== 0 && x.kind !== KIND_ERROR && (x.somes !== 0 || HINTS[x.kind] !== hint)) unhinted(op, hint, x);
}

/** This is apart from hinted, so that the machine's loop holds no formatting. */
function unhinted(op: number, hint: number, x: Slot): never {
  throw new Error(`laze: an operand of opcode ${op} is of kind ${tag(x)}, not of its hinted kind ${hint}`);
}

/** Whether comparison op holds of two operands that order as c. */
function holds(op: number, c: number): boolean {
  switch (op) {
    case OPCODE_EQ:
      return c === 0;
    case OPCODE_NE:
      return c !== 0;
    case OPCODE_LT:
      return c === -1;
    case OPCODE_LE:
      return c === -1 || c === 0;
    case OPCODE_GT:
      return c === 1;
  }
  return c === 0 || c === 1;
}

/** Sets out to the int v. */
function setSigned(out: Slot, v: number): void {
  set(out, KIND_INT, 0, v >>> 0, v < 0 ? 0xffffffff : 0);
}

function isNumber(k: number): boolean {
  return k === KIND_INT || k === KIND_UINT || k === KIND_DOUBLE;
}

/** Sets out to the number k as an int or a uint, as `to` says. It returns false if k is not a number, or does not convert without loss. */
function numberAs(k: Slot, to: number, out: Slot): boolean {
  const t = tag(k);
  if (t === KIND_DOUBLE) {
    set(out, to, 0, 0, 0);
    return to === KIND_INT ? checkedInt(out, k.d) && w.intToDouble(out) === k.d : checkedUint(out, k.d) && w.uintToDouble(out) === k.d;
  }
  if (t !== KIND_INT && t !== KIND_UINT) return false;
  set(out, to, 0, k.lo, k.hi);
  return t === to || k.hi < 0x80000000;
}

/** Sets out to d truncated to an int, if it is in range. */
export function checkedInt(out: w.Words, d: number): boolean {
  if (!(d > -(2 ** 63) && d < 2 ** 63)) return false;
  w.setDouble(out, Math.trunc(d) + 0);
  return true;
}

/** Sets out to d truncated to a uint, if it is in range. */
export function checkedUint(out: w.Words, d: number): boolean {
  if (!(d >= 0 && d < 2 ** 64)) return false;
  w.setDouble(out, Math.trunc(d) + 0);
  return true;
}

/** Orders two numbers of any kinds, as cel-go orders them: -1, 0 or 1, or NO_ORDER for a NaN. */
function compareNumbers(x: Slot, y: Slot): number {
  const tx = x.kind;
  const ty = y.kind;
  if (tx === KIND_DOUBLE && ty === KIND_DOUBLE) return compareDoubles(x.d, y.d);
  if ((tx === KIND_DOUBLE && x.d !== x.d) || (ty === KIND_DOUBLE && y.d !== y.d)) return NO_ORDER;
  if (tx === ty) return tx === KIND_INT ? w.cmpInt(x, y) : w.cmpUint(x, y);
  if (tx === KIND_DOUBLE) return compareDoubles(x.d, ty === KIND_INT ? w.intToDouble(y) : w.uintToDouble(y));
  if (ty === KIND_DOUBLE) return compareDoubles(tx === KIND_INT ? w.intToDouble(x) : w.uintToDouble(x), y.d);
  if (tx === KIND_INT) return x.hi >= 0x80000000 ? -1 : w.cmpUint(x, y);
  return y.hi >= 0x80000000 ? 1 : w.cmpUint(x, y);
}

function compareDoubles(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : a === b ? 0 : NO_ORDER;
}

/** Sets out to x op y, ints or with unsigned uints, checked. out is neither x nor y. */
function arith(op: number, x: Slot, y: Slot, unsigned: boolean, out: Slot): void {
  set(out, unsigned ? KIND_UINT : KIND_INT, 0, 0, 0);
  let ok = true;
  switch (op) {
    case OPCODE_ADD:
      ok = w.add(out, x, y, unsigned);
      break;
    case OPCODE_SUB:
      ok = w.sub(out, x, y, unsigned);
      break;
    case OPCODE_MUL:
      ok = w.mul(out, x, y, unsigned);
      break;
    default:
      if (y.lo === 0 && y.hi === 0) {
        setErr(out, op === OPCODE_DIV ? ERROR_DIVISION_BY_ZERO : ERROR_MODULUS_BY_ZERO);
        return;
      }
      ok = unsigned || !(x.hi === 0x80000000 && x.lo === 0 && y.hi === 0xffffffff && y.lo === 0xffffffff);
      if (ok) w.div(out, x, y, unsigned, op === OPCODE_MOD);
  }
  if (!ok) setErr(out, unsigned ? ERROR_UINT_OVERFLOW : ERROR_INT_OVERFLOW);
}
