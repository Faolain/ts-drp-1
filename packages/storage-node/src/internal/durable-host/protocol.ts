/**
 * The durable host's wire protocol (durability E, decision row 190).
 *
 * One worker thread per process owns every durable SQLite connection the host opens, so each
 * synchronous FULL commit (and its fsync) runs off the JS thread. The JS thread posts one message
 * per store operation and the worker posts one reply when the operation's promise settles. The
 * worker invokes each operation the moment its message arrives, in posting order, so the stores
 * see exactly the interleaving the JS thread produced; a reply is matched by request id, never by
 * arrival order, and a reply from another session (an earlier worker) is dropped (G4).
 *
 * The worker is loaded through the package export map ("@ts-drp/storage-node/durable-worker"), so
 * a stale compiled file beside the source can never be the worker that runs. Both sides check the
 * protocol version in the handshake and refuse a mismatch.
 */
import type { Image } from "./codec.js";

/** Bumped whenever a message shape or an adapter contract changes. */
export const DURABLE_HOST_PROTOCOL = 1;

/** The export-map entry of the worker module. */
export const DURABLE_WORKER_SPECIFIER = "@ts-drp/storage-node/durable-worker";

/**
 * G21: how long a journal read reservation acquisition waits, in the worker, for the store's previous
 * reservation to be released before it is attempted (and refused NATIVE_READ_RESERVATION_BUSY, as
 * before). On the JS thread a native call answered in the caller's task, so two room flows' holds never
 * overlapped in practice; through the worker each await is a real task boundary and they can. The same
 * bound as the stores' SQLite busy_timeout (1000 ms). Waiting never releases or weakens a hold.
 */
export const DURABLE_RESERVATION_WAIT_MS = 1000;

/** Store families the worker can open (row 190: the live journal; later slices add the rest). */
export type DurableFamily = "journal";

/** Fault points the test seam may arm (never armed unless the host enabled test controls). */
export type DurableFaultPoint =
	| "before" // the worker thread exits when the operation's message arrives
	| "mid" // the worker thread exits on the first write statement inside the operation's transaction
	| "afterCommit" // the worker thread exits after the operation settled, before its reply is posted
	| "slowCommit" // the worker thread spins `ms` before each COMMIT of the operation
	| "closeFails"; // the operation's first native connection close throws (rule C1's idle-connection close failure)

export type HostMessage =
	| Readonly<{ t: "hello"; s: string; v: number }>
	| Readonly<{ t: "open"; s: string; id: number; family: DurableFamily; args: Image; drops?: readonly (readonly [number, number])[] }>
	| Readonly<{ t: "call"; s: string; id: number; h: number; self: boolean; args: Image; drops?: readonly (readonly [number, number])[] }>
	| Readonly<{ t: "drop"; s: string; drops: readonly (readonly [number, number])[] }>
	| Readonly<{ t: "arm"; s: string; id: number; method: string; point: DurableFaultPoint; ms?: number }>;

export type WorkerMessage =
	| Readonly<{ t: "hello"; s: string; v: number; url: string; testControls: boolean }>
	| Readonly<{ t: "refused"; s: string; v: number; reason: string }>
	| Readonly<{
			t: "reply";
			s: string;
			id: number;
			ok: boolean;
			/** The result (or thrown value) with any eagerly captured probe: root `{v, p?}`. */
			image: Image;
			/** Open replies: handles whose JS-side member is a synchronous adapter or takes a host turn. */
			adapt?: Readonly<{ probeCapture?: number; close?: number; turns: readonly number[] }>;
			/** A delivered control read's exact rows, answered synchronously on the JS side. */
			rows?: Readonly<{ fn: number; rows: readonly Uint8Array[] | null }>;
			/** After a call on a control read: whether its rows are still readable (not used/released). */
			alive?: boolean;
	  }>;
