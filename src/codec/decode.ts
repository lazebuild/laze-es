import { MAX_LIST_BYTES, RESERVED, View, type Arena } from "../arena.ts";
import { DecodeResult } from "../gen/lib.ts";
import { fd, type Guest, type Region } from "../guest.ts";
import type { Source } from "../link.ts";
import type { DeclaredType, LinkedType, Value } from "../linked.ts";

/** A type that no generated code declares, such as one that `Linked.type` finds. */
export type PlainType = LinkedType & { readonly read?: undefined };

/** Decodes values with a codec of laze's core. A message that has none throws an `error`. */
export class ModuleDecoder {
  readonly #guest: Guest;
  /** The module's exports for `decode` and for `decodeFrom`. */
  readonly #decode: string;
  readonly #decodeFrom: string;
  readonly #error: new (code: string, offset: number, pointer: string) => Error;
  /** The `typeRef` of a call, which the module holds. */
  readonly #type: Region;

  constructor(guest: Guest, codec: "json" | "cbor", error: new (code: string, offset: number, pointer: string) => Error) {
    this.#guest = guest;
    this.#decode = `${codec}#decode`;
    this.#decodeFrom = `${codec}#decode-from`;
    this.#error = error;
    this.#type = guest.region(new Uint8Array(RESERVED + 8));
  }

  decode(type: LinkedType, message: Uint8Array, arena: Arena): unknown {
    if (message.length > MAX_LIST_BYTES) throw new this.#error("too_large", 0, "");
    const region = this.#guest.region(message);
    try {
      return this.#call(this.#decode, type, region, [], arena);
    } finally {
      this.#guest.free(region);
    }
  }

  decodeFrom(type: LinkedType, source: Source, arena: Arena): unknown {
    return this.#call(this.#decodeFrom, type, fd(0), [source], arena);
  }

  #call(name: string, type: LinkedType, message: number | Region, ports: readonly Source[], arena: Arena): unknown {
    const { region, count } = this.#guest.schemas(type.linked);
    const ref = this.#type.ptr + RESERVED;
    this.#guest.data.setUint32(ref, count - 1, true);
    this.#guest.data.setUint32(ref + 4, type.index, true);
    return this.#guest.call(name, [region, this.#type, message, arena.length, arena.length + arena.free], ports, (result) => {
      const r = DecodeResult.read(result, RESERVED);
      const { ok } = r;
      if (ok === undefined) {
        const { code, offset, pointer } = r.error!;
        throw new this.#error(code, offset, pointer);
      }
      const tail = ok.tail.bytes();
      const at = arena.alloc(tail.length, 1);
      arena.buffer.set(tail, at);
      const { read } = type as Partial<DeclaredType<unknown>>;
      return read === undefined ? ({ $type: type, $view: new View(arena, ok.off) } satisfies Value) : read.call(type, arena, ok.off);
    });
  }
}
