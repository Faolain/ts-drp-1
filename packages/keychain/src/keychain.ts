import { generateKeyPair, generateKeyPairFromSeed, privateKeyFromRaw } from "@libp2p/crypto/keys";
import type { Ed25519PrivateKey, Secp256k1PrivateKey } from "@libp2p/interface";
import { sha256, sha512 } from "@noble/hashes/sha2";
import { etc, signAsync } from "@noble/secp256k1";
import {
	ed25519NeedsAsyncWebCryptoPrewarm,
	importWebCryptoEd25519PrivateKey,
	signWithWebCryptoEd25519Key,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { fromString as uint8ArrayFromString } from "uint8arrays/from-string";
import { toString as uint8ArrayToString } from "uint8arrays/to-string";

import { createRecoverableFinalitySigner, type FinalitySigner, retireRecoverableFinalitySigner } from "./finality.js";
import { type AuthorRotation, rotationDigest, type RotationScope } from "./rotation.js";

export interface KeychainConfig {
	/** Independently escrowed Ed25519 seed for reopening a rotated author. */
	local_author_seed?: Uint8Array;
	private_key_seed?: string;
}

const intrinsicArrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")
	?.get as (this: ArrayBuffer) => number;
const intrinsicArrayBufferPrototype = ArrayBuffer.prototype;
const intrinsicArrayBufferResizableGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")?.get as
	| ((this: ArrayBuffer) => boolean)
	| undefined;
const intrinsicObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const intrinsicObjectGetPrototypeOf = Object.getPrototypeOf;
const intrinsicPromise = Promise;
const intrinsicPromiseThen = Promise.prototype.then;
const intrinsicReflectApply = Reflect.apply;
const intrinsicTypedArrayPrototype = intrinsicObjectGetPrototypeOf(Uint8Array.prototype);
const intrinsicTypedArrayBrandGetter = intrinsicObjectGetOwnPropertyDescriptor(
	intrinsicTypedArrayPrototype,
	Symbol.toStringTag
)?.get as (this: Uint8Array) => string | undefined;
const intrinsicTypedArrayBufferGetter = intrinsicObjectGetOwnPropertyDescriptor(intrinsicTypedArrayPrototype, "buffer")
	?.get as (this: Uint8Array) => ArrayBufferLike;
const intrinsicTypedArrayByteLengthGetter = intrinsicObjectGetOwnPropertyDescriptor(
	intrinsicTypedArrayPrototype,
	"byteLength"
)?.get as (this: Uint8Array) => number;
const intrinsicTypedArrayByteOffsetGetter = intrinsicObjectGetOwnPropertyDescriptor(
	intrinsicTypedArrayPrototype,
	"byteOffset"
)?.get as (this: Uint8Array) => number;
const intrinsicUint8Array = Uint8Array;
const intrinsicUint8ArrayPrototype = Uint8Array.prototype;
const intrinsicUint8ArraySet = Uint8Array.prototype.set;
const LOCAL_AUTHOR_DOMAIN = uint8ArrayFromString("ts-drp-keychain/local-author-ed25519/v1");
const LOCAL_AUTHOR_UNAVAILABLE = "local author identity is unavailable";
const LOCAL_AUTHOR_DIGEST_ERROR = "registeredDigest must be a 32-byte Uint8Array";
const LOCAL_AUTHOR_SIGNATURE_ERROR = "local author signer must return a 64-byte Uint8Array";
const HEX_DIGITS = "0123456789abcdef";

function isWellFormedUtf16Text(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			if (index + 1 >= value.length) return false;
			const trailing = value.charCodeAt(index + 1);
			if (trailing < 0xdc00 || trailing > 0xdfff) return false;
			index++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

function ordinaryArrayBuffer(value: unknown, expectedLength?: number): value is ArrayBuffer {
	if (intrinsicObjectGetPrototypeOf(value) !== intrinsicArrayBufferPrototype) return false;
	const byteLength = intrinsicReflectApply(intrinsicArrayBufferByteLengthGetter, value, []);
	if (expectedLength !== undefined && byteLength !== expectedLength) return false;
	return intrinsicArrayBufferResizableGetter === undefined
		? true
		: intrinsicReflectApply(intrinsicArrayBufferResizableGetter, value, []) === false;
}

function copyExactOrdinaryBytes(value: unknown, expectedLength: 32 | 64, message: string): Uint8Array {
	try {
		if (intrinsicObjectGetPrototypeOf(value) !== intrinsicUint8ArrayPrototype) throw new TypeError(message);
		const bytes = value as Uint8Array;
		if (
			intrinsicReflectApply(intrinsicTypedArrayByteOffsetGetter, bytes, []) !== 0 ||
			intrinsicReflectApply(intrinsicTypedArrayByteLengthGetter, bytes, []) !== expectedLength
		) {
			throw new TypeError(message);
		}
		const buffer = intrinsicReflectApply(intrinsicTypedArrayBufferGetter, bytes, []);
		if (!ordinaryArrayBuffer(buffer, expectedLength)) throw new TypeError(message);
		const copy = new intrinsicUint8Array(expectedLength);
		intrinsicReflectApply(intrinsicUint8ArraySet, copy, [bytes]);
		return copy;
	} catch {
		throw new TypeError(message);
	}
}

function copyPrivateSignerResult(value: unknown): Uint8Array {
	try {
		if (intrinsicReflectApply(intrinsicTypedArrayBrandGetter, value, []) !== "Uint8Array") {
			throw new TypeError(LOCAL_AUTHOR_SIGNATURE_ERROR);
		}
		const bytes = value as Uint8Array;
		if (intrinsicReflectApply(intrinsicTypedArrayByteLengthGetter, bytes, []) !== 64) {
			throw new TypeError(LOCAL_AUTHOR_SIGNATURE_ERROR);
		}
		const buffer = intrinsicReflectApply(intrinsicTypedArrayBufferGetter, bytes, []);
		if (!ordinaryArrayBuffer(buffer)) throw new TypeError(LOCAL_AUTHOR_SIGNATURE_ERROR);
		const copy = new intrinsicUint8Array(64);
		intrinsicReflectApply(intrinsicUint8ArraySet, copy, [bytes]);
		return copy;
	} catch {
		throw new TypeError(LOCAL_AUTHOR_SIGNATURE_ERROR);
	}
}

function capturePrivateSignerResult(value: unknown): Uint8Array | Promise<Uint8Array> {
	try {
		if (intrinsicReflectApply(intrinsicTypedArrayBrandGetter, value, []) === "Uint8Array") {
			return copyPrivateSignerResult(value);
		}
	} catch {
		throw new TypeError(LOCAL_AUTHOR_SIGNATURE_ERROR);
	}

	return new intrinsicPromise<Uint8Array>((resolve, reject) => {
		try {
			void intrinsicReflectApply(intrinsicPromiseThen, value, [
				(result: unknown): void => {
					try {
						resolve(copyPrivateSignerResult(result));
					} catch {
						reject(new TypeError(LOCAL_AUTHOR_SIGNATURE_ERROR));
					}
				},
				(error: unknown): void => reject(error),
			]);
		} catch {
			reject(new TypeError(LOCAL_AUTHOR_SIGNATURE_ERROR));
		}
	});
}

function bytesToLowerHex(bytes: Uint8Array): string {
	let result = "";
	for (let index = 0; index < bytes.byteLength; index++) {
		const octet = bytes[index] ?? 0;
		result += HEX_DIGITS[octet >>> 4] + HEX_DIGITS[octet & 0x0f];
	}
	return result;
}

async function prepareAuthor(
	seed: Uint8Array
): Promise<{ key: Ed25519PrivateKey; id: string; web: CryptoKey | undefined }> {
	let key: Ed25519PrivateKey | undefined;
	try {
		key = await generateKeyPairFromSeed("Ed25519", seed);
		const web = ed25519NeedsAsyncWebCryptoPrewarm()
			? ((await importWebCryptoEd25519PrivateKey(seed)) ?? undefined)
			: undefined;
		return {
			key,
			web,
			id: bytesToLowerHex(
				copyExactOrdinaryBytes(key.publicKey.raw, 32, "local author public key must be a 32-byte Uint8Array")
			),
		};
	} catch (error) {
		key?.raw.fill(0);
		throw error;
	} finally {
		seed.fill(0);
	}
}

/**
 * Keychain is a class that provides a keychain for the DRPNode.
 * It provides methods to sign data with Ed25519 (local author) and Secp256k1.
 */
export class Keychain {
	readonly #history: AuthorRotation[] = [];
	readonly rotation = Object.freeze({
		history: (): readonly AuthorRotation[] => Object.freeze([...this.#history]),
		/** Supply fresh host-vault randomness for durable recovery. Otherwise custody is memory-only. */
		rotate: async (
			{ objectId, epoch }: RotationScope,
			successorSeed: Uint8Array = crypto.getRandomValues(new Uint8Array(32))
		): Promise<AuthorRotation> => {
			const oldPublicKey = this.localAuthorId;
			const generation = ++this._lifecycleGeneration;
			const seed = copyExactOrdinaryBytes(successorSeed, 32, "expected 32-byte successor seed");
			const successor = await prepareAuthor(seed);
			try {
				const body = {
					objectId,
					epoch,
					oldPublicKey,
					newPublicKey: successor.id,
					timestamp: Date.now(),
					nonce: bytesToLowerHex(crypto.getRandomValues(new Uint8Array(32))),
				};
				if (this.#history.some((entry) => entry.oldPublicKey === successor.id)) throw new Error("retired author");
				const digest = rotationDigest(body);
				if (generation !== this._lifecycleGeneration) throw new Error("stale rotation");
				const signature = bytesToLowerHex(await this.signWithLocalAuthor(digest));
				if (generation !== this._lifecycleGeneration) throw new Error("stale rotation");
				const record = Object.freeze({ ...body, signature });
				this.#history.push(record);
				this._config = undefined;
				await this.#replaceAuthor(successor);
				return record;
			} finally {
				if (this._localAuthorPrivateKey !== successor.key) successor.key.raw.fill(0);
			}
		},
	});

	async #replaceAuthor(next?: Awaited<ReturnType<typeof prepareAuthor>>): Promise<void> {
		const previous = this._localAuthorPrivateKey;
		const retired = this.#retireLocalAuthorSigner();
		const work = Promise.allSettled([...this._localAuthorPending]);
		this._localAuthorPrivateKey = next?.key;
		this._localAuthorWebCryptoKey = next?.web;
		this._localAuthorId = next?.id;
		try {
			await Promise.all([retired, work]);
		} finally {
			await work;
			previous?.raw.fill(0);
		}
	}

	private _config?: KeychainConfig;
	// if you are to change the private key type, you need to change the peerId's of the bootstrap nodes
	// and any peerId's that are generated from the private key see e.g: https://github.com/drp-tech/ts-drp/pull/492
	private _secp256k1PrivateKey?: Secp256k1PrivateKey;
	private _localAuthorPrivateKey?: Ed25519PrivateKey;
	private _localAuthorWebCryptoKey?: CryptoKey;
	private _localAuthorId?: string;
	private _localAuthorFinalitySigner?: Promise<FinalitySigner>;
	private _localAuthorFinalitySignerResolved?: FinalitySigner;
	private _localAuthorRetirement: Promise<void> = Promise.resolve();
	private readonly _localAuthorPending = new Set<Promise<Uint8Array>>();
	private _lifecycleGeneration = 0;

	/**
	 * Constructor for Keychain
	 * @param config - The configuration for the keychain
	 */
	constructor(config?: KeychainConfig) {
		this._config = config;
	}

	/**
	 * Start the keychain
	 */
	async start(): Promise<void> {
		if (this.#history.length) throw new Error("reopen rotated author from successor custody");
		const configuredSeed = this._config?.private_key_seed;
		const override = this._config?.local_author_seed;
		const generation = ++this._lifecycleGeneration;
		if (configuredSeed) {
			if (!isWellFormedUtf16Text(configuredSeed)) throw new TypeError("private_key_seed must be well-formed UTF-16");
			const seed = sha512.create().update(configuredSeed).digest();
			const rawSecp256k1PrivateKey = etc.hashToPrivateKey(seed);
			const key = privateKeyFromRaw(rawSecp256k1PrivateKey);
			if (key.type !== "secp256k1") throw new Error("Expected secp256k1 key");
			const localAuthorPreimage = new intrinsicUint8Array(LOCAL_AUTHOR_DOMAIN.byteLength + 1 + seed.byteLength);
			localAuthorPreimage.set(LOCAL_AUTHOR_DOMAIN, 0);
			localAuthorPreimage[LOCAL_AUTHOR_DOMAIN.byteLength] = 0;
			localAuthorPreimage.set(seed, LOCAL_AUTHOR_DOMAIN.byteLength + 1);
			const localAuthorSeed =
				override === undefined
					? sha256(localAuthorPreimage)
					: copyExactOrdinaryBytes(override, 32, "expected 32-byte author seed");
			localAuthorPreimage.fill(0);
			seed.fill(0);
			const author = await prepareAuthor(localAuthorSeed);
			if (generation !== this._lifecycleGeneration) {
				author.key.raw.fill(0);
				throw new Error("keychain lifecycle changed during start");
			}
			this._secp256k1PrivateKey = key;
			await this.#replaceAuthor(author);
		} else {
			const author =
				override === undefined
					? undefined
					: await prepareAuthor(copyExactOrdinaryBytes(override, 32, "expected 32-byte author seed"));
			const key = await generateKeyPair("secp256k1");
			if (generation !== this._lifecycleGeneration) {
				author?.key.raw.fill(0);
				throw new Error("keychain lifecycle changed during start");
			}
			this._secp256k1PrivateKey = key;
			await this.#replaceAuthor(author);
		}
	}

	/**
	 * Acquire one genuine creator signer for the configured local author.
	 * The private seed never leaves Keychain; repeated acquisition shares the same
	 * revocable custody, rather than wrapping ordinary signing as wire authority.
	 * @returns The exact local author's opaque finality signer.
	 */
	async acquireLocalAuthorFinalitySigner(): Promise<FinalitySigner> {
		const key = this._localAuthorPrivateKey;
		if (key === undefined) throw new Error(LOCAL_AUTHOR_UNAVAILABLE);
		return (this._localAuthorFinalitySigner ??= (async (): Promise<FinalitySigner> => {
			// The installed libp2p Ed25519 owner stores seed || public key. Capture
			// its actual key, not the configured string or an application KDF.
			const raw = copyExactOrdinaryBytes(key.raw, 64, "local author private key must be exactly 64 bytes");
			const seed = raw.slice(0, 32);
			try {
				const { signer, publicKey } = await createRecoverableFinalitySigner({ seed });
				if (this._localAuthorPrivateKey !== key || bytesToLowerHex(publicKey) !== this._localAuthorId) {
					await retireRecoverableFinalitySigner({ signer });
					throw new Error("local author identity changed during signer acquisition");
				}
				this._localAuthorFinalitySignerResolved = signer;
				return signer;
			} finally {
				raw.fill(0);
				seed.fill(0);
			}
		})());
	}

	#retireLocalAuthorSigner(): Promise<void> {
		const pending = this._localAuthorFinalitySigner;
		const resolved = this._localAuthorFinalitySignerResolved;
		this._localAuthorFinalitySigner = undefined;
		this._localAuthorFinalitySignerResolved = undefined;
		// A delivered alias is revoked synchronously, before any promise join.
		const retired =
			resolved !== undefined
				? retireRecoverableFinalitySigner({ signer: resolved })
				: pending?.then(
						(signer) => retireRecoverableFinalitySigner({ signer }),
						() => undefined
					);
		return (this._localAuthorRetirement = Promise.all([this._localAuthorRetirement, retired]).then(() => undefined));
	}

	/**
	 * Revoke local key acquisition immediately and join admitted author/finality work.
	 * This is local lifetime control, not a durable signing floor or seed zeroization.
	 * @returns Joined shutdown of this Keychain's current key custody.
	 */
	async stop(): Promise<void> {
		this._lifecycleGeneration += 1;
		this._secp256k1PrivateKey = undefined;
		await this.#replaceAuthor();
	}

	/**
	 * Get the configured local Ed25519 author id.
	 * @returns The lowercase hexadecimal raw public key.
	 */
	get localAuthorId(): string {
		if (this._localAuthorId === undefined) throw new Error(LOCAL_AUTHOR_UNAVAILABLE);
		return this._localAuthorId;
	}

	/**
	 * Sign one registered protocol-v3 digest with the configured local author.
	 * @param registeredDigest - The exact full-buffer 32-byte registered digest.
	 * @returns A fresh full-buffer 64-byte Ed25519 signature.
	 */
	async signWithLocalAuthor(registeredDigest: Uint8Array): Promise<Uint8Array> {
		const localAuthorKey = this._localAuthorPrivateKey;
		if (localAuthorKey === undefined) throw new Error(LOCAL_AUTHOR_UNAVAILABLE);
		const localAuthorWebCryptoKey = this._localAuthorWebCryptoKey;
		const digest = copyExactOrdinaryBytes(registeredDigest, 32, LOCAL_AUTHOR_DIGEST_ERROR);
		const signature = (
			localAuthorWebCryptoKey !== undefined
				? signWithWebCryptoEd25519Key(localAuthorWebCryptoKey, digest)
				: localAuthorKey.sign(digest)
		) as unknown;
		const task = Promise.resolve(capturePrivateSignerResult(signature));
		this._localAuthorPending.add(task);
		void task.then(
			() => this._localAuthorPending.delete(task),
			() => this._localAuthorPending.delete(task)
		);
		return task;
	}

	/**
	 * Sign data with Secp256k1
	 * @param data - The data to sign
	 * @returns The signature
	 */
	async signWithSecp256k1(data: string): Promise<Uint8Array> {
		if (!this._secp256k1PrivateKey) {
			throw new Error("Private key not found");
		}

		const hashData = sha256.create().update(data).digest();

		const signature = await signAsync(hashData, this._secp256k1PrivateKey.raw, {
			extraEntropy: true,
		});

		const compactSignature = signature.toCompactRawBytes();

		const fullSignature = new Uint8Array(1 + compactSignature.length);
		fullSignature[0] = signature.recovery;
		fullSignature.set(compactSignature, 1);

		return fullSignature;
	}

	/**
	 * Get the Secp256k1 public key
	 * @returns The public key
	 */
	get secp256k1PublicKey(): string {
		if (!this._secp256k1PrivateKey) {
			throw new Error("Secp256k1 private key not found");
		}
		return uint8ArrayToString(this._secp256k1PrivateKey.publicKey.raw, "base64");
	}

	/**
	 * Get the Secp256k1 private key
	 * @returns The private key
	 */
	get secp256k1PrivateKey(): Uint8Array {
		if (!this._secp256k1PrivateKey) {
			throw new Error("Private key not found");
		}
		return this._secp256k1PrivateKey.raw;
	}
}
