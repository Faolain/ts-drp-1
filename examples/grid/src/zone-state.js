/* eslint @typescript-eslint/explicit-function-return-type: "off" -- Executable JavaScript host boundary; public types are declared in zone-state.d.ts. */
// Raw host boundary. Arithmetic and application authority transitions delegate
// to the exact toolchain artifact used by the genuine catalog.
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { createCanonicalWalker } from "@ts-drp/canonical/exact";
import {
	canonicalArrayResourceForSizing,
	canonicalArrayResourcesForSizing,
	canonicalBytesResourceForSizing,
	canonicalPrimitiveResourceForSizing,
	canonicalRecordResourceForSizing,
} from "@ts-drp/canonical/resource";

import { blueprint as spatialBlueprint } from "./zone-spatial.mts";
import { blueprint } from "./zone-state-artifact.mts";
import { blueprint as predecessorBlueprint } from "./zone-state-predecessor-artifact.mts";
import { blueprint as blueprintV3 } from "./zone-state-v3-artifact.mts";

// Independently validate the reducer's implicit tile keys on snapshot ingress.
function compareTile(a, b) {
	return Math.floor(a.y / 16) - Math.floor(b.y / 16) || Math.floor(a.x / 16) - Math.floor(b.x / 16);
}

function exactKeys(value, keys) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const actual = Reflect.ownKeys(value);
	return (
		actual.length === keys.length &&
		keys.every((key) => {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			return descriptor !== undefined && Object.hasOwn(descriptor, "value");
		})
	);
}

function compareText(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function denseDataArray(value) {
	if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) return undefined;
	const values = [];
	for (let index = 0; index < value.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
		values.push(descriptor.value);
	}
	return values;
}

// These are the existing captured outcome fields, not a new proof codec or an
// assertion that its signatures are valid. Inner BYTES remain opaque here.
function outcomeResource(outcome) {
	const binary = (value) => (typeof value === "string" ? value : canonicalBytesResourceForSizing(value.byteLength));
	return canonicalRecordResourceForSizing({
		action: outcome.action,
		proof: canonicalRecordResourceForSizing({
			action: outcome.proof.action,
			approvals: canonicalArrayResourcesForSizing(
				outcome.proof.approvals.map((approval) =>
					canonicalRecordResourceForSizing({
						signature: binary(approval.signature),
						signer: approval.signer,
					})
				)
			),
			clientOperationId: outcome.proof.clientOperationId,
			exactCanonicalIntentBytes: binary(outcome.proof.exactCanonicalIntentBytes),
			exactCanonicalPayloadBytes: binary(outcome.proof.exactCanonicalPayloadBytes),
		}),
	});
}

/**
 * Seeds the immutable creator identity authenticated by the room genesis.
 * @param creatorAuthor - Genesis signer identity.
 * @param creatorPeerId - Creator transport identity bound to the room id.
 * @returns Empty versioned application state.
 */
function emptyZoneState(creatorAuthor, creatorPeerId) {
	return Object.freeze({
		version: 2,
		creatorAuthor,
		creatorPeerId,
		blocks: Object.freeze([]),
		outcomes: Object.freeze([]),
		roster: Object.freeze([]),
	});
}

function blockValue(value, operation) {
	if (!exactKeys(value, operation ? ["action", "id", "kind", "x", "y"] : ["id", "kind", "x", "y"])) return undefined;
	if (
		(operation && value.action !== "placeBlock") ||
		typeof value.id !== "string" ||
		value.id.length === 0 ||
		typeof value.kind !== "string" ||
		value.kind.length === 0 ||
		!Number.isSafeInteger(value.x) ||
		!Number.isSafeInteger(value.y)
	)
		return undefined;
	return Object.freeze({ id: value.id, kind: value.kind, x: value.x, y: value.y });
}

// A block in the spatial state is the row [id, kind, x, y] (see zone-spatial.mts). Hosts read it as a block, and
// keep the one they read from a row that can no longer change.
const rowBlocks = new WeakMap();
function blockRow({ id, kind, x, y }) {
	return Object.freeze([id, kind, x === 0 ? 0 : x, y === 0 ? 0 : y]);
}
function rowBlock(row) {
	const known = rowBlocks.get(row);
	if (known !== undefined) return known;
	if (!Array.isArray(row) || row.length !== 4) return undefined;
	const [id, kind, x, y] = row;
	const block = blockValue({ id, kind, x: x === 0 ? 0 : x, y: y === 0 ? 0 : y }, false);
	if (block !== undefined && Object.isFrozen(row) && !Object.is(x, -0) && !Object.is(y, -0)) rowBlocks.set(row, block);
	return block;
}

function outcomeValue(value) {
	if (!exactKeys(value, ["action", "proof"]) || value.action !== "commit-outcome-v1") return undefined;
	const proof = value.proof;
	if (
		!exactKeys(proof, [
			"action",
			"approvals",
			"clientOperationId",
			"exactCanonicalIntentBytes",
			"exactCanonicalPayloadBytes",
		]) ||
		proof.action !== "commit-outcome-v1" ||
		typeof proof.clientOperationId !== "string" ||
		proof.clientOperationId.length === 0 ||
		!(proof.exactCanonicalIntentBytes instanceof Uint8Array) ||
		!(proof.exactCanonicalPayloadBytes instanceof Uint8Array) ||
		!Array.isArray(proof.approvals) ||
		(proof.approvals.length !== 1 && proof.approvals.length !== 2)
	)
		return undefined;
	const approvals = [];
	for (const approval of proof.approvals) {
		if (
			!exactKeys(approval, ["signature", "signer"]) ||
			typeof approval.signer !== "string" ||
			!/^[0-9a-f]{64}$/u.test(approval.signer) ||
			!(approval.signature instanceof Uint8Array) ||
			approval.signature.length !== 64
		)
			return undefined;
		approvals.push(Object.freeze({ signer: approval.signer, signature: new Uint8Array(approval.signature) }));
	}
	approvals.sort((left, right) => compareText(left.signer, right.signer));
	if (approvals.length === 2 && approvals[0].signer === approvals[1].signer) return undefined;
	return Object.freeze({
		action: "commit-outcome-v1",
		proof: Object.freeze({
			action: "commit-outcome-v1",
			approvals: Object.freeze(approvals),
			clientOperationId: proof.clientOperationId,
			exactCanonicalIntentBytes: new Uint8Array(proof.exactCanonicalIntentBytes),
			exactCanonicalPayloadBytes: new Uint8Array(proof.exactCanonicalPayloadBytes),
		}),
	});
}

/**
 * Captures the raw host boundary over the genuine shared artifact.
 * @param creatorAuthor - Expected authenticated creator signer.
 * @param creatorPeerId - Expected creator transport identity.
 * @param artifactVersion - Exact supported catalog generation; never caller-supplied executable code.
 * @returns Pure transition and strict snapshot capture facade.
 */
