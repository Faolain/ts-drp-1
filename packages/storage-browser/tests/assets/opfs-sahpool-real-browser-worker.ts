import { encodeCanonical } from "@ts-drp/canonical";
import {
	createOpfsBrowserRoomAheDurableStore,
	createOpfsBrowserRoomDurableIssuanceStore,
	createOpfsBrowserRoomLiveJournalStore,
	createOpfsBrowserRoomSnapshotQuarantineStore,
	detectOpfsSahpoolSupport,
	opfsRoomDirectoryExists,
	OpfsSqliteError,
	openOpfsBrowserRoomSealSigningStore,
	prepareOpfsBrowserRoomDatabase,
} from "../../src/opfs-sqlite/index.js";

type WorkerRequest =
	| { id: number; op: "detect" }
	| { id: number; op: "prepare-and-write"; databaseName: string; objectId: string; author: string }
	| { id: number; op: "reopen-and-verify"; databaseName: string; objectId: string; author: string }
	| { id: number; op: "hold-open"; databaseName: string }
	| { id: number; op: "try-open-contended"; databaseName: string }
	| { id: number; op: "release-held" };

type HeldHandles = {
	ahe: Awaited<ReturnType<typeof createOpfsBrowserRoomAheDurableStore>>;
	issuance: Awaited<ReturnType<typeof createOpfsBrowserRoomDurableIssuanceStore>>;
	journal: Awaited<ReturnType<typeof createOpfsBrowserRoomLiveJournalStore>>;
	snapshots: Awaited<ReturnType<typeof createOpfsBrowserRoomSnapshotQuarantineStore>>;
	signing: Awaited<ReturnType<typeof openOpfsBrowserRoomSealSigningStore>>;
};

let held: HeldHandles | undefined;

async function handle(req: WorkerRequest): Promise<unknown> {
	if (req.op === "detect") {
		return {
			crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
			supported: detectOpfsSahpoolSupport(),
		};
	}

	if (req.op === "prepare-and-write") {
		const prepared = await prepareOpfsBrowserRoomDatabase({ databaseName: req.databaseName });
		const issuance = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: req.databaseName });
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: req.databaseName });
		const journal = await createOpfsBrowserRoomLiveJournalStore({ databaseName: req.databaseName });
		const snapshots = await createOpfsBrowserRoomSnapshotQuarantineStore({ databaseName: req.databaseName });
		const signing = await openOpfsBrowserRoomSealSigningStore({ databaseName: req.databaseName });
		try {
			const scope = { objectId: req.objectId, author: req.author };
			const before = await issuance.readLineage(scope);
			const commit = await issuance.transactIssue(scope, (authorSequence) => {
				const envelope = {
					canonicalPreimageBytes: encodeCanonical({
						author: scope.author,
						authorSequence,
						epoch: 0,
						kind: "drp-vertex",
						objectId: scope.objectId,
						protocolMajor: 3,
					}),
					digest: Uint8Array.of(0xaa, 0xbb, 0xcc, authorSequence + 1),
					signature: Uint8Array.of(0x11, 0x22, 0x33, authorSequence + 11),
				};
				return Promise.resolve({
					authorSequence,
					envelope,
					issuedRecord: { authorSequence, envelope, scope },
					outboxEntry: { authorSequence, envelope, scope },
				});
			});
			const after = await issuance.readLineage(scope);
			const head = await ahe.readHead(req.objectId as never);
			const exists = await opfsRoomDirectoryExists(req.databaseName);
			return {
				backend: prepared.backend,
				version: prepared.version,
				beforeNext: before.next,
				afterNext: after.next,
				issuedOk: commit.authorSequence === 0,
				headKind: head.ok ? head.value.kind : "error",
				exists,
			};
		} finally {
			await signing.close();
			await snapshots.close();
			await journal.close();
			await ahe.close();
			await issuance.close();
		}
	}

	if (req.op === "reopen-and-verify") {
		const exists = await opfsRoomDirectoryExists(req.databaseName);
		const issuance = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: req.databaseName });
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: req.databaseName });
		try {
			const scope = { objectId: req.objectId, author: req.author };
			const lineage = await issuance.readLineage(scope);
			const rec = await issuance.readIssued(scope, 0);
			const head = await ahe.readHead(req.objectId as never);
			return {
				exists,
				next: lineage.next,
				hasRecord0: rec !== null,
				digestHex:
					rec !== null
						? Array.from(rec.envelope.digest, (b) => b.toString(16).padStart(2, "0")).join("")
						: null,
				headKind: head.ok ? head.value.kind : "error",
			};
		} finally {
			await ahe.close();
			await issuance.close();
		}
	}

	if (req.op === "hold-open") {
		await prepareOpfsBrowserRoomDatabase({ databaseName: req.databaseName });
		const issuance = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: req.databaseName });
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: req.databaseName });
		const journal = await createOpfsBrowserRoomLiveJournalStore({ databaseName: req.databaseName });
		const snapshots = await createOpfsBrowserRoomSnapshotQuarantineStore({ databaseName: req.databaseName });
		const signing = await openOpfsBrowserRoomSealSigningStore({ databaseName: req.databaseName });
		held = { ahe, issuance, journal, snapshots, signing };
		return { held: true, databaseName: req.databaseName };
	}

	if (req.op === "try-open-contended") {
		try {
			await prepareOpfsBrowserRoomDatabase({ databaseName: req.databaseName });
			return { contended: false, errorCode: null };
		} catch (error) {
			return {
				contended: true,
				errorCode: error instanceof OpfsSqliteError ? error.code : "UNKNOWN",
				message: error instanceof Error ? error.message : String(error),
			};
		}
	}

	if (req.op === "release-held") {
		if (held !== undefined) {
			const h = held;
			held = undefined;
			await h.signing.close();
			await h.snapshots.close();
			await h.journal.close();
			await h.ahe.close();
			await h.issuance.close();
		}
		return { released: true };
	}

	throw new Error(`Unknown op`);
}

globalThis.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
	const req = event.data;
	void handle(req).then(
		(result) => {
			globalThis.postMessage({ id: req.id, ok: true, result });
		},
		(error) => {
			globalThis.postMessage({
				id: req.id,
				ok: false,
				error: {
					name: error instanceof Error ? error.name : "Error",
					code: error instanceof OpfsSqliteError ? error.code : undefined,
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	);
});
