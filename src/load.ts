import { Arena, RESERVED, type View } from "./arena.ts";
import {
  LAYOUT_HASHES,
  NODE_ALIGN,
  NODE_BASE_IMPORT,
  NODE_BASE_PAYLOAD,
  NODE_ELEM_LEN,
  NODE_ELEM_TYPE,
  NODE_FIELD_OFFSET,
  NODE_FIELD_TYPE,
  NODE_IMPORT_DECL,
  NODE_IMPORT_FROM,
  NODE_JSON,
  NODE_KIND,
  NODE_KIND_BOX,
  NODE_KIND_ENUM,
  NODE_KIND_LIST,
  NODE_KIND_MAP,
  NODE_KIND_OPTION,
  NODE_KIND_STRING,
  NODE_KIND_TRUSTED,
  NODE_RECORD_FIELDS,
  NODE_SHAPE,
  NODE_SHAPE_BASE,
  NODE_SHAPE_ELEM,
  NODE_SHAPE_LABELS,
  NODE_SHAPE_RECORD,
  NODE_SHAPE_VARIANT,
  NODE_SIZE,
  NODE_VARIANT_CASES,
  NODE_VARIANT_DISC_SIZE,
  SIZEOF_NODE_FIELD,
} from "./gen/layout.consts.ts";
import { LOAD_BOOL, LOAD_GENERAL, LOAD_LIST, LOAD_MAP, LOAD_NONE, LOAD_OBJECT, LOAD_STRING } from "./gen/program.consts.ts";
import { Program } from "./gen/program.ts";
import { NODE_PARTS, nodeAt, OPTION_U32, SIZEOF_CASE, SIZEOF_HASH, type Linked, type LinkedType } from "./linked.ts";
import { KIND_BOOL, KIND_DOUBLE, KIND_INT, KIND_STR, KIND_UINT, set, setBool, Slot, SPACE_PROGRAM } from "./slot.ts";

/** The version of the programs this runtime reads: of the instructions, their operands and costs, and of lowering (laze spec/program.md Program). */
export const VERSION = 1;

/** The most schemas that a load takes, as many as a build does. */
const MAX_BUNDLES = 4096;

/** No global id, for a node with no element, base or payload, and no func, for one without a check. */
export const NONE = 0xffffffff;

/**
 * A schema that can't load. Its code is `version` when its program is of version `index`, `link` when
 * its program's link `index` is the hash of no schema given, and `too_many` when the schemas number
 * more than 4096, or their nodes more than 2^32 - 1.
 */
export class LoadError extends Error {
  readonly code: "version" | "link" | "too_many";
  readonly linked: Linked;
  readonly index: number;

  /** @internal */
  constructor(code: LoadError["code"], linked: Linked, index: number, message: string) {
    super(`laze: ${message}`);
    this.code = code;
    this.linked = linked;
    this.index = index;
  }
}

/** A func. Its code is a part of the words of its program. */
interface Fn {
  readonly code: Uint32Array;
  readonly params: number;
  readonly locals: number;
  readonly stack: number;
}

/**
 * A static select: a field of an object, by its index, or the key of a map, the constant `name`. The
 * field of a record is at `offset`, and `load` reads it with data node `node`. `load` is LOAD_NONE for
 * the field of another object.
 */
interface Site {
  readonly field: number;
  readonly name: Slot;
  readonly offset: number;
  readonly load: number;
  readonly node: number;
}

/** A regular expression: its start, its instructions as pairs of words, and its rune ranges. */
export interface Regex {
  readonly start: number;
  readonly code: Uint32Array;
  readonly ranges: Uint32Array;
}

/** A check that code calls: the bundle whose program it is in, its func, and the data node of the value it checks, with its size. */
export interface Check {
  readonly bundle: number;
  readonly func: number;
  readonly node: number;
  readonly size: number;
}

/** A rule that code runs. */
interface BoundRule {
  readonly id: string;
  readonly message: string;
  readonly func: number;
  readonly args: readonly Slot[];
}

/** The largest func stack, func locals and regex of a program, which size a run. */
export interface Sizes {
  readonly stack: number;
  readonly locals: number;
  readonly regex: number;
}

