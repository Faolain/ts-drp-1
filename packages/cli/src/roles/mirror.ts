import { signArchiveAvailabilityReceipt } from "@ts-drp/compaction";
import {
	ARCHIVE_WIRE_REQUEST_PREFIX,
	ARCHIVE_WIRE_RESPONSE_PREFIX,
	type ArchiveLimits,
	type ArchiveManifest,
	type ArchiveSegmentFetchResult,
	type ArchiveWireRequest,
	createHttpArchiveMirrorTransport,
	decodeArchiveWireRequest,
	decodeArchiveWireResponse,
	encodeArchiveWireResponse,
	verifiedSegmentBytes,
} from "@ts-drp/node/v3-room";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { OperatorOptions } from "../program.js";
import type { Identity, Service } from "./service.js";

interface Subscription {
	manifest: ArchiveManifest;
	limits: ArchiveLimits;
	upstream: string;
	fromEpoch: number;
	ttlMs: number;
}

export function mirror(options: OperatorOptions, identity: Identity): Service {
	if (!options.subscription || !options.dataDir) throw new Error("missing mirror configuration");
	const { manifest, limits, upstream, fromEpoch, ttlMs } = JSON.parse(
		readFileSync(options.subscription, "utf8")
	) as Subscription;
	const { archiveIndexSize, objectId, archiveRootDigest, epoch } = manifest;
	const requestId = "0000000000000000";
	encodeArchiveWireResponse({ kind: "manifest", manifest, requestId });
	if (
		!Number.isSafeInteger(archiveIndexSize) ||
		archiveIndexSize < 1 ||
		archiveIndexSize > limits.maxSegments ||
		!Number.isSafeInteger(ttlMs) ||
		ttlMs < 1 ||
		!Number.isSafeInteger(fromEpoch) ||
		fromEpoch < 0 ||
		fromEpoch > epoch
	)
		throw new Error("invalid subscription");
	const source = createHttpArchiveMirrorTransport({ baseUrl: upstream });
	const db = new DatabaseSync(join(options.dataDir, "archive.sqlite"));
	db.exec("CREATE TABLE IF NOT EXISTS segments(root TEXT, leaf INTEGER, wire BLOB NOT NULL,PRIMARY KEY(root,leaf))");
	const read = (
		leafIndex: number
	): { result: Extract<ArchiveSegmentFetchResult, { status: "ok" }>; size: number } | undefined => {
		const row = db.prepare("SELECT wire FROM segments WHERE root=? AND leaf=?").get(archiveRootDigest, leafIndex);
		if (!row) return;
		const response = decodeArchiveWireResponse((row.wire as Uint8Array).subarray(ARCHIVE_WIRE_RESPONSE_PREFIX.length));
		if (response?.kind !== "segment" || response.result.status !== "ok") return;
		const size = verifiedSegmentBytes(manifest, leafIndex, response.result, limits);
		if (size) return { result: response.result, size };
	};
	const controller = new AbortController();
	let ready = false;
	const sync = async (): Promise<void> => {
		ready = false;
		for (let leafIndex = 0; leafIndex < archiveIndexSize; leafIndex++) {
			if (read(leafIndex)) continue;
			const result = await source.getSegment({
				objectId,
				archiveRootDigest,
				archiveIndexSize,
				leafIndex,
				signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
			});
			if (!verifiedSegmentBytes(manifest, leafIndex, result, limits)) return;
			const wire = encodeArchiveWireResponse({ kind: "segment", requestId, result });
			db.prepare("INSERT OR REPLACE INTO segments VALUES(?,?,?)").run(archiveRootDigest, leafIndex, wire);
		}
		ready = true;
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending: Promise<void>;
	const poll = (): void => {
		pending = sync()
			.catch(() => {
				ready = false;
			})
			.finally(() => {
				if (!controller.signal.aborted) timer = setTimeout(poll, 5000);
			});
	};
	poll();
	return {
		status: () => ({ ready, objectId, archiveRootDigest, mirrorPeerId: identity.peerId }),
		async handle(method, url, body): Promise<object | undefined> {
			if (method === "POST" && url.pathname === "/receipt") {
				let totalBytes = 0;
				for (let i = 0; i < archiveIndexSize; i++) {
					const segment = read(i);
					if (!segment) throw new Error("archive incomplete");
					totalBytes += segment.size;
				}
				const issuedAtMs = Date.now();
				return signArchiveAvailabilityReceipt({
					privateKey: identity.seed,
					publicKey: identity.publicKey,
					payload: {
						kind: "drp-archive-availability-receipt",
						version: 1,
						roomId: objectId,
						archiveRootDigest,
						fromEpoch,
						toEpoch: epoch,
						segmentCount: archiveIndexSize,
						totalBytes,
						issuedAtMs,
						expiresAtMs: issuedAtMs + ttlMs,
						mirrorPeerId: identity.peerId,
					},
				});
			}
			const params = url.searchParams;
			let request: ArchiveWireRequest | null = null;
			if (method === "POST" && url.pathname === "/archive/v1") {
				if (!ARCHIVE_WIRE_REQUEST_PREFIX.every((b, i) => body[i] === b)) return;
				request = decodeArchiveWireRequest(body.subarray(ARCHIVE_WIRE_REQUEST_PREFIX.length));
			}
			if (method === "GET" && params.get("objectId") === objectId) {
				if (url.pathname === "/archive/v1/manifest") request = { kind: "manifest", objectId, requestId };
				if (url.pathname === "/archive/v1/segment" && params.has("leaf"))
					request = {
						kind: "segment",
						objectId,
						requestId,
						archiveRootDigest: params.get("root") ?? "",
						archiveIndexSize: Number(params.get("size")),
						leafIndex: Number(params.get("leaf")),
						expectedSegmentDigest: params.get("segmentDigest") ?? undefined,
					};
			}
			if (!request || request.objectId !== objectId) return;
			const offset = method === "GET" ? ARCHIVE_WIRE_RESPONSE_PREFIX.length : 0;
			if (request.kind === "manifest")
				return encodeArchiveWireResponse({
					kind: "manifest",
					requestId: request.requestId,
					manifest: ready ? manifest : null,
				}).subarray(offset);
			if (request.archiveRootDigest !== archiveRootDigest || request.archiveIndexSize !== archiveIndexSize) return;
			const segment = read(request.leafIndex);
			if (!segment || (request.expectedSegmentDigest && segment.result.segmentDigest !== request.expectedSegmentDigest))
				return;
			return encodeArchiveWireResponse({
				kind: "segment",
				requestId: request.requestId,
				result: segment.result,
			}).subarray(offset);
		},
		async close(): Promise<void> {
			controller.abort();
			clearTimeout(timer);
			await pending;
			db.close();
		},
	};
}
