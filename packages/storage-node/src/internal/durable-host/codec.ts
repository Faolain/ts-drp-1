/**
 * Value images for the durable host (durability E): what crosses between the JS thread and the
 * durable worker.
 *
 * Structured clone alone is not faithful to the stores' contracts: it runs getters, rejects
 * functions, drops frozenness, prototypes, enumerability and symbol keys, and keeps only an
 * Error's message. Every store input is captured by the store itself, which refuses accessors,
 * foreign prototypes, extra or symbol keys and non-enumerable fields WITHOUT running them. So an
 * input crosses as an image of its own property descriptors, taken without invoking any getter;
 * the worker rebuilds an object with the same shape (an accessor is rebuilt as an accessor that
 * throws), and the store's own capture then refuses exactly what it refuses today.
 *
 * Results cross the same way. A function inside a result (a capability's method) crosses as a
 * remote handle: the JS side rebuilds a function that calls it in the worker. An Error crosses as
 * its class name, message, stack, own fields, cause and aggregated errors, and is rebuilt on the
 * registered class's prototype so `instanceof` still holds.
 */

/** A reference inside an image: an inline primitive, or an index into the node table. */
export type ImageRef =
	| null
	| boolean
	| number
	| string
	| bigint
	| Readonly<{ u: 1 }> // undefined
	| Readonly<{ r: number }>; // node index

/** One own property: key, flags (1 enumerable, 2 writable, 4 configurable, 8 accessor) and value. */
export type ImageProperty = readonly [key: string, flags: number, value: ImageRef];

export type ImageNode =
	| Readonly<{ k: "o"; f: number; p: number; props: readonly ImageProperty[]; s: number }>
	| Readonly<{ k: "a"; f: number; items: readonly (ImageRef | Readonly<{ h: 1 }>)[]; props: readonly ImageProperty[] }>
	| Readonly<{ k: "u8"; b: Uint8Array; buffer: boolean }>
	| Readonly<{ k: "e"; c: string; name: string; message: string; stack?: string; props: readonly ImageProperty[] }>
	| Readonly<{ k: "fn"; h: number; home: number; f: number; props: readonly ImageProperty[] }>
	| Readonly<{ k: "ref"; h: number }>;

export interface Image {
	readonly root: ImageRef;
	readonly nodes: readonly ImageNode[];
}

/** Object flags. */
const FROZEN = 1,
	SEALED = 2,
	NON_EXTENSIBLE = 4;
/** Prototype kinds: 0 Object.prototype, 1 null, 2 any other (foreign). */
const PROTO_OBJECT = 0,
	PROTO_NULL = 1,
	PROTO_FOREIGN = 2;
/** Property flags. */
const ENUMERABLE = 1,
	WRITABLE = 2,
	CONFIGURABLE = 4,
	ACCESSOR = 8;

/** Hard bounds on one image (G21): a store input or result never comes near them. */
export const IMAGE_LIMITS = Object.freeze({ maxNodes: 1_000_000, maxDepth: 512 });

/** A callable identified by a handle. Its argument types belong to the originating store. */
export type ImageFunction = (...args: never[]) => unknown;

export interface EncodeHooks {
	/** A function found in the value: returns its handle (worker) or refuses (JS-side inputs: stub). */
	fn?(value: ImageFunction, home: object | undefined): number;
	/** An object that is a known remote capability on this side: returns its handle. */
	ref?(value: object): number | undefined;
}

export function isImageFunction(value: unknown): value is ImageFunction {
	return typeof value === "function";
}

function objectFlags(value: object): number {
	return (
		(Object.isFrozen(value) ? FROZEN : 0) |
		(Object.isSealed(value) ? SEALED : 0) |
		(Object.isExtensible(value) ? 0 : NON_EXTENSIBLE)
	);
}

function propertyFlags(descriptor: PropertyDescriptor): number {
	return (
		(descriptor.enumerable === true ? ENUMERABLE : 0) |
		(descriptor.writable === true ? WRITABLE : 0) |
		(descriptor.configurable === true ? CONFIGURABLE : 0) |
		("value" in descriptor ? 0 : ACCESSOR)
	);
}

/**
 * Images a value from its own property descriptors, never running a getter.
 * @param value - Any value a store method takes or returns.
 * @param hooks - How functions and known capabilities are referenced.
 * @returns The image; structured-cloneable.
 */
