// The core's wasm modules, liblaze.wasm and liblazec.wasm, as guests of the call ABI (laze spec/abi.md
// liblaze). A module is trusted, so what it gives is not validated again.
import { Arena, RESERVED, View } from "./arena.ts";
import { loadFile } from "./file.ts";
import { Linked as LinkedView } from "./gen/lib.ts";
import type { Sink, Source, Values } from "./link.ts";
import type { Linked } from "./linked.ts";
import { list, u32 } from "./types.ts";

/** Bytes that a module holds for its host. */
export interface Region {
  readonly ptr: number;
  readonly length: number;
}

/** What a module exports. */
interface Exports {
  readonly memory: WebAssembly.Memory;
  _initialize(): void;
  /** Takes the old region's place and size, an alignment, and the new size. */
  cabi_realloc(...params: number[]): number;
  readonly [name: `${string}#${string}`]: (...params: number[]) => number;
}

/** The first fd of a call's sinks and sources, and the errno of a write or read that the caller refused. */
const FIRST_FD = 2 ** 30;
const BAD_FD = 8;
const REFUSED = 29;

/** The most lists of schemas that a module keeps for a host. It may hold 64 regions. */
const MAX_LISTS = 32;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const modules = new Map<string, Promise<WebAssembly.Module>>();

/** The module of the file `name` beside this one, compiled once. A load that fails is tried again by the next. */
export function moduleOf(name: "liblaze.wasm" | "liblazec.wasm"): Promise<WebAssembly.Module> {
  let m = modules.get(name);
  if (m === undefined) {
    m = loadFile(new URL(`./${name}`, import.meta.url)).then((bytes) => WebAssembly.compile(bytes as BufferSource));
    m.catch(() => modules.delete(name));
    modules.set(name, m);
  }
  return m;
}

/** An instance of a module. It keeps nothing between calls but its memory, and the lists of schemas that calls passed it. A trap breaks it. */
export class Guest {
  readonly #exports: Exports;
  // The module's memory, which detaches when it grows and is then taken again.
  #bytes = new Uint8Array(0);
  #data = new DataView(new ArrayBuffer(0));
  /** The sinks and sources of the call in progress, by their fd. */
  #ports: readonly (Sink | Source)[] = [];
  /** What each source gave that the module has not read. */
  #unread: Uint8Array[] = [];
  /** What a sink or source of the call threw. */
  #refused: { error: unknown } | undefined;
  /** What the module wrote to its stderr: the message of a panic. */
  #stderr = "";
  #busy = false;
  /** Why the instance is broken, after a trap. */
  #broken: Error | undefined;
  /** The list of each package and those that it imports, which the module holds. */
  #lists = new Map<Linked, { region: Region; count: number }>();

  constructor(module: WebAssembly.Module) {
    const clear = (at: number, n: number): number => {
      this.memory.fill(0, at, at + n);
      return 0;
    };
    // The module links the environment and the clock for its panics and its hash maps, and neither
    // reaches a result.
    const wasi = {
      environ_get: () => 0,
      environ_sizes_get: (count: number, size: number) => clear(count, 4) + clear(size, 4),
      clock_time_get: (_id: number, _precision: bigint, to: number) => clear(to, 8),
      fd_write: (fd: number, iovs: number, n: number, written: number) => this.#transfer(fd, iovs, n, written, (port, bytes) => this.#write(fd, port, bytes)),
      fd_read: (fd: number, iovs: number, n: number, read: number) => this.#transfer(fd, iovs, n, read, (port, bytes) => this.#read(fd, port, bytes)),
      proc_exit: (code: number) => {
        throw new Error(`laze: the module exited with ${code}`);
      },
    };
    this.#exports = new WebAssembly.Instance(module, { wasi_snapshot_preview1: wasi }).exports as unknown as Exports;
    this.#exports._initialize();
  }

  /** Runs `move` over each of the n buffers at `iovs` until one is not filled, and stores the sum of what it moved at `total`. */
  #transfer(fd: number, iovs: number, n: number, total: number, move: (port: (Sink | Source) | undefined, bytes: Uint8Array) => number): number {
    const port = this.#ports[fd - FIRST_FD];
    if (fd !== 2) {
      if (port === undefined) return BAD_FD;
      if (this.#refused !== undefined) return REFUSED;
    }
    const { data: d, memory } = this;
    let moved = 0;
    try {
      for (let i = 0; i < n; i++) {
        const length = d.getUint32(iovs + 8 * i + 4, true);
        const k = move(port, new Uint8Array(memory.buffer, d.getUint32(iovs + 8 * i, true), length));
        moved += k;
        if (k < length) break;
      }
    } catch (error) {
      this.#refused = { error };
      return REFUSED;
    }
    d.setUint32(total, moved, true);
    return 0;
  }

