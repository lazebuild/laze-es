import type { Arena, View } from "./arena.ts";
import { TooLargeError, ValidateError } from "./errors.ts";
import {
  INTERFACE_DECL_MEMBERS,
  INTERFACE_DECL_NODE,
  LAYOUT_INTERFACES,
  MEMBER_HASH,
  MEMBER_KIND,
  MEMBER_KIND_FUNC,
  MEMBER_NAME,
  MEMBER_PARAM_NAME,
  MEMBER_PARAM_TYPE,
  MEMBER_PARAMS,
  MEMBER_TYPE,
  NODE_ELEM_LEN,
  NODE_KIND,
  NODE_KIND_BOOL,
  NODE_KIND_BOX,
  NODE_KIND_CHAR,
  NODE_KIND_ENUM,
  NODE_KIND_FLAGS,
  NODE_KIND_LIST,
  NODE_KIND_MAP,
  NODE_KIND_S64,
  NODE_KIND_SINK,
  NODE_KIND_SOURCE,
  NODE_KIND_STRING,
  NODE_KIND_TRUSTED,
  NODE_KIND_U64,
  NODE_KIND_U8,
  SIZEOF_INTERFACE_DECL,
  SIZEOF_MEMBER,
  SIZEOF_MEMBER_PARAM,
} from "./gen/layout.consts.ts";
import { NOTHING, type Limit, type Limits, type Spent } from "./limits.ts";
import { declaration, declarationName, elemOf, follow, hashAt, NODE_PARTS, nodeAt, OPTION_U32, textAt, type Linked, type LinkedType } from "./linked.ts";
import type { Field, Read, Type, Write } from "./types.ts";
import { validatorOf } from "./validate.ts";

/** The greatest height of an instance, which is 1 more than that of its highest implementation. So calls between instances nest at most 16 deep. */
export const MAX_HEIGHT = 16;

/**
 * How a value of a type passes in a call:
 *
 * - `scalar`: a number, bool, char, enum or flags type
 * - `text`: a string or a trusted type
 * - `bytes`: a list of u8 of any length
 * - `value`: a record, tuple, variant, result, option or fixed list, in memory
 * - `list`: any other list, or a map, by its handle
 * - `box`: a box, by what it holds
 * - `sink`: a sink of u8 or of a trusted type
 * - `values`: a sink of a data type
 * - `source`: a source of u8 or of a trusted type
 */
export type ArgKind = "scalar" | "text" | "bytes" | "value" | "list" | "box" | "sink" | "values" | "source";

/**
 * A scalar in a call: the number of an integer or a float, 1 or 0 for a bool, a char's scalar value,
 * the index of an enum's case, or the bits of a flags type. An s64 or a u64 is a bigint, and nothing
 * else is.
 */
export type Scalar = number | bigint;

/** Takes the next bytes that a func writes, which are valid until it returns. A piece of text may end inside a character. It throws to refuse them, which fails the call. */
export type Sink = (bytes: Uint8Array) => void;

/** Takes the next value that a func writes, which is valid until it returns. It throws to refuse it, which fails the call. */
export type Values = (value: View) => void;

/** Gives the next bytes that a func reads, at least one, or undefined at the end. A piece of text may end inside a character. */
export type Source = () => Uint8Array | undefined;

/** What a list, a map or a string is in an arena: its first byte and its number of elements, entries or bytes. */
export interface Handle {
  readonly arena: Arena;
  readonly offset: number;
  readonly length: number;
}

/** An argument of a call. Its bytes are valid only during the call. */
export type Arg =
  | { readonly kind: "scalar"; readonly value: Scalar }
  | { readonly kind: "text" | "bytes"; readonly value: Uint8Array }
  | { readonly kind: "value" | "box"; readonly value: View }
  | { readonly kind: "list"; readonly value: Handle }
  | { readonly kind: "sink"; readonly value: Sink }
  | { readonly kind: "values"; readonly value: Values }
  | { readonly kind: "source"; readonly value: Source };

/** A param of a func. */
export interface Param {
  readonly name: string;
  readonly type: LinkedType;
  readonly kind: ArgKind;
}

