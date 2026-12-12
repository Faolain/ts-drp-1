import { setImmediate } from "node:timers/promises";
import { afterEach } from "vitest";

// These suites execute many CPU-bound cases back-to-back. Let the worker receive
// Vitest's progress acknowledgments between cases without changing the work under test.
afterEach(() => setImmediate());