  #write(fd: number, port: Sink | Source | undefined, bytes: Uint8Array): number {
    if (fd === 2) this.#stderr += decoder.decode(bytes);
    else (port as Sink)(bytes);
    return bytes.length;
  }

  #read(fd: number, port: Sink | Source | undefined, bytes: Uint8Array): number {
    let next = this.#unread[fd - FIRST_FD];
    if (next === undefined || next.length === 0) next = (port as Source)() ?? new Uint8Array(0);
    const n = Math.min(next.length, bytes.length);
    bytes.set(next.subarray(0, n));
    this.#unread[fd - FIRST_FD] = next.subarray(n);
    return n;
  }

  /** Runs an export of the module. Whatever it throws, a trap or a stack overflow, breaks the instance. */
  #run(name: "cabi_realloc" | `${string}#${string}`, ...params: number[]): number {
    try {
      return this.#exports[name](...params) >>> 0;
    } catch (e) {
      this.#broken = new Error(`laze: ${this.#stderr.trim() || (e as Error).message}`, { cause: e });
      throw this.#broken;
    }
  }

  /** Throws if the module can't be called. */
  #check(): void {
    if (this.#broken !== undefined) throw new Error(`laze: the instance is broken: ${this.#broken.message}`);
    if (this.#busy) throw new Error("laze: a call of the module during another");
  }

  /** A region of the module with a copy of `bytes`, or of the UTF-8 of a string. */
  region(bytes: Uint8Array | string): Region {
    this.#check();
    if (typeof bytes === "string") bytes = encoder.encode(bytes);
    const { length } = bytes;
    const ptr = this.#run("cabi_realloc", 0, 0, 1, length);
    this.memory.set(bytes, ptr);
    return { ptr, length };
  }

  free({ ptr, length }: Region): void {
    if (this.#broken === undefined) this.#run("cabi_realloc", ptr, length, 1, 0);
  }

  /** The bytes of the module's memory, until the next call into the module. */
  get memory(): Uint8Array<ArrayBuffer> {
    if (this.#bytes.length === 0) this.#bytes = new Uint8Array(this.#exports.memory.buffer);
    return this.#bytes;
  }

  /** The numbers of the module's memory, until the next call into the module. */
  get data(): DataView<ArrayBuffer> {
    const { buffer } = this.memory;
    if (this.#data.buffer !== buffer) this.#data = new DataView(buffer);
    return this.#data;
  }

  /** The list that a call names its schemas with, of `root` and those it imports, which is last. */
  schemas(root: Linked): { region: Region; count: number } {
    this.#check();
    let l = this.#lists.get(root);
    if (l === undefined) {
      if (this.#lists.size === MAX_LISTS) {
        const [first, { region }] = this.#lists.entries().next().value!;
        this.#lists.delete(first);
        this.free(region);
      }
      const packages = closure([root]);
      l = { region: this.region(schemaList(packages)), count: packages.length };
      this.#lists.set(root, l);
    }
    return l;
  }

  /**
   * Calls the member `name`, such as `json#decode`, with its core params, and gives `read` the bytes of
   * its result, which it copies what it needs of. An fd of `ports` is a param after those in memory. It
   * throws what a sink or a source threw.
   */
  call<T>(name: string, params: readonly (number | Region)[], ports: readonly (Sink | Source)[], read: (result: Arena) => T): T {
    this.#check();
    this.#busy = true;
    this.#ports = ports;
    this.#unread = [];
    this.#refused = undefined;
    try {
      const core: number[] = [];
      for (const p of params) {
        if (typeof p === "number") core.push(p);
        else core.push(p.ptr, p.length);
      }
      const pair = this.#run(`laze:lib/${name as `${string}#${string}`}`, ...core);
      // The fds are open until the func returns.
      this.#ports = [];
      const d = this.data;
      const result = { ptr: d.getUint32(pair, true), length: d.getUint32(pair + 4, true) };
      const refused = this.#refused as { error: unknown } | undefined;
      if (refused !== undefined) {
        // A module that was refused may give no pair.
        if (pair !== 0) this.free(result);
        throw refused.error;
      }
      try {
        return read(new Arena(this.memory.subarray(result.ptr, result.ptr + result.length), result.length));
      } finally {
        this.free(result);
      }
    } finally {
      this.#busy = false;
      this.#ports = [];
    }
  }
}

/** The fd of sink or source `i` of a call. */
export function fd(i: number): number {
  return FIRST_FD + i;
}

/**
 * A sink of values as the bytes that a module writes to it: values after one another, each an arena
 * whose first 4 bytes hold its length.
 */
export function valueSink(take: Values): Sink {
  let held = new Uint8Array(0);
  return (bytes) => {
    const all = new Uint8Array(held.length + bytes.length);
    all.set(held);
    all.set(bytes, held.length);
    let at = 0;
    while (all.length - at >= RESERVED) {
      const length = new DataView(all.buffer).getUint32(at, true);
      if (all.length - at < length) break;
      const value = all.slice(at, at + length);
      value.fill(0, 0, 4);
      take(new View(new Arena(value), RESERVED));
      at += length;
    }
    held = all.slice(at);
  };
}

/** The packages of `roots` and those they import, once each by hash, each after those it imports. */
export function closure(roots: readonly Linked[]): Linked[] {
  const out = new Map<string, Linked>();
  const stack = [...roots].reverse().map((l) => ({ l, next: 0 }));
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (out.has(top.l.hash)) stack.pop();
    else if (top.next < top.l.imports.length) stack.push({ l: top.l.imports[top.next++]!, next: 0 });
    else out.set(top.l.hash, top.l);
  }
  return [...out.values()];
}

/** The `list<linked>` of `packages`, each after those it imports, in an arena of its own. */
function schemaList(packages: readonly Linked[]): Uint8Array {
  const places = new Map(packages.map((l, i) => [l.hash, i]));
  const arena = new Arena();
  const head = arena.alloc(8, 4);
  const values = arena.newList(LinkedView, packages.length);
  for (const [i, l] of packages.entries()) {
    const x = values.at(i);
    x.file = arena.newBytes(l.file);
    const imports = arena.newList(u32, l.imports.length);
    for (const [k, m] of l.imports.entries()) imports.set(k, places.get(m.hash)!);
    x.imports = imports;
  }
  list(LinkedView).write(arena, head, values);
  return arena.bytes;
}
