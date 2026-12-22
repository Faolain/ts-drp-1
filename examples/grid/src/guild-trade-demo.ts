import { type Action } from "./guild-trade-inventory";
import { openSession, type Session } from "./guild-trade-session";
import { certify, genesis, keys, type Player } from "./guild-trade-world";

const params = new URLSearchParams(location.search);
const room = params.get("room") ?? "square";
if (!/^[a-zA-Z0-9-]{1,64}$/u.test(room)) throw new Error("Invalid room");
const me = params.get("player") === "Bob" ? "Bob" : "Alice";
const byId = (id: string): HTMLElement => {
	const el = document.getElementById(id);
	if (!el) throw new Error("Missing " + id);
	return el;
};
const button = (id: string): HTMLButtonElement => byId(id) as HTMLButtonElement;
const show = (id: string, text: string): void => {
	byId(id).textContent = text;
};
const players: Player[] = ["Alice", "Bob"];

function span(text: string, className: string): HTMLSpanElement {
	const el = document.createElement("span");
	el.textContent = text;
	el.className = className;
	return el;
}

byId("fresh").setAttribute("href", "?room=" + crypto.randomUUID());
const session = await openSession(room, me).catch((error: unknown) => {
	show("network", "Restore rejected");
	show("storage", error instanceof Error ? error.message : String(error));
	show("audit", "Local replica auditor · unverified checkpoint");
	document.querySelectorAll("button, input").forEach((element) => element.setAttribute("disabled", ""));
	byId("peer").hidden = true;
});
if (session) mount(session);

