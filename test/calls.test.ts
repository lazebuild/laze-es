// The limits and errors of a render and its calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Arena, Call, CallError, encode, implement, Interface, list, RESERVED, returns, string, TooLargeError, type Arg, type Implementation, type Limits, type Linked, type Scalar, type Spent, u32, u8, validate, type Value } from "../src/index.ts";
import { Decoder, encode as encodeJson, encodeTo } from "../src/json.ts";
import { instantiate, RenderError, Rules, TemplateSet, type Export } from "../src/program.ts";
import { build, compiler } from "./build.ts";
import { render } from "./host.ts";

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
  for (const [call, result, want] of [
    ["h.b() ? 1 : 2", 2, "2:4: call_failed: h.b: its result is not a value of its type"],
    ["h.s()", RESERVED, "2:4: call_failed: h.s: its result is not valid: out_of_bounds at offset 8"],
    ["size(h.l())", RESERVED, "2:9: call_failed: h.l: its result is not valid: out_of_bounds at offset 8"],
    ["h.f().on ? 1 : 2", 2, "2:4: call_failed: h.f: its result is not valid: bad_flags at offset 8"],
  ] as const) {
    assert.throws(() => render(calling(decls, `{{ ${call} }}`, () => result), 0, []), { message: `s.tmpl:${want}` });
  }
  assert.throws(() => calling(`"h":{"$type":"interface","v":"bool"}`, "{{ h.v ? 1 : 2 }}", () => 2), { message: "the value h.v: call_failed: 2 is not a value of its type" });
});

test("a result is read where its call says", () => {
  const decls = `"h":{"$type":"interface","v":"string","s":{"$type":"func","result":"string"},"f":{"$type":"func","result":"rights"}},"rights":{"$type":"flags","flags":["on"]}`;
  const text = (_: readonly Arg[], call: Call): Scalar => {
    call.out.newString("scratch");
    return returns(call, string, (out) => out.newString("result"));
  };
  const flags = (_: readonly Arg[], call: Call): Scalar => {
    call.out.newString("scratch");
    return 1;
  };
  assert.equal(render(calling(decls, "{{ h.v }} {{ h.s() }} {{ h.f().on ? 1 : 2 }}", [text, text, flags]), 0, []).output, "result result 1");
});

/** An implementation of an interface of a func for each of `answers`, whose results are strings. */
function strings(...answers: readonly Answer[]): Implementation {
  const funcs = answers.map((_, i) => `"f${i}":{"$type":"func","result":"string"}`);
  return implement(Interface.find(build(`{"$schema":"laze:schema","$package":"example:strings","h":{"$type":"interface",${funcs.join(",")}}}`), "h")!, answers);
}

test("a call adds to its arena, and drops only what it added", () => {
  for (const values of [[], ["kept"]]) {
    const call = new Call(new Arena());
    const { out } = call;
    const kept = values.map((s) => out.newString(s));
    const { length } = out;
    const held = (): void => {
      assert.throws(() => out.reset(), { message: "laze: a reset of the arena that a call appends to" });
      assert.throws(() => out.truncate(length - 1), RangeError);
    };
    const x = strings(
      (_, call) => {
        held();
        out.newString("scratch");
        out.truncate(length);
        const at = call.run(x, 1, []);
        held();
        return at;
      },
      (_, call) => {
        held();
        return returns(call, string, () => out.newString("result"));
      },
    );
    const results = [call.run(x, 0, []), call.run(x, 1, [])];
    assert.deepEqual(results.map((at) => string.read(out, at as number)), ["result", "result"]);
    assert.deepEqual(kept.map(String), values);
    out.reset();
    assert.equal(out.length, RESERVED);
  }
});

test("a call that throws adds nothing to its arena, and leaves its builders open", () => {
  const call = new Call(new Arena());
  const { out } = call;
  using names = out.buildList(string);
  names.push(out.newString("before"));
  const { length } = out;
  const failed = new Error("failed");
  const x = strings(() => {
    out.newString("dropped");
    out.buildList(u32).push(1);
    throw failed;
  });
  assert.throws(() => call.run(x, 0, []), failed);
  assert.equal(out.length, length);
  names.push(out.newString("after"));
  assert.deepEqual([...names.finish()], ["before", "after"]);
});

test("a work arena can't be used while an operation runs in it", () => {
  const linked = build(`{"$schema":"laze:schema","$package":"example:case","name":{"$type":"string","$rules":["required"]},"names":{"$type":"list","of":"name"}}`);
  const names = linked.type("names")!;
  const value = decoder.decode(names, '["",""]', new Arena()) as Value;
  const rules = new Rules(names);
  const page = chain("xxxx", "{{ ui.ui.pad() }}");
  const work = new Arena();
  work.newString("kept");
  const { length } = work;
  let runs = 0;
  const inUse = (): void => {
    runs++;
    using list = work.buildList(u32);
    for (const use of [
      () => work.newString("x"),
      () => list.push(1),
      () => work.reset(),
      () => work.truncate(length),
      () => validate(work, value),
      () => [...rules.check(work, value)],
      () => encodeJson(work, value),
      () => page.render(work, 0, [{ kind: "sink", value: () => {} }]),
    ]) {
      assert.throws(use, { message: "laze: a work arena used while an operation runs in it" });
    }
  };
  const operations: readonly ((then: () => void) => void)[] = [
    (then) => {
      for (const _ of rules.check(work, value)) then();
    },
    (then) => void page.render(work, 0, [{ kind: "sink", value: then }]),
    (then) => encodeTo(work, value, then),
  ];
  const gone = new Error("gone");
  for (const run of operations) {
    const before = runs;
    run(inUse);
    assert.ok(runs > before);
    // The arena is free after an operation, also one that failed.
    assert.throws(() => run(() => {
      throw gone;
    }), gone);
    assert.equal(work.length, length);
    work.newString("x");
    work.truncate(length);
  }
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

test("each call of a Call has all of its limits", () => {
  const x = chain("xxxx", "{{ size(ui.ui.pad()) }}");
  const call = new Call(new Arena());
  const run = (): void => {
    call.run(x, 0, [{ kind: "sink", value: () => {} }]);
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
    if (name in answers) return (decoder.decode(declared.type(name)!, answers[name]!, call.out) as Value).$view.offset;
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
