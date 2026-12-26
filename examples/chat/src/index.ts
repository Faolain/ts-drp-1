import { status } from "./chat-page";

// The room runs in a room worker by default (chat-worker-page.ts); `?mainThread` opens it on the
// page's main thread (chat-main-thread.ts), which is also the fallback of a browser that cannot host
// it in a worker.
async function start(): Promise<void> {
	const params = new URLSearchParams(window.location.search);
	const controls = params.has("chess") ? (await import("./chess/page")).createChessPage() : undefined;
	if (params.has("mainThread")) await (await import("./chat-main-thread")).main(controls);
	else {
		const { mainWithRoomWorker } = await import("./chat-worker-page");
		await mainWithRoomWorker(async (page) => (await import("./chat-main-thread")).main(page), controls);
	}
}
void start().catch((error: unknown) => {
	status("Chat could not start. Check the configured catalog, identity and network.", "error");
	console.error("Chat startup failed", error);
});
