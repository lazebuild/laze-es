// The limits and errors of a render and its calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Arena, Call, CallError, Client, encode, implement, Interface, list, MAX_HEIGHT, returns, string, TooLargeError, type Arg, type Implementation, type Limits, type Linked, type Scalar, type Spent, u8 } from "../src/index.ts";
import { Decoder } from "../src/json.ts";
import { CHUNK, instantiate, RenderError, TemplateSet, type Export } from "../src/program.ts";
import { build, compiler } from "./build.ts";
import { render, type Rendered } from "./host.ts";

const decoder = await Decoder.load();
const PAGE = '"page":{"$type":"interface","main":{"$type":"func","params":{"out":{"$type":"sink","of":"u8"}}}}';

/** Compiles the text source `text` as a set of the package of `doc`, which uses `docs`, links it to what `implement` gives, and gives the export `name`. */
function load(doc: string, text: string, name: string, docs: Record<string, string> = {}, implementations: (l: Linked) => Implementation[] = () => []): Export {
  const l = build(doc, (p) => docs[p]);
  const { file } = compiler.compileSet("text", l, [{ label: "s.tmpl", text }]);
  return instantiate(TemplateSet.load(file, l), ...implementations(l)).export(name)!;
}

type Answer = (args: readonly Arg[], call: Call) => Scalar;

/** The export of a set that imports the interface h of `decls`, whose members `answer` runs. Its func main is `body`. */
function calling(decls: string, body: string, answer: Answer | readonly Answer[]): Export {
  const doc = `{"$schema":"laze:schema","$package":"example:set",${decls},${PAGE},"web":{"$type":"world","imports":["h"],"exports":["page"]}}`;
  return load(doc, `{% define main %}\n${body}{% end %}`, "page", {}, (l) => {
    const h = Interface.find(l, "h")!;
    return [implement(h, Array.isArray(answer) ? answer : h.members.map(() => answer as Answer))];
  });
}

/** The export of a set whose func main is `body`, which imports another set, whose func ui.pad is `pad`. */
function chain(pad: string, body: string): Export {
  const ui = `{"$schema":"laze:schema","$package":"example:ui","ui":{"$type":"interface","pad":{"$type":"func","params":{"out":{"$type":"sink","of":"u8"}}}},"w":{"$type":"world","exports":["ui"]}}`;
  const top = `{"$schema":"laze:schema","$package":"example:top","$use":{"ui":"example:ui"},${PAGE},"w":{"$type":"world","imports":["ui.ui"],"exports":["page"]}}`;
  const pads = load(ui, `{% define pad %}${pad}{% end %}`, "ui");
  return load(top, `{% define main %}${body}{% end %}`, "page", { "example:ui": ui }, () => [pads]);
}

test("the renders of nested sets share one max", () => {
  const sets = 16;
  const most = 2 ** 20;
  const docs: Record<string, string> = {};
  for (let i = 0; i < sets; i++) {
    const last = i + 1 === sets;
    docs[`example:p${i}`] = `{"$schema":"laze:schema","$package":"example:p${i}",${last ? "" : `"$use":{"n":"example:p${i + 1}"},`}"strs":{"$type":"list","of":"string"},"i":{"$type":"interface","f":{"$type":"func","params":{"x":"strs","out":{"$type":"sink","of":"u8"}}}},"w":{"$type":"world",${last ? "" : '"imports":["n.i"],'}"exports":["i"]}}`;
  }
  let next: Export | undefined;
  for (let i = sets - 1; i >= 0; i--) {
    const inner = next;
    const text = inner === undefined ? "{% define f %}{{ size(x[0]) }}{% end %}" : "{% define f %}{{ n.i.f([x[0] + 'y']) }}{% end %}";
    next = load(docs[`example:p${i}`]!, text, "i", docs, () => (inner === undefined ? [] : [inner]));
  }
  const fits = (work: Arena, n: number): boolean => {
    const x = new Arena();
    const strs = x.newList(string, 1);
    strs.set(0, x.newString("x".repeat(n)));
    try {
      // Each set but the last adds a byte.
      assert.equal(render(next!, 0, [{ kind: "list", value: strs }], undefined, work).output, String(n + sets - 1));
      return true;
    } catch (e) {
      if (e instanceof TooLargeError) return false;
      throw e;
    }
  };
  // Each set but the last holds the text twice: as it built it, and in the argument it wrote.
  const share = most / (2 * (sets - 1));
  const warm = new Arena(undefined, most);
  for (const n of [1000, 20_000, 34_000, 35_000, 60_000, 34_000, 1000]) {
    assert.equal(fits(new Arena(undefined, most), n), n < share, `${n} bytes`);
    assert.equal(fits(warm, n), n < share, `${n} bytes in an arena that rendered before`);
  }
});