function createZoneStateKernel(creatorAuthor, creatorPeerId, artifactVersion = "current") {
	const spatial =
		artifactVersion === "spatial" ? createChunkedZoneStateKernel(creatorAuthor, creatorPeerId, true) : undefined;
	if (!spatial && artifactVersion !== "current" && artifactVersion !== "predecessor")
		throw new TypeError("v3 zone artifact generation is unsupported");
	// Keep the genuine predecessor read/continuation owner until authenticated
	// recovery and retirement discharge every supported predecessor dependency.
	// This selector grants neither cross-blueprint migration nor wire authority.
	const selectedBlueprint = artifactVersion === "predecessor" ? predecessorBlueprint : blueprint;
	if (
		typeof creatorAuthor !== "string" ||
		!/^[0-9a-f]{64}$/u.test(creatorAuthor) ||
		typeof creatorPeerId !== "string" ||
		creatorPeerId.length === 0
	) {
		throw new TypeError("v3 zone creator identity is invalid");
	}
	// Resource alternatives retain the SAME structural member checks. A foreign
	// Writer's local bootstrap may start at order1 and is an ORIGINAL reducer
	// no-op; including its full structural roster only overbounds state resources.
	// This does not install it or establish creator/Writer authority.
	function rosterResourceMembers(value) {
		if (!Array.isArray(value) || value.length === 0) return undefined;
		const entries = [];
		const authors = new Set();
		const peers = new Set();
		const orders = new Set();
		for (const member of value) {
			if (
				!exactKeys(member, ["author", "peerId", "order"]) ||
				typeof member.author !== "string" ||
				!/^[0-9a-f]{64}$/u.test(member.author) ||
				typeof member.peerId !== "string" ||
				member.peerId.length === 0 ||
				!Number.isSafeInteger(member.order) ||
				member.order < 0 ||
				authors.has(member.author) ||
				peers.has(member.peerId) ||
				orders.has(member.order)
			)
				return undefined;
			authors.add(member.author);
			peers.add(member.peerId);
			orders.add(member.order);
			entries.push(Object.freeze({ author: member.author, peerId: member.peerId, order: member.order }));
		}
		entries.sort((left, right) => left.order - right.order);
		return Object.freeze(entries);
	}
	function rosterValue(value) {
		const entries = rosterResourceMembers(value);
		return entries !== undefined &&
			entries[0].order === 0 &&
			entries[0].author === creatorAuthor &&
			entries[0].peerId === creatorPeerId
			? entries
			: undefined;
	}
	// States and blocks this kernel itself captured. Each is a deeply frozen data value (its byte
	// arrays are fixed-length copies whose contents captureState never inspects), so capturing it
	// again would return a field-for-field identical value: the capture is reused instead.
	// A state captured with an uninstalled roster allowed is reused only where that is allowed.
	const capturedStates = new WeakMap();
	const capturedBlocks = new WeakSet();
	function captureState(value, allowUninstalledRoster = false) {
		const prior = capturedStates.get(value);
		if (prior !== undefined && (prior === false || allowUninstalledRoster)) return value;
		if (
			!exactKeys(value, ["version", "creatorAuthor", "creatorPeerId", "blocks", "outcomes", "roster"]) ||
			value.version !== 2 ||
			value.creatorAuthor !== creatorAuthor ||
			value.creatorPeerId !== creatorPeerId ||
			!Array.isArray(value.blocks) ||
			!Array.isArray(value.outcomes) ||
			!Array.isArray(value.roster)
		)
			throw new TypeError("v3 zone authenticated projection state is invalid");
		const roster =
			value.roster.length === 0 &&
			(allowUninstalledRoster || (value.blocks.length === 0 && value.outcomes.length === 0))
				? Object.freeze([])
				: rosterValue(value.roster);
		if (roster === undefined) throw new TypeError("v3 zone authenticated roster is invalid");
		const blocks = [];
		for (const candidate of value.blocks) {
			const block = capturedBlocks.has(candidate) ? candidate : blockValue(candidate, false);
			if (block === undefined || (blocks.length !== 0 && compareText(blocks[blocks.length - 1].id, block.id) >= 0)) {
				throw new TypeError("v3 zone authenticated projection state is invalid");
			}
			capturedBlocks.add(block);
			blocks.push(block);
		}
		const outcomes = [];
		const outcomeIds = new Set();
		for (const candidate of value.outcomes) {
			const outcome = outcomeValue(candidate);
			if (outcome === undefined || outcomeIds.has(outcome.proof.clientOperationId)) {
				throw new TypeError("v3 zone authenticated projection state is invalid");
			}
			outcomeIds.add(outcome.proof.clientOperationId);
			outcomes.push(outcome);
		}
		const captured = Object.freeze({
			version: 2,
			creatorAuthor,
			creatorPeerId,
			blocks: Object.freeze(blocks),
			outcomes: Object.freeze(outcomes),
			roster,
		});
		capturedStates.set(captured, allowUninstalledRoster);
		return captured;
	}
	function apply(state, operation, author) {
		const capturedState = captureState(state, true);
		// Canonical admission rejects raw accessors/prototypes and detaches binary
		// proof bytes before the artifact sees its declared canonical-input domain.
		const capturedOperation = decodeCanonical(encodeCanonical(operation));
		const action = capturedOperation.action;
		if (action === "acl" || action === "join" || action === "$drp.author-fence.v1")
			return Object.freeze({ state: capturedState, output: null });
		const reducer = selectedBlueprint.reducers[action];
		if (typeof reducer !== "function") throw new TypeError("v3 zone operation is invalid");
		let result;
		try {
			result = reducer({
				state: capturedState,
				operation: capturedOperation,
				...(author === undefined ? {} : { executionContext: { author } }),
			});
		} catch (error) {
			if (typeof error === "string") throw new TypeError(error);
			throw error;
		}
		const freezeOutput = (value) => {
			if (value === null || typeof value !== "object" || value instanceof Uint8Array) return value;
			for (const nested of Object.values(value)) freezeOutput(nested);
			return Object.freeze(value);
		};
		return Object.freeze({
			state: captureState(result.state, true),
			output: freezeOutput(decodeCanonical(encodeCanonical(result.output))),
		});
	}
	// SAME genuine BlueprintStateMachine depth/item envelope. No new fixture-sized
	// byte ceiling or relaxation of canonical admission.
	const PLACEMENT_BASE_LIMITS = Object.freeze({ maxDepth: 16, maxItems: 16_384 });
	/** The closed material record: its base vector and operation groups, or undefined. */
	function placementGrowthMaterial(material) {
		if (
			!exactKeys(material, [
				"exactCanonicalBaseStateBytes",
				"currentOperations",
				"protectedOperations",
				"recoveryOperations",
			])
		)
			return undefined;
		const bases = denseDataArray(material.exactCanonicalBaseStateBytes);
		const groups = [material.currentOperations, material.protectedOperations, material.recoveryOperations].map(
			denseDataArray
		);
		if (bases === undefined || bases.length === 0 || groups.some((group) => group === undefined)) return undefined;
		if (bases.some((bytes) => !(bytes instanceof Uint8Array))) return undefined;
		return { bases, groups };
	}
	/** Resource data only. The native source owner must establish the exact
	 * recognized artifact and completeness of every base/operation vector.
	 * Placement order still determines the actual state; this upper bound covers
	 * any subset/order, original roster declarations and causalJoin no-ops without
	 * running reducers or constructing a future state. One owner for the sync and
	 * the resumable seed: each captured base contributes its blocks and its header,
	 * then complete() adds the operation groups and returns the projection. */
	function placementGrowthAccumulator(groups, bounded) {
		const rows = new Map();
		const headers = [];
		let rosterResource = { byteLength: 1, items: 1, maxDepth: 0 };
		const includeRoster = (roster) => {
			const resource = canonicalArrayResourcesForSizing(
				roster.map((member) => canonicalRecordResourceForSizing(member))
			);
			rosterResource = {
				byteLength: Math.max(rosterResource.byteLength, resource.byteLength),
				items: Math.max(rosterResource.items, resource.items),
				maxDepth: Math.max(rosterResource.maxDepth, resource.maxDepth),
			};
			return resource;
		};
		const blockResource = (block) =>
			spatial
				? canonicalArrayResourcesForSizing(blockRow(block).map((value) => canonicalPrimitiveResourceForSizing(value)))
				: canonicalRecordResourceForSizing(block);
		const unit = blockResource({ id: "x", kind: "x", x: 0, y: 0 });
		const tileCounts = new Map();
		// Track the framing of each occupied tile separately from the widest block per ID.
		// A quote only overlays the tiles it touches. If an ID can occur in different
		// tiles, any replay order is possible, so fall back to singleton framing.
		const arrayHeader = (n) => canonicalArrayResourceForSizing(n, unit).byteLength - n * unit.byteLength;
		const totals = { count: 0, sum: 0, tiles: 0, extraHeaderBytes: 0, relocated: false };
		const addPlacement = (block, changes, counts, next) => {
			const resource = blockResource(block);
			const prior = changes.get(block.id) ?? rows.get(block.id);
			const tile = spatial ? Math.floor(block.x / 16) + "," + Math.floor(block.y / 16) : undefined;
			if (prior === undefined) {
				next.count++;
				if (spatial) {
					const n = counts.get(tile) ?? tileCounts.get(tile) ?? 0;
					if (n === 0) next.tiles++;
					next.extraHeaderBytes += arrayHeader(n + 1) - arrayHeader(n);
					counts.set(tile, n + 1);
				}
			} else if (prior.tile !== tile) next.relocated = true;
			if (prior === undefined || resource.byteLength > prior.byteLength) {
				changes.set(block.id, { byteLength: resource.byteLength, tile });
				next.sum += resource.byteLength - (prior?.byteLength ?? 0);
			}
		};
		const includeBlock = (block) => addPlacement(block, rows, tileCounts, totals);
		const includeHeader = (state) => {
			headers.push({
				version: state.version,
				creatorAuthor: state.creatorAuthor,
				creatorPeerId: state.creatorPeerId,
				outcomes: canonicalArrayResourcesForSizing(state.outcomes.map(outcomeResource)),
				roster: includeRoster(state.roster),
			});
		};
		const complete = () => {
			const includeOperation = (value, includeBlock, includeRoster) => {
				// Detach/validate actual supplied operation material, like apply().
				const operation = decodeCanonical(encodeCanonical(value));
				const block = blockValue(operation, true);
				if (block !== undefined) {
					includeBlock(block);
					return true;
				}
				// Original closed catalog action with no arguments; no new control
				// classification or authority is inferred from this state no-op.
				if (exactKeys(operation, ["action"]) && operation.action === "causalJoin") return true;
				if (
					exactKeys(operation, ["action", "roster"]) &&
					operation.action === "installRoster" &&
					exactKeys(operation.roster, ["entries"])
				) {
					const roster = rosterResourceMembers(operation.roster.entries);
					if (roster === undefined) return false;
					// A declaration is only an actual possible resource alternative.
					// The original reducer/author owner still decides if it may install.
					includeRoster(roster);
					return true;
				}
				if (
					!exactKeys(operation, ["action", "batch"]) ||
					operation.action !== "applicationBatch" ||
					!exactKeys(operation.batch, ["entries", "version"]) ||
					operation.batch.version !== 1
				)
					return false;
				const entries = denseDataArray(operation.batch.entries);
				if (entries === undefined || entries.length < 2 || entries.length > 16) return false;
				let prior = -1;
				for (const entry of entries) {
					if (
						!exactKeys(entry, ["logicalTime", "operation"]) ||
						!Number.isSafeInteger(entry.logicalTime) ||
						entry.logicalTime < 0 ||
						entry.logicalTime <= prior
					)
						return false;
					const placement = blockValue(entry.operation, true);
					if (placement === undefined) return false;
					prior = entry.logicalTime;
					includeBlock(placement);
				}
				return true;
			};
			for (const group of groups)
				for (const operation of group) if (!includeOperation(operation, includeBlock, includeRoster)) return undefined;
			// All captured blocks have the same primitive four-field item/depth
			// shape. Original ARRAY algebra supplies count/framing; only the sum of
			// exact child bytes varies. Never rebuild the complete child vector.
			const minimumPlacementBytes = canonicalRecordResourceForSizing({
				action: "placeBlock",
				id: "x",
				kind: "x",
				x: 0,
				y: 0,
			}).byteLength;
			const rosterUnit = canonicalRecordResourceForSizing({ author: creatorAuthor, peerId: "x", order: 0 });
			const bound = ({ count, sum, tiles, extraHeaderBytes, relocated }, roster) => {
				const uniform = canonicalArrayResourceForSizing(count, unit);
				const blocks = { ...uniform, byteLength: uniform.byteLength + sum - count * unit.byteLength };
				let board = { blocks };
				if (spatial) {
					// Each inner array adds its own framing and one slot per block.
					// Unknown future coordinates also require one possible tile per ID.
					const empty = canonicalArrayResourceForSizing(0, unit);
					const outer = canonicalArrayResourceForSizing(relocated ? count : tiles, empty);
					// The outer resource already includes an empty array header per tile.
					// A singleton has the same header width as an empty array.
					board = {
						blockChunks: {
							byteLength: outer.byteLength + sum + (relocated ? 0 : extraHeaderBytes),
							items: outer.items + uniform.items - 1,
							maxDepth: count === 0 ? 0 : uniform.maxDepth + 1,
						},
					};
				}
				const resources = headers.map((header) => canonicalRecordResourceForSizing({ ...header, ...board, roster }));
				const resource = Object.freeze({
					byteLength: Math.max(...resources.map((row) => row.byteLength)),
					items: Math.max(...resources.map((row) => row.items)),
					maxDepth: Math.max(...resources.map((row) => row.maxDepth)),
					blockCount: count,
				});
				// SAME original BlueprintStateMachine item/depth envelope. This is
				// local planner availability, never a new operation validity limit.
				return !bounded || (resource.items <= 16_384 && resource.maxDepth <= 16) ? resource : undefined;
			};
			if (bound(totals, rosterResource) === undefined) return undefined;
			const prepare = (operations) => {
				const values = denseDataArray(operations);
				if (values === undefined) return undefined;
				const changed = new Map();
				const counts = new Map();
				const next = { ...totals };
				let roster = { ...rosterResource };
				const addBlock = (block) => addPlacement(block, changed, counts, next);
				const addRoster = (members) => {
					const resource = canonicalArrayResourcesForSizing(
						members.map((member) => canonicalRecordResourceForSizing(member))
					);
					roster = {
						byteLength: Math.max(roster.byteLength, resource.byteLength),
						items: Math.max(roster.items, resource.items),
						maxDepth: Math.max(roster.maxDepth, resource.maxDepth),
					};
				};
				for (const operation of values) if (!includeOperation(operation, addBlock, addRoster)) return undefined;
				const resource = bound(next, roster);
				return resource === undefined ? undefined : { changed, counts, totals: next, roster, resource };
			};
			return Object.freeze({
				advance: (operations) => {
					try {
						const next = prepare(operations);
						if (next === undefined) return false;
						for (const [id, resource] of next.changed) rows.set(id, resource);
						for (const [tile, count] of next.counts) tileCounts.set(tile, count);
						Object.assign(totals, next.totals);
						rosterResource = next.roster;
						return true;
					} catch {
						return false;
					}
				},
				quote: (candidateOperation) => {
					try {
						return prepare([candidateOperation])?.resource;
					} catch {
						return undefined;
					}
				},
				// SAME max-per-ID/roster/header theorem over complete accepted and
				// protected material. No candidate, fabricated operation or reducer.
				quoteWithoutApplicationCandidate: () => {
					try {
						return bound(totals, rosterResource);
					} catch {
						return undefined;
					}
				},
				// Whole-window resource DATA, not a prospective operation. Each new
				// block is a placement operation with only its action field removed;
				// each possible roster is an ARRAY already inside its declaration.
				// Their aggregate encoded bytes therefore cost at most the ORIGINAL
				// whole-operation byte budget ONCE, including batch wrappers. Existing
				// max-per-ID material remains, even for overwritten IDs. Only the
				// blocks ARRAY count header can grow outside those operation bytes.
				quoteWindow: (declaration) => {
					try {
						if (
							!exactKeys(declaration, ["maxAdditionalActions", "maxAdditionalOperationBytes"]) ||
							![Object.prototype, null].includes(Object.getPrototypeOf(declaration))
						)
							return undefined;
						const descriptors = Object.getOwnPropertyDescriptors(declaration);
						const actions = descriptors.maxAdditionalActions.value,
							budget = descriptors.maxAdditionalOperationBytes.value;
						if (
							![actions, budget].every((value) => Number.isSafeInteger(value) && value >= 0) ||
							!descriptors.maxAdditionalActions.enumerable ||
							!descriptors.maxAdditionalOperationBytes.enumerable
						)
							return undefined;
						if (actions === 0 || budget === 0) {
							const resource = bound(totals, rosterResource);
							return resource === undefined
								? undefined
								: Object.freeze({
										byteLength: resource.byteLength,
										items: resource.items,
										maxDepth: resource.maxDepth,
									});
						}
						const count = rows.size + Math.min(actions, Math.floor(budget / minimumPlacementBytes));
						if (!Number.isSafeInteger(count)) return undefined;
						// One roster action can contain many members. Its actual complete
						// encoding pays for every primitive member and ARRAY edge; fixed
						// author width/nonempty peer/safe integer make this the minimum.
						const futureRoster = canonicalArrayResourceForSizing(
							Math.floor(budget / rosterUnit.byteLength),
							rosterUnit
						);
						const roster = {
							byteLength: rosterResource.byteLength,
							items: Math.max(rosterResource.items, futureRoster.items),
							maxDepth: Math.max(rosterResource.maxDepth, futureRoster.maxDepth),
						};
						// Byte and item maxima need not occur together. This rectangle
						// uses existing roster bytes plus the aggregate growth budget,
						// and independently dominates every possible roster item shape.
						const resource = bound({ ...totals, count, relocated: true }, roster);
						if (resource === undefined || !Number.isSafeInteger(resource.byteLength + budget)) return undefined;
						return Object.freeze({
							byteLength: resource.byteLength + budget,
							items: resource.items,
							maxDepth: resource.maxDepth,
						});
					} catch {
						return undefined;
					}
				},
			});
		};
		return { includeBlock, includeHeader, complete };
	}
	function placementGrowthProjection(material, bounded) {
		try {
			const captured = placementGrowthMaterial(material);
			if (captured === undefined) return undefined;
			const growth = placementGrowthAccumulator(captured.groups, bounded);
			for (const bytes of captured.bases) {
				const state = (spatial?.captureState ?? captureState)(decodeCanonical(bytes, PLACEMENT_BASE_LIMITS));
				const exact = encodeCanonical(state);
				if (exact.byteLength !== bytes.byteLength || !exact.every((byte, index) => byte === bytes[index]))
					return undefined;
				materializeZoneBlocks(state).forEach(growth.includeBlock);
				growth.includeHeader(state);
			}
			return growth.complete();
		} catch {
			// Missing/unsupported pure material is not invalidity or admission.
			return undefined;
		}
	}
	const boardField = spatial ? "blockChunks" : "blocks";
	const STATE_FIELDS = Object.freeze(["version", "creatorAuthor", "creatorPeerId", boardField, "outcomes", "roster"]);
	/** The resumable form of createPlacementGrowthProjection over the SAME material and the SAME result:
	 * each base is walked in bounded byte steps (createCanonicalWalker accepts exactly the exact canonical
	 * bytes, so the sync form's re-encode comparison holds without a re-encode), every block, outcome and
	 * roster entry passes the same captureState checks, and the order captureState normalizes (approval
	 * signers, roster orders) must already hold, as the sync form's byte comparison requires. Then the
	 * same completion. A refused base throws from step; the seed grants nothing. */
	function beginPlacementGrowthProjection(material) {
		let captured;
		try {
			captured = placementGrowthMaterial(material);
		} catch {
			return undefined;
		}
		if (captured === undefined) return undefined;
		const growth = placementGrowthAccumulator(captured.groups, true);
		const invalid = () => {
			throw new TypeError("v3 zone authenticated projection state is invalid");
		};
		let index = 0;
		let walker;
		let base;
		let state = "walking";
		const visit = (event) => {
			if (event.depth === 0) {
				if (event.type === "value" || event.kind !== "object") invalid();
				return;
			}
			if (event.depth === 1) {
				const field = event.key;
				if (event.type === "leave") {
					base.field = undefined;
					return;
				}
				if (!STATE_FIELDS.includes(field)) invalid();
				base.fields.add(field);
				if (event.type === "enter") {
					if (event.kind !== "array" || (field !== boardField && field !== "outcomes" && field !== "roster")) invalid();
					base.field = field;
					return;
				}
				if (
					field === "version"
						? event.value !== (spatial ? 3 : 2)
						: field === "creatorAuthor"
							? event.value !== creatorAuthor
							: field === "creatorPeerId"
								? event.value !== creatorPeerId
								: true
				)
					invalid();
				return;
			}
			if (event.type !== "value" || event.depth !== 2) invalid();
			if (base.field === "blockChunks") {
				if (!Array.isArray(event.value) || !event.value.length) invalid();
				let last;
				for (const item of event.value) {
					const block = rowBlock(item);
					if (
						!block ||
						base.ids.has(block.id) ||
						(last
							? compareTile(last, block) !== 0 || compareText(last.id, block.id) >= 0
							: base.tile && compareTile(base.tile, block) >= 0)
					)
						invalid();
					base.ids.add(block.id);
					last = block;
					growth.includeBlock(block);
					base.blockCount++;
				}
				base.tile = last;
			} else if (base.field === "blocks") {
				const block = blockValue(event.value, false);
				if (block === undefined || (base.lastBlockId !== undefined && compareText(base.lastBlockId, block.id) >= 0))
					invalid();
				base.lastBlockId = block.id;
				base.blockCount++;
				growth.includeBlock(block);
			} else if (base.field === "outcomes") {
				const outcome = spatial ? outcomePlainValueV3(event.value) : outcomeValue(event.value);
				if (
					outcome === undefined ||
					base.outcomeIds.has(outcome.proof.clientOperationId) ||
					event.value.proof.approvals[0].signer !== outcome.proof.approvals[0].signer
				)
					invalid();
				base.outcomeIds.add(outcome.proof.clientOperationId);
				base.outcomes.push(outcome);
			} else if (base.field === "roster") {
				base.roster.push(event.value);
			} else invalid();
		};
		const closeBase = () => {
			if (base.fields.size !== STATE_FIELDS.length) invalid();
			let roster = Object.freeze([]);
			if (base.roster.length !== 0 || base.blockCount !== 0 || base.outcomes.length !== 0) {
				roster = rosterValue(base.roster);
				if (roster === undefined || roster.some((entry, at) => entry.order !== base.roster[at].order)) invalid();
			}
			growth.includeHeader({ version: spatial ? 3 : 2, creatorAuthor, creatorPeerId, outcomes: base.outcomes, roster });
		};
		return Object.freeze({
			step(byteBudget) {
				if (state === "failed") throw new TypeError("v3 zone placement seed failed");
				if (state === "walked") return true;
				try {
					if (walker === undefined) {
						walker = createCanonicalWalker(captured.bases[index], { splitDepth: 2, limits: PLACEMENT_BASE_LIMITS });
						base = {
							ids: new Set(),
							fields: new Set(),
							field: undefined,
							lastBlockId: undefined,
							blockCount: 0,
							outcomes: [],
							outcomeIds: new Set(),
							roster: [],
						};
					}
					if (!walker.step(byteBudget, visit)) return false;
					closeBase();
					walker = undefined;
					index++;
					if (index < captured.bases.length) return false;
					state = "walked";
					return true;
				} catch (error) {
					state = "failed";
					throw error;
				}
			},
			finish() {
				if (state !== "walked") return undefined;
				try {
					return growth.complete();
				} catch {
					return undefined;
				}
			},
		});
	}
	function createPlacementGrowthProjection(material) {
		return placementGrowthProjection(material, true);
	}
	function readPlacementGrowthBound(material) {
		if (
			!exactKeys(material, [
				"exactCanonicalBaseStateBytes",
				"currentOperations",
				"protectedOperations",
				"recoveryOperations",
				"candidateOperation",
			])
		)
			return undefined;
		const { candidateOperation, ...seed } = material;
		return placementGrowthProjection(seed, false)?.quote(candidateOperation);
	}
	const reduce = (input) => apply(input.state, input.operation, input.executionContext?.author);
	return Object.freeze({
		emptyState: () => emptyZoneState(creatorAuthor, creatorPeerId),
		...(spatial ? { spatial } : {}),
		apply,
		captureState,
		blockForOperation: (operation) => blockValue(operation, true),
		readPlacementGrowthBound,
		createPlacementGrowthProjection,
		beginPlacementGrowthProjection,
		reducers: Object.freeze({
			"acl": reduce,
			"applicationBatch": reduce,
			"causalJoin": reduce,
			"commit-outcome-v1": reduce,
			"installRoster": reduce,
			"migrationActivation": reduce,
			"migrationRecord": reduce,
			"placeBlock": reduce,
		}),
	});
}

