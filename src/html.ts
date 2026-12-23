/**
 * The trusted types of HTML, the package `laze:html`, and how to make values of them from any string.
 *
 * @module
 */
import type { Arena } from "./arena.ts";
import { append, INVALID_COMPONENT, INVALID_URL, Out, safeScheme } from "./escape.ts";
import { HtmlRef, UrlRef, type Report } from "./gen/html.ts";
import { ESCAPER_TEXT } from "./gen/program.consts.ts";

export * from "./gen/html.ts";

const encoder = new TextEncoder();

/**
 * Allocates `s` in `arena`, written as text: `&`, `<`, `>`, `"` and `'` as character references, and NUL
 * and ESC as U+FFFD. The result is safe for any string.
 */
export function escapeHtml(arena: Arena, s: string): HtmlRef {
  const text = encoder.encode(s);
  const out = new Out();
  append(out, ESCAPER_TEXT, text, 0, text.length);
  const { offset, length } = arena.newBytes(out.buf.subarray(0, out.len));
  return new HtmlRef(arena, offset, length);
}

/**
 * Allocates `s` in `arena` if it has no scheme or its scheme is http, https, mailto or tel, in any case,
 * and `about:invalid#laze` if not. The result is safe for any string. A template in HTML mode applies
 * the same check to a string at the start of a URL attribute.
 */
export function sanitizeUrl(arena: Arena, s: string): UrlRef {
  const text = encoder.encode(s);
  const { offset, length } = arena.newString(safeScheme(text, 0, text.length) ? s : INVALID_URL);
  return new UrlRef(arena, offset, length);
}

/** `report` as `label:line:col: message`, which says what the filter replaced and what it wrote in its place. */
export function formatReport({ label, line, col, filter }: Report): string {
  const message =
    filter === "url"
      ? `a URL with a scheme other than http, https, mailto or tel, written as ${INVALID_URL}`
      : `a resource URL component other than [A-Za-z0-9._~-]* without a leading dot, written as ${INVALID_COMPONENT}`;
  return `${label}:${line}:${col}: ${message}`;
}
