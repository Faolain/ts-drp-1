/**
 * Three.js 3D Arena Scene Renderer.
 *
 * Renders the 24x24 tiled sunlit-twilight courtyard, perimeter obelisks, raycasted ghost preview
 * cube, durable 3D voxel columns & spinning beacons, articulated local & remote 3D avatars with
 * directional visors and floating peer badges, and 3D ephemeral pulse beams with impact sparks.
 */
import * as THREE from "three";

import {
	ARENA_GRID_SIZE,
	ARENA_HALF_EXTENT,
	ARENA_STYLE_SPECS,
	type ArenaBlockStyle,
	type ArenaVoxelBlock,
	gridCellToWorld,
	worldToGridCell,
} from "./arena-blocks";
import type { ArenaAoiSubscription } from "./arena-codec";

export const AVATAR_PALETTE_HEX = [
	0x00e5ff, // Cyan
	0xff5c8a, // Rose
	0xffd166, // Gold
	0x06d6a0, // Mint
	0xb388ff, // Violet
	0xff8c42, // Tangerine
	0x4cc9f0, // Sky
	0xf72585, // Magenta
] as const;

export type CameraMode = "chase" | "overview";

export interface AvatarRenderPose {
	readonly x: number;
	readonly y: number;
	readonly z: number;
	readonly yaw: number;
	readonly pitch: number;
	readonly bobPhase: number;
	readonly grounded: boolean;
	readonly colorIndex: number;
	readonly label: string;
}

export interface PulseVisualInput {
	readonly originX: number;
	readonly originY: number;
	readonly originZ: number;
	readonly hitX: number;
	readonly hitY: number;
	readonly hitZ: number;
	readonly colorIndex: number;
	readonly power: number;
	readonly durationMs: number;
}

interface AvatarRig {
	readonly root: THREE.Group;
	readonly bodyGroup: THREE.Group;
	readonly headGroup: THREE.Group;
	readonly ring: THREE.Mesh;
	readonly bodyMat: THREE.MeshStandardMaterial;
	readonly visorMat: THREE.MeshStandardMaterial;
	readonly ringMat: THREE.MeshBasicMaterial;
	labelSprite: THREE.Sprite;
	labelText: string;
	colorIndex: number;
}

interface BlockVisual {
	readonly group: THREE.Group;
	readonly beaconCrystal?: THREE.Mesh;
	readonly beaconHalo?: THREE.Mesh;
	readonly key: string;
}

interface ActivePulseVisual {
	readonly group: THREE.Group;
	readonly beamMat: THREE.MeshBasicMaterial;
	readonly ringMesh: THREE.Mesh;
	readonly ringMat: THREE.MeshBasicMaterial;
	readonly sparks: readonly { readonly mesh: THREE.Mesh; readonly vel: THREE.Vector3 }[];
	readonly sparkMat: THREE.MeshBasicMaterial;
	readonly createdAtMs: number;
	readonly durationMs: number;
}

export interface ArenaSceneController {
	readonly webglReady: boolean;
	setCameraMode(mode: CameraMode): void;
	getCameraMode(): CameraMode;
	syncDurableBlocks(blocks: readonly ArenaVoxelBlock[]): void;
	updateLocalAvatar(pose: AvatarRenderPose): void;
	updateAoi(sub: ArenaAoiSubscription, visible: boolean): void;
	isRemoteVisible(id: string): boolean;
	updateRemoteAvatars(poses: ReadonlyMap<string, AvatarRenderPose>): void;
	setHoverCell(
		cell: Readonly<{ x: number; z: number }> | undefined,
		style: ArenaBlockStyle,
		existingHeight: number
	): void;
	raycastFloor(
		clientX: number,
		clientY: number
	): Readonly<{ cell: Readonly<{ x: number; z: number }>; point: THREE.Vector3 }> | undefined;
	raycastAimPoint(origin: THREE.Vector3, direction: THREE.Vector3): THREE.Vector3;
	spawnPulse(pulse: PulseVisualInput): void;
	render(nowMs: number, dtSeconds: number): void;
	resize(): void;
	dispose(): void;
}

