import {
	mountV3RoomMoveNotice,
	showV3RoomNoDirectConnectionNotice,
	type V3RoomMoveProblem,
	v3RoomNoDirectConnectionNotice,
} from "@ts-drp/example-v3-room";
import type { DRPNode } from "@ts-drp/node";

import type { ZoneSnapshot, ZoneTransientSnapshot } from "./v3-zone";

type GridElements = {
	readonly blocks: Map<string, { element: HTMLDivElement; kind: string; x: number; y: number }>;
	readonly positions: Map<string, HTMLDivElement>;
};
// DOM identity belongs to the actual grid element. Replacing a document/grid
// cannot retain another room's nodes, and no protocol data or authority lives here.
const grids = new WeakMap<HTMLDivElement, GridElements>();
function gridElements(grid: HTMLDivElement): GridElements {
	let state = grids.get(grid);
	if (state === undefined) {
		grid.replaceChildren();
		state = { blocks: new Map(), positions: new Map() };
		grids.set(grid, state);
	}
	return state;
}

const moveNotices = new WeakMap<HTMLElement, (moves: readonly V3RoomMoveProblem[]) => void>();
function renderMoveProblems(moves: readonly V3RoomMoveProblem[]): void {
	const host = document.getElementById("moveNotice");
	if (host === null) return;
	let show = moveNotices.get(host);
	if (show === undefined) {
		show = mountV3RoomMoveNotice(host, {
			describe: ({ action, x, y }) =>
				action === "placeBlock" ? `block at (${String(x)}, ${String(y)})` : `change "${String(action)}"`,
			whenUnsaved: "Reload the page and join again to continue.",
		});
		moveNotices.set(host, show);
	}
	show(moves);
}

/**
 * One UI owner: full projections render in order; only transient visual frames
 * may collapse to their latest positions. A full projection/reset cancels the
 * old pending frame, including close/reopen of the same room identifier.
 * @param requestFrame - Schedules a visual update.
 * @param cancelFrame - Cancels a pending frame by handle.
 * @returns Projection and transient rendering controls.
 */
export function createZonePresentation(
	requestFrame: (callback: FrameRequestCallback) => number = (callback) => requestAnimationFrame(callback),
	cancelFrame: (handle: number) => void = (handle) => cancelAnimationFrame(handle)
): Readonly<{
	projection(snapshot: ZoneSnapshot): void;
	transient(snapshot: ZoneTransientSnapshot): void;
	close(): void;
}> {
	let pending: ZoneTransientSnapshot | undefined;
	let frame: number | undefined;
	let revision = 0;
	let current: Readonly<{ ready: boolean; zoneId: string }> | undefined;
	let closed = false;
	const cancel = (): void => {
		revision++;
		if (frame !== undefined) cancelFrame(frame);
		frame = undefined;
		pending = undefined;
	};
	return Object.freeze({
		projection(snapshot: ZoneSnapshot): void {
			if (closed) return;
			cancel();
			current = { ready: snapshot.ready, zoneId: snapshot.zoneId };
			renderZone(snapshot);
		},
		transient(snapshot: ZoneTransientSnapshot): void {
			if (closed || !current?.ready || !snapshot.ready || current.zoneId !== snapshot.zoneId) return;
			pending = snapshot;
			if (frame !== undefined) return;
			const selected = revision;
			frame = requestFrame((): void => {
				// Cancellation need not suppress an already dispatched callback.
				if (closed || revision !== selected) return;
				frame = undefined;
				const latest = pending;
				pending = undefined;
				if (latest !== undefined) renderTransientZone(latest);
			});
		},
		close(): void {
			closed = true;
			current = undefined;
			cancel();
		},
	});
}

/** Enable the durable-zone controls once the real network node is dialable. */
export function enableUIControls(): void {
	const loadingMessage = document.getElementById("loadingMessage");
	if (loadingMessage !== null) loadingMessage.style.display = "none";
	for (const id of ["joinGrid", "createGrid", "gridInput", "zoneMemberEnrollment", "copyGridId"]) {
		const control = document.getElementById(id);
		if (control instanceof HTMLButtonElement || control instanceof HTMLInputElement) control.disabled = false;
	}
}

/**
 * Render current network diagnostics without owning application state.
 * @param node Active network node.
 */
