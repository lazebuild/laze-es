// laze/conformance/interfaces, and the generated code of interfaces.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Arena, bind, BindError, Call, CallError, copy, encode, Interface, returns, string, type Implementation, type Linked } from "../src/index.ts";
import { escapeHtml, formatReport, Html, HtmlRef } from "../src/html.ts";
import { Decoder } from "../src/json.ts";
import { instantiate, TemplateSet } from "../src/program.ts";
import { documentOf } from "../src/schema.ts";
import { build, compiler } from "./build.ts";
import * as catalog from "./gen/catalog.ts";
import * as pages from "./gen/pages.ts";
import * as shop from "./gen/shop.ts";
import { render } from "./host.ts";
import { read } from "./suite.ts";
import { release } from "../tools/gen.ts";

const decoder = await Decoder.load();

test("func hashes", () => {
  interface Case {
    name: string;
    schema: string;
    imports?: Record<string, string>;
    hashes: Record<string, string>;
  }
  for (const { name, schema, imports, hashes } of read<{ cases: Case[] }>("interfaces", "hashes.json").cases) {
    const l = build(schema, (p) => imports?.[p]);
    for (const [path, hash] of Object.entries(hashes)) {
      const [x, member] = path.split(".");
      assert.equal(Interface.find(l, x!)!.members.find((m) => m.name === member)!.hash, hash, `${name}: ${path}`);
    }
  }
});

test("binding", () => {
  interface Unit {
    schema: number;
    interface: string;
  }
  interface Case {
    name: string;
    imports: (Unit & { members: string[] })[];
    given: (Unit & { height?: number })[];
    bound?: number[][];
    error?: { code: string; package: string; interface: string; member?: string };
  }
  const { schemas, cases } = read<{ schemas: string[]; cases: Case[] }>("interfaces", "bind.json");
  const built: Linked[] = schemas.map((s) => build(s));
  const find = ({ schema, interface: name }: Unit): Interface => Interface.find(built[schema]!, name)!;
  for (const c of cases) {
    const needs = c.imports.map((i) => {
      const x = find(i);
      return { interface: x, members: i.members.map((name) => x.members.findIndex((m) => m.name === name)) };
    });
    const given = c.given.map((g): Implementation => ({ interface: find(g), height: g.height ?? 0, call: () => 0 }));
    try {
      assert.deepEqual(
        bind(needs, given).map((b) => b.members),
        c.bound,
        c.name,
      );
    } catch (e) {
      if (!(e instanceof BindError)) throw e;
      const { code, package: package_, interface: name, member } = e;
      assert.deepEqual({ code, package: package_, interface: name, ...(member !== undefined && { member }) }, c.error, c.name);
    }
  }
});

/** A shop of one book, "Dune" at 9. */
const books: catalog.Catalog = {
  find(title, out) {
    if (title !== "Dune") throw new Error("no such book");
    out.title = out.$view.arena.newString(title);
    out.price = 9;
  },
  count: (format, shelf, inStock) => (format === "paper" && (shelf & catalog.Shelf.bits.new) !== 0 && inStock ? 1 : 0),
  price: (book) => BigInt(book.price) * 100n,
  blurb: (_, text, arena) => HtmlRef.knownToSatisfyContract(arena.newString(text.toString())),
  cover: (data, arena) => arena.newBytes(data),
  title: (book, arena) => arena.newString(book.title),
  restock() {},
  name: (arena) => arena.newString("Books"),
};

test("a client calls host code", () => {
  const client = new catalog.CatalogClient(catalog.implementCatalog(books));
  const call = new Call(new Arena());
  const before = call.out.newString("before");
  const found = client.find("Dune", call);
  assert.deepEqual([found.title, found.price], ["Dune", 9]);
  const book = copy(new Arena(), found);
  assert.equal(client.price(book, call), 900n);
  assert.equal(client.title(book, call), "Dune");
  assert.equal(client.blurb(book, Html.knownToSatisfyContract("<i>Dune</i>"), call).toString(), "<i>Dune</i>");
  assert.equal(client.count("paper", catalog.Shelf.bits.new, true, call), 1);
  assert.equal(client.count("ebook", catalog.Shelf.bits.new, true, call), 0);
  assert.deepEqual(client.cover(Uint8Array.of(1, 2), call), Uint8Array.of(1, 2));
  client.restock(call);
  assert.equal(client.name(call), "Books");
  // An error of host code reaches the caller, and the call adds nothing.
  const { length } = call.out;
  assert.throws(() => client.find("Emma", call), { message: "no such book" });
  assert.equal(call.out.length, length);
  // The arena holds its first value and the results.
  assert.deepEqual([before.toString(), found.title, found.price], ["before", "Dune", 9]);
  // A value argument is validated before host code runs.
  const bad = catalog.Book.read(new Arena(new Uint8Array(32).fill(0xff)), 8);
  assert.throws(() => client.price(bad, call), (e) => e instanceof CallError && e.code === "call_failed");
});

