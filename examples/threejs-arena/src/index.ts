import "./styles.css";

/**
 * Three.js 3D Multiplayer P2P Arena entrypoint.
 * Runs the real ts-drp v3 room inside a dedicated room worker by default; `?mainThread` opts out.
 */
const start = async (): Promise<void> => {
	if (new URLSearchParams(window.location.search).has("mainThread")) {
		const { mainOnMainThread } = await import("./arena-main-thread");
		await mainOnMainThread();
	} else {
		const { mainWithRoomWorker } = await import("./arena-worker-page");
		await mainWithRoomWorker(async () => {
			const { mainOnMainThread } = await import("./arena-main-thread");
			await mainOnMainThread();
		});
	}
};

void start().catch((error: unknown) => console.error("Three.js Arena startup failed", error));

export {};