export function encodeImage(value: unknown, hooks: EncodeHooks = {}): Image {
	const nodes: ImageNode[] = [];
	const seen = new Map<object, number>();
	const encode = (item: unknown, depth: number, home: object | undefined): ImageRef => {
		if (item === undefined) return { u: 1 };
		if (
			item === null ||
			typeof item === "boolean" ||
			typeof item === "number" ||
			typeof item === "string" ||
			typeof item === "bigint"
		)
			return item;
		if (typeof item === "symbol") return { u: 1 }; // A symbol value has no cross-thread identity.
		const object = item as object;
		const known = seen.get(object);
		if (known !== undefined) return { r: known };
		if (depth > IMAGE_LIMITS.maxDepth || nodes.length >= IMAGE_LIMITS.maxNodes)
			throw new RangeError("DURABLE_IMAGE_LIMIT");
		const remote = hooks.ref?.(object);
		const index = nodes.length;
		seen.set(object, index);
		if (remote !== undefined) {
			nodes.push({ k: "ref", h: remote });
			return { r: index };
		}
		nodes.push({ k: "ref", h: -1 }); // placeholder until the node is complete
		const ownProperties = (target: object, skipIndices: boolean): ImageProperty[] => {
			const props: ImageProperty[] = [];
			for (const key of Reflect.ownKeys(target)) {
				if (typeof key === "symbol") continue;
				if (skipIndices && (key === "length" || String(Number(key) >>> 0) === key)) continue;
				const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
				if (descriptor === undefined) continue;
				const flags = propertyFlags(descriptor);
				props.push([key, flags, flags & ACCESSOR ? { u: 1 } : encode(descriptor.value, depth + 1, target)]);
			}
			return props;
		};
		let node: ImageNode;
		if (isImageFunction(item)) {
			const handle = hooks.fn?.(item, home) ?? -1;
			node = {
				k: "fn",
				h: handle,
				home: home === undefined ? -1 : (seen.get(home) ?? -1),
				f: objectFlags(item),
				props: ownProperties(item, false).filter(([key]) => key !== "length" && key !== "name" && key !== "prototype"),
			};
		} else if (item instanceof Uint8Array) {
			node = {
				k: "u8",
				b: Uint8Array.prototype.slice.call(item),
				buffer: typeof Buffer !== "undefined" && Buffer.isBuffer(item),
			};
		} else if (item instanceof Error) {
			node = {
				k: "e",
				c: item.constructor?.name ?? "Error",
				name: item.name,
				message: item.message,
				...(typeof item.stack === "string" ? { stack: item.stack } : {}),
				props: ownProperties(item, false).filter(([key]) => key !== "stack" && key !== "message"),
			};
		} else if (Array.isArray(item)) {
			const items: (ImageRef | Readonly<{ h: 1 }>)[] = [];
			for (let i = 0; i < item.length; i++) {
				const descriptor = Reflect.getOwnPropertyDescriptor(item, String(i));
				if (descriptor === undefined) items.push({ h: 1 });
				else if (!("value" in descriptor))
					items.push({ h: 1 }); // accessor element: refused by every capture
				else items.push(encode(descriptor.value, depth + 1, item));
			}
			node = { k: "a", f: objectFlags(item), items, props: ownProperties(item, true) };
		} else {
			const prototype: unknown = Reflect.getPrototypeOf(object);
			node = {
				k: "o",
				f: objectFlags(object),
				p: prototype === Object.prototype ? PROTO_OBJECT : prototype === null ? PROTO_NULL : PROTO_FOREIGN,
				props: ownProperties(object, false),
				s: Reflect.ownKeys(object).filter((key) => typeof key === "symbol").length,
			};
		}
		nodes[index] = node;
		return { r: index };
	};
	const root = encode(value, 0, undefined);
	return { root, nodes };
}

export interface DecodeHooks {
	/**
	 * Rebuilds a function from its handle; `home` is the decoded object it was found on. An
	 * already delivered function (the same handle crossing again) comes back as `fresh: false`, keeping
	 * its identity: its own properties were defined when it first crossed.
	 */
	fn?(handle: number, home: () => object | undefined): Readonly<{ fn: ImageFunction; fresh: boolean }>;
	/** Resolves a capability handle this side owns. */
	ref?(handle: number): object;
	/** Error classes by constructor name; unknown names decode on Error.prototype. */
	errors?: ReadonlyMap<string, { prototype: object }>;
}

/** A prototype no store capture accepts: stands in for any foreign prototype. */
const FOREIGN_PROTOTYPE = Object.freeze(Object.create(null) as object);

const BASE_ERRORS: ReadonlyMap<string, { prototype: object }> = new Map<string, { prototype: object }>([
	["Error", Error],
	["TypeError", TypeError],
	["RangeError", RangeError],
	["SyntaxError", SyntaxError],
	["ReferenceError", ReferenceError],
	["EvalError", EvalError],
	["URIError", URIError],
	["AggregateError", AggregateError],
]);

