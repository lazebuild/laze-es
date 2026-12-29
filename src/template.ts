import { Arena, RESERVED, View } from "./arena.ts";
import { callErrorOf, Calls, scalarSlot, storeScalar, type Callee } from "./call.ts";
import { copy } from "./copy.ts";
import { TooLargeError, ValidateError } from "./errors.ts";
import { Report } from "./gen/html.ts";
import {
  ESCAPER_RESOURCE_COMPONENT,
  ESCAPER_URL,
  OPCODE_ALL_JOIN,
  OPCODE_BRANCH,
  OPCODE_CALL_DEFINE,
  OPCODE_CALL_HOST,
  OPCODE_EMIT,
  OPCODE_EXISTS_JOIN,
  OPCODE_EXIT_IF_ERROR,
  OPCODE_FOR_NEXT,
  OPCODE_INDEX,
  OPCODE_ITER_INIT,
  OPCODE_ITER_LIST,
  OPCODE_ITER_LISTS,
  OPCODE_ITER_NEXT,
  OPCODE_MAP_PUT_AT,
  OPCODE_PUSH_ACC,
  OPCODE_SEL,
} from "./gen/program.consts.ts";
import { NODE_KIND_MAP } from "./gen/layout.consts.ts";
import type { Program } from "./gen/program.ts";
import { Limits, MAX_DEPTH, MAX_LIMIT_BYTES, NOTHING, type Limit, type Spent } from "./limits.ts";
import { argKind, bind, Call, CallError, checkScalar, Interface, validateArg, type Arg, type Implementation, type Need, type Scalar, type Sink, type Values } from "./link.ts";
import { hasHeader, PROGRAM_HEADER, type Linked } from "./linked.ts";
import { Bundles, NONE, programOf, VERSION, type Bound } from "./load.ts";
import { EXIT_DONE, EXIT_HOST, Machine, STOP_ARENA, STOP_CALL, STOP_COST, STOP_MEMORY, STOP_NONE, STOP_REFUSED, STOP_RENDER } from "./machine.ts";
import type { Holes } from "./render.ts";
import { machineOf } from "./rules.ts";
import { KIND_LIST_MEM, KIND_MAP_MEM, KIND_STR, set, setMem, Slot } from "./slot.ts";
import { validate, validatorOf } from "./validate.ts";

export { CHUNK } from "./render.ts";

/**
 * A compiled template set, loaded with the packages that its program names (laze spec/program.md
 * Rendering a set). It holds no state, and any number of instances share it.
 */
export class TemplateSet {
  /** @internal */
  readonly program: Program;
  /** @internal */
  readonly bundles: Bundles;
  /** @internal */
  readonly bound: Bound;
  /** The number of params of each func that it calls before the sinks. @internal */
  readonly hosts: readonly number[];
  /** @internal */
  readonly holes: Holes;
  /** The package of each of the program's links. */
  readonly #links: readonly Linked[];

  private constructor(program: Program, bundles: Bundles, links: readonly number[]) {
    this.program = program;
    this.bundles = bundles;
    // A program's strings are in the space of its bundle, and a set's is past the last.
    this.bound = bundles.bind(program, links);
    this.#links = links.slice(1).map((k) => bundles.linked[k]!);
    const { imports } = this;
    this.hosts = Array.from(program.hosts, (h) => valueParams(imports[h.import]!, h.member));
    this.holes = holesOf(program, this.bound);
  }

  /**
   * Loads the set of a `.laze` file, which holds its program, with packages that hold every package it
   * names, and those they import, in any order. It throws an Error if the file does not hold a program
   * of this version, or a package it names is not given. The set keeps `file` and does not copy it.
   *
   * The program is trusted to be what `Compiler.compileSet` or `laze compile` gave. One that was changed
   * since may throw anything, not stop, or render anything. Load only files that you compiled or whose
   * source you trust.
   */
  static load(file: Uint8Array, ...packages: readonly Linked[]): TemplateSet {
    if (!hasHeader(file, PROGRAM_HEADER)) throw new Error("laze: the file is not a program's .laze file of this laze: bad_header at offset 0");
    const program = programOf(file);
    const again = `compile the set again, with a laze compile or library that writes version ${VERSION}`;
    try {
      validate(new Arena(), program);
    } catch (e) {
      if (e instanceof ValidateError) throw new Error(`laze: the set's program is not valid for version ${VERSION}, ${e.message}: ${again}`);
      throw e;
    }
    if (program.version !== VERSION) throw new Error(`laze: the set's program is of version ${program.version}, and this runtime reads version ${VERSION}: ${again}`);
    const bundles = new Bundles(packages);
    // The packages' own programs load now, so that one of another version fails here and not in a render.
    void bundles.programs;
    const links = bundles.links(program, bundles.linked.length);
    if (typeof links === "number") {
      throw new Error(`laze: the set's program names the package ${program.links.at(links)}, which is not given: give the packages the set was compiled with, or if one changed, compile the set again`);
    }
    return new TemplateSet(program, bundles, links);
  }

