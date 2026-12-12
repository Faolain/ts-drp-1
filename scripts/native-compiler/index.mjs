// Keep TypeScript 7's tsc binary transitive. A direct npm alias also links
// node_modules/.bin/tsc, colliding with the pinned TypeScript 5 CLI.
import { fileURLToPath } from "node:url";

const manifest = import.meta.resolve("@typescript/native/package.json");
export const nativeCompiler = fileURLToPath(new URL("./bin/tsc", manifest));
