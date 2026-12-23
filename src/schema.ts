/**
 * Schema documents and template sets, compiled by laze's core as a wasm module. A program that only
 * loads what `laze gen` and `laze compile` wrote does not need it.
 *
 * @module
 */
import { Arena, RESERVED } from "./arena.ts";
import { copy, copyAt } from "./copy.ts";
import { ValidateError } from "./errors.ts";
import { compiled as html } from "./gen/html.ts";
import { compiled as layout } from "./gen/layout.ts";
import { Diagnostic as DiagnosticView, Mode, ResolveError, Schemas, SchemasBuildResult, SourceFile, TemplatesCompileResult } from "./gen/lib.ts";
import { compiled as program } from "./gen/program.ts";
import { compiled as schema, Schema } from "./gen/schema.ts";
import { closure, fd, Guest, moduleOf, valueSink, type Region } from "./guest.ts";
import { Decoder, JsonError } from "./json.ts";
import { link, PROGRAM_HEADER, type Linked } from "./linked.ts";
import { list } from "./types.ts";
import { validatorOf } from "./validate.ts";

export type { Mode };

/** The schema document of a package. `Compiler.parse` and `documentOf` make one. */
export class Document {
  /** @internal */
  readonly schema: Schema;
  /** The package, if it is compiled already. @internal */
  readonly linked: Linked | undefined;

  /** @internal */
  constructor(schema: Schema, linked?: Linked) {
    this.schema = schema;
    this.linked = linked;
  }

  /** The package's name, with its version if it has one. */
  get package(): string {
    return this.schema.package;
  }

  /** The name of each package that the document uses, in the order of its aliases. A name without a version asks for any version. */
  get uses(): string[] {
    return Array.from(this.schema.uses.value ?? [], (e) => e.value);
  }
}

/** The document of `linked`, a compiled package, such as the `compiled` of generated code. A build of it with the same documents gives `linked` itself. */
export function documentOf(linked: Linked): Document {
  return new Document(Schema.read(linked.document.arena, linked.document.offset), linked);
}

/**
 * Why a build failed: a code, the package whose document is at fault, the RFC 6901 pointer of the value
 * at fault in it, and what the code leaves out, or `""` (laze spec/schema.md Errors).
 */
export class SchemaError extends Error {
  readonly package: string;
  readonly code: string;
  readonly pointer: string;
  readonly detail: string;

  /** @internal */
  constructor(e: ResolveError) {
    super(`${e.code} at ${JSON.stringify(`${e.package}#${e.pointer}`)}${e.message === "" ? "" : `: ${e.message}`}`);
    this.package = e.package;
    this.code = e.code;
    this.pointer = e.pointer;
    this.detail = e.message;
  }
}

/** A text that holds defines. Its label names it in errors and means nothing else. */
export interface Source {
  readonly label: string;
  readonly text: string;
}

/**
 * An error or a warning of a template set: the label of the source at fault, the line and column in it,
 * both from 1, or 0 for one of no one place, and a message. One of a member of the set's package has no
 * label, and its message starts with the member.
 */
export interface Diagnostic {
  readonly severity: "error" | "warning";
  readonly label: string;
  readonly line: number;
  readonly col: number;
  readonly message: string;
}

/** `d` as `laze check` prints it, such as `page.tmpl:3:7: warning: an unused define`. */
export function formatDiagnostic({ severity, label, line, col, message }: Diagnostic): string {
  const place = label === "" ? "" : line === 0 ? `${label}: ` : `${label}:${line}:${col}: `;
  return `${place}${severity === "warning" ? "warning: " : ""}${message}`;
}

/** Why a template set does not compile: each error in it, at least one. */
export class SetError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  /** @internal */
  constructor(diagnostics: readonly Diagnostic[]) {
    super(diagnostics.map(formatDiagnostic).join("\n"));
    this.diagnostics = diagnostics;
  }
}

/** A compiled template set. */
export interface CompiledSet {
  /** Its `.laze` file, which `TemplateSet.load` takes. */
  readonly file: Uint8Array;
  readonly warnings: readonly Diagnostic[];
}

/** The type of the list of documents that a build takes. */
const ROOTS = Schemas.members[0]!.params[0]!.type;

/** The packages that every build has. */
const BUILT_IN = [schema, layout, program, html];

/** A package whose one type is a list of documents, as `build` takes them. */
const DOCUMENTS = JSON.stringify({
  $schema: "laze:schema",
  $package: "laze:documents",
  $use: { schema: "laze:schema" },
  documents: { $type: "list", of: "schema.schema" },
});

/** Compiles packages and template sets. It makes one call at a time. */
export class Compiler {
  readonly #guest: Guest;
  readonly #decoder: Decoder;

  private constructor(module: WebAssembly.Module) {
    this.#guest = new Guest(module);
    this.#decoder = new Decoder(this.#guest);
  }

  /**
   * Loads a compiler. `module` is `liblazec.wasm` compiled, for a host that can't compile wasm as it
   * runs. Without it, the file beside this one is loaded.
   */
  static async load(module?: WebAssembly.Module): Promise<Compiler> {
    return new Compiler(module ?? (await moduleOf("liblazec.wasm")));
  }