  /** The interface at `index` of the package of `link`, which numbers the program's links from 1. @internal */
  interface(link: number, index: number): Interface {
    return new Interface(this.#links[link - 1]!, index);
  }

  /** The interfaces that the set imports and uses, in the order of its program. `instantiate` takes an implementation of each. */
  get imports(): readonly Interface[] {
    return Array.from(this.program.imports, (i) => this.interface(i.link, i.interface));
  }
}

/** The number of params of member i of x before the sinks it ends with. */
function valueParams(x: Interface, i: number): number {
  const { params } = x.members[i]!;
  const n = params.findIndex(({ kind }) => kind === "sink" || kind === "values");
  return n < 0 ? params.length : n;
}

/** The report of each hole whose filter may replace its value, so that a render gives a report without building it. */
function holesOf(program: Program, { funcs }: Bound): Holes {
  const arena = new Arena();
  const holes = new Map<number, Map<number, View>>();
  for (const [f, { code }] of funcs.entries()) {
    const at = new Map<number, View>();
    for (let pc = 0; pc < code.length; pc += 1 + extraWords(code[pc]! & 0xff)) {
      const esc = code[pc]! >>> 8;
      if ((code[pc]! & 0xff) !== OPCODE_EMIT || (esc !== ESCAPER_URL && esc !== ESCAPER_RESOURCE_COMPONENT)) continue;
      const { label, line, col } = placeOf(program, positionOf(program, f, pc));
      const report = arena.new(Report);
      report.label = arena.newString(label);
      report.line = line;
      report.col = col;
      report.filter = esc === ESCAPER_URL ? "url" : "resourceComponent";
      at.set(pc, report.$view);
    }
    if (at.size > 0) holes.set(f, at);
  }
  return holes;
}

/** The number of words that follow the word of an instruction op of a define. */
function extraWords(op: number): number {
  switch (op) {
    case OPCODE_ITER_LISTS:
      return 2;
    case OPCODE_BRANCH:
    case OPCODE_SEL:
    case OPCODE_INDEX:
    case OPCODE_ITER_INIT:
    case OPCODE_ITER_NEXT:
    case OPCODE_ITER_LIST:
    case OPCODE_ALL_JOIN:
    case OPCODE_EXISTS_JOIN:
    case OPCODE_PUSH_ACC:
    case OPCODE_EXIT_IF_ERROR:
    case OPCODE_FOR_NEXT:
    case OPCODE_MAP_PUT_AT:
    case OPCODE_CALL_HOST:
    case OPCODE_CALL_DEFINE:
      return 1;
  }
  return 0;
}

/**
 * A template set linked to an implementation of each interface that it imports (laze spec/interface.md
 * Instantiate). It reads each value that it uses once, when `instantiate` makes it, and holds no other
 * state.
 */
export class Instance {
  /** @internal */
  readonly set: TemplateSet;
  /** @internal */
  readonly callees: readonly Callee[];
  /** The values, which are memory 0 of every render, and the slot of each. @internal */
  readonly values: Arena;
  /** @internal */
  readonly slots: readonly Slot[];
  /** How many instances its calls pass through, with itself. */
  readonly height: number;

  /** @internal */
  constructor(set: TemplateSet, callees: readonly Callee[], values: Arena, slots: readonly Slot[], height: number) {
    this.set = set;
    this.callees = callees;
    this.values = values;
    this.slots = slots;
    this.height = height;
  }