function createFloorTexture(): THREE.CanvasTexture {
	const size = 1024;
	const canvas = document.createElement("canvas");
	canvas.width = size;
	canvas.height = size;
	const ctx = canvas.getContext("2d");
	if (ctx !== null) {
		const tile = size / ARENA_GRID_SIZE;
		for (let x = 0; x < ARENA_GRID_SIZE; x += 1) {
			for (let z = 0; z < ARENA_GRID_SIZE; z += 1) {
				const checker = (x + z) % 2 === 0;
				const distCenter = Math.hypot(x + 0.5 - ARENA_HALF_EXTENT, z + 0.5 - ARENA_HALF_EXTENT);
				const accentRing = Math.abs(distCenter - 5.5) < 0.55;
				ctx.fillStyle = accentRing ? "#26486e" : checker ? "#1a2a47" : "#203354";
				ctx.fillRect(x * tile, z * tile, tile, tile);

				ctx.strokeStyle = accentRing ? "rgba(0, 217, 255, 0.55)" : "rgba(110, 180, 255, 0.18)";
				ctx.lineWidth = 2;
				ctx.strokeRect(x * tile + 1, z * tile + 1, tile - 2, tile - 2);
			}
		}
		// Center emblem ring
		ctx.beginPath();
		ctx.arc(size / 2, size / 2, tile * 2.1, 0, Math.PI * 2);
		ctx.strokeStyle = "rgba(0, 217, 255, 0.65)";
		ctx.lineWidth = 6;
		ctx.stroke();

		ctx.beginPath();
		ctx.arc(size / 2, size / 2, tile * 0.45, 0, Math.PI * 2);
		ctx.fillStyle = "rgba(0, 217, 255, 0.35)";
		ctx.fill();
	}
	const texture = new THREE.CanvasTexture(canvas);
	texture.colorSpace = THREE.SRGBColorSpace;
	texture.anisotropy = 4;
	return texture;
}

function createSkyTexture(): THREE.CanvasTexture {
	const canvas = document.createElement("canvas");
	canvas.width = 64;
	canvas.height = 512;
	const ctx = canvas.getContext("2d");
	if (ctx !== null) {
		const grad = ctx.createLinearGradient(0, 0, 0, 512);
		grad.addColorStop(0.0, "#09132b");
		grad.addColorStop(0.45, "#152b52");
		grad.addColorStop(0.75, "#244776");
		grad.addColorStop(1.0, "#10203a");
		ctx.fillStyle = grad;
		ctx.fillRect(0, 0, 64, 512);
	}
	const tex = new THREE.CanvasTexture(canvas);
	tex.colorSpace = THREE.SRGBColorSpace;
	return tex;
}

function createLabelSprite(text: string, accentHex: number): THREE.Sprite {
	const canvas = document.createElement("canvas");
	canvas.width = 320;
	canvas.height = 72;
	const ctx = canvas.getContext("2d");
	if (ctx !== null) {
		const colorStr = `#${accentHex.toString(16).padStart(6, "0")}`;
		ctx.clearRect(0, 0, canvas.width, canvas.height);
		ctx.fillStyle = "rgba(8, 16, 34, 0.82)";
		ctx.strokeStyle = colorStr;
		ctx.lineWidth = 4;
		const r = 18;
		ctx.beginPath();
		ctx.moveTo(10 + r, 10);
		ctx.lineTo(310 - r, 10);
		ctx.quadraticCurveTo(310, 10, 310, 10 + r);
		ctx.lineTo(310, 62 - r);
		ctx.quadraticCurveTo(310, 62, 310 - r, 62);
		ctx.lineTo(10 + r, 62);
		ctx.quadraticCurveTo(10, 62, 10, 62 - r);
		ctx.lineTo(10, 10 + r);
		ctx.quadraticCurveTo(10, 10, 10 + r, 10);
		ctx.closePath();
		ctx.fill();
		ctx.stroke();

		ctx.fillStyle = "#f2f8ff";
		ctx.font = "bold 24px Inter, system-ui, sans-serif";
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 1);
	}
	const tex = new THREE.CanvasTexture(canvas);
	tex.colorSpace = THREE.SRGBColorSpace;
	const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
	const sprite = new THREE.Sprite(mat);
	sprite.scale.set(2.1, 0.48, 1);
	sprite.position.set(0, 2.35, 0);
	sprite.renderOrder = 10;
	return sprite;
}

