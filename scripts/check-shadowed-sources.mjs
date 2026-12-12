import { pathToFileURL } from "node:url";

import setup from "./shadowed-sources.ts";

export { default, findShadowedSources } from "./shadowed-sources.ts";

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	try {
		setup();
	} catch (error) {
		console.error(`[check-shadowed-sources] ${error.message}`);
		process.exit(1);
	}
}
