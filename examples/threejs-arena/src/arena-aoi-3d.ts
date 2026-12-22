import {
	ARENA_POSE_FRAME_BYTES,
	ARENA_PULSE_FRAME_BYTES,
	type ArenaAoiSubscription,
	type ArenaPulsePayload,
} from "./arena-codec";

type Point = Pick<ArenaAoiSubscription, "x" | "y" | "z">;
type Cell = [number, number, number];

export function cellOf(p: Point, size: number): Cell {
	return [Math.floor(p.x / size), Math.floor(p.y / size), Math.floor(p.z / size)];
}

function distanceSq(a: Point, b: Point, vertical = true): number {
	return (a.x - b.x) ** 2 + (vertical ? (a.y - b.y) ** 2 : 0) + (a.z - b.z) ** 2;
}

function bounds(s: ArenaAoiSubscription, size = s.cellSize): [Cell, Cell] {
	const corner = (r: number): Cell => cellOf({ x: s.x + r, y: s.y + r, z: s.z + r }, size);
	return [corner(-s.exitRadius), corner(s.exitRadius)];
}

function cellCount(lo: Cell, hi: Cell): number {
	return (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
}

/** Sparse grid for a single cell size. Scan occupied cells for large, mostly empty queries. */
export class ArenaGrid {
	private readonly cells = new Map<string, { cell: Cell; points: Map<string, Point> }>();
	constructor(readonly size: number) {}
	insert(id: string, p: Point): void {
		const cell = cellOf(p, this.size);
		const key = cell.join(",");
		let bucket = this.cells.get(key);
		if (!bucket) {
			bucket = { cell, points: new Map() };
			this.cells.set(key, bucket);
		}
		bucket.points.set(id, p);
	}
	private *candidates(s: ArenaAoiSubscription): Generator<Map<string, Point>> {
		const [lo, hi] = bounds(s, this.size);
		if (s.enabled && s.verticalFilter && cellCount(lo, hi) < this.cells.size) {
			for (let x = lo[0]; x <= hi[0]; x++) {
				for (let y = lo[1]; y <= hi[1]; y++) {
					for (let z = lo[2]; z <= hi[2]; z++) {
						const bucket = this.cells.get(`${x},${y},${z}`);
						if (bucket) yield bucket.points;
					}
				}
			}
			return;
		}
		for (const {
			cell: [x, y, z],
			points,
		} of this.cells.values()) {
			if (
				s.enabled &&
				(x < lo[0] || x > hi[0] || z < lo[2] || z > hi[2] || (s.verticalFilter && (y < lo[1] || y > hi[1])))
			)
				continue;
			yield points;
		}
	}
	select(s: ArenaAoiSubscription, previous: ReadonlySet<string>, observer: string): Set<string> {
		const matches: { id: string; d: number }[] = [];
		for (const points of this.candidates(s)) {
			for (const [id, p] of points) {
				if (id === observer) continue;
				const d = distanceSq(s, p, s.verticalFilter);
				if (!s.enabled || d <= (previous.has(id) ? s.exitRadius : s.enterRadius) ** 2) matches.push({ id, d });
			}
		}
		matches.sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		return new Set(matches.slice(0, s.enabled ? s.maxPeers : undefined).map((m) => m.id));
	}
}

export function intersects(s: ArenaAoiSubscription, p: Omit<ArenaPulsePayload, "kind">): boolean {
	if (!s.enabled) return true;
	const dx = p.hitX - p.originX,
		dy = s.verticalFilter ? p.hitY - p.originY : 0,
		dz = p.hitZ - p.originZ;
	const lengthSq = dx * dx + dy * dy + dz * dz;
	const t =
		lengthSq === 0
			? 0
			: Math.min(1, Math.max(0, ((s.x - p.originX) * dx + (s.y - p.originY) * dy + (s.z - p.originZ) * dz) / lengthSq));
	return (
		distanceSq(s, { x: p.originX + t * dx, y: p.originY + t * dy, z: p.originZ + t * dz }, s.verticalFilter) <=
		s.exitRadius ** 2
	);
}

export interface ArenaAoiTelemetry {
	readonly posesSent: number;
	readonly posesSuppressed: number;
	readonly posesReceived: number;
	readonly pulsesSent: number;
	readonly pulsesSuppressed: number;
	readonly subscriptionsSent: number;
	readonly subscriptionsReceived: number;
	readonly bytesSaved: number;
	readonly localCell: Cell;
	readonly subscribedCellCount: number;
	readonly inAoiPeers: number;
	readonly culledPeers: number;
	readonly enabled: boolean;
	readonly enterRadius: number;
	readonly exitRadius: number;
}

/** Each peer advertises its position even when its pose stream is suppressed. */
export class ArenaAoi {
	enabled = true;
	radius = 12;
	private readonly subscriptions = new Map<string, { sub: ArenaAoiSubscription; received: number }>();
	private readonly selections = new Map<string, Set<string>>();
	private targets = new Set<string>();
	private readonly positions = new Map<string, Point>();
	private last?: ArenaAoiSubscription;
	private lastTime = 0;
	private binding = "";
	private sequence = 0;
	private counters = {
		posesSent: 0,
		posesSuppressed: 0,
		posesReceived: 0,
		pulsesSent: 0,
		pulsesSuppressed: 0,
		subscriptionsSent: 0,
		subscriptionsReceived: 0,
	};

	local(p: Point): ArenaAoiSubscription {
		return {
			kind: "aoi-sub",
			x: Math.fround(p.x),
			y: Math.fround(p.y),
			z: Math.fround(p.z),
			enabled: this.enabled,
			verticalFilter: true,
			enterRadius: this.radius,
			exitRadius: this.radius + 1.5,
			cellSize: 4,
			maxPeers: 32,
			seq: this.sequence,
			sentAtMs: 0,
		};
	}

	receive(id: string, sub: ArenaAoiSubscription, now: number): void {
		this.positions.set(id, sub);
		this.subscriptions.set(id, { sub, received: now });
		this.counters.subscriptionsReceived++;
	}

	receivePose(id: string, point: Point): void {
		this.positions.set(id, point);
		this.counters.posesReceived++;
	}

	announcement(s: ArenaAoiSubscription, now: number, binding: string, peers: number): ArenaAoiSubscription | undefined {
		const last = this.last;
		if (
			last &&
			binding === this.binding &&
			now - this.lastTime < 1000 &&
			last.enterRadius === s.enterRadius &&
			last.enabled === s.enabled &&
			distanceSq(last, s) <= 0.25 &&
			cellOf(last, s.cellSize).join() === cellOf(s, s.cellSize).join()
		)
			return undefined;
		this.binding = binding;
		this.lastTime = now;
		this.sequence = (this.sequence + 1) >>> 0;
		this.last = { ...s, seq: this.sequence, sentAtMs: Date.now() };
		this.counters.subscriptionsSent += peers;
		return this.last;
	}

	update(
		self: string,
		local: ArenaAoiSubscription,
		peers: readonly string[],
		now: number
	): { entered: boolean; visible: Set<string> } {
		for (const [id, entry] of this.subscriptions) {
			if (now - entry.received >= 5000) {
				this.subscriptions.delete(id);
				this.positions.delete(id);
				this.selections.delete(id);
			}
		}
		for (const id of this.positions.keys()) {
			if (!this.subscriptions.has(id) && !peers.includes(id)) this.positions.delete(id);
		}
		const grids = new Map<number, ArenaGrid>();
		const select = (id: string, s: ArenaAoiSubscription): Set<string> => {
			let grid = grids.get(s.cellSize);
			if (!grid) {
				grid = new ArenaGrid(s.cellSize);
				grid.insert(self, local);
				for (const peer of peers) {
					const point = this.positions.get(peer);
					if (point) grid.insert(peer, point);
				}
				grids.set(s.cellSize, grid);
			}
			const set = grid.select(s, this.selections.get(id) ?? new Set(), id);
			this.selections.set(id, set);
			return set;
		};
		const visible = select(self, local);
		const next = new Set<string>();
		let entered = false;
		for (const id of peers) {
			const entry = this.subscriptions.get(id);
			if (!entry && !this.positions.has(id)) visible.add(id);
			if (!entry || select(id, entry.sub).has(self)) {
				next.add(id);
				if (!this.targets.has(id)) entered = true;
			}
		}
		// Advertise sub-threshold crossings too. On exit we withhold the pose that
		// would otherwise tell the receiver to remove our avatar.
		if (entered || next.size !== this.targets.size) this.last = undefined;
		this.targets = next;
		return { entered, visible };
	}

	poseRecipients(total: number): string[] {
		this.counters.posesSent += this.targets.size;
		this.counters.posesSuppressed += total - this.targets.size;
		return [...this.targets];
	}

	pulseRecipients(peers: readonly string[], pulse: Omit<ArenaPulsePayload, "kind">): string[] {
		const targets = peers.filter((id) => {
			const entry = this.subscriptions.get(id);
			return !entry || intersects(entry.sub, pulse);
		});
		this.counters.pulsesSent += targets.length;
		this.counters.pulsesSuppressed += peers.length - targets.length;
		return targets;
	}

	telemetry(s: ArenaAoiSubscription, total: number, visible: number): ArenaAoiTelemetry {
		const [lo, hi] = bounds(s);
		return {
			...this.counters,
			bytesSaved:
				this.counters.posesSuppressed * ARENA_POSE_FRAME_BYTES +
				this.counters.pulsesSuppressed * ARENA_PULSE_FRAME_BYTES,
			localCell: cellOf(s, s.cellSize),
			subscribedCellCount: s.enabled ? cellCount(lo, hi) : 0,
			inAoiPeers: visible,
			culledPeers: total - visible,
			enabled: s.enabled,
			enterRadius: s.enterRadius,
			exitRadius: s.exitRadius,
		};
	}
}
