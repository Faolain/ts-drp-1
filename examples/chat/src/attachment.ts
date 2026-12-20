import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";

import { pack, unpack } from "./chat-bytes";

export interface AttachmentManifest {
	digest: string;
	mime: string;
	size: number;
	chunks: string[];
	keyRef?: string;
}
const chunkSize = 262144;
const hash = async (data: Uint8Array): Promise<string> =>
	Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data.slice())), (x) =>
		x.toString(16).padStart(2, "0")
	).join("");
export function encodeManifest(m: AttachmentManifest): Uint8Array {
	const digest = /^[0-9a-f]{64}$/u;
	if (
		typeof m.mime !== "string" ||
		!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(m.mime) ||
		!Number.isSafeInteger(m.size) ||
		m.size < 0 ||
		!Array.isArray(m.chunks) ||
		m.chunks.length !== Math.ceil(m.size / chunkSize) ||
		![m.digest, ...m.chunks].every((v) => typeof v === "string" && digest.test(v)) ||
		(m.keyRef !== undefined && (typeof m.keyRef !== "string" || !m.keyRef.length))
	)
		throw new TypeError("Invalid attachment manifest");
	return encodeCanonical({
		digest: m.digest,
		mime: m.mime,
		size: m.size,
		chunks: m.chunks,
		...(m.keyRef === undefined ? {} : { keyRef: m.keyRef }),
	});
}
export async function createManifest(input: Uint8Array, mime: string, keyRef?: string): Promise<AttachmentManifest> {
	const data = input.slice();
	const chunks: string[] = [];
	for (let i = 0; i < data.length; i += chunkSize) chunks.push(await hash(data.subarray(i, i + chunkSize)));
	const m = { digest: await hash(data), mime, size: data.length, chunks, ...(keyRef === undefined ? {} : { keyRef }) };
	encodeManifest(m);
	return m;
}
export function decodeManifest(bytes: Uint8Array): AttachmentManifest {
	const m = decodeCanonical(bytes) as unknown as AttachmentManifest;
	const encoded = encodeManifest(m);
	if (bytes.length !== encoded.length || !encoded.every((x, i) => bytes[i] === x))
		throw new TypeError("Noncanonical attachment");
	return m;
}
export async function verifyManifest(bytes: Uint8Array, data: Uint8Array, mime: string): Promise<boolean> {
	try {
		const m = decodeManifest(bytes);
		const expected = encodeManifest(await createManifest(data, mime, m.keyRef));
		return expected.length === bytes.length && expected.every((x, i) => x === bytes[i]);
	} catch {
		return false;
	}
}
const prefix = "drp-file:1:";
export function attach(text: string, m: AttachmentManifest): string {
	return prefix + pack(encodeManifest(m)) + " " + text;
}
export function readAttachment(text: string): { text: string; manifest?: AttachmentManifest; bytes?: Uint8Array } {
	if (!text.startsWith(prefix)) return { text };
	const end = text.indexOf(" ");
	try {
		if (end < 0) throw new TypeError();
		const bytes = unpack(text.slice(prefix.length, end));
		return { text: text.slice(end + 1), manifest: decodeManifest(bytes), bytes };
	} catch {
		return { text: "Invalid attachment manifest" };
	}
}
