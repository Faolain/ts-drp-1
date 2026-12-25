/**
 * Shared Three.js Arena page controller: drives the 60 Hz Three.js render + physics loop,
 * keyboard/mouse controls, translucent HUD telemetry, and live `@ts-drp/ephemeral` pose/pulse
 * streaming over either the dedicated room worker (default) or main-thread fallback.
 */
import type { HostMigrationState } from "@ts-drp/example-v3-room";
import type { RoomWorkerEphemeralFrame, RoomWorkerEphemeralPublishInput } from "@ts-drp/room-worker";
import * as THREE from "three";

import { ArenaAoi, type ArenaAoiTelemetry } from "./arena-aoi-3d";
import {
	ARENA_BLOCK_STYLES,
	ARENA_HALF_EXTENT,
	type ArenaBlockStyle,
	type ArenaCellInput,
	worldToGridCell,
} from "./arena-blocks";
import {
	ARENA_COLOR_COUNT,
	decodeArenaEphemeralFrame,
	encodeArenaAoiSub,
	encodeArenaPose,
	encodeArenaPulse,
} from "./arena-codec";
import {
	applyRemoteAvatarPose,
	createRemoteAvatarTrack,
	type InterpolatedAvatarState,
	stepRemoteAvatarInterpolation,
} from "./arena-interpolation";
import type { ArenaSnapshot } from "./arena-room";
import { type AvatarRenderPose, type CameraMode, createArenaScene } from "./arena-scene";
import type { ArenaWorkerNetwork, ArenaWorkerSessionSnapshot } from "./arena-worker-contract";

export interface ArenaTransportBridge {
	readonly mode: "worker" | "main-thread";
	create(memberEnrollments: string | readonly string[]): Promise<ArenaSnapshot>;
	join(invite: string): Promise<ArenaSnapshot>;
	placeCell(input: ArenaCellInput): Promise<Readonly<{ readonly issueMs: number }>>;
	triggerRollover(): Promise<Readonly<{ readonly epoch: number; readonly rolloverMs: number }>>;
	hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationSeal(): Promise<HostMigrationState>;
	snapshot(): ArenaSnapshot;
	refresh(): Promise<ArenaSnapshot>;
	session(): Promise<ArenaWorkerSessionSnapshot>;
	close(): Promise<void>;
	sendEphemeral(input: RoomWorkerEphemeralPublishInput): void;
	subscribeEphemeral(listener: (frame: RoomWorkerEphemeralFrame) => void): () => void;
	onProjection(listener: (snapshot: ArenaSnapshot) => void): () => void;
	onNetwork(listener: (network: ArenaWorkerNetwork) => void): () => void;
}

export interface ArenaPageTelemetry {
	readonly mode: "worker" | "main-thread";
	readonly aoi: ArenaAoiTelemetry;
	readonly webglReady: boolean;
	readonly renderFrames: number;
	readonly dialable: boolean;
	readonly networkPeers: readonly string[];
	readonly sendHz: number;
	readonly recvHz: number;
	readonly ephemeralSent: number;
	readonly ephemeralReceived: number;
	readonly pulsesSent: number;
	readonly pulsesReceived: number;
	readonly lastRemoteAgeMs: number | null;
	readonly localPose: Readonly<{
		readonly x: number;
		readonly y: number;
		readonly z: number;
		readonly yaw: number;
		readonly pitch: number;
		readonly grounded: boolean;
	}>;
	readonly remoteAvatars: Readonly<
		Record<
			string,
			Readonly<{
				readonly x: number;
				readonly y: number;
				readonly z: number;
				readonly yaw: number;
				readonly framesReceived: number;
				readonly lastSeq: number;
				readonly lastAgeMs: number;
			}>
		>
	>;
}

export interface ArenaDebugApi {
	snapshot(): ArenaSnapshot;
	refresh(): Promise<ArenaSnapshot>;
	create(memberEnrollments?: string | readonly string[]): Promise<ArenaSnapshot>;
	join(invite: string): Promise<ArenaSnapshot>;
	placeCell(input: ArenaCellInput): Promise<Readonly<{ readonly issueMs: number }>>;
	triggerRollover(): Promise<Readonly<{ readonly epoch: number; readonly rolloverMs: number }>>;
	hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationSeal(): Promise<HostMigrationState>;
	setAoiRadius(radius: number): void;
	setAoiEnabled(enabled: boolean): void;
	isRemoteVisible(id: string): boolean;
	firePulse(): void;
	setCameraMode(mode: CameraMode): void;
	telemetry(): ArenaPageTelemetry;
	session(): Promise<ArenaWorkerSessionSnapshot>;
	close(): Promise<void>;
}

declare global {
	interface Window {
		__TS_DRP_ARENA__?: ArenaDebugApi;
	}
}

