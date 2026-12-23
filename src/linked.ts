import { Arena, RESERVED, View } from "./arena.ts";
import type { Bundles } from "./load.ts";
import type { Type } from "./types.ts";
import {
  LAYOUT_HASHES,
  LAYOUT_TYPES,
  NODE_BASE_IMPORT,
  NODE_BASE_PAYLOAD,
  NODE_ELEM_TYPE,
  NODE_IMPORT_DECL,
  NODE_IMPORT_FROM,
  NODE_KIND,
  NODE_KIND_RULE,
  NODE_KIND_TRUSTED,
  NODE_SHAPE,
  NODE_SHAPE_BASE,
  NODE_SHAPE_PAYLOAD,
  SIZEOF_NODE,
} from "./gen/layout.consts.ts";
import { SCHEMA_DECLARATIONS, SCHEMA_PACKAGE } from "./gen/schema.consts.ts";

/** The version of a `.laze` file. */
const FILE_VERSION = 2;

/** The first bytes of the `.laze` file of a compiled schema, and of that of a template set's program (laze spec/bundle.md File). */
const COMPILED_HEADER: readonly number[] = [0x4c, 0x41, 0x5a, 0x45, FILE_VERSION, 0, 1, 0];
export const PROGRAM_HEADER: readonly number[] = [0x4c, 0x41, 0x5a, 0x45, FILE_VERSION, 0, 2, 0];

/** The size of a compiled schema, whose fields are pointers to its document, layout and program, then its hash. */
const SIZEOF_COMPILED = 20;

/** The size of a declaration, a map entry that starts with its name. */
const SIZEOF_DECLARATION = 92;

/** The size of a hash in a layout. */
export const SIZEOF_HASH = 32;
/** Where a node holds its parts, those of its shape, which its kind decides (laze spec/layout.md Nodes). */
export const NODE_PARTS = NODE_SHAPE + NODE_SHAPE_PAYLOAD;
// What nodeAt and elemOf add, as constants that are not exported: V8 folds those into the code that
// reads them, and loads one that a module exports or imports from memory each time.
const NODE = SIZEOF_NODE;
const ELEM = NODE_PARTS + NODE_ELEM_TYPE;
/** The size of a case in a node: an option of a node index. */
export const SIZEOF_CASE = 8;
/** Where an option of a u32 holds it. */
export const OPTION_U32 = 4;

/** Whether `file` starts with `header`. */
export function hasHeader(file: Uint8Array, header: readonly number[]): boolean {
  return header.every((b, i) => file[i] === b);
}

/**
 * A compiled package: its document, a value of laze:schema's `schema`; its layout, a value of
 * laze:layout's `layout`; its compiled rules, a value of laze:program's `program`; its hash; and the
 * packages it uses, in the order of its aliases. `Compiler.build` and `link` make one. It is trusted.
 */
export class Linked<H extends string = string> {
  /** The package's `.laze` file (laze spec/bundle.md). */
  readonly file: Uint8Array;
  readonly document: View;
  readonly layout: View;
  readonly program: View;
  readonly hash: H;
  readonly imports: readonly Linked[];

  /** The file's bytes as numbers. @internal */
  readonly data: DataView;
  /** Where the layout's nodes start in the file, and how many it has. @internal */
  readonly nodes: number;
  /** @internal */
  readonly count: number;
  /** The package's nodes and programs, with those of what it imports, read on first use. @internal */
  bundles: Bundles | undefined;

  /** @internal */
  constructor(file: Uint8Array, imports: readonly Linked[]) {
    if (file.length < RESERVED + SIZEOF_COMPILED || !hasHeader(file, COMPILED_HEADER)) {
      throw new Error(`laze: bad_header: not the .laze file of a compiled schema of version ${FILE_VERSION}: run laze gen again`);
    }
    const arena = new Arena(file, file.length);
    const part = (i: number): View => {
      const offset = arena.data.getUint32(RESERVED + 4 * i, true);
      if (offset === 0) throw new Error("laze: null_box: a .laze file without its parts");
      return new View(arena, offset);
    };
    this.file = file;
    this.document = part(0);
    this.layout = part(1);
    this.program = part(2);
    this.hash = textAt(arena.data, RESERVED + 12) as H;
    this.imports = imports;
    this.data = arena.data;
    this.nodes = this.data.getUint32(this.layout.offset + LAYOUT_TYPES, true);
    this.count = this.data.getUint32(this.layout.offset + LAYOUT_TYPES + 4, true);
  }

  /** The package's name, with its version if it has one. */
  get package(): string {
    return textAt(this.data, this.document.offset + SCHEMA_PACKAGE);
  }

  /** The type declared as `name`, or undefined if there is none. */
  type(name: string): LinkedType | undefined {
    const index = declaration(this, name);
    return index === undefined || !isType(this.file[nodeAt(this, index) + NODE_KIND]!) ? undefined : { linked: this, index };
  }

