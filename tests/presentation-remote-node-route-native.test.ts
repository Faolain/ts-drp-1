// A received move is shown on arrival (Track G, row 9) whichever route delivers it.
//
// The room's presentation overlay shows a peer's signed move while durable admission waits
// (`presentRemoteIngress` -> `speculateV3IngressVertex` -> `addRemoteVertex`). A DRPNode routes a
// gossiped v3 envelope with `routeV3Ingress` on its network node (packages/node/src/index.ts) straight
// into the plane's queue; the room network adapter (packages/node/src/room-network.ts) keeps only the
// room's retained handler. So the only production route for a peer's live move never reached the
// room's live handler, where the presentation call sat: a remote-signed entry never appeared outside
// test transports. Here both rooms run with presentation on; the writer's move reaches the creator
// once through the room transport's live handler (the fixture default) and once the way a DRPNode
// delivers it. Either way the creator must show it as a remote-signed entry.
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, openLongRoom } from "./fixtures/track-m-apps/app-long-room.js";

interface Shown {
	kind: string;
	source: string;
	vertexDigest?: string;
	at: number;
}

afterEach(async () => {
	await closeLongRooms();
});

for (const route of ["room-transport", "node"] as const) {
	it(
		`a writer's move delivered via the ${route} route is shown on the creator as remote-signed`,
		{ timeout: 120_000 },
		async () => {
			const shown: Shown[] = [];
			const roles = await openLongRoom(
				{ app: "grid", host: "node", recipient: "writer", creatorLull: false, epochs: 1, moves: 1 },
				{
					presentation: (index, event) => {
						const value = event as { kind: string; entry: { source: string; vertexDigest?: string } };
						if (index === 0)
							shown.push({
								kind: value.kind,
								source: value.entry.source,
								vertexDigest: value.entry.vertexDigest,
								at: performance.now(),
							});
					},
					...(route === "node" ? { ingressRoute: "node" as const } : {}),
				}
			);
			try {
				const { creator, recipient } = roles;
				const until = async (check: () => Promise<boolean>): Promise<void> => {
					const deadline = performance.now() + 30_000;
					while (performance.now() < deadline && !(await check()))
						await new Promise((resolve) => setTimeout(resolve, 20));
				};
				// As in play: the creator moves first and the writer has its row before it moves.
				await creator.issue(0, 0);
				const opening = await creator.published(null);
				await recipient.inject(opening);
				const last = opening.at(-1);
				if (last === undefined) throw new TypeError("the creator published no row");
				await until(async () => (await recipient.acceptance([last.digest]))[0] === true);
				await recipient.issue(0, 0);
				const rows = await recipient.published(null);
				const row = rows.at(-1);
				if (row === undefined) throw new TypeError("the writer published no row");
				// Every published row, as the transport would deliver them (the move's row depends on the earlier ones).
				await creator.inject(rows);
				await until(
					async () =>
						(await creator.acceptance([row.digest]))[0] === true &&
						shown.some((event) => event.vertexDigest === row.digest)
				);
				expect((await creator.acceptance([row.digest]))[0]).toBe(true);
				expect(
					shown
						.filter((event) => event.vertexDigest === row.digest && event.source === "remote-signed")
						.map((event) => event.kind)
				).toContain("visible");
			} finally {
				roles.restore();
			}
		}
	);
}
