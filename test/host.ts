// What the template tests share: host code that answers with JSON, and arguments decoded from JSON.
import assert from "node:assert/strict";
import { Arena, argKind, bool, encode, f32, f64, implement, RESERVED, returns, s16, s32, s64, s8, string, u16, u32, u64, u8, View, type Arg, type Implementation, type Interface, type Limits, type LinkedType, type Scalar, type Spent, type Type, type Value } from "../src/index.ts";
import { escapeHtml, formatReport, Report, sanitizeUrl } from "../src/html.ts";
import { NODE_KIND, NODE_KIND_CHAR, NODE_KIND_TRUSTED, NODE_SIZE } from "../src/gen/layout.consts.ts";
import { le } from "../src/int64.ts";
import { Decoder, JsonError } from "../src/json.ts";
import { follow, nodeAt } from "../src/linked.ts";
import type { Export } from "../src/program.ts";

const decoder = await Decoder.load();

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The scalar at `value`, as a call passes it. */
function scalarOf({ $type, $view: { arena, offset } }: Value): Scalar {
  const type = { linked: $type.linked, index: $type.index };
  follow(type);
  const n = nodeAt(type.linked, type.index);
  const kind = type.linked.file[n + NODE_KIND]!;
  if (kind === NODE_KIND_CHAR) return arena.data.getUint32(offset, true);
  const x = kind < NODE_KIND_CHAR ? SCALARS[kind]!.read(arena, offset) : le(arena.data, offset, type.linked.data.getUint32(n + NODE_SIZE, true));
  return typeof x === "boolean" ? Number(x) : (x as Scalar);
}

const SCALARS: readonly Type<unknown>[] = [bool, s8, u8, s16, u16, s32, u32, s64, u64, f32, f64];

/** Whether `type` is a trusted type. */
function isTrusted(type: LinkedType): boolean {
  const t = { linked: type.linked, index: type.index };
  follow(t);
  return t.linked.file[nodeAt(t.linked, t.index) + NODE_KIND] === NODE_KIND_TRUSTED;
}

/** The text of a trusted type that a constructor makes: `{"known": s}`, `{"escape": s}` or `{"sanitize": s}`. */
function construct(v: Json): string {
  const [[name, s]] = Object.entries(v as Record<string, string>) as [[string, string]];
  if (name === "escape") return escapeHtml(new Arena(), s).toString();
  if (name === "sanitize") return sanitizeUrl(new Arena(), s).toString();
  assert.equal(name, "known");
  return s;
}

/** The arguments of a member that the JSON values `args` give. One past the params is a scalar 0. */
export function argsOf(x: Interface, member: number, args: readonly Json[]): Arg[] {
  return args.map((v, i): Arg => {
    const param = x.members[member]!.params[i];
    if (param === undefined) return { kind: "scalar", value: 0 };
    if (param.kind === "text") return { kind: "text", value: encode(typeof v === "string" ? v : construct(v)) };
    if (param.kind === "bytes") return { kind: "bytes", value: Uint8Array.from(JSON.parse(JSON.stringify(v)) as number[]) };
    let value: Value;
    try {
      value = decoder.decode(param.type as LinkedType & { read?: undefined }, JSON.stringify(v), new Arena());
    } catch (e) {
      if (e instanceof JsonError) throw new Error(`argument ${i + 1}: ${e.code} at ${JSON.stringify(e.pointer)}`);
      throw e;
    }
    if (param.kind === "scalar") return { kind: "scalar", value: scalarOf(value) };
    const { arena, offset } = value.$view;
    const pointer = arena.data.getUint32(offset, true);
    if (param.kind === "list") return { kind: "list", value: { arena, offset: pointer, length: arena.data.getUint32(offset + 4, true) } };
    return param.kind === "box" ? { kind: "box", value: new View(arena, pointer) } : { kind: "value", value: value.$view };
  });
}

/** Host code that answers each member of `x` with the JSON `answers` gives its `interface.member`. */
export function answering(x: Interface, answers: Readonly<Record<string, Json>>): Implementation {
  return implement(
    x,
    x.members.map((m, i) => (_, call) => {
      const key = `${x.name}.${m.name}`;
      if (!(key in answers)) throw new Error(`no answer for ${key}`);
      const v = answers[key]!;
      if (isTrusted(m.type!)) return returns(call, string, (out) => out.newString(construct(v)));
      let value: Value;
      try {
        value = decoder.decode(m.type as LinkedType & { read?: undefined }, JSON.stringify(v), call.out);
      } catch (e) {
        if (e instanceof JsonError) throw new Error(`${e.code} at ${JSON.stringify(e.pointer)}`);
        throw e;
      }
      assert.equal(value.$view.offset, RESERVED);
      return argKind(m.type!) === "scalar" ? scalarOf(value) : 0;
    }),
  );
}

/** What a render wrote: its output, and its reports. */
export interface Rendered {
  output: string;
  filtered: string[];
  spent: Spent;
}

/** Renders a member of `x` with `args` and the sinks it takes after them. */
export function render(x: Export, member: number, args: readonly Arg[], limits?: Limits, work = new Arena()): Rendered {
  const pieces: Uint8Array[] = [];
  const filtered: string[] = [];
  const all: Arg[] = [...args, { kind: "sink", value: (b) => void pieces.push(b.slice()) }];
  if (x.interface.members[member]?.params.at(-1)?.kind === "values") all.push({ kind: "values", value: (v) => void filtered.push(formatReport(Report.read(v.arena, v.offset))) });
  const spent = x.render(work, member, all, limits);
  return { output: Buffer.concat(pieces).toString(), filtered, spent };
}
