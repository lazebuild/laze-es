import assert from "node:assert/strict";
import { test } from "node:test";
import { Guest } from "../src/guest.ts";

// A module that writes "hello" to the fd it is given, and whose cabi_realloc writes it to stderr and
// panics:
//
//   (module
//     (import "wasi_snapshot_preview1" "fd_write" (func $w (param i32 i32 i32 i32) (result i32)))
//     (memory (export "memory") 1)
//     (data (i32.const 64) "\80\00\00\00\05\00\00\00")
//     (data (i32.const 128) "hello")
//     (func (export "_initialize"))
//     (func (export "cabi_realloc") (param i32 i32 i32 i32) (result i32)
//       (drop (call $w (i32.const 2) (i32.const 64) (i32.const 1) (i32.const 72))) (unreachable))
//     (func (export "laze:lib/x#say") (param i32) (result i32)
//       (drop (call $w (local.get 0) (i32.const 64) (i32.const 1) (i32.const 72))) (i32.const 0)))
const PANICS =
  "0061736d0100000001110360047f7f7f7f017f60000060017f017f02230116776173695f736e617073686f745f70726576696577310866645f77726974650000" +
  "0304030100020503010001073804066d656d6f727902000b5f696e697469616c697a6500010c636162695f7265616c6c6f6300020e6c617a653a6c69622f7823" +
  "7361790003" +
  "0a270302000b1000410241c000410141c80010001a000b1100200041c000410141c80010001a41000b0b1a020041c0000b088000000005000000004180010b05" +
  "68656c6c6f";

test("a panic after a refused call keeps its message", () => {
  const guest = new Guest(new WebAssembly.Module(Buffer.from(PANICS, "hex")));
  const refuse = (): never => {
    throw new Error("full");
  };
  assert.throws(() => guest.call("x#say", [2 ** 30], [refuse], () => undefined), /^Error: full$/);
  assert.throws(() => guest.region("a"), /^Error: laze: hello$/);
});

// A module whose func gives 8 zero bytes, and whose cabi_realloc writes "late" to the first fd of the call
// and keeps the errno at 76:
//
//   (module
//     (import "wasi_snapshot_preview1" "fd_write" (func $w (param i32 i32 i32 i32) (result i32)))
//     (memory (export "memory") 1)
//     (data (i32.const 64) "\80\00\00\00\04\00\00\00")
//     (data (i32.const 80) "\58\00\00\00\08\00\00\00")
//     (data (i32.const 128) "late")
//     (func (export "_initialize"))
//     (func (export "cabi_realloc") (param i32 i32 i32 i32) (result i32)
//       (i32.store (i32.const 76) (call $w (i32.const 1073741824) (i32.const 64) (i32.const 1) (i32.const 72)))
//       (i32.const 0))
//     (func (export "laze:lib/x#say") (param i32) (result i32) (i32.const 80)))
const LATE =
  "0061736d0100000001110360047f7f7f7f017f60000060017f017f02230116776173695f736e617073686f745f70726576696577310866645f77726974650000" +
  "0304030100020503010001073804066d656d6f727902000b5f696e697469616c697a6500010c636162695f7265616c6c6f6300020e6c617a653a6c69622f7823" +
  "73617900030a250302000b1a0041cc0041808080800441c000410141c800100036020041000b050041d0000b0b27030041c0000b0880000000040000000041d0" +
  "000b085800000008000000004180010b046c617465";

test("the fds of a call are closed when its func returns, before its result is freed", () => {
  const guest = new Guest(new WebAssembly.Module(Buffer.from(LATE, "hex")));
  const got: string[] = [];
  const sink = (b: Uint8Array): void => void got.push(Buffer.from(b).toString());
  assert.equal(guest.call("x#say", [2 ** 30], [sink], (result) => result.length), 8);
  assert.deepEqual([got, guest.data.getUint32(76, true)], [[], 8]);
});