test("an argument without room stops the render before host code runs", () => {
  const decls = `"strs":{"$type":"list","of":"string"},"h":{"$type":"interface","f":{"$type":"func","params":{"x":"strs"},"result":"u32"}}`;
  let called = 0;
  const x = calling(decls, `{{ h.f([${Array(4).fill(`"${"b".repeat(20_000)}"`).join(",")}]) }}`, () => {
    called++;
    return 0;
  });
  assert.equal(render(x, 0, []).output, "0");
  assert.equal(called, 1);
  assert.throws(() => render(x, 0, [], undefined, new Arena(undefined, 60_000)), TooLargeError);
  assert.equal(called, 1);
});

test("a result without room stops the render", () => {
  const strs = list(string);
  const x = calling(`"strs":{"$type":"list","of":"string"},"h":{"$type":"interface","f":{"$type":"func","result":"strs"}}`, "{{ size(h.f()[1]) }}", (_, call) =>
    returns(call, strs, (out) => {
      const l = out.newList(string, 2);
      l.set(0, out.newString("a"));
      l.set(1, out.newString("b".repeat(100_000)));
      return l;
    }),
  );
  assert.equal(render(x, 0, []).output, "100000");
  assert.throws(() => render(x, 0, [], undefined, new Arena(undefined, 60_000)), TooLargeError);
});

test("a result that is not a value of its type fails its call", () => {
  const decls = `"h":{"$type":"interface","b":{"$type":"func","result":"bool"},"s":{"$type":"func","result":"string"},"l":{"$type":"func","result":{"$type":"list","of":"s64"}},"f":{"$type":"func","result":"rights"}},"rights":{"$type":"flags","flags":["on"]}`;
  for (const [call, want] of [
    ["h.b() ? 1 : 2", "2:4: call_failed: h.b: its result is not a value of its type"],
    ["h.s()", "2:4: call_failed: h.s: its result is not valid: out_of_bounds at offset 8"],
    ["size(h.l())", "2:9: call_failed: h.l: its result is not valid: out_of_bounds at offset 8"],
    ["h.f().on ? 1 : 2", "2:4: call_failed: h.f: its result is not valid: bad_flags at offset 8"],
  ]) {
    assert.throws(() => render(calling(decls, `{{ ${call} }}`, () => 2), 0, []), { message: `s.tmpl:${want}` });
  }
  assert.throws(() => calling(`"h":{"$type":"interface","v":"bool"}`, "{{ h.v ? 1 : 2 }}", () => 2), { message: "the value h.v: call_failed: 2 is not a value of its type" });
});

test("the error of host code is in the causes of that of the render, and of instantiate for a value", () => {
  const gone = new Error("gone");
  const throws = (): never => {
    throw gone;
  };
  const run = (member: string, expr: string): Rendered => render(calling(`"h":{"$type":"interface","f":${member}}`, `{{ ${expr} ? 1 : 0 }}`, throws), 0, []);
  assert.throws(() => run('{"$type":"func","result":"bool"}', "h.f()"), (e) => e instanceof RenderError && e.message === "s.tmpl:2:4: call_failed: h.f: gone" && e.cause === gone);
  assert.throws(() => run('"bool"', "h.f"), (e) => e instanceof Error && e.message === "the value h.f: call_failed: gone" && (e.cause as CallError).cause === gone);
});