export function renderNetwork(node: DRPNode): void {
	renderNetworkInfo(networkInfo(node));
}

/** The page's network panel: this node's peer id, its peers and its subscribed topics. */
export interface NetworkInfo {
	readonly peerId: string;
	readonly peers: readonly string[];
	readonly topics: readonly string[];
	/** What to say while no direct connection to the other players can be made. */
	readonly directNotice: string | null;
}

/**
 * Read the network panel's data from a node.
 * @param node Started node.
 * @returns Its peer id, sorted peers and sorted topics.
 */
export function networkInfo(node: DRPNode): NetworkInfo {
	return {
		peerId: node.networkNode.peerId,
		peers: node.networkNode.getAllPeers().sort(),
		topics: node.networkNode.getSubscribedTopics().sort(),
		directNotice: v3RoomNoDirectConnectionNotice(node.networkNode),
	};
}

/**
 * Render the network panel (the room worker page receives its data as a stream).
 * @param info Network panel data.
 */
export function renderNetworkInfo(info: NetworkInfo): void {
	setText("peerId", info.peerId);
	setText("peers", JSON.stringify(info.peers));
	setText("discoveryPeers", JSON.stringify(info.topics));
	showV3RoomNoDirectConnectionNotice(info.directNotice);
}

/**
 * Render the deterministic durable projection and transient overlay.
 * @param snapshot Current zone projection.
 */
export function renderZone(snapshot: ZoneSnapshot): void {
	setText("gridIdText", snapshot.ready ? "You're in ZONE ID:" : "");
	setText("gridId", snapshot.zoneId);
	setText(
		"objectPeers",
		snapshot.ready ? `Members: ${JSON.stringify(snapshot.transportPeerAuthors.map(({ peerId }) => peerId))}` : ""
	);
	const copy = document.getElementById("copyGridId");
	if (copy instanceof HTMLButtonElement) copy.style.display = snapshot.ready ? "inline" : "none";
	renderFabric(snapshot);
	renderAoiBandwidth(snapshot);
	renderAoiProjection(snapshot);
	renderTradeIntent(snapshot);
	renderHostMigration(snapshot);
	renderMoveProblems(snapshot.moveProblems);
	const grid = document.getElementById("grid");
	if (!(grid instanceof HTMLDivElement)) return;
	const state = gridElements(grid);
	const present = new Set<string>();
	for (const block of snapshot.blocks) {
		present.add(block.id);
		let retained = state.blocks.get(block.id);
		if (retained === undefined) {
			const element = document.createElement("div");
			element.dataset.blockId = block.id;
			element.style.position = "absolute";
			element.style.padding = "4px 6px";
			element.style.background = "#444";
			element.style.color = "white";
			retained = { element, kind: block.kind, x: block.x, y: block.y };
			state.blocks.set(block.id, retained);
		}
		if (
			retained.element.textContent === "" ||
			retained.kind !== block.kind ||
			retained.x !== block.x ||
			retained.y !== block.y
		) {
			retained.element.textContent = `${block.kind} (${block.x}, ${block.y})`;
			retained.element.style.left = `calc(50% + ${block.x * 24}px)`;
			retained.element.style.top = `calc(50% - ${block.y * 24}px)`;
			retained.kind = block.kind;
			retained.x = block.x;
			retained.y = block.y;
		}
		grid.appendChild(retained.element);
	}
	for (const [id, retained] of state.blocks)
		if (!present.has(id)) {
			retained.element.remove();
			state.blocks.delete(id);
		}
	renderTransientZone(snapshot);
	// Full projections preserve the original block-before-overlay draw order.
	for (const element of state.positions.values()) grid.appendChild(element);
}

/**
 * Update only the already-authorized visual overlay; no durable diagnostics,
 * block reconstruction, trade verification or protocol operation occurs here.
 * @param snapshot - Latest transient positions.
 */