/**
 * Rebuilds a value from its image with the same shape: prototypes, flags, accessors (as throwing
 * accessors that are never run by a capture), cycles and frozenness.
 * @param image - An image from encodeImage.
 * @param hooks - Functions, capabilities and error classes.
 * @returns The rebuilt value.
 */
export function decodeImage(image: Image, hooks: DecodeHooks = {}): unknown {
	const built: unknown[] = new Array(image.nodes.length);
	const freezes: (() => void)[] = [];
	const accessor = (): never => {
		throw new TypeError("DURABLE_IMAGE_ACCESSOR");
	};
	const ref = (item: ImageRef): unknown => {
		if (item === null || typeof item !== "object") return item;
		if ("u" in item) return undefined;
		return node(item.r);
	};
	const define = (target: object, props: readonly ImageProperty[]): void => {
		for (const [key, flags, value] of props) {
			const enumerable = (flags & ENUMERABLE) !== 0,
				configurable = (flags & CONFIGURABLE) !== 0;
			Object.defineProperty(
				target,
				key,
				flags & ACCESSOR
					? { get: accessor, enumerable, configurable }
					: { value: ref(value), writable: (flags & WRITABLE) !== 0, enumerable, configurable }
			);
		}
	};
	const shape = (target: object, flags: number): void => {
		if (flags & FROZEN) freezes.push(() => Object.freeze(target));
		else if (flags & SEALED) freezes.push(() => Object.seal(target));
		else if (flags & NON_EXTENSIBLE) freezes.push(() => Object.preventExtensions(target));
	};
	const node = (index: number): unknown => {
		if (built[index] !== undefined) return built[index];
		const item = image.nodes[index];
		if (item === undefined) throw new RangeError("DURABLE_IMAGE_MALFORMED");
		switch (item.k) {
			case "ref": {
				if (hooks.ref === undefined) throw new TypeError("DURABLE_IMAGE_UNKNOWN_REFERENCE");
				return (built[index] = hooks.ref(item.h));
			}
			case "u8": {
				const bytes = item.buffer && typeof Buffer !== "undefined" ? Buffer.from(item.b) : new Uint8Array(item.b);
				return (built[index] = bytes);
			}
			case "fn": {
				const homeIndex = item.home;
				const rebuilt = hooks.fn?.(item.h, () =>
					homeIndex < 0 ? undefined : (built[homeIndex] as object | undefined)
				) ?? {
					fn: function remoteFunctionUnavailable(): never {
						throw new TypeError("DURABLE_REMOTE_CALLBACK_UNSUPPORTED");
					},
					fresh: true,
				};
				built[index] = rebuilt.fn;
				if (rebuilt.fresh) {
					define(rebuilt.fn, item.props);
					shape(rebuilt.fn, item.f);
				}
				return rebuilt.fn;
			}
			case "e": {
				const errorClass = hooks.errors?.get(item.c) ?? BASE_ERRORS.get(item.c) ?? Error;
				const error = Object.create(errorClass.prototype) as Error;
				built[index] = error;
				Object.defineProperty(error, "message", {
					value: item.message,
					writable: true,
					enumerable: false,
					configurable: true,
				});
				if (item.stack !== undefined)
					Object.defineProperty(error, "stack", {
						value: item.stack,
						writable: true,
						enumerable: false,
						configurable: true,
					});
				if (item.name !== errorClass.prototype.constructor.name && !item.props.some(([key]) => key === "name"))
					Object.defineProperty(error, "name", {
						value: item.name,
						writable: true,
						enumerable: false,
						configurable: true,
					});
				define(error, item.props);
				return error;
			}
			case "a": {
				const array: unknown[] = [];
				built[index] = array;
				array.length = item.items.length;
				item.items.forEach((entry, i) => {
					if (entry !== null && typeof entry === "object" && "h" in entry) return;
					array[i] = ref(entry as ImageRef);
				});
				define(array, item.props);
				shape(array, item.f);
				return array;
			}
			case "o": {
				const object: object = Object.create(
					item.p === PROTO_OBJECT ? Object.prototype : item.p === PROTO_NULL ? null : FOREIGN_PROTOTYPE
				);
				built[index] = object;
				define(object, item.props);
				for (let i = 0; i < item.s; i++)
					Object.defineProperty(object, Symbol("durable-image"), { value: undefined, enumerable: true });
				shape(object, item.f);
				return object;
			}
		}
	};
	const value = ref(image.root);
	// Children were shaped before parents were pushed; freeze in reverse so every child is complete.
	for (let i = freezes.length - 1; i >= 0; i--) freezes[i]();
	return value;
}
