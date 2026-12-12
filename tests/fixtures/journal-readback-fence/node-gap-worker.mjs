// Worker thread: a second SQLite connection (its own store) to the journal file. It waits for the signal,
// runs the gap through its own store, then signals done. Loaded through tsx so it runs the TypeScript sources.
import { parentPort, workerData } from "node:worker_threads";

const { tsImport } = await import("tsx/esm/api");
const { serve } = await tsImport("./node-gap.ts", import.meta.url);
await serve(workerData, parentPort);
