interface ProjectionBlock {
	first: number;
	max: string;
	slots: ProjectionSlot[];
}
interface ProjectionSlot {
	readonly digest: string;
	block: ProjectionBlock;
	offset: number;
}

/** Insertion-only variable-size leaves. Order is Kahn's order, not global hash order. */
class ProjectionRanks {
	private flat: string[] = [];
	private blocked = false;
	private readonly byDigest = new IntrinsicMap<string, ProjectionSlot | number>();
	private readonly blocks: ProjectionBlock[] = [{ first: 0, max: "", slots: [] }];
	length = 0;

	constructor(digests: readonly string[]) {
		for (const digest of digests) this.insertAfter(this.length - 1, digest);
	}

	rank(digest: string): number | undefined {
		const slot = ReflectApply(MapPrototypeGet, this.byDigest, [digest]) as ProjectionSlot | number | undefined;
		if (typeof slot === "number") return slot;
		return slot === undefined ? undefined : slot.block.first + slot.offset;
	}

	snapshot(): string[] {
		return [...this.flat];
	}

	insertAfter(lastDependency: number, digest: string): void {
		if (!this.blocked) {
			let at = lastDependency + 1;
			while (at < this.length && (this.flat[at] as string) < digest) at++;
			// Small rank shifts do not justify slot allocation. Promote once on the first wide shift.
			if (this.length - at < 96) {
				if (at === this.length) this.flat.push(digest);
				else this.flat.splice(at, 0, digest);
				this.length++;
				for (let j = at; j < this.length; j++) ReflectApply(MapPrototypeSet, this.byDigest, [this.flat[j], j]);
				return;
			}
			const previous = this.flat;
			this.flat = [];
			this.length = 0;
			this.blocked = true;
			for (const old of previous) this.insertAfter(this.length - 1, old);
		}
		const blocks = this.blocks;
		let i = blocks.length - 1;
		let block = blocks[i] as ProjectionBlock;
		let at = block.slots.length;
		const min = lastDependency + 1;
		if (min !== this.length) {
			// Skip a whole leaf iff it is before min or every key is smaller.
			i = 0;
			for (; i < blocks.length; i++) {
				block = blocks[i] as ProjectionBlock;
				if (block.first + block.slots.length <= min || block.max < digest) continue;
				at = Math.max(0, min - block.first);
				while (at < block.slots.length && (block.slots[at] as ProjectionSlot).digest < digest) at++;
				if (at < block.slots.length) break;
			}
			if (i === blocks.length) {
				i--;
				block = blocks[i] as ProjectionBlock;
				at = block.slots.length;
			}
		}
		if (at === block.slots.length && at >= 96 && i + 1 === blocks.length) {
			block = { first: this.length, max: "", slots: [] };
			blocks.push(block);
			i++;
			at = 0;
		}
		// The room can materialize on every out-of-order insertion. Keep native bulk copies cheap.
		if (block.first + at === this.length) this.flat.push(digest);
		else this.flat.splice(block.first + at, 0, digest);
		const slot = { digest, block, offset: at };
		ReflectApply(MapPrototypeSet, this.byDigest, [digest, slot]);
		if (at === block.slots.length) block.slots.push(slot);
		else block.slots.splice(at, 0, slot);
		if (digest > block.max) block.max = digest;
		this.length++;
		for (let j = at + 1; j < block.slots.length; j++) (block.slots[j] as ProjectionSlot).offset = j;
		for (let j = i + 1; j < blocks.length; j++) (blocks[j] as ProjectionBlock).first++;
		if (block.slots.length <= 96) return;

		const right: ProjectionBlock = { first: block.first + 48, max: "", slots: block.slots.splice(48) };
		blocks.splice(i + 1, 0, right);
		block.max = "";
		for (const item of block.slots) if (item.digest > block.max) block.max = item.digest;
		for (let j = 0; j < right.slots.length; j++) {
			const item = right.slots[j] as ProjectionSlot;
			item.block = right;
			item.offset = j;
			if (item.digest > right.max) right.max = item.digest;
		}
	}
}