function createAvatarRig(colorIndex: number, label: string): AvatarRig {
	const hex = AVATAR_PALETTE_HEX[colorIndex % AVATAR_PALETTE_HEX.length] ?? 0x00e5ff;
	const root = new THREE.Group();
	const bodyGroup = new THREE.Group();
	root.add(bodyGroup);

	const bodyMat = new THREE.MeshStandardMaterial({
		color: hex,
		roughness: 0.32,
		metalness: 0.25,
		emissive: hex,
		emissiveIntensity: 0.16,
	});
	const darkMat = new THREE.MeshStandardMaterial({ color: 0x121d33, roughness: 0.5, metalness: 0.4 });
	const visorMat = new THREE.MeshStandardMaterial({
		color: 0xffffff,
		emissive: hex,
		emissiveIntensity: 0.9,
		roughness: 0.15,
	});

	// Torso capsule
	const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.34, 0.52, 6, 12), bodyMat);
	torso.position.y = 0.78;
	torso.castShadow = true;
	torso.receiveShadow = true;
	bodyGroup.add(torso);

	// Backpack thruster accent
	const pack = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.44, 0.22), darkMat);
	pack.position.set(0, 0.82, 0.3);
	pack.castShadow = true;
	bodyGroup.add(pack);

	// Articulated head + forward visor (-Z is forward!)
	const headGroup = new THREE.Group();
	headGroup.position.set(0, 1.46, 0);
	bodyGroup.add(headGroup);

	const helmet = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.44, 0.52), bodyMat);
	helmet.castShadow = true;
	headGroup.add(helmet);

	const visor = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.16, 0.1), visorMat);
	visor.position.set(0, 0.02, -0.25);
	headGroup.add(visor);

	// Emitter nose barrel for clear facing direction
	const emitter = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, 0.24, 8), darkMat);
	emitter.rotation.x = Math.PI / 2;
	emitter.position.set(0.28, -0.24, -0.35);
	headGroup.add(emitter);

	// Ground indicator ring
	const ringMat = new THREE.MeshBasicMaterial({
		color: hex,
		side: THREE.DoubleSide,
		transparent: true,
		opacity: 0.72,
	});
	const ring = new THREE.Mesh(new THREE.RingGeometry(0.45, 0.6, 24), ringMat);
	ring.rotation.x = -Math.PI / 2;
	ring.position.y = 0.03;
	root.add(ring);

	const labelSprite = createLabelSprite(label, hex);
	root.add(labelSprite);

	return {
		root,
		bodyGroup,
		headGroup,
		ring,
		bodyMat,
		visorMat,
		ringMat,
		labelSprite,
		labelText: label,
		colorIndex,
	};
}

function updateAvatarRig(rig: AvatarRig, pose: AvatarRenderPose): void {
	rig.root.position.set(pose.x, pose.y, pose.z);
	rig.bodyGroup.rotation.y = pose.yaw;
	rig.headGroup.rotation.x = pose.pitch * 0.75;
	const bob = pose.grounded ? Math.abs(Math.sin(pose.bobPhase)) * 0.09 : 0.06;
	rig.bodyGroup.position.y = bob;
	// Ground shadow ring stays projected on the floor even when jumping
	rig.ring.position.y = Math.max(0.03, 0.03 - pose.y);
	const ringScale = Math.max(0.55, 1 - pose.y * 0.12);
	rig.ring.scale.set(ringScale, ringScale, 1);

	if (rig.colorIndex !== pose.colorIndex || rig.labelText !== pose.label) {
		const hex = AVATAR_PALETTE_HEX[pose.colorIndex % AVATAR_PALETTE_HEX.length] ?? 0x00e5ff;
		rig.bodyMat.color.setHex(hex);
		rig.bodyMat.emissive.setHex(hex);
		rig.visorMat.emissive.setHex(hex);
		rig.ringMat.color.setHex(hex);
		rig.root.remove(rig.labelSprite);
		rig.labelSprite.material.map?.dispose();
		rig.labelSprite.material.dispose();
		rig.labelSprite = createLabelSprite(pose.label, hex);
		rig.root.add(rig.labelSprite);
		rig.labelText = pose.label;
		rig.colorIndex = pose.colorIndex;
	}
}

function createRenderer(canvas: HTMLCanvasElement): THREE.WebGLRenderer | undefined {
	const attempts: THREE.WebGLRendererParameters[] = [
		{ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true, powerPreference: "high-performance" },
		{ canvas, antialias: false, alpha: false, preserveDrawingBuffer: true },
	];
	for (const params of attempts) {
		try {
			const renderer = new THREE.WebGLRenderer(params);
			renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
			renderer.setSize(window.innerWidth, window.innerHeight, false);
			renderer.toneMapping = THREE.ACESFilmicToneMapping;
			renderer.toneMappingExposure = 1.15;
			renderer.shadowMap.enabled = true;
			renderer.shadowMap.type = THREE.PCFSoftShadowMap;
			return renderer;
		} catch {
			// Try fallback parameters
		}
	}
	return undefined;
}