export function renderTransientZone(snapshot: ZoneTransientSnapshot): void {
	const grid = document.getElementById("grid");
	if (!(grid instanceof HTMLDivElement)) return;
	const state = gridElements(grid),
		present = new Set<string>();
	for (const [peerId, position] of Object.entries(snapshot.transientPositions)) {
		present.add(peerId);
		let element = state.positions.get(peerId);
		if (element === undefined) {
			element = document.createElement("div");
			element.dataset.glowingPeerId = peerId;
			element.title = peerId;
			element.style.position = "absolute";
			element.style.width = "18px";
			element.style.height = "18px";
			element.style.borderRadius = "50%";
			element.style.background = "#2d8cff";
			state.positions.set(peerId, element);
			grid.appendChild(element);
		}
		element.style.left = `calc(50% + ${position.x * 24}px)`;
		element.style.top = `calc(50% - ${position.y * 24}px)`;
	}
	for (const [peerId, element] of state.positions)
		if (!present.has(peerId)) {
			element.remove();
			state.positions.delete(peerId);
		}
}

function renderTradeIntent(snapshot: ZoneSnapshot): void {
	const container = document.getElementById("tradeIntentWorkbench");
	if (!(container instanceof HTMLElement)) return;
	const heading = document.createElement("h2");
	heading.textContent = "Co-signed trade intent";
	const localRoles = snapshot.localRoles ?? [];
	const role = document.createElement("p");
	role.dataset.localRoles = localRoles.join(",");
	role.textContent = localRoles.length === 0 ? "Role: none" : `Role: ${localRoles.join(", ")}`;
	const intent = snapshot.tradeIntent;
	const isRefereeDecision =
		intent.approvalCount === 1 &&
		(intent.status === "accepted" ||
			intent.status === "recovered" ||
			intent.status === "ready" ||
			localRoles.includes("referee"));
	const status = document.createElement("p");
	status.dataset.tradeIntentStatus = intent.status;
	status.textContent =
		intent.status === "absent"
			? "No trade intent prepared."
			: intent.status === "expired"
				? `expired: ${intent.clientOperationId} did not reach the host before the zone moved on, so it was not made. Prepare it again.`
				: intent.status === "unlisted"
					? `unlisted: the zone keeps only its latest trades, and newer ones have replaced ${intent.clientOperationId}, if it was made. This page cannot tell whether it was.`
					: isRefereeDecision
						? `${intent.status}: referee signed decision (${String(intent.approvalCount)} / 1) for ${intent.clientOperationId}`
						: `${intent.status}: ${String(intent.approvalCount)} / 2 approvals for ${intent.clientOperationId}`;
	const context = document.createElement("p");
	context.textContent =
		intent.status === "absent"
			? "Trade intent context is unavailable."
			: `Intent ${intent.intentDigest}; object ${intent.objectId}; epoch ${String(intent.epoch)}; counterparties ${intent.counterparties.join(
					", "
				)}`;
	container.replaceChildren(heading, role, status, context);
}

function renderAoiBandwidth(snapshot: ZoneSnapshot): void {
	const container = document.getElementById("aoiBandwidthWorkbench");
	if (!(container instanceof HTMLElement)) return;
	const heading = document.createElement("h2");
	heading.textContent = "AOI bandwidth workbench";
	const description = document.createElement("p");
	description.textContent =
		"AOI projection payload throughput is a product diagnostic; browser candidate-pair bytes remain the acceptance authority.";
	const rows = Object.entries(snapshot.aoiBandwidth).map(([peerId, diagnostic]) => {
		const row = document.createElement("p");
		row.dataset.aoiBandwidthPeer = peerId;
		row.textContent = `${peerId}: ${String(diagnostic.selectedEntityCount)} / ${String(
			diagnostic.inputEntityCount
		)} visible, ${(diagnostic.projectionBitsPerSecond / 1_000).toFixed(2)} kbps projection payload, ${String(
			diagnostic.publicationCount
		)} publications, ${String(diagnostic.projectionPayloadBytesSent)} bytes, durable delta ${String(
			diagnostic.durableDelta
		)}, over-limit ${String(snapshot.rawTransport.overLimit)}`;
		return row;
	});
	const empty = document.createElement("p");
	empty.textContent = "Waiting for outbound AOI projection data.";
	container.replaceChildren(heading, description, ...(rows.length === 0 ? [empty] : rows));
}