/** A member of an interface. */
export interface Member {
  readonly name: string;
  readonly kind: "func" | "value";
  /** A func's params. A value has none. */
  readonly params: readonly Param[];
  /** A func's result, or undefined if it has none, or the type of a value. */
  readonly type: LinkedType | undefined;
  /** The member's func hash, in hex (laze spec/layout.md Func hash). */
  readonly hash: string;
}

/** An interface that a package declares (laze spec/interface.md): the one at `index` of its layout. */
export class Interface {
  readonly linked: Linked;
  readonly index: number;
  readonly name: string;
  readonly members: readonly Member[];

  constructor(linked: Linked, index: number) {
    const d = linked.data;
    const at = d.getUint32(linked.layout.offset + LAYOUT_INTERFACES, true) + index * SIZEOF_INTERFACE_DECL;
    const members: Member[] = [];
    const first = d.getUint32(at + INTERFACE_DECL_MEMBERS, true);
    for (let i = 0; i < d.getUint32(at + INTERFACE_DECL_MEMBERS + 4, true); i++) {
      const m = first + i * SIZEOF_MEMBER;
      const params: Param[] = [];
      for (let j = 0; j < d.getUint32(m + MEMBER_PARAMS + 4, true); j++) {
        const p = d.getUint32(m + MEMBER_PARAMS, true) + j * SIZEOF_MEMBER_PARAM;
        const type = { linked, index: d.getUint32(p + MEMBER_PARAM_TYPE, true) };
        params.push({ name: textAt(d, p + MEMBER_PARAM_NAME), type, kind: argKind(type) });
      }
      members.push({
        name: textAt(d, m + MEMBER_NAME),
        kind: linked.file[m + MEMBER_KIND] === MEMBER_KIND_FUNC ? "func" : "value",
        params,
        type: linked.file[m + MEMBER_TYPE] === 0 ? undefined : { linked, index: d.getUint32(m + MEMBER_TYPE + OPTION_U32, true) },
        hash: hashAt(linked, m + MEMBER_HASH),
      });
    }
    this.linked = linked;
    this.index = index;
    this.name = declarationName(linked, d.getUint32(at + INTERFACE_DECL_NODE, true));
    this.members = members;
  }

  /** The interface declared as `name` in `linked`, or undefined if there is none. */
  static find(linked: Linked, name: string): Interface | undefined {
    const node = declaration(linked, name);
    const d = linked.data;
    const at = linked.layout.offset + LAYOUT_INTERFACES;
    for (let i = 0; i < d.getUint32(at + 4, true); i++) {
      if (d.getUint32(d.getUint32(at, true) + i * SIZEOF_INTERFACE_DECL + INTERFACE_DECL_NODE, true) === node) return new Interface(linked, i);
    }
    return undefined;
  }

  /**
   * Checks that `args` are those of member `i`, as an implementation does before it runs it: one for
   * each param, of the kind of its type, a scalar that is one of its type, and a value in memory that
   * is valid, which it validates in the work arena `work`. It throws a CallError.
   */
  checkArgs(i: number, args: readonly Arg[], work: Arena): void {
    work.lendable();
    const { params } = this.members[i]!;
    if (args.length !== params.length) throw argsError();
    for (const [j, a] of args.entries()) {
      const { type, kind } = params[j]!;
      if (a.kind !== kind) throw argsError();
      if (a.kind === "scalar") checkScalar(type, a.value);
      else if (a.kind === "value" || a.kind === "box" || a.kind === "list") {
        try {
          validateArg(type, a, work, work.free);
        } catch (e) {
          if (e instanceof TooLargeError) throw new CallError("too_large");
          if (e instanceof ValidateError) throw new CallError("call_failed", `an argument is not valid: ${e.message}`);
          throw e;
        }
      }
    }
  }
}

function argsError(): CallError {
  return new CallError("call_failed", "the arguments are not those of the member");
}

