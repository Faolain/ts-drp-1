import { env } from "./env";
import { mainWithRoomWorker } from "./richtext-worker-page";

function wantsMainThreadFallback(): boolean {
	if (!env.roomWorker) return true;
	const params = new URLSearchParams(window.location.search);
	return params.get("worker") === "0" || params.get("worker") === "false";
}

async function boot(): Promise<void> {
	const fallback = async (): Promise<void> => {
		const { mainOnMainThread } = await import("./richtext-main-thread");
		await mainOnMainThread();
	};
	if (wantsMainThreadFallback()) {
		await fallback();
		return;
	}
	await mainWithRoomWorker(fallback);
}

void boot().catch((error: unknown) => {
	console.error("Failed to boot Live Rich-Text Editor", error);
});