  /**
   * The document whose JSON is `text`. It throws a JsonError. It finds only what decoding does, and
   * `build` checks the rest.
   */
  parse(text: string | Uint8Array): Document {
    const arena = new Arena();
    const document = this.#decoder.decode(Schema, text, arena);
    const work = new Arena();
    try {
      // A document is part of its package's file, where it is a level deeper, as an element of a list is.
      validatorOf(work).list(ROOTS.linked, ROOTS.index, arena.bytes, document.$view.offset, 1, work.free);
    } catch (e) {
      if (e instanceof ValidateError) this.#parseInList(text);
      throw e;
    }
    return new Document(document);
  }

  /** Throws the error of `text` as the one element of a list. */
  #parseInList(text: string | Uint8Array): void {
    const type = this.build(this.parse(DOCUMENTS)).type("documents")!;
    try {
      this.#decoder.decode(type, `[${typeof text === "string" ? text : new TextDecoder().decode(text)}]`, new Arena());
    } catch (e) {
      if (e instanceof JsonError) throw new JsonError(e.code, e.offset - 1, e.pointer.replace(/^\/0/, ""));
      throw e;
    }
  }

  /**
   * Compiles the package of `root` with those it uses, whose documents are among `uses` or built in, and
   * returns it. `laze:schema`, `laze:layout`, `laze:program`, `laze:bundle` and `laze:html` are built in.
   *
   * A build does no I/O. To load documents as they are named, parse the root, then load each name of its
   * `uses` that no document has yet, and those of each document loaded in turn. A document of `uses`
   * that the build does not reach is ignored. A build keeps the highest version named on each
   * compatibility line (laze spec/schema.md Build). It throws a SchemaError, whose code is `load` for a
   * package that `uses` lacks.
   */
  build(root: Document, ...uses: readonly Document[]): Linked {
    let fault: SchemaError | undefined;
    const report = valueSink((v) => {
      fault = new SchemaError(ResolveError.read(v.arena, v.offset));
    });
    // A package that the caller has compiled is itself in the result, so its types stay equal.
    const known = [...BUILT_IN, ...[...uses, root].flatMap((d) => d.linked ?? [])];
    const held = new Map(closure(known).map((l) => [l.hash, l]));
    return this.#with([documents([root]), documents(uses)], (regions) =>
      this.#guest.call("schemas#build", [...regions, fd(0)], [report], (result) => {
        const { ok } = SchemasBuildResult.read(result, RESERVED);
        if (ok === undefined) throw fault!;
        const built: Linked[] = [];
        for (const x of ok) {
          const l = link(x.file.bytes().slice(), Array.from(x.imports, (i) => built[i]!));
          built.push(held.get(l.hash) ?? l);
        }
        return built[built.length - 1]!;
      }),
    );
  }

  /**
   * Compiles the template set of the package `linked` from its sources (laze spec/template.md). `html`
   * escapes or filters the value of each hole for its place in the HTML, and `text` writes each as it is.
   * It throws a SetError.
   */
  compileSet(mode: Mode, linked: Linked, sources: readonly Source[]): CompiledSet {
    const found: Diagnostic[] = [];
    const report = valueSink((v) => {
      const { severity, label, line, col, message } = DiagnosticView.read(v.arena, v.offset);
      found.push({ severity, label, line, col, message });
    });
    const arena = new Arena();
    const head = arena.alloc(8, 4);
    const files = arena.newList(SourceFile, sources.length);
    for (const [i, { label, text }] of sources.entries()) {
      files.at(i).label = arena.newString(label);
      files.at(i).text = arena.newString(text);
    }
    list(SourceFile).write(arena, head, files);
    const { region, count } = this.#guest.schemas(linked);
    return this.#with([arena.bytes], ([texts]) =>
      this.#guest.call("templates#compile", [region, count - 1, mode === "html" ? 1 : 0, texts!, fd(0)], [report], (result) => {
        const { ok } = TemplatesCompileResult.read(result, RESERVED);
        if (ok === undefined) throw new SetError(found);
        const file = new Arena();
        copy(file, ok);
        file.bytes.set(PROGRAM_HEADER);
        return { file: file.bytes, warnings: found };
      }),
    );
  }

  /** Runs `run` with a region of the module for each of `values`. */
  #with<T>(values: readonly Uint8Array[], run: (regions: readonly Region[]) => T): T {
    const regions = values.map((v) => this.#guest.region(v));
    try {
      return run(regions);
    } finally {
      for (const r of regions) this.#guest.free(r);
    }
  }
}

/** The list of `docs`, in an arena of its own. */
function documents(docs: readonly Document[]): Uint8Array {
  const arena = new Arena();
  const head = arena.alloc(8, 4);
  const values = arena.newList(Schema, docs.length);
  for (const [i, d] of docs.entries()) copyAt(values.at(i), d.schema);
  list(Schema).write(arena, head, values);
  return arena.bytes;
}
