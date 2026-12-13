// Deliberately tiny, independent process: validates attribution on known ownership.
import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { getHeapSnapshot } from "node:v8";

const [path] = process.argv.slice(2);
assert.ok(path && globalThis.gc);
class GridExclusiveOwner {
	payload = new Uint8Array(128 * 1024);
}
class GridSharedOwner {
	payload;

	constructor(payload: Uint8Array) {
		this.payload = payload;
	}
}
class GridReleasedOwner {
	payload = new Uint8Array(64 * 1024);
}
class GridLiveWeakTarget {
	payload = new Uint8Array(32 * 1024);
}
class GridLiveKey {
	readonly live = true;
}
class GridDeadKey {
	readonly live = false;
}
class GridEphemeronValue {
	payload = new Uint8Array(64 * 1024);
}
class GridDeadEphemeronValue {
	key;
	payload = new Uint8Array(64 * 1024);

	constructor(key: GridDeadKey) {
		this.key = key;
	}
}

// Return from the allocation frame before GC so locals cannot retain the dead key.
function createHeapControl(): {
	exclusive: GridExclusiveOwner;
	shared: GridSharedOwner[];
	liveWeakTarget: GridLiveWeakTarget;
	liveWeakRef: WeakRef<GridLiveWeakTarget>;
	liveKey: GridLiveKey;
	weakMap: WeakMap<GridLiveKey | GridDeadKey, GridEphemeronValue>;
	weak: WeakRef<GridReleasedOwner>;
} {
	const exclusive = new GridExclusiveOwner();
	const bytes = new Uint8Array(256 * 1024);
	const shared = [new GridSharedOwner(bytes), new GridSharedOwner(bytes)];
	const liveWeakTarget = new GridLiveWeakTarget();
	const liveKey = new GridLiveKey();
	const weakMap = new WeakMap<GridLiveKey | GridDeadKey, GridEphemeronValue>([[liveKey, new GridEphemeronValue()]]);
	const deadKey = new GridDeadKey();
	weakMap.set(deadKey, new GridDeadEphemeronValue(deadKey));
	return {
		exclusive,
		shared,
		liveWeakTarget,
		liveWeakRef: new WeakRef(liveWeakTarget),
		liveKey,
		weakMap,
		weak: new WeakRef(new GridReleasedOwner()),
	};
}

Object.assign(globalThis, { gridHeapControl: createHeapControl() });
for (let turn = 0; turn < 3; turn++) {
	await new Promise<void>((resolve) => setImmediate(resolve));
	globalThis.gc();
}
await new Promise<void>((resolve, reject) => {
	const source = getHeapSnapshot();
	const destination = createWriteStream(path, { flags: "wx" });
	source.once("error", reject);
	destination.once("error", reject);
	destination.once("close", resolve);
	source.pipe(destination);
});
