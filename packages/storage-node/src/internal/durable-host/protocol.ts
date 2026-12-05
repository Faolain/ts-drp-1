/**
 * The durable host's wire protocol (durability E, decision row 200).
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
export const DURABLE_HOST_PROTOCOL = 6;

/** The export-map entry of the worker module. */
export const DURABLE_WORKER_SPECIFIER = "@ts-drp/storage-node/durable-worker";

/** Store families the worker can open (row 200: the live journal; later slices add the rest). */
export type DurableFamily = "journal";

/** Fault points the test seam may arm (never armed unless the host enabled test controls). */
export type DurableFaultPoint =
	| "before" // the worker thread exits when the operation's message arrives
	| "mid" // the worker thread exits on the first write statement inside the operation's transaction
	| "afterCommit" // the worker thread exits after the operation settled, before its reply is posted
	| "slowCommit" // the worker thread spins `ms` before each COMMIT of the operation
	| "closeFails"; // the operation's first native connection close throws (rule C1's idle-connection close failure)

/** SQL calls the test-only statement observer reports ("row": one step of an iterated statement). */
/**
 * Test controls only: a statement fault. A prepared statement's `method` call whose source SQL contains every
 * `includes` string (and, with `arg`, whose argument at that index equals the value) throws `message` instead of
 * running, on every match until cleared.
 */
export type DurableSqlFaultRule = Readonly<{
	method: "run" | "get" | "all";
	includes: readonly string[];
	arg?: readonly [number, number | string];
	message: string;
}>;

export type DurableSqlMethod = "exec" | "run" | "get" | "all" | "iterate" | "row";

export type HostMessage =
	| Readonly<{ t: "hello"; s: string; v: number }>
	| Readonly<{
			t: "open";
			s: string;
			id: number;
			family: DurableFamily;
			args: Image;
			drops?: readonly (readonly [number, number])[];
	  }>
	| Readonly<{
			t: "call";
			s: string;
			id: number;
			h: number;
			self: boolean;
			args: Image;
			drops?: readonly (readonly [number, number])[];
	  }>
	| Readonly<{ t: "drop"; s: string; drops: readonly (readonly [number, number])[] }>
	/**
	 * Row 260 (formal/durable-control-read.qnt): a delivered retirement control read's release, answered on the JS
	 * thread. No reply: the store's release only marks its view released and joins its CAS (settled: no member call on
	 * the view is in flight), never fails and touches no file; it reaches the worker ahead of every later message.
	 * `spec` (row 262): the view was unused and nothing was in flight, so the worker runs the call that delivered the
	 * view again, as this message's continuation, and posts its result as "spec" with this id.
	 */
	| Readonly<{
			t: "release";
			s: string;
			h: number;
			self: boolean;
			spec?: number;
			drops?: readonly (readonly [number, number])[];
	  }>
	/** Test controls only: start or stop reporting this worker's SQL calls (observeDurableWorkerSql). */
	| Readonly<{ t: "observe"; s: string; on: boolean }>
	/** Test controls only: fail matching SQL statements on worker connections (faultDurableWorkerSql); null clears. */
	| Readonly<{ t: "sqlFault"; s: string; rule: DurableSqlFaultRule | null }>
	| Readonly<{ t: "arm"; s: string; id: number; method: string; point: DurableFaultPoint; ms?: number }>;

export type WorkerMessage =
	| Readonly<{ t: "hello"; s: string; v: number; url: string; testControls: boolean }>
	| Readonly<{ t: "refused"; s: string; v: number; reason: string }>
	/** Test controls with a commit watch only: a worker connection's COMMIT returned; the worker waits. */
	| Readonly<{ t: "commit"; s: string }>
	/** Test controls with the statement observer on: one SQL call on a worker connection, under call `id` (0: none). */
	| Readonly<{
			t: "sql";
			s: string;
			e: Readonly<{ id: number; c: number; l: string | null; m: DurableSqlMethod; q: string; r: number }>;
	  }>
	/** Test controls only: a statement matched the armed SQL fault and threw. */
	| Readonly<{ t: "sqlFaulted"; s: string }>
	/**
	 * Route A (row 201, formal/durable-hold-mirror.qnt): a granted hold changed (released, its owner revoked or
	 * closed). Posted synchronously at the event, so it precedes every later reply on this port.
	 */
	| Readonly<{ t: "unhold"; s: string; hold: number }>
	/** Diagnostics only (TS_DRP_DURABLE_DEBUG_WAITS=1): writers parked behind one hold for long. */
	| Readonly<{
			t: "stuck";
			s: string;
			holder: number | undefined;
			waiting: readonly number[];
			overlap?: boolean;
			grantedMs?: number;
	  }>
	/**
	 * Rows 261/262: the result of a delivered control read's acquisition run again by the worker as the continuation of
	 * a CAS on that read (id: the CAS call's) or of its unused release (id: the release's `spec`), in the same worker
	 * turn and without the birth write (declined: not run, or it would have written). Encoded as a reply's image.
	 */
	| Readonly<{
			t: "spec";
			s: string;
			id: number;
			ok: boolean;
			declined?: true;
			image?: Image;
			rows?: Readonly<{ fn: number; rows: readonly Uint8Array[] | null }>;
	  }>
	| Readonly<{
			t: "reply";
			s: string;
			id: number;
			ok: boolean;
			/** The result (or thrown value) with any eagerly captured probe: root `{v, p?}`. */
			image: Image;
			/** Open replies: handles whose JS-side member is a synchronous adapter or takes a host turn. */
			adapt?: Readonly<{
				probeCapture?: number;
				close?: number;
				turns: readonly number[];
				/** Row 204: the pure-read members and the retirement image reader. */
				pure?: readonly number[];
				image?: number;
			}>;
			/** A delivered control read's exact rows, answered synchronously on the JS side. */
			rows?: Readonly<{ fn: number; rows: readonly Uint8Array[] | null }>;
			/** After a call on a control read: whether its rows are still readable (not used/released). */
			alive?: boolean;
			/**
			 * Route A: an acquisition's delivered hold is proven, so the JS side answers its check() locally until it
			 * posts the hold's release or the store's close, receives this hold's "unhold", or the worker dies.
			 */
			hold?: Readonly<{ id: number; check: number; release: number }>;
			/**
			 * Row 252: a pure read's store revision, read before the read and after it settled and attached only when the
			 * two were equal (no connection committed while it read): [data_version, total_changes, schema_version].
			 */
			rev?: readonly [number, number, number];
			/** Row 261: a CAS on a delivered control read; a "spec" message with this id follows. */
			spec?: true;
			/** Measurement only (TS_DRP_DURABLE_OPSTATS=1): the called member's name. */
			op?: string;
			/** Measurement only (TS_DRP_DURABLE_TRACE=1): absolute worker dispatch and settle times (ms). */
			tw?: readonly [number, number];
	  }>;