  /** The export of the interface `name` of the set's package, or undefined if the set's world exports none of that name. */
  export(name: string): Export | undefined {
    const { set } = this;
    const all = [...set.program.exports];
    for (const { link, interface: index } of all) {
      const x = set.interface(link, index);
      if (x.name !== name) continue;
      const funcs = new Map(all.filter((e) => e.link === link && e.interface === index).map((e) => [e.member, e.func]));
      return new Export(this, x, funcs);
    }
    return undefined;
  }
}

/**
 * Links `set` to `implementations`, one for each interface that it imports and uses, in any order. Then
 * it reads each value that the set uses, and validates it. It throws a BindError if they do not match
 * the imports, and for a value that fails or is not valid an Error whose cause says why.
 */
export function instantiate(set: TemplateSet, ...implementations: readonly Implementation[]): Instance {
  const { program, bundles: b, imports } = set;
  // The members that each import uses: its values, then its funcs.
  const uses = [...program.values, ...program.hosts];
  const needs: Need[] = imports.map((x, k) => ({ interface: x, members: uses.filter((u) => u.import === k).map((u) => u.member) }));
  const bound = bind(needs, implementations);
  const used = uses.map(({ import: k, member }) => {
    const x = imports[k]!;
    const { implementation, members } = bound[k]!;
    return { implementation, declared: x.members[member]!, member: members[needs[k]!.members.indexOf(member)]!, name: `${x.name}.${x.members[member]!.name}` };
  });
  const values = new Arena();
  const call = new Call(new Arena());
  const work = new Arena();
  const offsets = used.slice(0, program.values.length).map(({ implementation, declared, member, name }) => {
    call.clear();
    try {
      const type = declared.type!;
      const x = implementation.call(member, [], call);
      if (argKind(type) === "scalar") {
        checkScalar(type, x);
        storeScalar(b, b.data[b.id(type)]!, x, call.out);
      }
      const value = { $type: type, $view: new View(call.out, RESERVED) };
      validate(work, value);
      return copy(values, value).$view.offset;
    } catch (e) {
      const cause = e instanceof ValidateError ? new CallError("call_failed", `its value is not valid: ${e.message}`) : callErrorOf(e);
      throw new Error(`the value ${name}: ${cause.message}`, { cause });
    }
  });
  const m = new Machine();
  m.b = b;
  m.setArena(0, values);
  const slots = offsets.map((at, i) => {
    const s = new Slot();
    m.peek(0, set.bound.types[program.values.at(i).type]!, at, s);
    return s;
  });
  const callees = used.slice(offsets.length).map(({ implementation, declared, member, name }, i): Callee => {
    const params = declared.params.slice(0, set.hosts[i]);
    return {
      implementation,
      member,
      name,
      params: params.map((p) => b.id(p.type)),
      kinds: params.map((p) => p.kind),
      result: declared.type === undefined ? NONE : b.id(declared.type),
      scalar: declared.type !== undefined && argKind(declared.type) === "scalar",
    };
  });
  return new Instance(set, callees, values, slots, Math.max(1, ...bound.map((x) => 1 + x.implementation.height)));
}

/**
 * Why a render failed, and where: the label of a source, and the line and column in it, both from 1, or
 * 0 for an error at no place, such as an argument that the render was not given. Its cause is the error
 * that host code threw, if a call of it failed the render.
 */
export class RenderError extends Error {
  readonly label: string;
  readonly line: number;
  readonly col: number;
  /** The message without the place. */
  readonly detail: string;
  /** The limit that stopped the render, if one did. */
  readonly limit: Limit | undefined;
  /** What the render spent until it failed. */
  spent: Spent = NOTHING;

  /** @internal */
  constructor(detail: string, limit?: Limit, { label, line, col }: Place = { label: "", line: 0, col: 0 }, options?: ErrorOptions) {
    super(line === 0 ? detail : `${label}:${line}:${col}: ${detail}`, options);
    this.label = label;
    this.line = line;
    this.col = col;
    this.detail = detail;
    this.limit = limit;
  }
}

/**
 * An interface that an instance exports. It is an implementation of the interface, so the generated
 * client of the interface renders its funcs, and another set links to it. `render` renders a func by its
 * index.
 */
export class Export implements Implementation {
  readonly interface: Interface;
  readonly #in: Instance;
  /** The index of the func of each member that the set defines. */
  readonly #funcs: ReadonlyMap<number, number>;

  /** @internal */
  constructor(instance: Instance, x: Interface, funcs: ReadonlyMap<number, number>) {
    this.#in = instance;
    this.interface = x;
    this.#funcs = funcs;
  }

  get height(): number {
    return this.#in.height;
  }