test("a call spends its caller's limits", () => {
  const run = (x: Export, bytes: number, output: number): string => render(x, 0, [], { steps: 2 ** 30, bytes, output, depth: 64 }).output;
  // The value takes 8 bytes and its own.
  const value = chain("xxxx", "{{ size(ui.ui.pad()) }}");
  assert.equal(run(value, 12, 2 ** 20), "4");
  for (let bytes = 0; bytes < 12; bytes++) assert.throws(() => run(value, bytes, 2 ** 20), { message: "s.tmpl:1:21: memory_limit", limit: "memory_limit" });
  // A streamed call spends none.
  const streamed = chain("xxxx", "a{{ ui.ui.pad() }}");
  assert.equal(run(streamed, 0, 5), "axxxx");
  assert.throws(() => run(streamed, 0, 4), { message: "s.tmpl:1:22: the output is larger than 4 bytes" });
});

test("an instance is at most 16 high, and a client, which adds no height, calls one of any", () => {
  const doc = `{"$schema":"laze:schema","$package":"example:set","h":{"$type":"interface","f":{"$type":"func","result":"u32"}},${PAGE},"web":{"$type":"world","imports":["h"],"exports":["page"]}}`;
  const high = (l: Linked, height: number): Implementation => ({ ...implement(Interface.find(l, "h")!, [() => 7]), height });
  const above = (height: number): Export => load(doc, "{% define main %}{{ h.f() }}{% end %}", "page", {}, (l) => [high(l, height)]);
  assert.equal(render(above(MAX_HEIGHT - 1), 0, []).output, "7");
  assert.throws(() => above(MAX_HEIGHT), { message: "instance_height: example:set h" });
  const top = high(build(doc), MAX_HEIGHT);
  const client = new (class extends Client {
    f = (call: Call): Scalar => this.$call(0, [], call);
  })(top.interface, top);
  assert.equal(client.f(new Call(new Arena())), 7);
});

test("each call of a Call has all of its limits", () => {
  const x = chain("xxxx", "{{ size(ui.ui.pad()) }}");
  const call = new Call(new Arena());
  const run = (): void => {
    call.clear();
    x.call(0, [{ kind: "sink", value: () => {} }], call);
  };
  run();
  const { spent } = call;
  assert.ok(spent.steps > 0);
  const limits: Limits = { steps: spent.steps, bytes: 2 ** 20, output: 100, depth: 64 };
  call.limits = limits;
  run();
  run();
  assert.deepEqual(call.spent, spent);
  call.limits = { ...limits, steps: spent.steps - 1 };
  assert.throws(run, (e) => e instanceof CallError && e.message === "cost_limit" && e.limit === "cost_limit" && e.cause instanceof RenderError && e.cause.line === 1);
});

test("a sink that throws ends the render with its error", () => {
  const gone = new Error("the client is gone");
  const x = chain("xxxx", "a{{ ui.ui.pad() }}b");
  for (let n = 0; n < 4; n++) {
    let left = n;
    const run = (): Spent =>
      x.render(new Arena(), 0, [
        {
          kind: "sink",
          value: () => {
            if (left-- === 0) throw gone;
          },
        },
      ]);
    if (n < 3) assert.throws(run, gone);
    else run();
  }
});