  /**
   * The layout hash of the type declared as `name`, in hex, or undefined if there is none. Two types
   * with equal layout hashes have the same layout and the same names, so the bytes of a value of one
   * can be read as the other. Their rules may differ, so bytes from elsewhere still need `validate`
   * and the rules of the type they are read as (laze spec/layout.md Layout hash).
   */
  layoutHash(name: string): string | undefined {
    const type = this.type(name);
    if (type === undefined) return undefined;
    const at = this.data.getUint32(this.layout.offset + LAYOUT_HASHES, true) + type.index * SIZEOF_HASH;
    return hashAt(this, at);
  }
}

/** A type: the node at `index` of the layout of `linked`. The name that generated code declares for a type is one. */
export interface LinkedType {
  readonly linked: Linked;
  readonly index: number;
}

/** A type that generated code declares, whose values read as a `T`. */
export type DeclaredType<T> = LinkedType & Type<T>;

/** `type` as the one declared at `index` of `linked`. */
export function declared<D extends Type<unknown>>(type: D, linked: Linked, index: number): D & LinkedType {
  return Object.assign(Object.create(type) as D, { linked, index });
}

/**
 * A value in an arena and its type, which the library's functions take. Each value of a generated
 * class is one. Any other is made from its parts, `{ $type, $view }`.
 */
export interface Value {
  readonly $type: LinkedType;
  readonly $view: View;
}

/**
 * The package of the `.laze` file `file`, linked to `imports`, the packages it uses in the order of
 * its aliases. The file is trusted, as one that generated code loads is. `link` checks its header and
 * nothing else. It doesn't copy the file, which must not change.
 */
export function link<H extends string>(file: Uint8Array, imports: readonly Linked[]): Linked<H> {
  return new Linked<H>(file, imports);
}

/** The bytes that `text` is the base64 of, for generated code, which holds its package's `.laze` file as text. */
export function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  // Uint8Array.from is several times slower, and this runs as a module loads.
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes;
}

/** The string whose pointer and length are at `off`. */
export function textAt(d: DataView, off: number): string {
  return decoder.decode(bytesAt(d, off));
}

const decoder = new TextDecoder();

/** The bytes of the string or list of u8 whose pointer and length are at `off`. */
function bytesAt(d: DataView, off: number): Uint8Array {
  return new Uint8Array(d.buffer, d.byteOffset + d.getUint32(off, true), d.getUint32(off + 4, true));
}

/** The hash at `off` of the file of `l`, in hex. */
export function hashAt(l: Linked, off: number): string {
  return Array.from(l.file.subarray(off, off + SIZEOF_HASH), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether a node of `kind` is that of a type of data. */
function isType(kind: number): boolean {
  return kind < NODE_KIND_RULE || kind === NODE_KIND_TRUSTED;
}

/** The offset of node `i` of `l` in its file. */
export function nodeAt(l: Linked, i: number): number {
  return l.nodes + i * NODE;
}

/** The element of the list node at `n`, the entry of a map, or what an option, a box, a sink or a source is of. */
export function elemOf(l: Linked, n: number): number {
  return l.data.getUint32(n + ELEM, true);
}

/** Sets `t` to the data node that its references lead to, which passes through at most 64 imports. */
export function follow(t: { linked: Linked; index: number }): void {
  for (;;) {
    const l = t.linked;
    const n = nodeAt(l, t.index);
    if (l.file[n + NODE_SHAPE] !== NODE_SHAPE_BASE) return;
    const base = n + NODE_PARTS;
    const to = base + NODE_BASE_PAYLOAD;
    if (l.file[base] === NODE_BASE_IMPORT) {
      t.linked = l.imports[l.data.getUint32(to + NODE_IMPORT_FROM, true)]!;
      t.index = l.data.getUint32(to + NODE_IMPORT_DECL, true);
    } else t.index = l.data.getUint32(to, true);
  }
}

/** The index of the declaration `name` of `l`. */
export function declaration(l: Linked, name: string): number | undefined {
  const decls = l.data.getUint32(l.document.offset + SCHEMA_DECLARATIONS, true);
  let lo = 0;
  let hi = l.data.getUint32(l.document.offset + SCHEMA_DECLARATIONS + 4, true);
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    // Names are ASCII, so their order as strings is that of their bytes.
    const s = textAt(l.data, decls + mid * SIZEOF_DECLARATION);
    if (s === name) return mid;
    if (s < name) lo = mid + 1;
    else hi = mid;
  }
  return undefined;
}

/** The name of declaration `i` of `l`. */
export function declarationName(l: Linked, i: number): string {
  return textAt(l.data, l.data.getUint32(l.document.offset + SCHEMA_DECLARATIONS, true) + i * SIZEOF_DECLARATION);
}