function renderAoiProjection(snapshot: ZoneSnapshot): void {
	const container = document.getElementById("aoiProjectionWorkbench");
	if (!(container instanceof HTMLElement)) return;
	const heading = document.createElement("h2");
	heading.textContent = "Loss-tolerant AOI projection";
	const rows = Object.entries(snapshot.aoiProjection).map(([peerId, projection]) => {
		const row = document.createElement("p");
		row.dataset.aoiProjectionPeer = peerId;
		row.textContent = `${peerId}: generation ${String(projection.generation ?? "none")}, base ${String(
			projection.baseKeyframeId ?? "none"
		)} @ ${String(projection.baseKeyframeSequence ?? "none")}, sequence ${String(
			projection.lastSequence ?? "none"
		)}, ${projection.waitingForKeyframe ? "waiting for keyframe" : "current"}`;
		return row;
	});
	const empty = document.createElement("p");
	empty.textContent = "Waiting for AOI projection data.";
	container.replaceChildren(heading, ...(rows.length === 0 ? [empty] : rows));
}

function renderFabric(snapshot: ZoneSnapshot): void {
	const container = document.getElementById("fabricWorkbench");
	if (!(container instanceof HTMLElement)) return;
	const heading = document.createElement("h2");
	heading.textContent = "Fabric loss and head-of-line evidence";
	const description = document.createElement("p");
	description.textContent = "Age of information from receiver-observed raw and reliable WebRTC samples.";
	const rows = snapshot.fabricTrials.map((trial) => {
		const row = document.createElement("section");
		row.setAttribute("data-e3-03-trial", trial.trialId);
		const title = document.createElement("h3");
		title.textContent = trial.trialId;
		row.append(
			title,
			fabricMetric("raw-aoi-p50", `Raw p50: ${String(trial.rawAoIP50Ms)} ms`),
			fabricMetric("raw-aoi-p95", `Raw p95: ${String(trial.rawAoIP95Ms)} ms`),
			fabricMetric("reliable-aoi-p50", `Reliable p50: ${String(trial.reliableAoIP50Ms)} ms`),
			fabricMetric("reliable-aoi-p95", `Reliable p95: ${String(trial.reliableAoIP95Ms)} ms`),
			fabricMetric("max-gap", `Max gap: ${String(trial.maxGap)}`),
			fabricMetric("raw-delivered", `Raw delivered: ${String(trial.rawDelivered)}`),
			fabricMetric("raw-dropped", `Raw dropped: ${String(trial.sampleCount - trial.rawDelivered)}`),
			fabricMetric("reliable-delivered", `Reliable delivered: ${String(trial.reliableDelivered)}`),
			fabricMetric("reliable-dropped", `Reliable dropped: ${String(trial.sampleCount - trial.reliableDelivered)}`),
			fabricMetric("fallback-count", `Fallback: ${String(trial.fallbackCount)}`),
			fabricMetric("durable-delta", `Durable delta: ${String(trial.durableDelta)}`)
		);
		return row;
	});
	container.replaceChildren(heading, description, ...rows);
}

function fabricMetric(name: string, text: string): HTMLElement {
	const separator = text.indexOf(":");
	const row = document.createElement("p");
	const label = document.createElement("span");
	label.textContent = text.slice(0, separator + 1) + " ";
	const value = document.createElement("span");
	value.dataset.metric = name;
	value.textContent = text.slice(separator + 2);
	row.append(label, value);
	return row;
}

function setText(id: string, value: string): void {
	const element = document.getElementById(id);
	if (element !== null) element.textContent = value;
}

const lastRenderedHostMigration = new WeakMap<HTMLElement, string>();