/** A program bound to the loaded bundles, its tables read once. */
export interface Bound {
  /** The bytes that its strings are in, and the number of that space. */
  readonly mem: Uint8Array;
  readonly space: number;
  readonly types: Uint32Array;
  readonly funcs: readonly Fn[];
  readonly consts: readonly Slot[];
  readonly sites: readonly Site[];
  readonly regexes: readonly Regex[];
  readonly checks: readonly Check[];
  readonly rules: readonly BoundRule[];
  readonly sizes: Sizes;
}

/**
 * Loaded schemas, each once, numbered from 0 in the order that a load first meets them. Each layout
 * node has a global id, which is the count of nodes of the bundles before its own, plus its index
 * (laze spec/program.md Program). Their nodes are read once, into an array for each part of a node.
 */
export class Bundles {
  readonly linked: Linked[] = [];
  readonly #base: number[] = [];
  readonly #byHash = new Map<string, number>();
  // Each global id's layout node.
  readonly kind: Uint8Array;
  /** The size of the discriminant of an enum, a variant, an option or a result. */
  readonly disc: Uint8Array;
  readonly owner: Uint32Array;
  readonly size: Uint32Array;
  /** Its alignment, which is where the payload of a variant, an option or a result starts. */
  readonly align: Uint8Array;
  /** The length of a fixed list, or the number of names of an enum or a flags type. */
  readonly length: Uint32Array;
  /** Where its JSON record is in its file, or 0 for none. */
  readonly json: Uint32Array;
  readonly #elem: Uint32Array;
  readonly #nodeBase: Uint32Array;
  readonly #fields: Uint32Array;
  readonly fieldCount: Uint32Array;
  readonly #cases: Uint32Array;
  // The fields of every record and tuple, by #fields, and the payload of every case, by #cases.
  readonly #fieldType: Uint32Array;
  readonly #fieldOffset: Uint32Array;
  readonly #caseType: Uint32Array;
  /** The data node that each global id names, through aliases, refinements and imports. */
  readonly data: Uint32Array;
  /** How a value of each data node is read, and the data node that the load takes: the element of a list or map, else its own. */
  readonly load: Uint8Array;
  readonly loadNode: Uint32Array;
  /** The first name of each global id in its program's consts. */
  readonly #names: Uint32Array;
  /** The func of each global id's check in its program, or NONE. */
  readonly #check: Uint32Array;
  #programs: readonly Bound[] | undefined;