function mount(session: Session): void {
	const { world, peer } = session;
	show("identity", "Playing as " + me);
	show("peer", "Open " + peer + " ↗");
	byId("peer").setAttribute("href", "?room=" + room + "&player=" + peer);

	function audit(): void {
		const el = byId("audit");
		try {
			const zoneAssets = world.audit();
			const counts = session.bags.counts();
			const status = document.createElement("strong");
			status.textContent = "Local replica auditor · ✓ CONSERVED (OK)";
			el.replaceChildren(
				status,
				...Array.from(counts, ([asset, n]) => span(asset + ": " + n, "")),
				span("zoneAssets: " + zoneAssets, ""),
				span(session.comparison(), "")
			);
		} catch (error) {
			el.parentElement?.classList.add("bad");
			show("audit", "VIOLATION · " + String(error));
			throw error;
		}
	}

	const cells = Array.from({ length: 30 }, (_, i) => {
		const pos = { x: i % 6, y: Math.floor(i / 6) };
		const cell = document.createElement("button");
		cell.dataset.testid = `cell-${pos.x}-${pos.y}`;
		cell.ariaLabel = `Move to ${pos.x}, ${pos.y}`;
		cell.onclick = (): void => session.run(() => session.act({ kind: "move", pos }));
		byId("map").append(cell);
		return cell;
	});

	function renderMap(): void {
		const zone = world.zone(me);
		const dungeon = zone.zoneObjectId === "dungeon";
		const positions = zone.playerPositions;
		const pos = positions.get(me);
		if (!pos) throw new Error("Missing position");
		show("zone", dungeon ? "Dungeon" : "Town Square");
		show("coords", `${zone.zoneObjectId} · (${pos.x}, ${pos.y})`);
		show("pointer", pos.inventoryObjectId);
		show("portal", dungeon ? "Portal → Town" : "Portal → Dungeon");
		byId("map").classList.toggle("dungeon", dungeon);
		cells.forEach((cell, i) => {
			cell.replaceChildren();
			cell.dataset.art = [0, 5, 7, 18, 23, 28].includes(i)
				? dungeon
					? "🪨"
					: "🌲"
				: [3, 26].includes(i)
					? dungeon
						? "🔥"
						: "⛲"
					: "";
		});
		for (const player of players) {
			const here = positions.get(player);
			if (here) cells[here.y * 6 + here.x].append(span(player[0], "token " + player.toLowerCase()));
			const inv = session.bags[player];
			const label = document.createElement("b");
			label.textContent = player;
			byId(player).replaceChildren(
				span(player[0], "token " + player.toLowerCase()),
				label,
				...inv.activeAssets.map((a) => span(a.assetId, "item active")),
				...inv.reservations
					.filter((r) => r.phase === "reserved")
					.map((r) => span(r.reservation.assetId + " · locked", "item lock"))
			);
		}
	}

	const trades: Action[] = [
		"offer",
		"accept",
		"sword",
		"reserve",
		"attest",
		"abort",
		"late",
		"archive",
		"redeem",
		"prune",
	];
	function tradeButton(action: Action): HTMLButtonElement {
		const el = document.querySelector<HTMLButtonElement>(`[data-testid="${action}"]`);
		if (!el) throw new Error("Missing button " + action);
		return el;
	}
	for (const action of trades)
		tradeButton(action).onclick = (): void =>
			session.run(async () => {
				if (session.bags.can(action)) await session.act(action);
			});

	session.render = (): void => {
		if (session.halt) {
			show("network", session.halt);
			show("storage", session.halt);
			if (session.halt.startsWith("peer reset")) audit();
			else show("audit", "Local replica auditor · " + session.halt);
			document.querySelectorAll("button, input").forEach((element) => element.setAttribute("disabled", ""));
			return;
		}
		audit();
		renderMap();
		show(
			"storage",
			session.restored ? "IndexedDB restored · pair & guild certificate verified" : "IndexedDB · checkpoint saved"
		);
		show(
			"network",
			session.partition
				? "Partitioned"
				: session.online
					? "● Connected"
					: session.unavailable
						? "Relay unavailable (offline preview)"
						: "Connecting"
		);
		show("partition", session.partition ? "Heal Network" : "Partition Network");
		const { latestGuildEpoch, guildHandoffs, messages } = world.channel;
		const rotated = guildHandoffs.length > 0;
		const revoked = !world.canEnter("Bob");
		show(
			"guild",
			`Epoch ${latestGuildEpoch} · ${rotated ? "2-of-3 BFT" : "Creator"} · Bob ${revoked ? "revoked" : "active"}`
		);
		button("revoke").disabled = me !== "Alice" || revoked;
		button("rotate").disabled = me !== "Alice" || rotated;
		button("retired").disabled = !rotated;
		button("stale").disabled = !latestGuildEpoch;
		show("result", world.status);
		const feed = byId("feed");
		feed.replaceChildren(
			...messages.map((m) => {
				const line = document.createElement("p");
				const author = document.createElement("b");
				author.textContent = m.author === keys.Alice.author ? "Alice " : "Bob ";
				line.append(author, m.body);
				return line;
			})
		);
		feed.scrollTop = feed.scrollHeight;
		for (const action of trades) tradeButton(action).disabled = !session.bags.can(action);
		show("trade-status", session.rejection || session.bags.progress.status);
		const proof = session.bags.progress.archive?.cutProof;
		if (proof?.mode === "archived") show("proof", "archiveIndexRoot · " + proof.archiveRootSealCert.archiveIndexRoot);
	};

	byId("partition").onclick = (): void => session.run(() => session.toggle());
	byId("portal").onclick = (): void => session.run(() => session.act({ kind: "portal" }));
	byId("chat").onsubmit = (event): void => {
		event.preventDefault();
		const field = byId("message") as HTMLInputElement;
		const body = field.value.trim();
		if (body) session.run(() => session.act({ kind: "post", messageId: crypto.randomUUID(), body }));
		field.value = "";
	};

	for (const id of ["revoke", "rotate", "stale", "retired"]) {
		button(id).onclick = (): void =>
			session.run(async () => {
				if (button(id).disabled) return;
				const epoch = world.channel.latestGuildEpoch + 1;
				const rotation = world.channel.guildHandoffs[0]?.effectiveEpoch;
				const cert =
					id === "stale"
						? genesis
						: id === "retired"
							? certify(epoch, false)
							: certify(epoch, id === "revoke" || !world.canEnter("Bob"), id === "rotate" ? epoch : rotation);
				await session.act({ kind: "guild", cert });
			});
	}
	session.run(() => session.start());
	window.setInterval(() => {
		if (!session.halt) audit();
	}, 1000);
}