/** Validates `a`, an argument of `type` in memory, with `budget` bytes of the work arena `work`, and returns its size. */
export function validateArg(type: LinkedType, a: Extract<Arg, { kind: "value" | "box" | "list" }>, work: Arena, budget: number): number {
  const v = validatorOf(work);
  if (a.kind === "list") return v.list(type.linked, type.index, a.value.arena.bytes, a.value.offset, a.value.length, budget);
  let t = type;
  if (a.kind === "box") {
    t = dataType(type);
    t = { linked: t.linked, index: elemOf(t.linked, nodeAt(t.linked, t.index)) };
  }
  return v.value(t.linked, t.index, a.value.arena.bytes, a.value.offset, budget);
}

/** The type that the references of `type` lead to. */
function dataType(type: LinkedType): LinkedType {
  const t = { linked: type.linked, index: type.index };
  follow(t);
  return t;
}

/** How a value of `type` passes in a call. */
export function argKind(type: LinkedType): ArgKind {
  const { linked: l, index } = dataType(type);
  const n = nodeAt(l, index);
  const elem = (): number => {
    const e = dataType({ linked: l, index: elemOf(l, n) });
    return e.linked.file[nodeAt(e.linked, e.index) + NODE_KIND]!;
  };
  const kind = l.file[n + NODE_KIND]!;
  if (kind <= NODE_KIND_CHAR) return "scalar";
  switch (kind) {
    case NODE_KIND_ENUM:
    case NODE_KIND_FLAGS:
      return "scalar";
    case NODE_KIND_STRING:
    case NODE_KIND_TRUSTED:
      return "text";
    case NODE_KIND_LIST:
      if (l.data.getUint32(n + NODE_PARTS + NODE_ELEM_LEN, true) > 0) return "value";
      return elem() === NODE_KIND_U8 ? "bytes" : "list";
    case NODE_KIND_MAP:
      return "list";
    case NODE_KIND_BOX:
      return "box";
    case NODE_KIND_SINK: {
      const e = elem();
      return e === NODE_KIND_U8 || e === NODE_KIND_TRUSTED ? "sink" : "values";
    }
    case NODE_KIND_SOURCE:
      return "source";
  }
  return "value";
}

/** Whether `x` is a value of the scalar `type`: 0 or 1 for a bool, a Unicode scalar value for a char, and the index of a case for an enum. An integer takes the low bits of any. */
export function isScalar(type: LinkedType, x: Scalar): boolean {
  const { linked: l, index } = dataType(type);
  const n = nodeAt(l, index);
  const kind = l.file[n + NODE_KIND];
  if ((typeof x === "bigint") !== (kind === NODE_KIND_S64 || kind === NODE_KIND_U64)) return false;
  switch (kind) {
    case NODE_KIND_BOOL:
      return x === 0 || x === 1;
    case NODE_KIND_CHAR:
      return Number.isInteger(x) && x >= 0 && x <= 0x10ffff && (x < 0xd800 || x > 0xdfff);
    case NODE_KIND_ENUM:
      return Number.isInteger(x) && x >= 0 && x < l.data.getUint32(n + NODE_PARTS, true);
  }
  return true;
}

/** Checks that `x`, an argument or a result of the scalar `type`, is a value of it. It throws a CallError. */
export function checkScalar(type: LinkedType, x: Scalar): void {
  if (!isScalar(type, x)) throw new CallError("call_failed", `${x} is not a value of its type`);
}

/** Code that runs the members of an interface: host code, or an export of a template instance. */
export interface Implementation {
  /** The interface whose members it runs. */
  readonly interface: Interface;
  /** How many instances its calls pass through: 0 for host code, and an instance's height for one of its exports. */
  readonly height: number;
  /**
   * Runs the member `member` of the interface with `args`, one for each of its params. A value member
   * takes none. It validates each argument in memory that it reads. Callers use `Call.run`, which calls it.
   *
   * It returns a scalar result, or 0 for a func without a result. It adds a result in memory to `call.out`,
   * and returns its offset there. An error that is not a CallError fails the call with its message, as
   * `call_failed`. An error of a sink or a source ends the func, which throws it on, and the caller then
   * discards what it wrote.
   */
  call(member: number, args: readonly Arg[], call: Call): Scalar;
}

