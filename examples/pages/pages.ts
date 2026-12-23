// Renders a reply as a web page, with the template templates/home.tmpl.
import { readFileSync } from "node:fs";
import { Arena, Call } from "../../src/index.ts";
import { formatReport } from "../../src/html.ts";
import { instantiate, TemplateSet } from "../../src/program.ts";
import { Reply } from "./gen/hello.ts";
import { compiled, PagesClient } from "./gen/pages.ts";

// Once, for each version of the templates. `laze compile` writes the file.
const set = TemplateSet.load(readFileSync(new URL("pages.laze", import.meta.url)), compiled);
const pages = new PagesClient(instantiate(set).export("pages")!);
const call = new Call(new Arena());

export function render(greeting: string): string {
  const arena = new Arena();
  const reply = arena.new(Reply);
  reply.greeting = arena.newString(greeting);

  let page = "";
  const text = new TextDecoder();
  pages.home(
    reply,
    (bytes) => (page += text.decode(bytes, { stream: true })),
    (report) => console.warn(formatReport(report)),
    call,
  );
  return page;
}

console.log(render("Hello, <Ada>")); // <h1>Hello, &lt;Ada&gt;</h1>