test("an implementation checks its arguments", () => {
  const impl = catalog.implementCatalog(books);
  const call = new Call(new Arena());
  const failed = { code: "call_failed" };
  assert.throws(() => impl.call(1, [], call), failed);
  assert.throws(() => impl.call(6, [{ kind: "scalar", value: 1 }], call), failed);
  assert.throws(() => impl.call(1, [{ kind: "scalar", value: 2 }, { kind: "scalar", value: 1 }, { kind: "scalar", value: 1 }], call), failed);
  assert.throws(() => impl.call(5, [{ kind: "text", value: encode("x") }], call), failed);
  assert.throws(() => impl.call(8, [], call), failed);
  // A result without room is a TooLargeError of the arena, as it is for the caller.
  assert.throws(() => new catalog.CatalogClient(impl).name(new Call(new Arena(undefined, 16))), { code: "too_large" });
});

const text = readFileSync(join(release, "conformance/gen/set/pages/pages.tmpl"), "utf8");
const html = readFileSync(join(release, "conformance/gen/set/pages/order.html"), "utf8");

/** The export pages of the set of laze/conformance/gen/set, linked to typed host code. */
function linkPages(): Implementation {
  const { file, warnings } = compiler.compileSet("html", pages.compiled, [{ label: "pages.tmpl", text }]);
  assert.deepEqual(warnings, []);
  const data = pages.implementData({
    site(out) {
      const { arena } = out.$view;
      out.name = arena.newString("A&B");
      out.home = arena.newString("javascript:x");
    },
    tags(arena) {
      const tags = arena.newList(string, 2);
      tags.set(0, arena.newString("new"));
      tags.set(1, arena.newString("sale"));
      return tags;
    },
  });
  const i18n = pages.implementI18n({
    t: (key, arena) => arena.newString(key === "order" ? "Order" : key),
    label: (item, arena) => escapeHtml(arena, item.title),
  });
  return instantiate(TemplateSet.load(file, pages.compiled, shop.compiled), i18n, data).export("pages")!;
}

const order = (): shop.Order => decoder.decode(shop.Order, readFileSync(join(release, "conformance/gen/set/pages/order.json")), new Arena());

test("a client renders a template set linked to host code", () => {
  const client = new pages.PagesClient(linkPages());
  const call = new Call(new Arena());
  const o = order();
  const write = (): { output: string; reports: string[] } => {
    const pieces: Uint8Array[] = [];
    const reports: string[] = [];
    client.order(o, "TEN", (b) => void pieces.push(b.slice()), (r) => void reports.push(formatReport(r)), call);
    return { output: Buffer.concat(pieces).toString(), reports };
  };
  assert.deepEqual(write(), { output: html, reports: ["pages.tmpl:3:13: a URL with a scheme other than http, https, mailto or tel, written as about:invalid#laze"] });
  // Each call has all of its limits, and one that takes just what it spends does not stop.
  const { spent } = call;
  call.limits = { steps: spent.steps, bytes: 2 ** 20, output: 2 ** 24, depth: 64 };
  assert.equal(write().output, html);
  assert.deepEqual(call.spent, spent);
  call.limits = { ...call.limits, steps: spent.steps - 1 };
  assert.throws(write, { code: "cost_limit", limit: "cost_limit" });
});

test("a template set renders the export of another", () => {
  const doc = `{"$schema":"laze:schema","$package":"example:frame","$use":{"pages":"example:pages","shop":"example:shop","html":"laze:html"},
    "frame":{"$type":"interface","page":{"$type":"func","params":{"o":"shop.order","out":{"$type":"sink","of":"html.html"},"reports":{"$type":"sink","of":"html.report"}}}},
    "site":{"$type":"world","imports":["pages.pages"],"exports":["frame"]}}`;
  const frame = compiler.build(compiler.parse(doc), documentOf(pages.compiled), documentOf(shop.compiled));
  // The build reuses the packages it is given.
  assert.ok(frame.imports.includes(pages.compiled));
  const { file } = compiler.compileSet("html", frame, [{ label: "frame.tmpl", text: '{% define page %}<main>{{ pages.pages.order(o, "TEN") }}</main>{% end %}' }]);
  const x = instantiate(TemplateSet.load(file, frame), linkPages()).export("frame")!;
  const { output, filtered } = render(x, 0, [{ kind: "value", value: order().$view }]);
  assert.equal(output, `<main>${html}</main>`);
  assert.equal(filtered.length, 1);
});

test("a client of another version of an interface finds its members by name", () => {
  const later = (members: string): Interface => Interface.find(build(`{"$schema":"laze:schema","$package":"example:shop@1.1.0","shop":{"$type":"interface",${members}}}`), "shop")!;
  const get = '"get":{"$type":"func","params":{"id":"u32"},"result":"string"}';
  const [bound] = bind([{ interface: later(get), members: [0] }], [{ interface: later(`"count":"u32",${get}`), height: 0, call: (member, _, call) => returns(call, string, (out) => out.newString(String(member))) }]);
  assert.deepEqual(bound!.members, [1]);
});