/**
 * What a call may use, and what it spent. Keep one, and reset its `out` before each call:
 *
 * ```ts
 * call.out.reset();
 * const reply = client.greet(user, call);
 * ```
 *
 * A call adds a result in memory to `out`, so earlier results stay until you reset it.
 */
export class Call {
  /** The arena that takes a result in memory. The implementation may use its free space while it runs. */
  readonly out: Arena;
  /**
   * The limits of each call, or undefined for those that `Limits.untrusted` gives for the size of its
   * arguments. A template instance stops at them. Host code is not counted.
   */
  limits: Limits | undefined;
  /** What the call spent, also if it failed. A template instance sets it, and host code leaves it. */
  spent: Spent = NOTHING;

  constructor(out: Arena, limits?: Limits) {
    this.out = out;
    this.limits = limits;
  }

  /**
   * Calls `member` of `implementation` with `args`, as a generated client does. It returns the scalar, or
   * the offset in `out` of a result in memory. A call that throws adds nothing to `out`.
   *
   * During the call, resetting `out` throws, and so does truncating it below its length at the start.
   */
  run(implementation: Implementation, member: number, args: readonly Arg[]): Scalar {
    const { out } = this;
    const { length, open } = out;
    this.spent = NOTHING;
    const outer = out.hold();
    let failed = true;
    try {
      const result = implementation.call(member, args, this);
      failed = false;
      return result;
    } finally {
      out.release(outer, open);
      if (failed) out.rewind(length);
    }
  }
}

/** Why a call failed. */
export class CallError extends Error {
  readonly code: "call_failed" | "too_large" | "busy" | "refused" | Limit;
  /** What the code leaves out, or `""`. */
  readonly detail: string;

  /** `options.cause` is the RenderError of a template instance, or the error of the sink or source that refused the call. */
  constructor(code: CallError["code"], detail = "", options?: ErrorOptions) {
    super(detail === "" ? code : `${code}: ${detail}`, options);
    this.code = code;
    this.detail = detail;
  }

  /** The limit that stopped the call, if one did. */
  get limit(): Limit | undefined {
    return this.code === "cost_limit" || this.code === "memory_limit" ? this.code : undefined;
  }
}

/** An interface that a unit imports, and the indexes of its members that the unit uses. */
export interface Need {
  readonly interface: Interface;
  readonly members: readonly number[];
}

/** The implementation that `bind` found for a need, and the index in its interface of each member the need uses. */
export interface Bound {
  readonly implementation: Implementation;
  readonly members: readonly number[];
}

/** Why `bind` failed (laze spec/interface.md Instantiate). */
export class BindError extends Error {
  readonly code: "missing_interface" | "duplicate_interface" | "unused_interface" | "missing_func" | "incompatible_func" | "instance_height";
  readonly package: string;
  readonly interface: string;
  /** The member at fault, of a `missing_func` or `incompatible_func`. */
  readonly member: string | undefined;

  constructor(code: BindError["code"], at: Interface, member?: string) {
    super(`${code}: ${at.linked.package} ${at.name}${member === undefined ? "" : `.${member}`}`);
    this.code = code;
    this.package = at.linked.package;
    this.interface = at.name;
    this.member = member;
  }
}

/**
 * Matches the interfaces that a unit imports to the implementations `given`, and finds in them the
 * members it uses (laze spec/interface.md Instantiate). The result is in the order of `imports`. An
 * import takes the one implementation whose interface has the same package name, compatibility line and
 * name. Each member it uses must be in that interface, with an equal func hash. It throws a BindError.
 */