function renderHostMigration(snapshot: ZoneSnapshot): void {
	const hm = snapshot.hostMigration;
	if (hm === undefined) return;
	const panel = document.getElementById("hostMigrationWorkbench");
	if (!(panel instanceof HTMLElement)) return;
	const signature = JSON.stringify({
		ready: snapshot.ready && hm.ready,
		topologyLabel: hm.topologyLabel,
		epoch: hm.epoch,
		quorum: hm.quorum,
		signers: hm.signerIds.length,
		localRole: hm.localRole,
		failoverActive: hm.failoverActive,
		failoverCount: hm.failoverCount,
		pendingAction: hm.pendingAction,
		readOnlyNotice: hm.readOnlyNotice,
		quorumPeerIds: hm.quorumPeerIds,
		peers: hm.availablePeers.filter((peer) => peer.connected).map((peer) => peer.peerId),
	});
	if (lastRenderedHostMigration.get(panel) === signature) return;
	lastRenderedHostMigration.set(panel, signature);

	// With nobody present who can close the room's epochs there is no host, whatever the local role.
	const viewOnly = hm.readOnlyNotice !== null;
	const notice = document.getElementById("readOnlyNotice");
	if (notice instanceof HTMLElement) {
		notice.hidden = !viewOnly;
		notice.textContent = hm.readOnlyNotice ?? "";
	}
	setText("gridHmTopology", hm.topologyLabel);
	setText(
		"gridHmEpoch",
		`Ep ${hm.epoch} · ${hm.signerIds.length} signer${hm.signerIds.length === 1 ? "" : "s"} · q=${hm.quorum}`
	);
	const roleLabels = { leader: "Leader", backup: "Backup", signer: "Signer", member: "Member" } as const;
	setText("gridHmRole", roleLabels[hm.localRole]);

	const failoverBadge = document.getElementById("gridHmFailoverBadge");
	if (failoverBadge instanceof HTMLElement) {
		failoverBadge.hidden = !hm.failoverActive || viewOnly;
		if (hm.failoverActive) {
			failoverBadge.textContent = hm.failoverCount > 1 ? `FAILOVER ACTIVE (×${hm.failoverCount})` : "FAILOVER ACTIVE";
		}
	}

	const connectedPeers = hm.availablePeers.filter((peer) => peer.connected);
	const peerSelect = document.getElementById("gridHmPeerSelect");
	if (typeof HTMLSelectElement !== "undefined" && peerSelect instanceof HTMLSelectElement) {
		const prev = peerSelect.value;
		const peerSig = connectedPeers.map((peer) => peer.peerId).join(",");
		if (peerSelect.dataset.peerSig !== peerSig) {
			peerSelect.dataset.peerSig = peerSig;
			peerSelect.replaceChildren();
			if (connectedPeers.length === 0) {
				const opt = document.createElement("option");
				opt.value = "";
				opt.textContent = "Waiting for peers…";
				peerSelect.appendChild(opt);
			} else {
				for (const peer of connectedPeers) {
					const opt = document.createElement("option");
					opt.value = peer.peerId;
					opt.textContent =
						peer.peerId.length <= 14 ? peer.peerId : `${peer.peerId.slice(0, 6)}…${peer.peerId.slice(-4)}`;
					peerSelect.appendChild(opt);
				}
				peerSelect.value = connectedPeers.some((peer) => peer.peerId === prev)
					? prev
					: (connectedPeers[0]?.peerId ?? "");
			}
		}
		peerSelect.disabled = connectedPeers.length === 0;
	}

	const canManage = snapshot.ready && hm.ready && hm.localRole === "leader" && hm.pendingAction === null && !viewOnly;
	const setBtn = (id: string, enabled: boolean, tip: string): void => {
		const btn = document.getElementById(id);
		if (btn instanceof HTMLButtonElement) {
			btn.disabled = !enabled;
			btn.title = tip;
		}
	};
	setBtn(
		"gridHmBackupBtn",
		canManage && connectedPeers.length >= 1,
		canManage && connectedPeers.length >= 1
			? "Promote target peer to 1-of-2 Backup Co-Host"
			: "Leader + 1 connected peer required"
	);
	setBtn(
		"gridHmQuorum23Btn",
		canManage && hm.quorumPeerIds.length >= 2,
		canManage && hm.quorumPeerIds.length >= 2
			? "Upgrade room to 2-of-3 Lobby Quorum"
			: `Leader + 2 custody-ready peers required (have ${hm.quorumPeerIds.length})`
	);
	setBtn(
		"gridHmBft34Btn",
		canManage && hm.quorumPeerIds.length >= 3,
		canManage && hm.quorumPeerIds.length >= 3
			? "Upgrade room to 3-of-4 BFT Quorum"
			: `Leader + 3 custody-ready peers required (have ${hm.quorumPeerIds.length})`
	);
	setBtn(
		"gridHmHandoffBtn",
		canManage && connectedPeers.length >= 1,
		canManage && connectedPeers.length >= 1
			? "Transfer sole 1-of-1 host authority to target peer"
			: "Leader + 1 connected peer required"
	);
}
