// Renders a page of 300 holes: 100 items, each a URL component, an attribute and the content of an
// element. The same page in text mode shows what the escapers of HTML mode cost.
import { Arena, type Arg, type LinkedType, type Sink } from "../src/index.ts";
import { Decoder } from "../src/json.ts";
import { instantiate, TemplateSet } from "../src/program.ts";
import type { Mode } from "../src/schema.ts";
import { build, compiler } from "../test/build.ts";
import { bench } from "./measure.ts";

/** The package of a set whose page writes to `sinks`. */
const linked = (sinks: Record<string, unknown>) => build(
  JSON.stringify({
    $schema: "laze:schema",
    $package: "example:bench",
    $use: { html: "laze:html" },
    item: { $type: "record", name: "string", qty: "u32" },
    order: { $type: "record", id: "string", items: { $type: "list", of: "item" } },
    pages: { $type: "interface", page: { $type: "func", params: { order: "order", ...sinks } } },
    set: { $type: "world", exports: ["pages"] },
  }),
);

const text = `{% define page %}<!DOCTYPE html>
<ul>
{% for x in order.items %}<li><a href="/items/{{ x.name }}" title="{{ x.name }}">{{ x.name }}</a></li>
{% end %}</ul>
{% end %}`;

const decoder = await Decoder.load();
const order = (type: LinkedType) => decoder.decode({ linked: type.linked, index: type.index }, JSON.stringify({ id: "o-1", items: Array.from({ length: 100 }, (_, i) => ({ name: `pen & "ink" <${i}>`, qty: i })) }), new Arena());

const render = (mode: Mode, sinks: Record<string, unknown>) => () => {
  const l = linked(sinks);
  const { $view } = order(l.type("order")!);
  const { file } = compiler.compileSet(mode, l, [{ label: "page.tmpl", text }]);
  const pages = instantiate(TemplateSet.load(file, l)).export("pages")!;
  const work = new Arena();
  let n = 0;
  const reports: Arg[] = mode === "html" ? [{ kind: "values", value: () => {} }] : [];
  const out: Sink = (b) => {
    n += b.length;
  };
  return () => {
    n = 0;
    pages.render(work, 0, [{ kind: "value", value: $view }, { kind: "sink", value: out }, ...reports]);
    return n;
  };
};

await bench({ html: render("html", { out: { $type: "sink", of: "html.html" }, reports: { $type: "sink", of: "html.report" } }), text: render("text", { out: { $type: "sink", of: "u8" } }) });
