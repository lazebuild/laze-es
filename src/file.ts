/**
 * Reads the file at `url`, a wasm module of this library. It is the only I/O of the library. It reads a
 * `file:` URL with node:fs and any other with `fetch`.
 */
export async function loadFile(url: URL): Promise<Uint8Array> {
  if (url.protocol === "file:") {
    const { readFile } = await import("node:fs/promises");
    return readFile(url);
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`laze: ${url} is ${r.status} ${r.statusText}`);
  return new Uint8Array(await r.arrayBuffer());
}