  /**
   * Renders the func `member` to the sinks that its arguments end with, as `render` does, with
   * `call.out` as its work arena. It throws a CallError, whose cause is the RenderError of a render that
   * failed, or the error of a sink that refused.
   */
  call(member: number, args: readonly Arg[], call: Call): Scalar {
    const m = machineOf(call.out);
    try {
      this.#run(m, call.out, member, args, call.limits);
    } catch (e) {
      if (e instanceof RenderError) e.spent = m.spent;
      if (m.stop === STOP_REFUSED) throw new CallError("refused", undefined, { cause: e });
      if (e instanceof TooLargeError) throw new CallError("too_large");
      if (e instanceof RenderError) throw e.limit === undefined ? new CallError("call_failed", e.message, { cause: e }) : new CallError(e.limit, undefined, { cause: e });
      throw e;
    } finally {
      call.spent = m.spent;
      m.release();
    }
    return 0;
  }

  /**
   * Renders the func `member` of the interface with `args`, one for each of its params, in the work arena
   * `work`. They end with the func's sinks: one of its output, and for a set that writes HTML one of its
   * reports, each a value of `Report` of the module `html`:
   *
   * ```ts
   * page.render(work, 0, [
   *   { kind: "value", value: order.$view },
   *   { kind: "sink", value: (bytes) => response.write(bytes) },
   *   { kind: "values", value: (view) => console.warn(formatReport(Report.read(view.arena, view.offset))) },
   * ]);
   * ```
   *
   * The output arrives in writes of at most `CHUNK` bytes, each valid until the sink returns. The render
   * validates each argument in memory first. One that fails has written part of its output, which the
   * caller discards. It throws a RenderError for a limit, a value with no text, a failed call or
   * arguments that the func does not take, and a TooLargeError if `work` can't hold what the render
   * needs. A sink that throws ends the render, which throws the sink's error.
   *
   * The render uses only the free space of `work`, and leaves its values as they were. What the render
   * and all its calls hold at once is at most the max of `work` together. The arena keeps the memory for
   * the next render.
   *
   * The default of `limits` is `Limits.untrusted` of the size of the arguments (laze spec/template.md
   * Values): 8 for each, the bytes that one in memory takes, and those of a string or a list of u8.
   * It returns what the render spent: its steps, and the bytes of the values that it built.
   */
  render(work: Arena, member: number, args: readonly Arg[], limits?: Limits): Spent {
    const m = machineOf(work);
    try {
      this.#run(m, work, member, args, limits);
      return m.spent;
    } catch (e) {
      if (e instanceof RenderError) e.spent = m.spent;
      throw e;
    } finally {
      m.release();
    }
  }