// ---- Grid v3-zone.v3 Chunked Shared-State (ecmascript-2024-sync-shared-state-v1) ----

const ZONE_STATE_V3_CHUNK_MAX = 16;
const CANONICAL_DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const CANONICAL_DEFAULT_MAX_ITEMS = 1_000_000;
const HEX_CHARS_V3 = "0123456789abcdef";

const V3_OBJECT_TAG = encodeCanonical({})[0];
const V3_ARRAY_TAG = encodeCanonical([])[0];
const V3_KEY_ROSTER = encodeCanonical("roster");
const V3_KEY_VERSION = encodeCanonical("version");
const V3_VAL_VERSION = encodeCanonical(3);
const V3_KEY_OUTCOMES = encodeCanonical("outcomes");
const V3_KEY_BLOCK_CHUNKS = encodeCanonical("blockChunks");
const V3_KEY_CREATOR_AUTHOR = encodeCanonical("creatorAuthor");
const V3_KEY_CREATOR_PEER_ID = encodeCanonical("creatorPeerId");

const v3CanonicalChunkCache = new WeakMap();
function zoneChunkEncoding(chunk) {
	let entry = v3CanonicalChunkCache.get(chunk);
	if (!entry) {
		entry = { bytes: encodeCanonical(chunk) };
		if (v3DeeplyImmutableChunks.has(chunk)) v3CanonicalChunkCache.set(chunk, entry);
	}
	return entry;
}
// Content identity for comparing chunks across checkpoints. The signed room
// digest continues to cover the complete canonical state.
function zoneChunkDigest(chunk) {
	const entry = zoneChunkEncoding(chunk);
	entry.digest ??= bytesToHexV3(hashDomain("ts-drp/zone-chunk/v3", entry.bytes));
	return entry.digest;
}
const v3CanonicalAuxCache = new WeakMap();
// Brand sets populated ONLY for recursively frozen values created/validated by this module.
// External shallowly-frozen objects are never branded and always encode via uncached encodeCanonical.
const v3DeeplyImmutableStates = new WeakSet();
const v3DeeplyImmutableChunks = new WeakSet();
const v3DeeplyImmutableAux = new WeakSet();