test("what host code writes at once reaches the sink in writes of at most CHUNK bytes", () => {
  const decls = '"h":{"$type":"interface","f":{"$type":"func","params":{"out":{"$type":"sink","of":"u8"}}}}';
  const text = encode("0123456789".repeat(4_000));
  const x = calling(decls, "{{ h.f() }}", ([out]) => {
    (out!.value as (bytes: Uint8Array) => void)(text);
    return 0;
  });
  const writes: Uint8Array[] = [];
  x.render(new Arena(), 0, [{ kind: "sink", value: (b) => void writes.push(b.slice()) }]);
  assert.deepEqual(writes.map((b) => b.length), [CHUNK, CHUNK, text.length - 2 * CHUNK]);
  assert.deepEqual(Uint8Array.from(writes.flatMap((b) => [...b])), text);
});

test("a call passes lists, maps and boxes by handle, in memory or built", () => {
  const decls = `"point":{"$type":"record","x":"u8"},"points":{"$type":"list","of":"point"},
    "ages":{"$type":"map","key":"string","value":"u32"},"next":{"$type":"box","of":"point"},
    "blob":{"$type":"list","of":"u8"},"blobs":{"$type":"list","of":"blob"},
    "h":{"$type":"interface","points":"points","ages":"ages","next":"next","blob":"blob",
      "f":{"$type":"func","params":{"p":"points","a":"ages","n":"next","b":"blobs"},"result":"string"}}`;
  const answers: Record<string, string> = { points: '[{"x":1},{"x":2}]', ages: '{"ada":36}', next: '{"x":7}', blob: "[3,4]" };
  const declared = build(`{"$schema":"laze:schema","$package":"example:decls",${decls}}`);
  const h = Interface.find(declared, "h")!;
  const answer = h.members.map(({ name }): Answer => (args, call) => {
    if (name in answers) {
      decoder.decode(declared.type(name)!, answers[name]!, call.out);
      return 0;
    }
    const [p, a, n, b] = args.map((x) => x.value) as [{ arena: Arena; offset: number; length: number }, { arena: Arena; offset: number; length: number }, { arena: Arena; offset: number }, { arena: Arena; offset: number; length: number }];
    const last = u8.read(p.arena, p.offset + p.length - 1);
    const blob = list(u8).read(b.arena, b.offset);
    const said = [p.length, last, string.read(a.arena, a.offset), a.arena.data.getUint32(a.offset + 8, true), u8.read(n.arena, n.offset), `[${[...blob].join(" ")}]`].join(" ");
    return returns(call, string, (out) => out.newString(said));
  });
  assert.equal(render(calling(decls, "{{ h.f(h.points, h.ages, h.next, [h.blob]) }}", answer), 0, []).output, "2 2 ada 36 7 [3 4]");
  assert.equal(render(calling(decls, "{{ h.f([h.points[0]], {'bob': 5u}, h.points[1], [h.blob, h.blob]) }}", answer), 0, []).output, "1 1 bob 5 2 [3 4]");
});

test("a built argument holds an empty string, and bytes pass as a list of a fixed length", () => {
  const doc = `{"$schema":"laze:schema","$package":"example:set","bytes":{"$type":"list","of":"u8"},"quad":{"$type":"list","of":"u8","len":2},"strs":{"$type":"list","of":"string"},
    "h":{"$type":"interface","f":{"$type":"func","params":{"s":"strs","q":"quad"},"result":"u32"}},
    "page":{"$type":"interface","main":{"$type":"func","params":{"x":"bytes","out":{"$type":"sink","of":"u8"}}}},"w":{"$type":"world","imports":["h"],"exports":["page"]}}`;
  // Each argument is checked, which fails one that is not valid.
  const x = load(doc, "{% define main %}{{ h.f([''], x) }}{% end %}", "page", {}, (l) => [implement(Interface.find(l, "h")!, [() => 5])]);
  assert.equal(render(x, 0, [{ kind: "bytes", value: encode("ab") }]).output, "5");
  assert.throws(() => render(x, 0, [{ kind: "bytes", value: encode("abc") }]), { message: "s.tmpl:1:21: argument_range: h.f: argument 2: a list of 3 is not a list of 2" });
});