  /** Renders, in the order of laze spec/template.md Cost: the arguments, which it validates and whose size fixes the limits that are not given, then the program. */
  #run(m: Machine, work: Arena, member: number, args: readonly Arg[], given: Limits | undefined): void {
    const { set: loaded, callees, values, slots } = this.#in;
    const { bundles: b, bound, hosts, holes } = loaded;
    // A render that fails before it runs spends nothing.
    m.busy = true;
    m.stop = STOP_NONE;
    m.limit({ steps: 0, bytes: 0, output: 0, depth: 0 });
    const f = this.#funcs.get(member);
    if (f === undefined) throw new RenderError(`${this.interface.name} has no func ${member} that the set exports`);
    const { name, params } = this.interface.members[member]!;
    const func = `${this.interface.name}.${name}`;
    if (args.length !== params.length) throw new RenderError(`${func} takes ${params.length} argument${params.length === 1 ? "" : "s"}, not ${args.length}`);
    for (const [i, a] of args.entries()) if (a.kind !== params[i]!.kind) throw new RenderError(`${func}'s argument ${params[i]!.name} is not of its type`);
    const count = bound.funcs[f]!.params;
    const calls = (m.calls ??= new Calls(m));
    const { render } = calls;
    render.start(args[count]!.value as Sink, args[count + 1]?.value as Values | undefined, holes);
    m.render = render;
    m.p = bound;
    m.values = slots;
    m.hosts = hosts;
    if (!m.ready(b, bound.sizes, work, count, false)) throw new TooLargeError();
    m.setArena(0, values);
    // The size of the arguments, and what they count toward the bytes limit before any is bound: 8 each,
    // and the bytes a string or bytes holds or a value in memory spans, with the pointer of a box and the
    // pointer and length of a list.
    const most = Math.min(given?.bytes ?? MAX_LIMIT_BYTES, MAX_LIMIT_BYTES);
    let size = 0;
    let counted = 0;
    let memories = 0;
    const charge = (n: number): void => {
      counted += n;
      if (counted > most) throw new RenderError("memory_limit", "memory_limit");
    };
    for (let i = 0; i < count; i++) {
      const a = args[i]!;
      size += 8;
      charge(8);
      if (a.kind === "text" || a.kind === "bytes") {
        m.setBytes(++memories, a.value);
        size += a.value.length;
        charge(a.value.length);
      } else if (a.kind === "value" || a.kind === "box" || a.kind === "list") {
        const around = a.kind === "list" ? 8 : a.kind === "box" ? 4 : 0;
        try {
          size += around + validateArg(params[i]!.type, a, work, m.rest);
        } catch (e) {
          if (e instanceof ValidateError) throw new RenderError(`${func}'s argument ${params[i]!.name}: ${e.message}`);
          throw e;
        }
        m.setArena(++memories, a.value.arena);
        charge(around + validatorOf(work).span);
      }
    }
    const limits = given ?? Limits.untrusted(size);
    if (limits.depth > MAX_DEPTH) throw new RangeError(`laze: a depth limit of more than ${MAX_DEPTH}`);
    m.limit(limits);
    let k = 0;
    for (let i = 0; i < count; i++) {
      const a = args[i]!;
      const type = params[i]!.type;
      const d = b.data[b.id(type)]!;
      const s = m.slots[i]!;
      let ok = m.pay(1) && m.alloc(8);
      if (!ok) throw this.#stopped(m, false);
      if (a.kind !== "scalar") k++;
      switch (a.kind) {
        case "scalar":
          if (!scalarSlot(b, d, a.value, s)) throw new RenderError(`${func}'s argument ${params[i]!.name} is not a value of its type`);
          break;
        case "text":
          ok = m.payBytes(a.value.length) && m.alloc(a.value.length);
          set(s, KIND_STR, a.value.length, 0, k);
          break;
        case "bytes":
          setMem(s, KIND_LIST_MEM, k, a.value.length, 0, b.elem(d));
          break;
        case "list":
          setMem(s, b.kind[d] === NODE_KIND_MAP ? KIND_MAP_MEM : KIND_LIST_MEM, k, a.value.length, a.value.offset, b.elem(d));
          break;
        case "box":
          // Following a box costs a step.
          ok = m.pay(1) && m.read(k, b.elem(d), a.value.offset, s);
          break;
        case "value":
          ok = m.read(k, d, a.value.offset, s);
      }
      if (!ok) throw this.#stopped(m, false);
    }
    if (limits.depth === 0) throw new RenderError("define calls nest more than 0 deep");
    render.output = limits.output;
    // The results in memory are the last memory of the run, which only grows. A set that calls nothing has none.
    if (callees.length > 0) calls.start(k + 1);
    if (!m.enter(f, 0)) throw new TooLargeError();
    for (let exit = m.exec(); exit !== EXIT_DONE; exit = m.exec()) if (exit !== EXIT_HOST || !calls.run(callees)) throw this.#stopped(m, true);
  }

  /** The error of the stop of a render, with the place of the instruction that stopped it if it ran. */
  #stopped(m: Machine, ran: boolean): unknown {
    const { set, callees } = this.#in;
    if (m.stop === STOP_ARENA) return new TooLargeError();
    if (m.stop === STOP_REFUSED) return m.error;
    const { limited } = m;
    if (!ran) return new RenderError(limited!, limited);
    const here = m.stop === STOP_COST || m.stop === STOP_MEMORY || m.stop === STOP_RENDER;
    const at = placeOf(set.program, here ? positionOf(set.program, m.fn, m.pc) : m.pos);
    if (m.stop === STOP_CALL) return new RenderError(`${m.code}: ${callees[m.host]!.name}: ${m.message}`, undefined, at, m.error === undefined ? undefined : { cause: m.error });
    return new RenderError(limited ?? m.message, limited, at);
  }
}

/** A place in a source. */
interface Place {
  readonly label: string;
  readonly line: number;
  readonly col: number;
}

/** The source position of the instruction at pc of func f. */
function positionOf(program: Program, f: number, pc: number): number {
  const { spans } = program.funcs.at(f);
  return spans.at(2 * last(spans.length / 2, (k) => spans.at(2 * k) <= pc) + 1);
}

/** The place of the source position `at`. */
function placeOf({ sources }: Program, at: number): Place {
  const { label, start, lines } = sources.at(last(sources.length, (k) => sources.at(k).start <= at));
  const line = last(lines.length, (k) => lines.at(k) <= at - start);
  return { label, line: line + 1, col: at - start - lines.at(line) + 1 };
}

/** The last of 0 to n - 1 for which `atMost` holds, by binary search. It holds for the first, and for those up to some place. */
function last(n: number, atMost: (k: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (atMost(mid)) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}
