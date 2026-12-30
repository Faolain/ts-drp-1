import type { Page } from "@playwright/test";

declare global {
	interface Window {
		crimsonClockPeer?: typeof RTCPeerConnection;
		crimsonClock?: { peer: RTCPeerConnection; channel: RTCDataChannel };
	}
}

export interface Exchange {
	sent: number;
	received: number;
	replied: number;
	returned: number;
}

async function describe(page: Page, offer?: RTCSessionDescriptionInit): Promise<RTCSessionDescriptionInit> {
	return page.evaluate(async (offer) => {
		const ClockPeer = window.crimsonClockPeer ?? RTCPeerConnection;
		const peer = new ClockPeer();
		const channel = peer.createDataChannel("clock", { negotiated: true, id: 0 });
		window.crimsonClock = { peer, channel };
		if (offer) {
			channel.onmessage = (event: MessageEvent<string>): void => {
				const received = performance.timeOrigin + performance.now();
				const replied = performance.timeOrigin + performance.now();
				channel.send(JSON.stringify({ sent: Number(event.data), received, replied }));
			};
			await peer.setRemoteDescription(offer);
		}
		await peer.setLocalDescription(offer ? await peer.createAnswer() : await peer.createOffer());
		if (peer.iceGatheringState !== "complete") {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("Clock ICE gathering timed out")), 5000);
				peer.onicegatheringstatechange = (): void => {
					if (peer.iceGatheringState !== "complete") return;
					clearTimeout(timer);
					resolve();
				};
			});
		}
		if (!peer.localDescription) throw new Error("Missing clock session description");
		return peer.localDescription.toJSON();
	}, offer);
}

/**
 * Exchange timestamps over a dedicated connection, outside play. No messages
 * or counters on the game channels participate in this measurement.
 * @param pages - Host and member in seat order.
 * @returns Raw browser timestamps for the independent audit.
 */
export async function exchange(pages: Page[]): Promise<Exchange[]> {
	const [host, member] = pages;
	try {
		const answer = await describe(member, await describe(host));
		return await host.evaluate(async (answer) => {
			if (!window.crimsonClock) throw new Error("Missing clock channel");
			const { peer, channel } = window.crimsonClock;
			await peer.setRemoteDescription(answer);
			return new Promise<Exchange[]>((resolve, reject) => {
				const result: Exchange[] = [];
				const timer = setTimeout(() => reject(new Error("Incomplete browser clock exchange")), 10000);
				const send = (): void => channel.send(String(performance.timeOrigin + performance.now()));
				channel.onmessage = (event: MessageEvent<string>): void => {
					const returned = performance.timeOrigin + performance.now();
					result.push({ ...JSON.parse(event.data), returned });
					if (result.length < 20) return send();
					clearTimeout(timer);
					resolve(result);
				};
				if (channel.readyState === "open") send();
				else channel.onopen = send;
			});
		}, answer);
	} finally {
		await Promise.all(
			pages.map((page) =>
				page.evaluate(() => {
					const clock = window.crimsonClock;
					if (!clock) return;
					clock.channel.onmessage = null;
					clock.channel.onopen = null;
					clock.peer.onicegatheringstatechange = null;
					clock.peer.close();
					delete window.crimsonClock;
				})
			)
		);
	}
}