  /** Loads `roots` and the schemas they import, depth first. It throws a LoadError. */
  constructor(roots: readonly Linked[]) {
    let count = 0;
    let fields = 0;
    let cases = 0;
    const work = [...roots].reverse();
    while (work.length > 0) {
      const l = work.pop()!;
      if (this.#byHash.has(l.hash)) continue;
      this.#byHash.set(l.hash, this.linked.length);
      this.linked.push(l);
      this.#base.push(count);
      count += l.count;
      if (this.linked.length > MAX_BUNDLES || count >= NONE) {
        throw new LoadError("too_many", l, 0, `the schemas number more than ${MAX_BUNDLES}, or their layout nodes more than 2^32 - 1, at ${l.package}`);
      }
      for (let i = 0; i < l.count; i++) {
        const n = nodeAt(l, i);
        const shape = l.file[n + NODE_SHAPE];
        if (shape === NODE_SHAPE_RECORD) fields += l.data.getUint32(n + NODE_PARTS + NODE_RECORD_FIELDS + 4, true);
        else if (shape === NODE_SHAPE_VARIANT) cases += l.data.getUint32(n + NODE_PARTS + NODE_VARIANT_CASES + 4, true);
      }
      for (let i = l.imports.length - 1; i >= 0; i--) work.push(l.imports[i]!);
    }
    this.kind = new Uint8Array(count);
    this.disc = new Uint8Array(count);
    this.owner = new Uint32Array(count);
    this.size = new Uint32Array(count);
    this.align = new Uint8Array(count);
    this.length = new Uint32Array(count);
    this.json = new Uint32Array(count);
    this.#elem = new Uint32Array(count).fill(NONE);
    this.#nodeBase = new Uint32Array(count).fill(NONE);
    this.#fields = new Uint32Array(count);
    this.fieldCount = new Uint32Array(count);
    this.#cases = new Uint32Array(count);
    this.#fieldType = new Uint32Array(fields);
    this.#fieldOffset = new Uint32Array(fields);
    this.#caseType = new Uint32Array(cases);
    this.load = new Uint8Array(count);
    this.loadNode = new Uint32Array(count);
    this.#names = new Uint32Array(count);
    this.#check = new Uint32Array(count).fill(NONE);
    this.#readNodes();
    this.data = this.#dataNodes();
    // From here on, a type that a node holds is the data node that it reaches.
    for (const types of [this.#elem, this.#fieldType, this.#caseType]) {
      for (let i = 0; i < types.length; i++) if (types[i] !== NONE) types[i] = this.data[types[i]!]!;
    }
    for (let g = 0; g < count; g++) if (this.data[g] === g) this.#setLoad(g);
  }

  #readNodes(): void {
    let fields = 0;
    let cases = 0;
    for (const [k, l] of this.linked.entries()) {
      const base = this.#base[k]!;
      const d = l.data;
      for (let i = 0; i < l.count; i++) {
        const n = nodeAt(l, i);
        const parts = n + NODE_PARTS;
        const g = base + i;
        this.kind[g] = l.file[n + NODE_KIND]!;
        this.owner[g] = k;
        this.size[g] = d.getUint32(n + NODE_SIZE, true);
        this.align[g] = l.file[n + NODE_ALIGN]!;
        this.json[g] = l.file[n + NODE_JSON] === 0 ? 0 : d.getUint32(n + NODE_JSON + OPTION_U32, true);
        switch (l.file[n + NODE_SHAPE]) {
          case NODE_SHAPE_LABELS:
            this.disc[g] = this.size[g]!;
            this.length[g] = d.getUint32(parts, true);
            break;
          case NODE_SHAPE_ELEM:
            // An option's. No other kind of this shape has a discriminant.
            this.disc[g] = 1;
            this.#elem[g] = base + d.getUint32(parts + NODE_ELEM_TYPE, true);
            this.length[g] = d.getUint32(parts + NODE_ELEM_LEN, true);
            break;
          case NODE_SHAPE_RECORD: {
            const first = d.getUint32(parts + NODE_RECORD_FIELDS, true);
            const count = d.getUint32(parts + NODE_RECORD_FIELDS + 4, true);
            this.#fields[g] = fields;
            this.fieldCount[g] = count;
            for (let j = 0; j < count; j++, fields++) {
              const f = first + j * SIZEOF_NODE_FIELD;
              this.#fieldOffset[fields] = d.getUint32(f + NODE_FIELD_OFFSET, true);
              this.#fieldType[fields] = base + d.getUint32(f + NODE_FIELD_TYPE, true);
            }
            break;
          }
          case NODE_SHAPE_VARIANT: {
            const first = d.getUint32(parts + NODE_VARIANT_CASES, true);
            const count = d.getUint32(parts + NODE_VARIANT_CASES + 4, true);
            this.disc[g] = l.file[parts + NODE_VARIANT_DISC_SIZE]!;
            this.#cases[g] = cases;
            for (let j = 0; j < count; j++, cases++) {
              const c = first + j * SIZEOF_CASE;
              this.#caseType[cases] = l.file[c] === 0 ? NONE : base + d.getUint32(c + OPTION_U32, true);
            }
            break;
          }
          case NODE_SHAPE_BASE: {
            const to = parts + NODE_BASE_PAYLOAD;
            this.#nodeBase[g] =
              l.file[parts] === NODE_BASE_IMPORT
                ? this.id({ linked: l.imports[d.getUint32(to + NODE_IMPORT_FROM, true)]!, index: d.getUint32(to + NODE_IMPORT_DECL, true) })
                : base + d.getUint32(to, true);
          }
        }
      }
    }
  }

  /** The end of the base chain of each global id. Each chain is followed once, and an id met on it takes the end found. */
  #dataNodes(): Uint32Array {
    const out = new Uint32Array(this.kind.length).fill(NONE);
    const path: number[] = [];
    for (let g = 0; g < out.length; g++) {
      let u = g;
      while (out[u] === NONE) {
        path.push(u);
        if (this.#nodeBase[u] === NONE) out[u] = u;
        else u = this.#nodeBase[u]!;
      }
      for (const p of path) out[p] = out[u]!;
      path.length = 0;
    }
    return out;
  }

  /** Sets how a value of data node g is read. LOAD_GENERAL is an enum, an option, a box or a list of a fixed length, which the node says how to read. */
  #setLoad(g: number): void {
    const kind = this.kind[g]!;
    this.load[g] = LOAD_OBJECT;
    this.loadNode[g] = g;
    // The loads of the scalars are in the order of their kinds.
    if (kind <= NODE_KIND_STRING) this.load[g] = LOAD_BOOL + kind;
    else if (kind === NODE_KIND_TRUSTED) this.load[g] = LOAD_STRING;
    else if (kind === NODE_KIND_MAP || (kind === NODE_KIND_LIST && this.length[g] === 0)) {
      this.load[g] = kind === NODE_KIND_MAP ? LOAD_MAP : LOAD_LIST;
      this.loadNode[g] = this.elem(g);
    } else if (kind === NODE_KIND_LIST || kind === NODE_KIND_ENUM || kind === NODE_KIND_OPTION || kind === NODE_KIND_BOX) this.load[g] = LOAD_GENERAL;
  }

