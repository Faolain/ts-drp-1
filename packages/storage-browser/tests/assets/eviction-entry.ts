import { evictionScenario } from "../fixtures/quorum.js";
declare global {
	interface Window {
		evictionScenario: typeof evictionScenario;
	}
}
window.evictionScenario = evictionScenario;