/**
 * Creates the Three.js 3D Arena scene controller attached to `canvas`.
 * @param canvas - Full-viewport canvas element.
 * @returns Scene controller.
 */
export function createArenaScene(canvas: HTMLCanvasElement): ArenaSceneController {
	const renderer = createRenderer(canvas);
	const scene = new THREE.Scene();
	const volume = new THREE.Group();
	const sphere = new THREE.Mesh(
		new THREE.SphereGeometry(1, 24, 12),
		new THREE.MeshBasicMaterial({
			color: 0x5beaff,
			wireframe: true,
			transparent: true,
			opacity: 0.11,
			depthWrite: false,
		})
	);
	const ring = (opacity: number): THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial> => {
		const mesh = new THREE.Mesh(
			new THREE.RingGeometry(0.994, 1, 128),
			new THREE.MeshBasicMaterial({
				color: 0x5beaff,
				transparent: true,
				opacity,
				depthWrite: false,
				side: THREE.DoubleSide,
			})
		);
		mesh.rotation.x = -Math.PI / 2;
		mesh.position.y = 0.045;
		return mesh;
	};
	const inner = ring(0.8),
		outer = ring(0.32);
	volume.add(sphere, inner, outer);
	scene.add(volume);
	scene.background = new THREE.Color(0x0f1e3d);
	scene.fog = new THREE.FogExp2(0x132645, 0.0155);

	const camera = new THREE.PerspectiveCamera(58, window.innerWidth / Math.max(1, window.innerHeight), 0.1, 180);
	camera.position.set(0, 9, 13);
	camera.lookAt(0, 1, 0);

	// Sky dome
	const skyMesh = new THREE.Mesh(
		new THREE.SphereGeometry(95, 24, 16),
		new THREE.MeshBasicMaterial({ map: createSkyTexture(), side: THREE.BackSide, fog: false })
	);
	scene.add(skyMesh);

	// Lighting
	const hemiLight = new THREE.HemisphereLight(0xbbe9ff, 0x1a2840, 1.25);
	scene.add(hemiLight);

	const sunLight = new THREE.DirectionalLight(0xfff1d6, 1.85);
	sunLight.position.set(16, 28, 14);
	sunLight.castShadow = true;
	sunLight.shadow.mapSize.set(1024, 1024);
	sunLight.shadow.camera.near = 2;
	sunLight.shadow.camera.far = 70;
	const shadowExtent = 16;
	sunLight.shadow.camera.left = -shadowExtent;
	sunLight.shadow.camera.right = shadowExtent;
	sunLight.shadow.camera.top = shadowExtent;
	sunLight.shadow.camera.bottom = -shadowExtent;
	scene.add(sunLight);

	const rimLight = new THREE.DirectionalLight(0x33d6ff, 0.72);
	rimLight.position.set(-18, 14, -16);
	scene.add(rimLight);

	// Arena floor slab
	const floorGeo = new THREE.BoxGeometry(ARENA_GRID_SIZE, 0.6, ARENA_GRID_SIZE);
	const floorTex = createFloorTexture();
	const floorSideMat = new THREE.MeshStandardMaterial({ color: 0x0e192e, roughness: 0.7, metalness: 0.3 });
	const floorTopMat = new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.42, metalness: 0.18 });
	const floorMesh = new THREE.Mesh(floorGeo, [
		floorSideMat,
		floorSideMat,
		floorTopMat,
		floorSideMat,
		floorSideMat,
		floorSideMat,
	]);
	floorMesh.position.y = -0.3;
	floorMesh.receiveShadow = true;
	scene.add(floorMesh);

	// Glowing perimeter frame & 4 corner obelisks
	const trimMat = new THREE.MeshStandardMaterial({
		color: 0x16294a,
		emissive: 0x0088cc,
		emissiveIntensity: 0.32,
		roughness: 0.35,
		metalness: 0.5,
	});
	const wallSegments: [number, number, number, number][] = [
		[0, -ARENA_HALF_EXTENT - 0.25, ARENA_GRID_SIZE + 0.9, 0.4],
		[0, ARENA_HALF_EXTENT + 0.25, ARENA_GRID_SIZE + 0.9, 0.4],
		[-ARENA_HALF_EXTENT - 0.25, 0, 0.4, ARENA_GRID_SIZE],
		[ARENA_HALF_EXTENT + 0.25, 0, 0.4, ARENA_GRID_SIZE],
	];
	for (const [wx, wz, sx, sz] of wallSegments) {
		const wall = new THREE.Mesh(new THREE.BoxGeometry(sx, 0.55, sz), trimMat);
		wall.position.set(wx, 0.275, wz);
		wall.receiveShadow = true;
		wall.castShadow = true;
		scene.add(wall);
	}

	const cornerHalos: THREE.Mesh[] = [];
	const pillarMat = new THREE.MeshStandardMaterial({ color: 0x1d345c, roughness: 0.3, metalness: 0.55 });
	const haloMat = new THREE.MeshBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0.85 });
	for (const sx of [-1, 1]) {
		for (const sz of [-1, 1]) {
			const px = sx * (ARENA_HALF_EXTENT + 0.3);
			const pz = sz * (ARENA_HALF_EXTENT + 0.3);
			const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.52, 4.4, 6), pillarMat);
			pillar.position.set(px, 2.2, pz);
			pillar.castShadow = true;
			scene.add(pillar);

			const halo = new THREE.Mesh(new THREE.TorusGeometry(0.62, 0.06, 8, 24), haloMat);
			halo.position.set(px, 4.75, pz);
			halo.rotation.x = Math.PI / 2;
			scene.add(halo);
			cornerHalos.push(halo);
		}
	}

	// Raycast ghost preview cube
	const ghostMat = new THREE.MeshBasicMaterial({
		color: 0x00d9ff,
		transparent: true,
		opacity: 0.36,
		depthWrite: false,
	});
	const ghostMesh = new THREE.Mesh(new THREE.BoxGeometry(0.95, 1.0, 0.95), ghostMat);
	const ghostEdges = new THREE.LineSegments(
		new THREE.EdgesGeometry(new THREE.BoxGeometry(0.96, 1.01, 0.96)),
		new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 })
	);
	ghostMesh.add(ghostEdges);
	ghostMesh.visible = false;
	scene.add(ghostMesh);

	// Durable blocks container
	const blocksGroup = new THREE.Group();
	scene.add(blocksGroup);
	const blockVisuals = new Map<string, BlockVisual>();
	const blockMaterials = new Map<ArenaBlockStyle, THREE.MeshStandardMaterial>();
	for (const spec of Object.values(ARENA_STYLE_SPECS)) {
		blockMaterials.set(
			spec.style,
			new THREE.MeshStandardMaterial({
				color: spec.colorHex,
				emissive: spec.emissiveHex,
				emissiveIntensity: 0.55,
				roughness: 0.28,
				metalness: 0.22,
			})
		);
	}
	const blockEdgeMat = new THREE.LineBasicMaterial({ color: 0xe6f8ff, transparent: true, opacity: 0.45 });
	const unitBoxGeo = new THREE.BoxGeometry(0.92, 1, 0.92);
	const unitBoxEdgesGeo = new THREE.EdgesGeometry(unitBoxGeo);
	const beaconCrystalGeo = new THREE.OctahedronGeometry(0.32, 0);
	const beaconHaloGeo = new THREE.TorusGeometry(0.45, 0.04, 8, 20);

	// Avatars
	const localRig = createAvatarRig(0, "YOU");
	scene.add(localRig.root);
	const remoteRigs = new Map<string, AvatarRig>();

	// Ephemeral pulse beams
	const pulsesGroup = new THREE.Group();
	scene.add(pulsesGroup);
	const activePulses: ActivePulseVisual[] = [];

	// Raycaster + reusable plane
	const raycaster = new THREE.Raycaster();
	const floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
	const ndc = new THREE.Vector2();

	let cameraMode: CameraMode = "chase";
	let lastLocalPose: AvatarRenderPose = {
		x: 0,
		y: 0,
		z: 2,
		yaw: 0,
		pitch: -0.2,
		bobPhase: 0,
		grounded: true,
		colorIndex: 0,
		label: "YOU",
	};
	const smoothedCamPos = new THREE.Vector3(0, 7, 10);
	const smoothedCamLook = new THREE.Vector3(0, 1, 0);

	const disposeBlockVisual = (visual: BlockVisual): void => {
		blocksGroup.remove(visual.group);
		visual.group.traverse((obj) => {
			if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments) {
				if (
					obj.geometry !== unitBoxGeo &&
					obj.geometry !== unitBoxEdgesGeo &&
					obj.geometry !== beaconCrystalGeo &&
					obj.geometry !== beaconHaloGeo
				) {
					obj.geometry.dispose();
				}
			}
		});
	};

	const buildBlockVisual = (block: ArenaVoxelBlock): BlockVisual => {
		const group = new THREE.Group();
		const { wx, wz } = gridCellToWorld(block.x, block.z);
		group.position.set(wx, 0, wz);
		const fallbackMat = blockMaterials.get("cyan");
		const mat = blockMaterials.get(block.style) ?? fallbackMat;
		if (mat === undefined) throw new Error("missing arena block material");
		const mesh = new THREE.Mesh(unitBoxGeo, mat);
		mesh.scale.y = block.height;
		mesh.position.y = block.height / 2;
		mesh.castShadow = true;
		mesh.receiveShadow = true;
		group.add(mesh);

		const edges = new THREE.LineSegments(unitBoxEdgesGeo, blockEdgeMat);
		edges.scale.y = block.height;
		edges.position.y = block.height / 2;
		group.add(edges);

		let beaconCrystal: THREE.Mesh | undefined;
		let beaconHalo: THREE.Mesh | undefined;
		if (block.style === "beacon") {
			beaconCrystal = new THREE.Mesh(beaconCrystalGeo, mat);
			beaconCrystal.position.y = block.height + 0.65;
			group.add(beaconCrystal);
			beaconHalo = new THREE.Mesh(beaconHaloGeo, haloMat);
			beaconHalo.rotation.x = Math.PI / 2;
			beaconHalo.position.y = block.height + 0.65;
			group.add(beaconHalo);
		}
		blocksGroup.add(group);
		return { group, beaconCrystal, beaconHalo, key: `${block.style}:${block.height}` };
	};

	return {
		webglReady: renderer !== undefined,
		setCameraMode(mode: CameraMode): void {
			cameraMode = mode;
		},
		getCameraMode(): CameraMode {
			return cameraMode;
		},
		syncDurableBlocks(blocks: readonly ArenaVoxelBlock[]): void {
			const nextIds = new Set<string>();
			for (const block of blocks) {
				nextIds.add(block.id);
				const key = `${block.style}:${block.height}`;
				const existing = blockVisuals.get(block.id);
				if (existing !== undefined && existing.key === key) continue;
				if (existing !== undefined) disposeBlockVisual(existing);
				blockVisuals.set(block.id, buildBlockVisual(block));
			}
			for (const [id, visual] of blockVisuals) {
				if (!nextIds.has(id)) {
					disposeBlockVisual(visual);
					blockVisuals.delete(id);
				}
			}
		},
		updateLocalAvatar(pose: AvatarRenderPose): void {
			lastLocalPose = pose;
			updateAvatarRig(localRig, pose);
		},
		updateAoi(sub, visible): void {
			volume.visible = visible;
			volume.position.set(sub.x, 0, sub.z);
			sphere.position.y = sub.y;
			sphere.scale.setScalar(sub.enterRadius);
			inner.scale.setScalar(sub.enterRadius);
			outer.scale.setScalar(sub.exitRadius);
		},
		isRemoteVisible: (id) => remoteRigs.has(id),
		updateRemoteAvatars(poses: ReadonlyMap<string, AvatarRenderPose>): void {
			for (const [peerId, pose] of poses) {
				let rig = remoteRigs.get(peerId);
				if (rig === undefined) {
					rig = createAvatarRig(pose.colorIndex, pose.label);
					scene.add(rig.root);
					remoteRigs.set(peerId, rig);
				}
				updateAvatarRig(rig, pose);
			}
			for (const [peerId, rig] of remoteRigs) {
				if (!poses.has(peerId)) {
					scene.remove(rig.root);
					rig.root.traverse((obj) => {
						if (obj instanceof THREE.Mesh) {
							obj.geometry.dispose();
							obj.material.dispose();
						}
					});
					rig.labelSprite.material.map?.dispose();
					rig.labelSprite.material.dispose();
					remoteRigs.delete(peerId);
				}
			}
		},
		setHoverCell(cell, style, existingHeight): void {
			if (cell === undefined) {
				ghostMesh.visible = false;
				return;
			}
			const { wx, wz } = gridCellToWorld(cell.x, cell.z);
			const previewHeight = existingHeight >= 4 ? 1 : existingHeight + 1;
			ghostMesh.position.set(wx, previewHeight - 0.5, wz);
			ghostMat.color.setHex(ARENA_STYLE_SPECS[style].colorHex);
			ghostMesh.visible = true;
		},
		raycastFloor(
			clientX: number,
			clientY: number
		): Readonly<{ cell: Readonly<{ x: number; z: number }>; point: THREE.Vector3 }> | undefined {
			const rect = canvas.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0) return undefined;
			ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
			ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
			raycaster.setFromCamera(ndc, camera);
			const hit = new THREE.Vector3();
			if (!raycaster.ray.intersectPlane(floorPlane, hit)) return undefined;
			const cell = worldToGridCell(hit.x, hit.z);
			if (cell === undefined) return undefined;
			return { cell, point: hit };
		},
		raycastAimPoint(origin: THREE.Vector3, direction: THREE.Vector3): THREE.Vector3 {
			raycaster.set(origin, direction.clone().normalize());
			raycaster.far = 28;
			const blockHits = raycaster.intersectObjects(blocksGroup.children, true);
			const firstHit = blockHits[0];
			if (firstHit !== undefined) return firstHit.point.clone();
			const floorHit = new THREE.Vector3();
			if (raycaster.ray.intersectPlane(floorPlane, floorHit) && floorHit.distanceTo(origin) < 28) {
				return floorHit;
			}
			return origin.clone().addScaledVector(direction.clone().normalize(), 18);
		},
		spawnPulse(pulse: PulseVisualInput): void {
			const hex = AVATAR_PALETTE_HEX[pulse.colorIndex % AVATAR_PALETTE_HEX.length] ?? 0x00e5ff;
			const start = new THREE.Vector3(pulse.originX, pulse.originY, pulse.originZ);
			const end = new THREE.Vector3(pulse.hitX, pulse.hitY, pulse.hitZ);
			const delta = end.clone().sub(start);
			const length = Math.max(0.15, delta.length());
			const group = new THREE.Group();

			const beamMat = new THREE.MeshBasicMaterial({
				color: hex,
				transparent: true,
				opacity: 0.95,
			});
			const radius = 0.055 * Math.sqrt(Math.max(0.5, pulse.power));
			const beamGeo = new THREE.CylinderGeometry(radius, radius * 1.4, length, 8);
			const beamMesh = new THREE.Mesh(beamGeo, beamMat);
			beamMesh.position.copy(start).addScaledVector(delta, 0.5);
			beamMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), delta.clone().normalize());
			group.add(beamMesh);

			// Impact ring
			const ringMat = new THREE.MeshBasicMaterial({
				color: hex,
				side: THREE.DoubleSide,
				transparent: true,
				opacity: 0.9,
			});
			const ringMesh = new THREE.Mesh(new THREE.RingGeometry(0.12, 0.26, 18), ringMat);
			ringMesh.position.copy(end);
			ringMesh.position.y = Math.max(0.06, end.y);
			ringMesh.rotation.x = -Math.PI / 2;
			group.add(ringMesh);

			// Spark burst particles
			const sparkMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 1 });
			const sparks: { mesh: THREE.Mesh; vel: THREE.Vector3 }[] = [];
			const sparkGeo = new THREE.BoxGeometry(0.11, 0.11, 0.11);
			for (let i = 0; i < 8; i += 1) {
				const angle = (i / 8) * Math.PI * 2 + (pulse.originX + pulse.hitZ);
				const speed = 2.6 + (i % 3) * 1.1;
				const mesh = new THREE.Mesh(sparkGeo, sparkMat);
				mesh.position.copy(end);
				group.add(mesh);
				sparks.push({
					mesh,
					vel: new THREE.Vector3(Math.cos(angle) * speed, 2.2 + (i % 2) * 1.4, Math.sin(angle) * speed),
				});
			}

			pulsesGroup.add(group);
			activePulses.push({
				group,
				beamMat,
				ringMesh,
				ringMat,
				sparks,
				sparkMat,
				createdAtMs: performance.now(),
				durationMs: pulse.durationMs,
			});
		},
		render(nowMs: number, dtSeconds: number): void {
			const dt = Math.max(0.001, Math.min(0.1, dtSeconds));

			// Animate corner halos & beacon spires
			for (let i = 0; i < cornerHalos.length; i += 1) {
				const halo = cornerHalos[i];
				if (halo !== undefined) {
					halo.rotation.z = nowMs * 0.0011 * (i % 2 === 0 ? 1 : -1);
					halo.position.y = 4.75 + Math.sin(nowMs * 0.002 + i) * 0.18;
				}
			}
			for (const visual of blockVisuals.values()) {
				if (visual.beaconCrystal !== undefined) {
					visual.beaconCrystal.rotation.y = nowMs * 0.0025;
					visual.beaconCrystal.rotation.x = Math.sin(nowMs * 0.0018) * 0.35;
				}
				if (visual.beaconHalo !== undefined) {
					const s = 0.85 + Math.sin(nowMs * 0.004) * 0.18;
					visual.beaconHalo.scale.set(s, s, 1);
				}
			}

			// Animate & retire ephemeral pulse tracers
			for (let i = activePulses.length - 1; i >= 0; i -= 1) {
				const p = activePulses[i];
				if (p === undefined) continue;
				const t = (nowMs - p.createdAtMs) / p.durationMs;
				if (t >= 1) {
					pulsesGroup.remove(p.group);
					p.beamMat.dispose();
					p.ringMat.dispose();
					p.sparkMat.dispose();
					activePulses.splice(i, 1);
					continue;
				}
				const fade = 1 - t;
				p.beamMat.opacity = fade * 0.95;
				p.ringMat.opacity = fade * 0.85;
				const ringExpand = 1 + t * 3.8;
				p.ringMesh.scale.set(ringExpand, ringExpand, 1);
				p.sparkMat.opacity = fade;
				for (const spark of p.sparks) {
					spark.mesh.position.addScaledVector(spark.vel, dt);
					spark.vel.y -= 9.5 * dt;
					spark.mesh.rotation.x += 8 * dt;
					spark.mesh.rotation.y += 6 * dt;
				}
			}

			// Smooth camera follow
			const targetPos = new THREE.Vector3();
			const targetLook = new THREE.Vector3();
			if (cameraMode === "overview") {
				targetPos.set(lastLocalPose.x * 0.35, 19.5, lastLocalPose.z * 0.35 + 16.5);
				targetLook.set(lastLocalPose.x * 0.35, 0.5, lastLocalPose.z * 0.35 - 0.5);
			} else {
				const dist = 7.4;
				const elev = Math.max(2.6, 4.4 - lastLocalPose.pitch * 3.2);
				targetPos.set(
					lastLocalPose.x + Math.sin(lastLocalPose.yaw) * dist,
					lastLocalPose.y + elev,
					lastLocalPose.z + Math.cos(lastLocalPose.yaw) * dist
				);
				targetLook.set(
					lastLocalPose.x - Math.sin(lastLocalPose.yaw) * 3.2,
					lastLocalPose.y + 1.35 + lastLocalPose.pitch * 2.2,
					lastLocalPose.z - Math.cos(lastLocalPose.yaw) * 3.2
				);
			}
			const camAlpha = 1 - Math.exp(-10 * dt);
			smoothedCamPos.lerp(targetPos, camAlpha);
			smoothedCamLook.lerp(targetLook, camAlpha);
			camera.position.copy(smoothedCamPos);
			camera.lookAt(smoothedCamLook);

			renderer?.render(scene, camera);
		},
		resize(): void {
			if (renderer === undefined) return;
			const w = window.innerWidth;
			const h = Math.max(1, window.innerHeight);
			camera.aspect = w / h;
			camera.updateProjectionMatrix();
			renderer.setSize(w, h, false);
		},
		dispose(): void {
			for (const visual of blockVisuals.values()) disposeBlockVisual(visual);
			blockVisuals.clear();
			for (const mat of blockMaterials.values()) mat.dispose();
			blockEdgeMat.dispose();
			unitBoxGeo.dispose();
			unitBoxEdgesGeo.dispose();
			beaconCrystalGeo.dispose();
			beaconHaloGeo.dispose();
			for (const mesh of [sphere, inner, outer]) {
				mesh.geometry.dispose();
				mesh.material.dispose();
			}
			floorTex.dispose();
			renderer?.dispose();
		},
	};
}
