import { pathToFileURL } from "node:url";

import { plan } from "./validation-plan.ts";

export { plan };

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.stdout.write(JSON.stringify(plan, null, 2) + "\n");
}
