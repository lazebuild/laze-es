import { escapeToken } from "../codec/pointer.ts";

/** An open array, or an open map, whose keys and values are its items in turn. */
interface Open {
  readonly isMap: boolean;
  readonly count: number;
  /** The items read. */
  done: number;
  /** The last key, as it is in a pointer. */
  key: string;
}

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** The RFC 6901 pointer of the item due at data[end], which is where an encode that wrote data[0:end] failed. */
export function pointer(data: Uint8Array, end: number): string {
  const open: Open[] = [];
  for (let at = 0; at < end; ) {
    const major = data[at]! >> 5;
    const low = data[at++]! & 31;
    let n = BigInt(low);
    if (low >= 24) {
      n = 0n;
      for (const start = at; at < start + 2 ** (low - 24); at++) n = 256n * n + BigInt(data[at]!);
    }
    const start = at;
    if (major === 2 || major === 3) at += Number(n);
    let top = open.at(-1);
    if (top?.isMap && top.done % 2 === 0) {
      if (major === 0) top.key = `${n}`;
      else if (major === 1) top.key = `${-1n - n}`;
      else if (major === 3) top.key = escapeToken(decoder.decode(data.subarray(start, at)));
      else top.key = `${low === 21}`;
    }
    if ((major === 4 || major === 5) && n > 0n) {
      open.push({ isMap: major === 5, count: Number(n) * (major - 3), done: 0, key: "" });
      continue;
    }
    // The item is whole, and so is each container that it ends.
    while ((top = open.at(-1)) !== undefined && ++top.done === top.count) open.pop();
  }
  return open.map(({ isMap, done, key }) => (isMap ? (done % 2 === 0 ? "" : `/${key}`) : `/${done}`)).join("");
}