export function bind(imports: readonly Need[], given: readonly Implementation[]): Bound[] {
  const used = new Set<Implementation>();
  const bound = imports.map(({ interface: want, members }) => {
    const line = lineOf(want.linked.package);
    const found = given.filter((g) => g.interface.name === want.name && lineOf(g.interface.linked.package) === line);
    if (found.length > 1) throw new BindError("duplicate_interface", want);
    const implementation = found[0];
    if (implementation === undefined) throw new BindError("missing_interface", want);
    used.add(implementation);
    if (implementation.height >= MAX_HEIGHT) throw new BindError("instance_height", want);
    const theirs = implementation.interface.members;
    return {
      implementation,
      members: members.map((m) => {
        const { name, hash } = want.members[m]!;
        const j = theirs.findIndex((x) => x.name === name);
        if (j < 0) throw new BindError("missing_func", want, name);
        if (theirs[j]!.hash !== hash) throw new BindError("incompatible_func", want, name);
        return j;
      }),
    };
  });
  const unused = given.find((g) => !used.has(g));
  if (unused !== undefined) throw new BindError("unused_interface", unused.interface);
  return bound;
}

/**
 * The compatibility line of the package `name`, `namespace:name` with an optional
 * `@major.minor.patch`: its name, and the place and value of the version's first nonzero number.
 */
function lineOf(name: string): string {
  const at = name.indexOf("@");
  if (at < 0) return name;
  const numbers = name.slice(at + 1).split(".");
  const i = numbers.findIndex((n) => n !== "0");
  return `${name.slice(0, at)}@${i < 0 ? "2.0" : `${i}.${numbers[i]}`}`;
}

/**
 * An implementation of `x` in host code: `funcs` has a func for each member, in order. It checks the
 * arguments of each call with `Interface.checkArgs`. Generated code makes one from typed host code.
 */
export function implement(x: Interface, funcs: readonly ((args: readonly Arg[], call: Call) => Scalar)[]): Implementation {
  return {
    interface: x,
    height: 0,
    call(member, args, call) {
      const f = funcs[member];
      if (f === undefined) throw new CallError("call_failed", "no such member");
      x.checkArgs(member, args, call.out);
      return f(args, call);
    },
  };
}

/** What the generated clients extend. Its names start with `$`, which the name of no member does. */
export abstract class Client {
  readonly #interface: Interface;
  readonly #bound: Bound;

  /** A client of `implementation`, whose members `bind` finds. */
  constructor(x: Interface, implementation: Implementation) {
    this.#interface = x;
    this.#bound = bind([{ interface: x, members: x.members.map((_, i) => i) }], [implementation])[0]!;
  }

  /** Calls `member` with `call`, and returns its scalar, or the offset of its result in `call.out`. */
  protected $call(member: number, args: readonly Arg[], call: Call): Scalar {
    const { implementation, members } = this.#bound;
    const r = call.run(implementation, members[member]!, args);
    const { type } = this.#interface.members[member]!;
    if (type !== undefined && argKind(type) === "scalar") checkScalar(type, r);
    return r;
  }
}

/** Allocates the result of a call, a pointer to what `make` allocates, and returns its offset, for generated code. */
export function returns<T>(call: Call, type: Field<T>, make: (out: Arena) => Write<T>): Scalar {
  const at = call.out.alloc(type.size, type.align);
  type.write(call.out, at, make(call.out));
  return at;
}

/** Allocates the result of a call, a value that `fill` writes, and returns its offset, for generated code. */
export function fills<T>(call: Call, type: Type<T>, fill: (out: Read<T>) => void): Scalar {
  const at = call.out.alloc(type.size, type.align);
  fill(type.read(call.out, at));
  return at;
}

/** The value of `type` at `view`, for generated code. */
export function at<T>(type: Type<T>, view: View): Read<T> {
  return type.read(view.arena, view.offset);
}

/** `values` as a func that takes each value as one of a generated class, for generated code. */
export function writer(values: Values): (value: { readonly $view: View }) => void {
  return (value) => values(value.$view);
}

/** The Values that gives `take` each value as one of `type`, for generated code. */
export function reader<T>(type: Type<T>, take: (value: Read<T>) => void): Values {
  return (view) => take(at(type, view));
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The UTF-8 of `text`. */
export function encode(text: string): Uint8Array {
  return encoder.encode(text);
}

/** The text of the UTF-8 `bytes`. */
export function decode(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}
