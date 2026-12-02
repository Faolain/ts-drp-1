/** Exact-byte decode scope over the SAME internal codec: while one is open, a default-limits decode of
 * bytes the open scopes already parsed returns a private copy of that parse. Parsing only, never
 * authority or currency; the entries are dropped when the last scope closes. */
export { openCanonicalDecodeScope } from "./internal/codec.js";
