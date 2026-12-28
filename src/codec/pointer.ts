/** `s`, a key, in an RFC 6901 pointer. */
export function escapeToken(s: string): string {
  return s.replaceAll("~", "~0").replaceAll("/", "~1");
}