function writeCanonicalVarUint(out, offset, value) {
	let rest = value;
	while (rest >= 0x80) {
		out[offset++] = rest % 0x80 | 0x80;
		rest = Math.floor(rest / 0x80);
	}
	out[offset++] = rest;
	return offset;
}

function canonicalVarUintLength(value) {
	let width = 1;
	let rest = value;
	while (rest >= 0x80) {
		rest = Math.floor(rest / 0x80);
		width += 1;
	}
	return width;
}

function isPlainCanonicalObject(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function isWellFormedCanonicalString(value) {
	if (typeof value !== "string") return false;
	// Leading U+FEFF is stripped by decodeCanonical; defer to canonical round-trip if present.
	if (value.length > 0 && value.charCodeAt(0) === 0xfeff) return false;
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
			if (next < 0xdc00 || next > 0xdfff) return false;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

function fastValidatePlaceBlockOp(operation) {
	if (!isPlainCanonicalObject(operation)) return undefined;
	const ownKeys = Reflect.ownKeys(operation);
	if (ownKeys.length !== 5) return undefined;
	for (const key of ["action", "id", "kind", "x", "y"]) {
		const desc = Object.getOwnPropertyDescriptor(operation, key);
		if (desc === undefined || !desc.enumerable || !Object.hasOwn(desc, "value")) return undefined;
	}
	if (
		operation.action !== "placeBlock" ||
		typeof operation.id !== "string" ||
		operation.id.length === 0 ||
		operation.id.length > 65_536 ||
		typeof operation.kind !== "string" ||
		operation.kind.length === 0 ||
		operation.kind.length > 65_536 ||
		!Number.isSafeInteger(operation.x) ||
		!Number.isSafeInteger(operation.y) ||
		!isWellFormedCanonicalString(operation.id) ||
		!isWellFormedCanonicalString(operation.kind)
	) {
		return undefined;
	}
	return {
		action: "placeBlock",
		id: operation.id,
		kind: operation.kind,
		x: operation.x === 0 ? 0 : operation.x,
		y: operation.y === 0 ? 0 : operation.y,
	};
}

function bytesToHexV3(bytes) {
	let out = "";
	for (let i = 0; i < bytes.length; i += 1) {
		const b = bytes[i];
		out += HEX_CHARS_V3[(b >>> 4) & 0x0f] + HEX_CHARS_V3[b & 0x0f];
	}
	return out;
}

function hexToBytesV3(hex) {
	if (typeof hex !== "string" || (hex.length & 1) !== 0 || !/^[0-9a-f]*$/u.test(hex)) {
		throw new TypeError("v3 zone hex encoding is invalid");
	}
	const out = new Uint8Array(hex.length >>> 1);
	for (let i = 0; i < out.length; i += 1) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

function outcomePlainValueV3(value) {
	if (!exactKeys(value, ["action", "proof"]) || value.action !== "commit-outcome-v1") return undefined;
	const proof = value.proof;
	if (
		!exactKeys(proof, [
			"action",
			"approvals",
			"clientOperationId",
			"exactCanonicalIntentBytes",
			"exactCanonicalPayloadBytes",
		]) ||
		proof.action !== "commit-outcome-v1" ||
		typeof proof.clientOperationId !== "string" ||
		proof.clientOperationId.length === 0 ||
		!Array.isArray(proof.approvals) ||
		(proof.approvals.length !== 1 && proof.approvals.length !== 2) ||
		typeof proof.exactCanonicalIntentBytes !== "string" ||
		(proof.exactCanonicalIntentBytes.length & 1) !== 0 ||
		!/^[0-9a-f]*$/u.test(proof.exactCanonicalIntentBytes) ||
		typeof proof.exactCanonicalPayloadBytes !== "string" ||
		(proof.exactCanonicalPayloadBytes.length & 1) !== 0 ||
		!/^[0-9a-f]*$/u.test(proof.exactCanonicalPayloadBytes)
	) {
		return undefined;
	}
	const approvals = [];
	for (const approval of proof.approvals) {
		if (
			!exactKeys(approval, ["signature", "signer"]) ||
			typeof approval.signer !== "string" ||
			!/^[0-9a-f]{64}$/u.test(approval.signer) ||
			typeof approval.signature !== "string" ||
			!/^[0-9a-f]{128}$/u.test(approval.signature)
		) {
			return undefined;
		}
		approvals.push(Object.freeze({ signer: approval.signer, signature: approval.signature }));
	}
	approvals.sort((left, right) => compareText(left.signer, right.signer));
	if (approvals.length === 2 && approvals[0].signer === approvals[1].signer) return undefined;
	return Object.freeze({
		action: "commit-outcome-v1",
		proof: Object.freeze({
			action: "commit-outcome-v1",
			approvals: Object.freeze(approvals),
			clientOperationId: proof.clientOperationId,
			exactCanonicalIntentBytes: proof.exactCanonicalIntentBytes,
			exactCanonicalPayloadBytes: proof.exactCanonicalPayloadBytes,
		}),
	});
}

function emptyZoneStateV3(creatorAuthor, creatorPeerId) {
	const blockChunks = Object.freeze([]);
	const outcomes = Object.freeze([]);
	const roster = Object.freeze([]);
	v3DeeplyImmutableAux.add(outcomes);
	v3DeeplyImmutableAux.add(roster);
	const state = Object.freeze({
		version: 3,
		creatorAuthor,
		creatorPeerId,
		blockChunks,
		outcomes,
		roster,
	});
	v3DeeplyImmutableStates.add(state);
	return state;
}

function materializeZoneBlocks(state) {
	if (state !== null && typeof state === "object" && state.version === 3 && Array.isArray(state.blockChunks)) {
		const flat = [];
		for (let c = 0; c < state.blockChunks.length; c += 1) {
			const chunk = state.blockChunks[c];
			for (let i = 0; i < chunk.length; i += 1) flat.push(Array.isArray(chunk[i]) ? rowBlock(chunk[i]) : chunk[i]);
		}
		return flat;
	}
	if (state !== null && typeof state === "object" && state.version === 2 && Array.isArray(state.blocks)) {
		return state.blocks.slice();
	}
	throw new TypeError("v3 zone state is invalid");
}

function zoneStateV2ToV3(v2State, spatial = false) {
	if (
		!isPlainCanonicalObject(v2State) ||
		!exactKeys(v2State, ["version", "creatorAuthor", "creatorPeerId", "blocks", "outcomes", "roster"]) ||
		v2State.version !== 2 ||
		typeof v2State.creatorAuthor !== "string" ||
		!/^[0-9a-f]{64}$/u.test(v2State.creatorAuthor) ||
		typeof v2State.creatorPeerId !== "string" ||
		v2State.creatorPeerId.length === 0 ||
		!Array.isArray(v2State.blocks) ||
		!Array.isArray(v2State.outcomes) ||
		!Array.isArray(v2State.roster)
	) {
		throw new TypeError("v3 zone v2 state is invalid");
	}
	const validatedBlocks = [];
	let prevId = undefined;
	for (const candidate of v2State.blocks) {
		const block = blockValue(candidate, false);
		if (block === undefined || (prevId !== undefined && compareText(prevId, block.id) >= 0)) {
			throw new TypeError("v3 zone v2 state is invalid");
		}
		prevId = block.id;
		validatedBlocks.push(
			Object.freeze({
				id: block.id,
				kind: block.kind,
				x: block.x === 0 ? 0 : block.x,
				y: block.y === 0 ? 0 : block.y,
			})
		);
	}
	const blockChunks = [];
	if (spatial) validatedBlocks.sort((a, b) => compareTile(a, b) || compareText(a.id, b.id));
	for (let i = 0; i < validatedBlocks.length; ) {
		let end = i + 1;
		if (spatial)
			while (end < validatedBlocks.length && compareTile(validatedBlocks[i], validatedBlocks[end]) === 0) end++;
		else end = i + ZONE_STATE_V3_CHUNK_MAX;
		const slice = validatedBlocks.slice(i, end);
		if (spatial) for (let row = 0; row < slice.length; row++) slice[row] = blockRow(slice[row]);
		i = end;
		const frozenChunk = Object.freeze(slice);
		v3DeeplyImmutableChunks.add(frozenChunk);
		blockChunks.push(frozenChunk);
	}
	const outcomeIds = new Set();
	const validatedOutcomes = [];
	for (const candidate of v2State.outcomes) {
		const o = outcomeValue(candidate);
		if (o === undefined || outcomeIds.has(o.proof.clientOperationId)) {
			throw new TypeError("v3 zone v2 state is invalid");
		}
		outcomeIds.add(o.proof.clientOperationId);
		validatedOutcomes.push(
			Object.freeze({
				action: "commit-outcome-v1",
				proof: Object.freeze({
					action: "commit-outcome-v1",
					approvals: Object.freeze(
						o.proof.approvals.map((a) => Object.freeze({ signer: a.signer, signature: bytesToHexV3(a.signature) }))
					),
					clientOperationId: o.proof.clientOperationId,
					exactCanonicalIntentBytes: bytesToHexV3(o.proof.exactCanonicalIntentBytes),
					exactCanonicalPayloadBytes: bytesToHexV3(o.proof.exactCanonicalPayloadBytes),
				}),
			})
		);
	}
	const outcomes = Object.freeze(validatedOutcomes);
	const rosterAuthors = new Set();
	const rosterPeers = new Set();
	const rosterOrders = new Set();
	const validatedRoster = [];
	for (const member of v2State.roster) {
		if (
			!isPlainCanonicalObject(member) ||
			!exactKeys(member, ["author", "peerId", "order"]) ||
			typeof member.author !== "string" ||
			!/^[0-9a-f]{64}$/u.test(member.author) ||
			typeof member.peerId !== "string" ||
			member.peerId.length === 0 ||
			!Number.isSafeInteger(member.order) ||
			member.order < 0 ||
			rosterAuthors.has(member.author) ||
			rosterPeers.has(member.peerId) ||
			rosterOrders.has(member.order)
		) {
			throw new TypeError("v3 zone v2 state is invalid");
		}
		rosterAuthors.add(member.author);
		rosterPeers.add(member.peerId);
		rosterOrders.add(member.order);
		validatedRoster.push(
			Object.freeze({
				author: member.author,
				peerId: member.peerId,
				order: member.order === 0 ? 0 : member.order,
			})
		);
	}
	validatedRoster.sort((left, right) => left.order - right.order);
	if (
		validatedRoster.length > 0 &&
		(validatedRoster[0].order !== 0 ||
			validatedRoster[0].author !== v2State.creatorAuthor ||
			validatedRoster[0].peerId !== v2State.creatorPeerId)
	) {
		throw new TypeError("v3 zone v2 state is invalid");
	}
	const roster = Object.freeze(validatedRoster);
	v3DeeplyImmutableAux.add(outcomes);
	v3DeeplyImmutableAux.add(roster);
	const converted = Object.freeze({
		version: 3,
		creatorAuthor: v2State.creatorAuthor,
		creatorPeerId: v2State.creatorPeerId,
		blockChunks: Object.freeze(blockChunks),
		outcomes,
		roster,
	});
	v3DeeplyImmutableStates.add(converted);
	return converted;
}

function zoneBinaryOutcomes(values) {
	const outcomeIds = new Set();
	const outcomes = [];
	for (const candidate of values) {
		const o = outcomePlainValueV3(candidate);
		if (o === undefined || outcomeIds.has(o.proof.clientOperationId)) {
			throw new TypeError("v3 zone v3 state is invalid");
		}
		outcomeIds.add(o.proof.clientOperationId);
		outcomes.push(
			Object.freeze({
				action: "commit-outcome-v1",
				proof: Object.freeze({
					action: "commit-outcome-v1",
					approvals: Object.freeze(
						o.proof.approvals.map((a) => Object.freeze({ signer: a.signer, signature: hexToBytesV3(a.signature) }))
					),
					clientOperationId: o.proof.clientOperationId,
					exactCanonicalIntentBytes: hexToBytesV3(o.proof.exactCanonicalIntentBytes),
					exactCanonicalPayloadBytes: hexToBytesV3(o.proof.exactCanonicalPayloadBytes),
				}),
			})
		);
	}
	return Object.freeze(outcomes);
}
function zoneStateV3ToV2(v3State) {
	if (
		!isPlainCanonicalObject(v3State) ||
		!exactKeys(v3State, ["version", "creatorAuthor", "creatorPeerId", "blockChunks", "outcomes", "roster"]) ||
		v3State.version !== 3 ||
		typeof v3State.creatorAuthor !== "string" ||
		!/^[0-9a-f]{64}$/u.test(v3State.creatorAuthor) ||
		typeof v3State.creatorPeerId !== "string" ||
		v3State.creatorPeerId.length === 0 ||
		!Array.isArray(v3State.blockChunks) ||
		!Array.isArray(v3State.outcomes) ||
		!Array.isArray(v3State.roster)
	) {
		throw new TypeError("v3 zone v3 state is invalid");
	}
	const blocks = [];
	let prevId = undefined;
	for (const candidateChunk of v3State.blockChunks) {
		if (
			!Array.isArray(candidateChunk) ||
			candidateChunk.length === 0 ||
			candidateChunk.length > ZONE_STATE_V3_CHUNK_MAX
		) {
			throw new TypeError("v3 zone v3 state is invalid");
		}
		for (const candidateBlock of candidateChunk) {
			const block = blockValue(candidateBlock, false);
			if (block === undefined || (prevId !== undefined && compareText(prevId, block.id) >= 0)) {
				throw new TypeError("v3 zone v3 state is invalid");
			}
			prevId = block.id;
			blocks.push(
				Object.freeze({
					id: block.id,
					kind: block.kind,
					x: block.x === 0 ? 0 : block.x,
					y: block.y === 0 ? 0 : block.y,
				})
			);
		}
	}
	const outcomes = zoneBinaryOutcomes(v3State.outcomes);
	const rosterAuthors = new Set();
	const rosterPeers = new Set();
	const rosterOrders = new Set();
	const roster = [];
	for (const member of v3State.roster) {
		if (
			!isPlainCanonicalObject(member) ||
			!exactKeys(member, ["author", "peerId", "order"]) ||
			typeof member.author !== "string" ||
			!/^[0-9a-f]{64}$/u.test(member.author) ||
			typeof member.peerId !== "string" ||
			member.peerId.length === 0 ||
			!Number.isSafeInteger(member.order) ||
			member.order < 0 ||
			rosterAuthors.has(member.author) ||
			rosterPeers.has(member.peerId) ||
			rosterOrders.has(member.order)
		) {
			throw new TypeError("v3 zone v3 state is invalid");
		}
		rosterAuthors.add(member.author);
		rosterPeers.add(member.peerId);
		rosterOrders.add(member.order);
		roster.push(
			Object.freeze({
				author: member.author,
				peerId: member.peerId,
				order: member.order === 0 ? 0 : member.order,
			})
		);
	}
	roster.sort((left, right) => left.order - right.order);
	if (
		roster.length > 0 &&
		(roster[0].order !== 0 || roster[0].author !== v3State.creatorAuthor || roster[0].peerId !== v3State.creatorPeerId)
	) {
		throw new TypeError("v3 zone v3 state is invalid");
	}
	return Object.freeze({
		version: 2,
		creatorAuthor: v3State.creatorAuthor,
		creatorPeerId: v3State.creatorPeerId,
		blocks: Object.freeze(blocks),
		outcomes: Object.freeze(outcomes),
		roster: Object.freeze(roster),
	});
}

/**
 * Encodes a `ZoneStateV3` into exact `@ts-drp/canonical` bytes using WeakMap-cached per-chunk
 * canonical byte slices for frozen chunks. Produces byte-for-byte identical output to
 * `encodeCanonical(state)` while touching only dirty chunks (~16 blocks) instead of all blocks.
 */
function encodeZoneStateV3Canonical(state) {
	// Only use cached chunk/aux canonical encodings for deeply immutable states branded by this module.
	// Unverified or shallowly-frozen caller objects always fall back to uncached encodeCanonical(state).
	if (
		!v3DeeplyImmutableStates.has(state) ||
		state === null ||
		typeof state !== "object" ||
		state.version !== 3 ||
		!Array.isArray(state.blockChunks) ||
		!Array.isArray(state.outcomes) ||
		!Array.isArray(state.roster)
	) {
		return encodeCanonical(state);
	}
	const chunks = state.blockChunks;
	const chunkCount = chunks.length;
	const encodedChunks = new Array(chunkCount);
	let chunksPayloadBytes = 0;
	let totalBlockCount = 0;
	for (let i = 0; i < chunkCount; i += 1) {
		const chunk = chunks[i];
		totalBlockCount += chunk.length;
		const { bytes } = zoneChunkEncoding(chunk);
		encodedChunks[i] = bytes;
		chunksPayloadBytes += bytes.byteLength;
	}
	const immutableRoster = v3DeeplyImmutableAux.has(state.roster);
	let rosterBytes = immutableRoster ? v3CanonicalAuxCache.get(state.roster) : undefined;
	if (rosterBytes === undefined) {
		rosterBytes = encodeCanonical(state.roster);
		if (immutableRoster) v3CanonicalAuxCache.set(state.roster, rosterBytes);
	}
	const immutableOutcomes = v3DeeplyImmutableAux.has(state.outcomes);
	let outcomesBytes = immutableOutcomes ? v3CanonicalAuxCache.get(state.outcomes) : undefined;
	if (outcomesBytes === undefined) {
		outcomesBytes = encodeCanonical(state.outcomes);
		if (immutableOutcomes) v3CanonicalAuxCache.set(state.outcomes, outcomesBytes);
	}
	const creatorAuthorBytes = encodeCanonical(state.creatorAuthor);
	const creatorPeerIdBytes = encodeCanonical(state.creatorPeerId);
	const chunksArrayHeaderLen = 1 + canonicalVarUintLength(chunkCount);
	const totalBytes =
		2 +
		V3_KEY_ROSTER.byteLength +
		rosterBytes.byteLength +
		V3_KEY_VERSION.byteLength +
		V3_VAL_VERSION.byteLength +
		V3_KEY_OUTCOMES.byteLength +
		outcomesBytes.byteLength +
		V3_KEY_BLOCK_CHUNKS.byteLength +
		chunksArrayHeaderLen +
		chunksPayloadBytes +
		V3_KEY_CREATOR_AUTHOR.byteLength +
		creatorAuthorBytes.byteLength +
		V3_KEY_CREATOR_PEER_ID.byteLength +
		creatorPeerIdBytes.byteLength;
	// Canonical item count bound (a spatial block, a row, has fewer than its 9): root(1) + 6 keys + 3 scalars + 3 arrays(1+chunkCount+totalBlockCount*9 + roster*7 + outcomes*23).
	// If aggregate canonical byte or item limits are approached, delegate to encodeCanonical(state) for identical limit enforcement.
	const totalItems = 13 + chunkCount + totalBlockCount * 9 + state.roster.length * 7 + state.outcomes.length * 23;
	if (totalBytes > CANONICAL_DEFAULT_MAX_BYTES || totalItems > CANONICAL_DEFAULT_MAX_ITEMS) {
		return encodeCanonical(state);
	}
	const out = new Uint8Array(totalBytes);
	let offset = 0;
	out[offset++] = V3_OBJECT_TAG;
	out[offset++] = 0x06;
	out.set(V3_KEY_ROSTER, offset);
	offset += V3_KEY_ROSTER.byteLength;
	out.set(rosterBytes, offset);
	offset += rosterBytes.byteLength;
	out.set(V3_KEY_VERSION, offset);
	offset += V3_KEY_VERSION.byteLength;
	out.set(V3_VAL_VERSION, offset);
	offset += V3_VAL_VERSION.byteLength;
	out.set(V3_KEY_OUTCOMES, offset);
	offset += V3_KEY_OUTCOMES.byteLength;
	out.set(outcomesBytes, offset);
	offset += outcomesBytes.byteLength;
	out.set(V3_KEY_BLOCK_CHUNKS, offset);
	offset += V3_KEY_BLOCK_CHUNKS.byteLength;
	out[offset++] = V3_ARRAY_TAG;
	offset = writeCanonicalVarUint(out, offset, chunkCount);
	for (let i = 0; i < chunkCount; i += 1) {
		const cb = encodedChunks[i];
		out.set(cb, offset);
		offset += cb.byteLength;
	}
	out.set(V3_KEY_CREATOR_AUTHOR, offset);
	offset += V3_KEY_CREATOR_AUTHOR.byteLength;
	out.set(creatorAuthorBytes, offset);
	offset += creatorAuthorBytes.byteLength;
	out.set(V3_KEY_CREATOR_PEER_ID, offset);
	offset += V3_KEY_CREATOR_PEER_ID.byteLength;
	out.set(creatorPeerIdBytes, offset);
	return out;
}

/**
 * Creates the chunked `v3-zone.v3` shared-state kernel backed by `zone-state-v3-artifact.mts`
 * under `ecmascript-2024-sync-shared-state-v1`. Untouched 16-block chunks are structurally shared
 * across transitions and their canonical byte encodings are cached via WeakMap.
 */
function createChunkedZoneStateKernel(creatorAuthor, creatorPeerId, spatial = false) {
	const selected = spatial ? spatialBlueprint : blueprintV3;
	if (
		typeof creatorAuthor !== "string" ||
		!/^[0-9a-f]{64}$/u.test(creatorAuthor) ||
		typeof creatorPeerId !== "string" ||
		creatorPeerId.length === 0
	) {
		throw new TypeError("v3 zone creator identity is invalid");
	}
	function rosterValue(value) {
		if (!Array.isArray(value) || value.length === 0) return undefined;
		const entries = [];
		const authors = new Set();
		const peers = new Set();
		const orders = new Set();
		for (const member of value) {
			if (
				!exactKeys(member, ["author", "peerId", "order"]) ||
				typeof member.author !== "string" ||
				!/^[0-9a-f]{64}$/u.test(member.author) ||
				typeof member.peerId !== "string" ||
				member.peerId.length === 0 ||
				!Number.isSafeInteger(member.order) ||
				member.order < 0 ||
				authors.has(member.author) ||
				peers.has(member.peerId) ||
				orders.has(member.order)
			)
				return undefined;
			authors.add(member.author);
			peers.add(member.peerId);
			orders.add(member.order);
			entries.push(
				Object.freeze({
					author: member.author,
					peerId: member.peerId,
					order: member.order === 0 ? 0 : member.order,
				})
			);
		}
		entries.sort((left, right) => left.order - right.order);
		return entries[0].order === 0 && entries[0].author === creatorAuthor && entries[0].peerId === creatorPeerId
			? Object.freeze(entries)
			: undefined;
	}
	const capturedStates = new WeakMap();
	const capturedChunks = new WeakSet();
	const capturedBlocks = new WeakSet();
	const capturedRosters = new WeakSet();
	const capturedOutcomes = new WeakSet();

	function captureState(value, allowUninstalledRoster = false, trusted = false) {
		const prior = capturedStates.get(value);
		if (prior !== undefined && (prior === false || allowUninstalledRoster)) return value;
		if (
			!exactKeys(value, ["version", "creatorAuthor", "creatorPeerId", "blockChunks", "outcomes", "roster"]) ||
			value.version !== 3 ||
			value.creatorAuthor !== creatorAuthor ||
			value.creatorPeerId !== creatorPeerId ||
			!Array.isArray(value.blockChunks) ||
			!Array.isArray(value.outcomes) ||
			!Array.isArray(value.roster)
		) {
			throw new TypeError("v3 zone authenticated projection state is invalid");
		}
		let roster;
		if (value.roster.length > 0 && capturedRosters.has(value.roster)) {
			roster = value.roster;
		} else if (
			value.roster.length === 0 &&
			(allowUninstalledRoster || (value.blockChunks.length === 0 && value.outcomes.length === 0))
		) {
			roster = Object.freeze([]);
			v3DeeplyImmutableAux.add(roster);
		} else {
			roster = rosterValue(value.roster);
			if (roster === undefined) throw new TypeError("v3 zone authenticated roster is invalid");
			capturedRosters.add(roster);
			v3DeeplyImmutableAux.add(roster);
		}
		const rawChunks = value.blockChunks;
		const chunkCount = rawChunks.length;
		const blockChunks = new Array(chunkCount);
		let prevMaxId = undefined;
		const ids = spatial && !trusted ? new Set() : undefined;
		for (let c = 0; c < chunkCount; c += 1) {
			const candidateChunk = rawChunks[c];
			if (spatial) prevMaxId = undefined;
			if (capturedChunks.has(candidateChunk) && !ids) {
				const firstId = candidateChunk[0].id;
				if (prevMaxId !== undefined && compareText(prevMaxId, firstId) >= 0) {
					throw new TypeError("v3 zone authenticated projection state is invalid");
				}
				prevMaxId = candidateChunk[candidateChunk.length - 1].id;
				blockChunks[c] = candidateChunk;
				continue;
			}
			if (
				!Array.isArray(candidateChunk) ||
				candidateChunk.length === 0 ||
				(!spatial && candidateChunk.length > ZONE_STATE_V3_CHUNK_MAX)
			) {
				throw new TypeError("v3 zone authenticated projection state is invalid");
			}
			const chunk = new Array(candidateChunk.length);
			for (let i = 0; i < candidateChunk.length; i += 1) {
				const candidate = candidateChunk[i];
				const block = spatial
					? rowBlock(candidate)
					: capturedBlocks.has(candidate)
						? candidate
						: blockValue(candidate, false);
				if (block === undefined) {
					throw new TypeError("v3 zone authenticated projection state is invalid");
				}
				const normalizedBlock =
					Object.isFrozen(block) && !Object.is(block.x, -0) && !Object.is(block.y, -0)
						? block
						: Object.freeze({
								id: block.id,
								kind: block.kind,
								x: block.x === 0 ? 0 : block.x,
								y: block.y === 0 ? 0 : block.y,
							});
				if (prevMaxId !== undefined && compareText(prevMaxId, normalizedBlock.id) >= 0) {
					throw new TypeError("v3 zone authenticated projection state is invalid");
				}
				if (ids) {
					if (
						ids.has(block.id) ||
						(i === 0
							? c > 0 && compareTile(rowBlock(blockChunks[c - 1][0]), block) >= 0
							: compareTile(rowBlock(chunk[0]), block) !== 0)
					)
						throw new TypeError("invalid spatial chunk");
					ids.add(block.id);
				}
				prevMaxId = normalizedBlock.id;
				const entry = !spatial ? normalizedBlock : rowBlocks.has(candidate) ? candidate : blockRow(normalizedBlock);
				capturedBlocks.add(entry);
				chunk[i] = entry;
			}
			const frozenChunk = Object.freeze(chunk);
			capturedChunks.add(frozenChunk);
			v3DeeplyImmutableChunks.add(frozenChunk);
			blockChunks[c] = frozenChunk;
		}
		let outcomes;
		if (capturedOutcomes.has(value.outcomes)) {
			outcomes = value.outcomes;
		} else if (value.outcomes.length === 0) {
			outcomes = Object.freeze([]);
			capturedOutcomes.add(outcomes);
			v3DeeplyImmutableAux.add(outcomes);
		} else {
			const parsed = [];
			const outcomeIds = new Set();
			for (const candidate of value.outcomes) {
				const outcome = outcomePlainValueV3(candidate);
				if (outcome === undefined || outcomeIds.has(outcome.proof.clientOperationId)) {
					throw new TypeError("v3 zone authenticated projection state is invalid");
				}
				outcomeIds.add(outcome.proof.clientOperationId);
				parsed.push(outcome);
			}
			outcomes = Object.freeze(parsed);
			capturedOutcomes.add(outcomes);
			v3DeeplyImmutableAux.add(outcomes);
		}
		const captured = Object.freeze({
			version: 3,
			creatorAuthor,
			creatorPeerId,
			blockChunks: Object.freeze(blockChunks),
			outcomes,
			roster,
		});
		capturedStates.set(captured, allowUninstalledRoster);
		v3DeeplyImmutableStates.add(captured);
		return captured;
	}

	function apply(state, operation, author) {
		const capturedState = captureState(state, true);
		const fastPlace = fastValidatePlaceBlockOp(operation);
		if (fastPlace !== undefined) {
			let result;
			try {
				result = selected.reducers.placeBlock({
					state: capturedState,
					operation: fastPlace,
					...(author === undefined ? {} : { executionContext: { author } }),
				});
			} catch (error) {
				if (typeof error === "string") throw new TypeError(error);
				throw error;
			}
			return Object.freeze({
				state: result.state === capturedState ? capturedState : captureState(result.state, true, true),
				output: Object.freeze({ ...fastPlace }),
			});
		}
		const capturedOperation = decodeCanonical(encodeCanonical(operation));
		const action = capturedOperation.action;
		if (action === "join" || action === "$drp.author-fence.v1") {
			return Object.freeze({ state: capturedState, output: null });
		}
		const reducer = selected.reducers[action];
		if (typeof reducer !== "function") throw new TypeError("v3 zone operation is invalid");
		let result;
		try {
			result = reducer({
				state: capturedState,
				operation: capturedOperation,
				...(author === undefined ? {} : { executionContext: { author } }),
			});
		} catch (error) {
			if (typeof error === "string") throw new TypeError(error);
			throw error;
		}
		const freezeOutput = (value) => {
			if (value === null || typeof value !== "object" || value instanceof Uint8Array) return value;
			for (const nested of Object.values(value)) freezeOutput(nested);
			return Object.freeze(value);
		};
		return Object.freeze({
			state: result.state === capturedState ? capturedState : captureState(result.state, true, true),
			output: freezeOutput(decodeCanonical(encodeCanonical(result.output))),
		});
	}

	const reduce = (input) => apply(input.state, input.operation, input.executionContext?.author);
	return Object.freeze({
		emptyState: () => emptyZoneStateV3(creatorAuthor, creatorPeerId),
		apply,
		captureState: (value, allow) => captureState(value, allow),
		encodeCanonicalState: encodeZoneStateV3Canonical,
		materializeBlocks: materializeZoneBlocks,
		blockForOperation: (operation) => blockValue(operation, true),
		blueprint: selected,
		reducers: Object.freeze({
			"acl": reduce,
			"applicationBatch": reduce,
			"causalJoin": reduce,
			"commit-outcome-v1": reduce,
			"installRoster": reduce,
			"migrationActivation": reduce,
			"migrationRecord": reduce,
			"placeBlock": reduce,
		}),
	});
}

export {
	zoneChunkDigest,
	zoneBinaryOutcomes,
	createChunkedZoneStateKernel,
	createZoneStateKernel,
	emptyZoneState,
	emptyZoneStateV3,
	encodeZoneStateV3Canonical,
	materializeZoneBlocks,
	ZONE_STATE_V3_CHUNK_MAX,
	zoneStateV2ToV3,
	zoneStateV3ToV2,
};