  /** The program of each bundle, bound on first use. It throws a LoadError. */
  get programs(): readonly Bound[] {
    if (this.#programs !== undefined) return this.#programs;
    const views = this.linked.map((l) => programAt(l.program));
    const bundles = views.map((p, k) => {
      const l = this.linked[k]!;
      if (p.version !== VERSION) {
        throw new LoadError("version", l, p.version, `the program of ${l.package} is of version ${p.version}, and this runtime reads version ${VERSION}: run laze gen on its schema again, with a laze that writes version ${VERSION}`);
      }
      const links = this.links(p, k);
      if (typeof links === "number") {
        throw new LoadError("link", l, links, `the program of ${l.package} links the schema ${p.links.at(links)}, which is not loaded: run laze gen again on its schema and on those it imports`);
      }
      let g = this.#base[k]!;
      for (const n of p.nodes) {
        this.#names[g] = n.names;
        this.#check[g++] = n.check.value ?? NONE;
      }
      return links;
    });
    return (this.#programs = views.map((p, k) => this.bind(p, bundles[k]!)));
  }

  /**
   * The bundle that each link of `p` numbers, from 1, with 0 for `k`, that of `p` itself or the number of
   * bundles for a template set. If one is not loaded, it is the index of the first such link.
   */
  links(p: Program, k: number): number[] | number {
    const out = [k];
    for (const [i, hash] of [...p.links].entries()) {
      const j = this.#byHash.get(hash);
      if (j === undefined) return i;
      out.push(j);
    }
    return out;
  }

  /** Reads the tables of `p`, whose links are the bundles `links`. */
  bind(p: Program, links: readonly number[]): Bound {
    const space = SPACE_PROGRAM + links[0]!;
    const id = (t: { readonly link: number; readonly node: number }): number => this.#base[links[t.link]!]! + t.node;
    const consts = Array.from(p.consts, (c) => constant(c.$view, space));
    const types = Uint32Array.from(p.types, (t) => this.data[id(t)]!);
    const funcs = [...p.funcs];
    const words = new Uint32Array(funcs.reduce((n, f) => n + f.code.length, 0));
    let at = 0;
    return {
      mem: p.$view.arena.bytes,
      space,
      types,
      consts,
      funcs: funcs.map((f) => {
        const code = words.subarray(at, (at += f.code.length));
        let i = 0;
        for (const w of f.code) code[i++] = w;
        return { code, params: f.params, locals: f.locals, stack: f.stack };
      }),
      sites: Array.from(p.selects, (s) => {
        const load = s.load & 0xff;
        const node = load === LOAD_GENERAL || load >= LOAD_LIST ? types[s.load >>> 8]! : NONE;
        return { field: s.field, name: consts[s.name]!, offset: s.offset, load, node: load === LOAD_NONE ? NONE : node };
      }),
      regexes: Array.from(p.regexes, (r) => ({ start: r.start, code: Uint32Array.from(r.code), ranges: Uint32Array.from(r.ranges) })),
      checks: Array.from(p.checks, (t) => this.#checkOf(id(t))),
      rules: Array.from(p.rules, (r) => ({ id: r.id, message: r.message, func: r.func, args: Array.from(r.args, (c) => consts[c]!) })),
      sizes: { stack: p.sizes.stack, locals: p.sizes.locals, regex: p.sizes.regex },
    };
  }

  #checkOf(g: number): Check {
    const node = this.data[g]!;
    return { bundle: this.owner[g]!, func: this.#check[g]!, node, size: this.size[node]! };
  }

  /** The check of the values of global id `g`, which is its own or that of the type it is based on, or undefined if they can't break a rule. The programs are bound first. */
  check(g: number): Check | undefined {
    for (; g !== NONE; g = this.#nodeBase[g]!) if (this.#check[g] !== NONE) return this.#checkOf(g);
    return undefined;
  }

  /** The global id of `t`, a type of a loaded bundle. */
  id(t: LinkedType): number {
    const k = this.#byHash.get(t.linked.hash);
    if (k === undefined) throw new Error("laze: a type of a schema that is not loaded");
    return this.#base[k]! + t.index;
  }

  /** The type that global id `g` numbers. */
  typeOf(g: number): LinkedType {
    const k = this.owner[g]!;
    return { linked: this.linked[k]!, index: g - this.#base[k]! };
  }

  /** The bundle with the hash `hash`, which is loaded. */
  bundle(hash: string): Linked {
    return this.linked[this.#byHash.get(hash)!]!;
  }

  /** Whether global ids `g` and `h` have one layout, by their layout hashes. */
  sameLayout(g: number, h: number): boolean {
    if (g === h) return true;
    const x = this.typeOf(g);
    const y = this.typeOf(h);
    const at = (t: LinkedType): number => t.linked.data.getUint32(t.linked.layout.offset + LAYOUT_HASHES, true) + t.index * SIZEOF_HASH;
    const a = at(x);
    const b = at(y);
    for (let i = 0; i < SIZEOF_HASH; i++) if (x.linked.file[a + i] !== y.linked.file[b + i]) return false;
    return true;
  }

  /** CEL name i of data node g, a string in its bundle's program. The programs are bound first. */
  name(g: number, i: number): Slot {
    return this.#programs![this.owner[g]!]!.consts[this.#names[g]! + i]!;
  }

  /** The data node of field i of record or tuple g. */
  fieldType(g: number, i: number): number {
    return this.#fieldType[this.#fields[g]! + i]!;
  }

  /** The offset of field i of record or tuple g. */
  fieldOffset(g: number, i: number): number {
    return this.#fieldOffset[this.#fields[g]! + i]!;
  }

  /** The data node of case i's payload of variant or result g, or NONE if it has none. */
  caseOf(g: number, i: number): number {
    return this.#caseType[this.#cases[g]! + i]!;
  }

  /** The data node of the element of a list or map, or of what an option or box holds. */
  elem(g: number): number {
    return this.#elem[g]!;
  }
}

/** The bundles of `linked` and of what it imports, loaded once. */
export function bundlesOf(linked: Linked): Bundles {
  return (linked.bundles ??= new Bundles([linked]));
}

/** The program at `view`, of a file that is trusted. */
function programAt(view: View): Program {
  return Program.read(view.arena, view.offset);
}

/** The program of the `.laze` file `file`, which has its header. */
export function programOf(file: Uint8Array): Program {
  return Program.read(new Arena(file, file.length), RESERVED);
}

/** The constant at `view` of a program whose strings are in `space`. */
function constant(view: View, space: number): Slot {
  const d = view.arena.data;
  const at = view.offset;
  const s = new Slot();
  // The payload of each case of program.json's constant is at 8.
  const kind = [KIND_BOOL, KIND_INT, KIND_UINT, KIND_DOUBLE, KIND_STR][d.getUint8(at)]!;
  if (kind === KIND_BOOL) setBool(s, d.getUint8(at + 8) !== 0);
  else if (kind === KIND_STR) set(s, KIND_STR, d.getUint32(at + 12, true), d.getUint32(at + 8, true), space);
  else {
    set(s, kind, 0, d.getUint32(at + 8, true), d.getUint32(at + 12, true));
    if (kind === KIND_DOUBLE) {
      set(s, kind, 0, 0, 0);
      s.d = d.getFloat64(at + 8, true);
    }
  }
  return s;
}