function peerColorIndex(peerId: string): number {
	let hash = 2166136261;
	for (let i = 0; i < peerId.length; i += 1) {
		hash ^= peerId.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return Math.abs(hash) % ARENA_COLOR_COUNT;
}

function shortId(value: string): string {
	return value.length <= 12 ? value : `${value.slice(0, 6)}…${value.slice(-4)}`;
}

function requiredEl<T extends HTMLElement>(id: string): T {
	const el = document.getElementById(id);
	if (el === null) throw new Error(`Missing required arena UI element #${id}`);
	return el as T;
}

/**
 * Mounts the 3D scene, controls, HUD, and 60 Hz ephemeral loop onto `bridge`.
 * @param bridge - Worker or main-thread room bridge.
 * @returns Cleanup function.
 */
export function mountArenaPage(bridge: ArenaTransportBridge): () => void {
	const canvas = requiredEl<HTMLCanvasElement>("arenaCanvas");
	const roleBadge = requiredEl<HTMLSpanElement>("roleBadge");
	const peerIdValue = requiredEl<HTMLSpanElement>("peerIdValue");
	const peersCountValue = requiredEl<HTMLSpanElement>("peersCountValue");
	const epochValue = requiredEl<HTMLSpanElement>("epochValue");
	const modeValue = requiredEl<HTMLSpanElement>("modeValue");
	const ephHzValue = requiredEl<HTMLSpanElement>("ephHzValue");
	const ephDeliveredValue = requiredEl<HTMLSpanElement>("ephDeliveredValue");
	const ephRebindsValue = requiredEl<HTMLSpanElement>("ephRebindsValue");
	const ephAgeValue = requiredEl<HTMLSpanElement>("ephAgeValue");
	const blocksCountValue = requiredEl<HTMLSpanElement>("blocksCountValue");
	const lastIssueMsValue = requiredEl<HTMLSpanElement>("lastIssueMsValue");
	const hmCustody = requiredEl<HTMLSpanElement>("hmCustody");
	const hmTopologyPill = requiredEl<HTMLSpanElement>("hmTopologyPill");
	const hmEpochValue = requiredEl<HTMLSpanElement>("hmEpochValue");
	const hmRolePill = requiredEl<HTMLSpanElement>("hmRolePill");
	const hmFailoverBadge = requiredEl<HTMLSpanElement>("hmFailoverBadge");
	const hmPeerSelect = requiredEl<HTMLSelectElement>("hmPeerSelect");
	const hmBackupBtn = requiredEl<HTMLButtonElement>("hmBackupBtn");
	const hmQuorum23Btn = requiredEl<HTMLButtonElement>("hmQuorum23Btn");
	const hmBft34Btn = requiredEl<HTMLButtonElement>("hmBft34Btn");
	const hmHandoffBtn = requiredEl<HTMLButtonElement>("hmHandoffBtn");
	const rolloverBtn = requiredEl<HTMLButtonElement>("rolloverBtn");
	const toggleCameraBtn = requiredEl<HTMLButtonElement>("toggleCameraBtn");
	const toggleLobbyBtn = requiredEl<HTMLButtonElement>("toggleLobbyBtn");
	const lobbyPanel = requiredEl<HTMLElement>("lobbyPanel");
	const dialableBadge = requiredEl<HTMLSpanElement>("dialableBadge");
	const myEnrollmentOutput = requiredEl<HTMLInputElement>("myEnrollmentOutput");
	const copyEnrollmentBtn = requiredEl<HTMLButtonElement>("copyEnrollmentBtn");
	const memberEnrollmentInput = requiredEl<HTMLInputElement>("memberEnrollmentInput");
	const createArenaBtn = requiredEl<HTMLButtonElement>("createArenaBtn");
	const inviteInput = requiredEl<HTMLInputElement>("inviteInput");
	const joinArenaBtn = requiredEl<HTMLButtonElement>("joinArenaBtn");
	const inviteShareRow = requiredEl<HTMLDivElement>("inviteShareRow");
	const activeInviteOutput = requiredEl<HTMLInputElement>("activeInviteOutput");
	const copyInviteBtn = requiredEl<HTMLButtonElement>("copyInviteBtn");
	const statusToast = requiredEl<HTMLDivElement>("statusToast");
	const readOnlyNotice = requiredEl<HTMLDivElement>("readOnlyNotice");
	const blockPalette = requiredEl<HTMLDivElement>("blockPalette");

	const scene = createArenaScene(canvas);
	modeValue.textContent = `${bridge.mode} · SB v1`;

	let currentSnap = bridge.snapshot();
	let dialable = false;
	let networkPeers: readonly string[] = [];
	let selectedStyle: ArenaBlockStyle = "cyan";
	let hoverCell: Readonly<{ x: number; z: number }> | undefined;
	let spawnedForRole = false;

	// Local 3D player state
	const local = {
		x: -2.0,
		y: 0,
		z: 2.5,
		vx: 0,
		vy: 0,
		vz: 0,
		yaw: -0.65,
		pitch: -0.18,
		grounded: true,
		sprinting: false,
		bobPhase: 0,
		colorIndex: peerColorIndex(currentSnap.localPeerId || "local"),
	};

	const aoi = new ArenaAoi();
	const radiusInput = requiredEl<HTMLInputElement>("aoiRadius");
	const enableInput = requiredEl<HTMLInputElement>("aoiEnabled");
	const dome = requiredEl<HTMLInputElement>("aoiDome");
	const metrics = requiredEl<HTMLElement>("aoiMetrics");
	const radiusLabel = requiredEl<HTMLElement>("aoiRadiusLabel");
	const setAoiRadius = (radius: number): void => {
		if (!Number.isFinite(radius) || radius < 3 || radius > 24) throw new RangeError("AOI radius outside 3–24");
		aoi.radius = radius;
		radiusInput.value = String(radius);
		radiusLabel.textContent = radius + " u";
	};
	const setAoiEnabled = (enabled: boolean): void => {
		aoi.enabled = enabled;
		enableInput.checked = enabled;
	};
	radiusInput.oninput = (): void => setAoiRadius(radiusInput.valueAsNumber);
	dome.onchange = radiusInput.onchange = (): void => canvas.focus();
	enableInput.onchange = (): void => {
		setAoiEnabled(enableInput.checked);
		canvas.focus();
	};
	let peers: readonly string[] = [];
	let visible = new Set<string>();
	const readAoi = (): ArenaPageTelemetry["aoi"] =>
		aoi.telemetry(aoi.local(local), peers.length, peers.filter((id) => visible.has(id)).length);
	const remoteTracks = new Map<string, InterpolatedAvatarState>();
	const pressedKeys = new Set<string>();

	// Ephemeral telemetry counters
	let poseSeq = 0;
	let pulseSeq = 0;
	let ephemeralSent = 0;
	let ephemeralReceived = 0;
	let pulsesSent = 0;
	let pulsesReceived = 0;
	let lastPoseSentAtMs = 0;
	let lastSentPoseKey = "";
	let lastRemoteAgeMs: number | null = null;
	const sendTimestamps: number[] = [];
	const recvTimestamps: number[] = [];
	let renderFrames = 0;
	let disposed = false;

	const setStatus = (text: string): void => {
		statusToast.textContent = text;
	};

	const pruneWindow = (list: number[], nowMs: number): number => {
		const cutoff = nowMs - 1_000;
		while (list.length > 0 && (list[0] ?? 0) < cutoff) list.shift();
		return list.length;
	};

	const setBlockStyle = (style: ArenaBlockStyle): void => {
		selectedStyle = style;
		for (const btn of blockPalette.querySelectorAll<HTMLButtonElement>(".swatch")) {
			btn.classList.toggle("active", btn.dataset.style === style);
		}
	};

	const existingHeightAt = (x: number, z: number): number => {
		const found = currentSnap.blocks.find((b) => b.x === x && b.z === z);
		return found?.height ?? 0;
	};

	const updateHud = (nowMs: number): void => {
		const a = readAoi();
		metrics.textContent = `Cell (${a.localCell.join(", ")}) · ${a.inAoiPeers} in / ${a.culledPeers} culled\nSaved ${a.posesSuppressed + a.pulsesSuppressed} packets · ${a.bytesSaved} B`;
		const hm = currentSnap.hostMigration;
		peerIdValue.textContent = shortId(currentSnap.localPeerId);
		peersCountValue.textContent = `${networkPeers.length} (${currentSnap.connectedRoomPeers.length} room)`;
		epochValue.textContent = `Ep ${currentSnap.epoch} · ${currentSnap.rollovers} roll`;
		blocksCountValue.textContent = String(currentSnap.blocks.length);
		lastIssueMsValue.textContent =
			currentSnap.lastIssueMs === null ? "—" : `${currentSnap.lastIssueMs.toFixed(2)} ms (#${currentSnap.issueCount})`;

		// With nobody present who can close the room's epochs there is no host, whatever the local role.
		const viewOnly = hm.readOnlyNotice !== null;
		readOnlyNotice.hidden = !viewOnly;
		readOnlyNotice.textContent = hm.readOnlyNotice ?? "";
		if (viewOnly) {
			roleBadge.textContent = "View Only";
			roleBadge.className = "badge badge-idle";
		} else if (hm.failoverActive && hm.localRole === "leader") {
			roleBadge.textContent = "Host (Failover)";
			roleBadge.className = "badge badge-creator";
		} else if (currentSnap.role === "member" && hm.localRole === "leader") {
			roleBadge.textContent = "Host (Handoff)";
			roleBadge.className = "badge badge-creator";
		} else if (currentSnap.role === "creator") {
			roleBadge.textContent = hm.localRole === "member" ? "Creator (Demoted)" : "Creator";
			roleBadge.className = hm.localRole === "member" ? "badge badge-idle" : "badge badge-creator";
		} else if (currentSnap.role === "member") {
			roleBadge.textContent =
				hm.localRole === "backup" ? "Backup Host" : hm.localRole === "signer" ? "Co-Signer" : "Member";
			roleBadge.className = "badge badge-member";
		} else {
			roleBadge.textContent = "Lobby";
			roleBadge.className = "badge badge-idle";
		}

		// Update Host Migration / Quorum HUD
		hmTopologyPill.textContent = hm.topologyLabel;
		hmCustody.hidden = hm.quorum < 2;
		const health = hm.custodyHealth;
		hmCustody.textContent = health
			? `${health.trustLabel} · ${health.storagePersisted ? "persistent" : "best effort"}${health.needsProactiveHandoff ? " · plan early handoff" : ""}`
			: "Quorum custody unavailable";
		hmEpochValue.textContent = `Ep ${hm.epoch} · ${hm.signerIds.length} signer${hm.signerIds.length === 1 ? "" : "s"} · q=${hm.quorum}`;
		const roleLabels: Record<HostMigrationState["localRole"], string> = {
			leader: "Leader",
			backup: "Backup",
			signer: "Signer",
			member: "Member",
		};
		hmRolePill.textContent = roleLabels[hm.localRole];
		hmFailoverBadge.hidden = !hm.failoverActive || viewOnly;
		if (hm.failoverActive) {
			hmFailoverBadge.textContent = hm.failoverCount > 1 ? `FAILOVER ACTIVE (×${hm.failoverCount})` : "FAILOVER ACTIVE";
		}

		const connectedPeers = hm.availablePeers.filter((peer) => peer.connected);
		const prevSelected = hmPeerSelect.value;
		const peerSignature = connectedPeers.map((peer) => peer.peerId).join(",");
		if (hmPeerSelect.dataset.peerSig !== peerSignature) {
			hmPeerSelect.dataset.peerSig = peerSignature;
			hmPeerSelect.replaceChildren();
			if (connectedPeers.length === 0) {
				const opt = document.createElement("option");
				opt.value = "";
				opt.textContent = "Waiting for peers…";
				hmPeerSelect.appendChild(opt);
			} else {
				for (const peer of connectedPeers) {
					const opt = document.createElement("option");
					opt.value = peer.peerId;
					opt.textContent = shortId(peer.peerId);
					hmPeerSelect.appendChild(opt);
				}
				if (connectedPeers.some((peer) => peer.peerId === prevSelected)) {
					hmPeerSelect.value = prevSelected;
				} else {
					hmPeerSelect.value = connectedPeers[0]?.peerId ?? "";
				}
			}
		}
		hmPeerSelect.disabled = connectedPeers.length === 0;

		const canManageHost =
			currentSnap.ready && hm.ready && hm.localRole === "leader" && hm.pendingAction === null && !viewOnly;
		hmBackupBtn.disabled = !(canManageHost && connectedPeers.length >= 1);
		hmQuorum23Btn.disabled = !(canManageHost && hm.quorumPeerIds.length >= 2);
		hmBft34Btn.disabled = !(canManageHost && hm.quorumPeerIds.length >= 3);
		hmHandoffBtn.disabled = !(canManageHost && connectedPeers.length >= 1);

		hmBackupBtn.title = hmBackupBtn.disabled
			? canManageHost
				? "Waiting for at least 1 connected peer"
				: "Active host/leader only"
			: "Promote target peer to 1-of-2 Backup Co-Host (auto-failover if Creator drops)";
		hmQuorum23Btn.title = hmQuorum23Btn.disabled
			? canManageHost
				? `Requires 2 custody-ready peers (have ${hm.quorumPeerIds.length})`
				: "Active host/leader only"
			: "Upgrade room to 2-of-3 delegated Lobby Quorum";
		hmBft34Btn.title = hmBft34Btn.disabled
			? canManageHost
				? `Requires 3 custody-ready peers (have ${hm.quorumPeerIds.length})`
				: "Active host/leader only"
			: "Upgrade room to 3-of-4 attested-bft-v1 BFT Quorum";
		const warning = ". Correlated browser eviction can stall quorum.";
		hmQuorum23Btn.title += warning;
		hmBft34Btn.title += warning;
		hmHandoffBtn.title = hmHandoffBtn.disabled
			? canManageHost
				? "Waiting for at least 1 connected peer"
				: "Active host/leader only"
			: "Transfer sole 1-of-1 host authority cleanly to target peer";

		rolloverBtn.disabled = !(
			currentSnap.ready &&
			!viewOnly &&
			(currentSnap.role === "creator" || hm.localRole === "leader")
		);
		myEnrollmentOutput.value = currentSnap.enrollment;
		copyEnrollmentBtn.disabled = currentSnap.enrollment.length === 0;
		createArenaBtn.disabled = currentSnap.ready;
		joinArenaBtn.disabled = currentSnap.ready;

		if (currentSnap.invite.length > 0) {
			inviteShareRow.hidden = false;
			activeInviteOutput.value = currentSnap.invite;
		} else {
			inviteShareRow.hidden = true;
		}

		const sendHz = pruneWindow(sendTimestamps, nowMs);
		const recvHz = pruneWindow(recvTimestamps, nowMs);
		ephHzValue.textContent = `${sendHz} / ${recvHz} Hz`;
		const delivered = Math.max(ephemeralReceived, currentSnap.ephemeral.stats.delivered);
		ephDeliveredValue.textContent = `${delivered} / ${currentSnap.ephemeral.rawLinks} raw`;
		ephRebindsValue.textContent = `${currentSnap.ephemeral.rolloverRebinds} (gen ${currentSnap.ephemeral.generation})`;
		ephAgeValue.textContent = lastRemoteAgeMs === null ? "—" : `${Math.round(lastRemoteAgeMs)} ms`;
	};

	const applySnapshot = (snap: ArenaSnapshot): void => {
		currentSnap = snap;
		peers = snap.ephemeral.authorizedPeers.filter((id) => id !== snap.localPeerId);
		local.colorIndex = peerColorIndex(snap.localPeerId || "local");
		if (snap.ready && !spawnedForRole) {
			spawnedForRole = true;
			if (snap.role === "creator") {
				local.x = -3.0;
				local.z = 3.0;
				local.yaw = -Math.PI * 0.25;
			} else if (snap.role === "member") {
				local.x = 3.0;
				local.z = -3.0;
				local.yaw = Math.PI * 0.75;
			}
			setStatus(
				snap.role === "creator"
					? "Arena live! Share the invite below so peers can join."
					: "Joined 3D Arena! Move with WASD, click to build, F to fire pulse."
			);
		}
		scene.syncDurableBlocks(snap.blocks);
		updateHud(performance.now());
	};

	const applyNetwork = (net: ArenaWorkerNetwork): void => {
		networkPeers = net.peers;
		dialable = net.dialable;
		if (dialable) {
			dialableBadge.textContent = "P2P Ready";
			dialableBadge.className = "badge badge-ok";
			if (!currentSnap.ready) {
				setStatus("P2P node dialable. Create an Arena or paste an Invite to Join.");
			}
		}
		updateHud(performance.now());
	};

	let stopped = false;
	const stopSimulation = (): void => {
		stopped = true;
		window.clearInterval(simulationTimer);
	};
	const send = (recipients: readonly string[], key: "pose" | "aoi-sub" | null, payload: Uint8Array): number =>
		stopped ? 0 : aoi.send(bridge, recipients, key, payload, stopSimulation);

	const publishPoseIfReady = (nowMs: number, force = false): void => {
		if (!currentSnap.ready) return;
		const poseKey = `${local.x.toFixed(3)},${local.y.toFixed(3)},${local.z.toFixed(3)},${local.yaw.toFixed(3)},${local.pitch.toFixed(3)},${local.grounded ? 1 : 0}`;
		const moved = poseKey !== lastSentPoseKey;
		const intervalMs = moved ? 12 : 100;
		if (!force && nowMs - lastPoseSentAtMs < intervalMs) return;

		lastPoseSentAtMs = nowMs;
		lastSentPoseKey = poseKey;
		const recipients = aoi.poseRecipients(peers.length);
		if (!recipients.length) return;
		poseSeq += 1;
		const payload = encodeArenaPose({
			seq: poseSeq,
			sentAtMs: Date.now(),
			x: local.x,
			y: local.y,
			z: local.z,
			yaw: local.yaw,
			pitch: local.pitch,
			vx: local.vx,
			vy: local.vy,
			vz: local.vz,
			grounded: local.grounded,
			sprinting: local.sprinting,
			colorIndex: local.colorIndex,
		});
		const sent = send(recipients, "pose", payload);
		if (!sent) return;
		ephemeralSent += sent;
		sendTimestamps.push(nowMs);
	};

	const firePulse = (): void => {
		const origin = new THREE.Vector3(local.x, local.y + 1.38, local.z);
		const dir = new THREE.Vector3(
			-Math.sin(local.yaw) * Math.cos(local.pitch),
			Math.sin(local.pitch),
			-Math.cos(local.yaw) * Math.cos(local.pitch)
		).normalize();
		const hit = scene.raycastAimPoint(origin, dir);
		pulseSeq += 1;
		const pulse = {
			seq: pulseSeq,
			sentAtMs: Date.now(),
			originX: origin.x,
			originY: origin.y,
			originZ: origin.z,
			hitX: hit.x,
			hitY: hit.y,
			hitZ: hit.z,
			colorIndex: local.colorIndex,
			power: 1.4,
			durationMs: 280,
		};
		scene.spawnPulse(pulse);
		if (currentSnap.ready) {
			const payload = encodeArenaPulse(pulse);
			// Test the exact endpoints carried on the wire, including codec clamping.
			const wire = decodeArenaEphemeralFrame(payload);
			if (wire?.kind !== "pulse") return;
			const recipients = aoi.pulseRecipients(peers, wire);
			if (!recipients.length) return;
			const sent = send(recipients, null, payload);
			if (!sent) return;
			ephemeralSent += sent;
			pulsesSent += sent;
			sendTimestamps.push(performance.now());
		}
	};

	const placeAtCell = async (x: number, z: number, clear: boolean): Promise<void> => {
		if (!currentSnap.ready) {
			setStatus("Create or Join an Arena first to place durable 3D blocks.");
			return;
		}
		const notice = currentSnap.hostMigration.readOnlyNotice;
		if (notice !== null) {
			setStatus(notice);
			return;
		}
		const prev = existingHeightAt(x, z);
		const nextHeight = clear ? 0 : prev >= 4 ? 1 : prev + 1;
		try {
			const { issueMs } = await bridge.placeCell({ x, z, style: selectedStyle, height: nextHeight });
			setStatus(
				clear
					? `Cleared cell (${x}, ${z}) in ${issueMs.toFixed(2)} ms (write-behind)`
					: `Placed ${selectedStyle} h=${nextHeight} at (${x}, ${z}) in ${issueMs.toFixed(2)} ms`
			);
		} catch (error) {
			setStatus(`Block placement failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	const aimedForwardCell = (): Readonly<{ x: number; z: number }> | undefined => {
		if (hoverCell !== undefined) return hoverCell;
		const fx = local.x - Math.sin(local.yaw) * 2.2;
		const fz = local.z - Math.cos(local.yaw) * 2.2;
		return worldToGridCell(fx, fz);
	};

	// Subscribe to real room & ephemeral streams
	const unsubProjection = bridge.onProjection(applySnapshot);
	const unsubNetwork = bridge.onNetwork(applyNetwork);
	const unsubEphemeral = bridge.subscribeEphemeral((frame) => {
		const decoded = decodeArenaEphemeralFrame(frame.payload);
		if (decoded === undefined) return;
		const nowPerf = performance.now();
		const nowWall = Date.now();
		if (decoded.kind === "aoi-sub") {
			if (frame.class === "unreliable-sequenced" && frame.key === "aoi-sub")
				aoi.receive(frame.sender, decoded, nowPerf);
			return;
		}
		ephemeralReceived += 1;
		recvTimestamps.push(nowPerf);
		if (decoded.kind === "pose") {
			aoi.receivePose(frame.sender, decoded);
			const existing = remoteTracks.get(frame.sender);
			if (existing === undefined || nowWall - existing.lastReceivedAtMs > 1000) {
				const track = createRemoteAvatarTrack(frame.sender, decoded, nowWall);
				remoteTracks.set(frame.sender, track);
				lastRemoteAgeMs = track.lastAgeMs;
			} else {
				applyRemoteAvatarPose(existing, decoded, nowWall);
				lastRemoteAgeMs = existing.lastAgeMs;
			}
			return;
		}
		if (decoded.kind === "pulse") {
			pulsesReceived += 1;
			lastRemoteAgeMs = Math.max(0, Math.min(5_000, nowWall - decoded.sentAtMs));
			scene.spawnPulse(decoded);
		}
	});

	// UI Button bindings
	copyEnrollmentBtn.addEventListener("click", () => {
		void navigator.clipboard?.writeText(currentSnap.enrollment).catch(() => undefined);
		setStatus("Copied your Enrollment! Paste it into the Creator tab.");
	});

	copyInviteBtn.addEventListener("click", () => {
		void navigator.clipboard?.writeText(currentSnap.invite).catch(() => undefined);
		setStatus("Copied Arena Invite! Paste it into the Member tab and click Join.");
	});

	createArenaBtn.addEventListener("click", () => {
		setStatus("Creating v3 Arena room (authorSequenceBlocks: 1)…");
		createArenaBtn.disabled = true;
		joinArenaBtn.disabled = true;
		void bridge
			.create(memberEnrollmentInput.value)
			.then((snap) => applySnapshot(snap))
			.catch((error: unknown) => {
				setStatus(`Create failed: ${error instanceof Error ? error.message : String(error)}`);
				updateHud(performance.now());
			});
	});

	joinArenaBtn.addEventListener("click", () => {
		setStatus("Joining v3 Arena room…");
		createArenaBtn.disabled = true;
		joinArenaBtn.disabled = true;
		void bridge
			.join(inviteInput.value)
			.then((snap) => {
				applySnapshot(snap);
				lobbyPanel.classList.add("collapsed");
			})
			.catch((error: unknown) => {
				setStatus(`Join failed: ${error instanceof Error ? error.message : String(error)}`);
				updateHud(performance.now());
			});
	});

	const runHostMigrationAction = (label: string, task: () => Promise<HostMigrationState>): void => {
		setStatus(`${label}…`);
		void task()
			.then((hm) => {
				setStatus(`${label} complete → ${hm.topologyLabel} (Ep ${hm.epoch}, q=${hm.quorum}/${hm.signerIds.length})`);
				return bridge.refresh().then(applySnapshot);
			})
			.catch((error: unknown) => {
				setStatus(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
				updateHud(performance.now());
			});
	};

	hmBackupBtn.addEventListener("click", () => {
		const target = hmPeerSelect.value || undefined;
		runHostMigrationAction("Promoting 1-of-2 Backup Co-Host", () => bridge.hostMigrationBackup(target));
	});

	hmQuorum23Btn.addEventListener("click", () => {
		runHostMigrationAction("Upgrading to 2-of-3 Quorum", () => bridge.hostMigrationQuorum2of3());
	});

	hmBft34Btn.addEventListener("click", () => {
		runHostMigrationAction("Upgrading to 3-of-4 BFT", () => bridge.hostMigrationBft3of4());
	});

	hmHandoffBtn.addEventListener("click", () => {
		const target = hmPeerSelect.value || undefined;
		runHostMigrationAction("Handing off 1-of-1 Host Authority", () => bridge.hostMigrationHandoff(target));
	});

	rolloverBtn.addEventListener("click", () => {
		rolloverBtn.disabled = true;
		setStatus("Sealing & rolling over epoch…");
		void bridge
			.triggerRollover()
			.then(({ epoch, rolloverMs }) => {
				setStatus(`Epoch rolled over to Ep ${epoch} in ${rolloverMs.toFixed(0)} ms — zero ephemeral drop!`);
				return bridge.refresh().then(applySnapshot);
			})
			.catch((error: unknown) => {
				setStatus(`Rollover error: ${error instanceof Error ? error.message : String(error)}`);
				updateHud(performance.now());
			});
	});

	toggleCameraBtn.addEventListener("click", () => {
		const next: CameraMode = scene.getCameraMode() === "chase" ? "overview" : "chase";
		scene.setCameraMode(next);
		toggleCameraBtn.textContent = next === "chase" ? "Camera: Chase" : "Camera: Overview";
	});

	toggleLobbyBtn.addEventListener("click", () => {
		lobbyPanel.classList.toggle("collapsed");
	});

	blockPalette.addEventListener("click", (event) => {
		const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>(".swatch");
		const style = target?.dataset.style as ArenaBlockStyle | undefined;
		if (style !== undefined && ARENA_BLOCK_STYLES.includes(style)) setBlockStyle(style);
	});

	// Keyboard & Mouse Controls
	const isTypingTarget = (target: EventTarget | null): boolean =>
		(target instanceof HTMLInputElement && !["range", "checkbox", "button", "radio"].includes(target.type)) ||
		target instanceof HTMLTextAreaElement ||
		target instanceof HTMLSelectElement;

	const onKeyDown = (event: KeyboardEvent): void => {
		if (isTypingTarget(event.target)) return;
		const key = event.key.toLowerCase();
		pressedKeys.add(key);
		if (event.code === "Space" && local.grounded) {
			local.vy = 6.9;
			local.grounded = false;
			event.preventDefault();
		} else if (key === "f") {
			firePulse();
		} else if (key === "b") {
			const cell = aimedForwardCell();
			if (cell !== undefined) void placeAtCell(cell.x, cell.z, false);
		} else if (key === "x") {
			const cell = aimedForwardCell();
			if (cell !== undefined) void placeAtCell(cell.x, cell.z, true);
		} else if (key === "o" && !event.repeat) {
			dome.checked = !dome.checked;
		} else if (key === "v") {
			toggleCameraBtn.click();
		} else if (key >= "1" && key <= "5") {
			const style = ARENA_BLOCK_STYLES[Number(key) - 1];
			if (style !== undefined) setBlockStyle(style);
		}
	};

	const onKeyUp = (event: KeyboardEvent): void => {
		pressedKeys.delete(event.key.toLowerCase());
	};

	let dragging = false;
	let dragMovedPx = 0;
	let lastPointerX = 0;
	let lastPointerY = 0;

	const onPointerDown = (event: PointerEvent): void => {
		if (event.button === 2) {
			firePulse();
			return;
		}
		if (event.button === 0) {
			dragging = true;
			dragMovedPx = 0;
			lastPointerX = event.clientX;
			lastPointerY = event.clientY;
			canvas.focus();
		}
	};

	const onPointerMove = (event: PointerEvent): void => {
		if (dragging) {
			const dx = event.clientX - lastPointerX;
			const dy = event.clientY - lastPointerY;
			dragMovedPx += Math.hypot(dx, dy);
			lastPointerX = event.clientX;
			lastPointerY = event.clientY;
			local.yaw -= dx * 0.0065;
			local.pitch = Math.max(-1.05, Math.min(0.65, local.pitch - dy * 0.0045));
		}
		const hit = scene.raycastFloor(event.clientX, event.clientY);
		hoverCell = hit?.cell;
	};

	const onPointerUp = (event: PointerEvent): void => {
		if (event.button !== 0 || !dragging) return;
		dragging = false;
		if (dragMovedPx < 6) {
			const hit = scene.raycastFloor(event.clientX, event.clientY);
			if (hit !== undefined) {
				void placeAtCell(hit.cell.x, hit.cell.z, event.shiftKey);
			}
		}
	};

	const onContextMenu = (event: MouseEvent): void => {
		event.preventDefault();
	};

	const onResize = (): void => scene.resize();

	window.addEventListener("keydown", onKeyDown);
	window.addEventListener("keyup", onKeyUp);
	window.addEventListener("resize", onResize);
	canvas.addEventListener("pointerdown", onPointerDown);
	window.addEventListener("pointermove", onPointerMove);
	window.addEventListener("pointerup", onPointerUp);
	canvas.addEventListener("contextmenu", onContextMenu);

	// 60 Hz animation + physics + ephemeral pose loop
	let lastFrameMs = performance.now();
	let lastHudMs = lastFrameMs;
	let rafId = 0;

	// Keep movement and subscription heartbeats independent of expensive WebGL frames.
	let lastTick = performance.now();
	const tick = (): void => {
		const nowMs = performance.now();
		const dt = Math.min(0.08, (nowMs - lastTick) / 1000);
		lastTick = nowMs;
		// Keyboard look (Q/E)
		if (pressedKeys.has("q")) local.yaw += 2.2 * dt;
		if (pressedKeys.has("e")) local.yaw -= 2.2 * dt;

		// Movement relative to camera yaw
		let moveForward = 0;
		let moveRight = 0;
		if (pressedKeys.has("w") || pressedKeys.has("arrowup")) moveForward += 1;
		if (pressedKeys.has("s") || pressedKeys.has("arrowdown")) moveForward -= 1;
		if (pressedKeys.has("d") || pressedKeys.has("arrowright")) moveRight += 1;
		if (pressedKeys.has("a") || pressedKeys.has("arrowleft")) moveRight -= 1;

		local.sprinting = pressedKeys.has("shift");
		const speed = local.sprinting ? 9.4 : 6.2;
		const len = Math.hypot(moveForward, moveRight);
		if (len > 0) {
			const nf = moveForward / len;
			const nr = moveRight / len;
			const sinY = Math.sin(local.yaw);
			const cosY = Math.cos(local.yaw);
			local.vx = (-sinY * nf + cosY * nr) * speed;
			local.vz = (-cosY * nf - sinY * nr) * speed;
			local.x = Math.max(-ARENA_HALF_EXTENT + 0.65, Math.min(ARENA_HALF_EXTENT - 0.65, local.x + local.vx * dt));
			local.z = Math.max(-ARENA_HALF_EXTENT + 0.65, Math.min(ARENA_HALF_EXTENT - 0.65, local.z + local.vz * dt));
			if (local.grounded) {
				local.bobPhase = (local.bobPhase + dt * (6 + speed * 1.1)) % (Math.PI * 2);
			}
		} else {
			local.vx *= Math.exp(-12 * dt);
			local.vz *= Math.exp(-12 * dt);
			local.bobPhase *= Math.exp(-8 * dt);
		}

		// Jump gravity
		if (!local.grounded || local.vy > 0) {
			local.y += local.vy * dt;
			local.vy -= 18.0 * dt;
			if (local.y <= 0) {
				local.y = 0;
				local.vy = 0;
				local.grounded = true;
			}
		}

		// Publish ephemeral 3D pose across the real room-worker proxy!
		const sub = aoi.local(local);
		if (currentSnap.ready) {
			const selection = aoi.update(currentSnap.localPeerId, sub, peers, nowMs);
			const binding = [currentSnap.epoch, currentSnap.ephemeral.generation, ...peers].join(",");
			const announcement = aoi.announcement(sub, nowMs, binding);
			if (announcement && peers.length) send(peers, "aoi-sub", encodeArenaAoiSub(announcement));
			visible = selection.visible;
			publishPoseIfReady(nowMs, selection.entered);
		}

		for (const [peerId, track] of remoteTracks) {
			if (!visible.has(peerId) || Date.now() - track.lastReceivedAtMs > 1500) remoteTracks.delete(peerId);
		}
	};
	const simulationTimer = window.setInterval(tick, 16);
	const stepFrame = (nowMs: number): void => {
		if (disposed) return;
		const dt = Math.max(0.001, Math.min(0.08, (nowMs - lastFrameMs) / 1_000));
		lastFrameMs = nowMs;

		const sub = aoi.local(local);
		scene.updateAoi(sub, dome.checked && sub.enabled);

		// Update local & remote 3D avatars
		const localHm = currentSnap.hostMigration;
		const localLabel =
			localHm.readOnlyNotice !== null
				? "YOU (View Only)"
				: localHm.failoverActive && localHm.localRole === "leader"
					? "YOU (Host · Failover)"
					: currentSnap.role === "member" && localHm.localRole === "leader"
						? "YOU (Host)"
						: currentSnap.role === "creator"
							? "YOU (Creator)"
							: currentSnap.role === "member"
								? "YOU (Member)"
								: "YOU";
		scene.updateLocalAvatar({
			x: local.x,
			y: local.y,
			z: local.z,
			yaw: local.yaw,
			pitch: local.pitch,
			bobPhase: local.bobPhase,
			grounded: local.grounded,
			colorIndex: local.colorIndex,
			label: localLabel,
		});

		const remotePoses = new Map<string, AvatarRenderPose>();
		for (const [peerId, track] of remoteTracks) {
			if (!visible.has(peerId)) continue;
			stepRemoteAvatarInterpolation(track, dt);
			remotePoses.set(peerId, {
				x: track.x,
				y: track.y,
				z: track.z,
				yaw: track.yaw,
				pitch: track.pitch,
				bobPhase: track.bobPhase,
				grounded: track.grounded,
				colorIndex: track.colorIndex,
				label: `PEER ${shortId(peerId)}`,
			});
		}
		scene.updateRemoteAvatars(remotePoses);

		// Hover preview cube
		const preview = hoverCell ?? aimedForwardCell();
		if (preview !== undefined) {
			scene.setHoverCell(preview, selectedStyle, existingHeightAt(preview.x, preview.z));
		} else {
			scene.setHoverCell(undefined, selectedStyle, 0);
		}

		scene.render(nowMs, dt);
		renderFrames += 1;

		if (nowMs - lastHudMs >= 200) {
			lastHudMs = nowMs;
			updateHud(nowMs);
		}

		rafId = requestAnimationFrame(stepFrame);
	};

	applySnapshot(currentSnap);
	rafId = requestAnimationFrame(stepFrame);

	// Expose clean debug & E2E inspection handle
	window.__TS_DRP_ARENA__ = Object.freeze({
		setAoiEnabled,
		setAoiRadius,
		isRemoteVisible: scene.isRemoteVisible,
		snapshot: () => currentSnap,
		refresh: async () => {
			const fresh = await bridge.refresh();
			applySnapshot(fresh);
			return fresh;
		},
		create: async (enrollments: string | readonly string[] = "") => {
			const snap = await bridge.create(enrollments);
			applySnapshot(snap);
			return snap;
		},
		join: async (inv: string) => {
			const snap = await bridge.join(inv);
			applySnapshot(snap);
			return snap;
		},
		placeCell: (cell: ArenaCellInput) => bridge.placeCell(cell),
		triggerRollover: async () => {
			const result = await bridge.triggerRollover();
			const fresh = await bridge.refresh();
			applySnapshot(fresh);
			return result;
		},
		hostMigrationBackup: async (targetPeerId?: string) => {
			const hm = await bridge.hostMigrationBackup(targetPeerId);
			await bridge.refresh().then(applySnapshot);
			return hm;
		},
		hostMigrationQuorum2of3: async (targetPeerIds?: readonly string[]) => {
			const hm = await bridge.hostMigrationQuorum2of3(targetPeerIds);
			await bridge.refresh().then(applySnapshot);
			return hm;
		},
		hostMigrationBft3of4: async (targetPeerIds?: readonly string[]) => {
			const hm = await bridge.hostMigrationBft3of4(targetPeerIds);
			await bridge.refresh().then(applySnapshot);
			return hm;
		},
		hostMigrationHandoff: async (targetPeerId?: string) => {
			const hm = await bridge.hostMigrationHandoff(targetPeerId);
			await bridge.refresh().then(applySnapshot);
			return hm;
		},
		hostMigrationSeal: async () => {
			const hm = await bridge.hostMigrationSeal();
			await bridge.refresh().then(applySnapshot);
			return hm;
		},
		firePulse,
		setCameraMode: (mode: CameraMode) => {
			scene.setCameraMode(mode);
			toggleCameraBtn.textContent = mode === "chase" ? "Camera: Chase" : "Camera: Overview";
		},
		telemetry: (): ArenaPageTelemetry => {
			const nowMs = performance.now();
			const avatars: Record<
				string,
				Readonly<{
					readonly x: number;
					readonly y: number;
					readonly z: number;
					readonly yaw: number;
					readonly framesReceived: number;
					readonly lastSeq: number;
					readonly lastAgeMs: number;
				}>
			> = {};
			for (const [peerId, track] of remoteTracks) {
				avatars[peerId] = Object.freeze({
					x: track.x,
					y: track.y,
					z: track.z,
					yaw: track.yaw,
					framesReceived: track.framesReceived,
					lastSeq: track.lastSeq,
					lastAgeMs: track.lastAgeMs,
				});
			}
			return Object.freeze({
				mode: bridge.mode,
				aoi: readAoi(),
				webglReady: scene.webglReady,
				renderFrames,
				dialable,
				networkPeers: Object.freeze([...networkPeers]),
				sendHz: pruneWindow(sendTimestamps, nowMs),
				recvHz: pruneWindow(recvTimestamps, nowMs),
				ephemeralSent,
				ephemeralReceived,
				pulsesSent,
				pulsesReceived,
				lastRemoteAgeMs,
				localPose: Object.freeze({
					x: local.x,
					y: local.y,
					z: local.z,
					yaw: local.yaw,
					pitch: local.pitch,
					grounded: local.grounded,
				}),
				remoteAvatars: Object.freeze(avatars),
			});
		},
		session: () => bridge.session(),
		close: () => {
			stopSimulation();
			return bridge.close();
		},
	});

	return () => {
		if (disposed) return;
		disposed = true;
		stopSimulation();
		cancelAnimationFrame(rafId);
		unsubProjection();
		unsubNetwork();
		unsubEphemeral();
		window.removeEventListener("keydown", onKeyDown);
		window.removeEventListener("keyup", onKeyUp);
		window.removeEventListener("resize", onResize);
		canvas.removeEventListener("pointerdown", onPointerDown);
		window.removeEventListener("pointermove", onPointerMove);
		window.removeEventListener("pointerup", onPointerUp);
		canvas.removeEventListener("contextmenu", onContextMenu);
		delete window.__TS_DRP_ARENA__;
		scene.dispose();
	};
}
