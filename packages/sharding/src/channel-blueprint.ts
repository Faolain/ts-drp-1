import { decodeCanonical, deepCloneCanonical, encodeCanonical } from "@ts-drp/canonical";
import type { LatchedAclGroup, LatchedAclSnapshot } from "@ts-drp/protocol-v3/latched-acl";

import { createObjectTrustPin } from "./authority-chain.js";
import { bytesToHex, isDigestHex, isValidIdentifier, isValidObjectId } from "./crypto.js";
import {
	deepFreeze,
	encodeCanonicalGuildAclSnapshot,
	guildAclGroups,
	isAuthorAuthorizedByGuildAcl,
	type ObservedGuildHandoff,
	verifyGuildStateCert,
} from "./guild-delegation.js";
import type { AuthorityChain, GuildStateCert, ObjectTrustPin } from "./types.js";

const GROUPS: readonly LatchedAclGroup[] = ["admin", "finality", "referee", "writer"];
const DEFAULT_GROUPS: readonly LatchedAclGroup[] = ["writer"];
const MAX_BODY_LENGTH = 16_384;
const MAX_TOPIC_LENGTH = 1024;

/** Actions whose author needs a delegated guild role. */
export type RoleGatedChannelAction = "post-message" | "set-topic";

/** For each action, the guild groups of which any one authorizes the author. */
export type ChannelRequiredGroups = Readonly<Record<RoleGatedChannelAction, readonly LatchedAclGroup[]>>;

/** Fixed at channel creation. No channel operation can change it. */
export interface DelegatedChannelConfig {
	readonly channelObjectId: string;
	readonly guildTrustPin: ObjectTrustPin;
	readonly requiredGroups: ChannelRequiredGroups;
}

export interface DelegatedChannelConfigInput {
	readonly channelObjectId: string;
	readonly guildTrustPin: ObjectTrustPin;
	/** Actions left out require `writer`. */
	readonly requiredGroups?: Partial<ChannelRequiredGroups>;
}

export interface DelegatedChannelMessage {
	readonly author: string;
	readonly body: string;
	/** Guild epoch whose verified ACL admitted the message. */
	readonly guildEpoch: number;
	readonly messageId: string;
}

export interface DelegatedChannelTopic {
	readonly author: string;
	readonly guildEpoch: number;
	readonly text: string;
}

/**
 * Replicated channel state. Every value is in the canonical domain, so it survives a checkpoint round trip unchanged.
 * It keeps the guild certificate behind the ACL, because a digest stored next to the ACL proves nothing: whoever edits
 * a checkpoint can edit both. A state this module did not produce itself is verified again before it is used.
 */
export interface DelegatedChannelState {
	readonly kind: "ts-drp-delegated-channel-state";
	readonly version: 1;
	readonly config: DelegatedChannelConfig;
	/** Highest guild epoch observed; the pin's genesis epoch until a certificate is accepted. */
	readonly latestGuildEpoch: number;
	readonly guildAcl: LatchedAclSnapshot | null;
	readonly guildAclDigest: string | null;
	/**
	 * Certificate `guildAcl` was taken from. It carries the longest authority chain observed, which can be longer than
	 * the chain it arrived with, so that it proves every entry of `guildHandoffs` too.
	 */
	readonly latestGuildCert: GuildStateCert | null;
	readonly guildHandoffs: readonly ObservedGuildHandoff[];
	readonly messages: readonly DelegatedChannelMessage[];
	readonly topic: DelegatedChannelTopic | null;
}

export type DelegatedChannelOperation =
	| Readonly<{ action: "post-message"; body: string; messageId: string }>
	| Readonly<{ action: "set-topic"; topic: string }>
	| Readonly<{ action: "update-guild-cert"; cert: GuildStateCert }>;

export type ChannelRejection = Readonly<{ readonly ok: false; readonly reason: string }>;

export type ChannelTransitionResult =
	| ChannelRejection
	| Readonly<{ readonly ok: true; readonly state: DelegatedChannelState }>;

export type ChannelAdmissionResult =
	| ChannelRejection
	| Readonly<{
			readonly ok: true;
			/** Guild epoch the channel stands at once the operation is applied. */
			readonly guildEpoch: number;
			readonly groups: readonly LatchedAclGroup[];
	  }>;

/** The argument a v3 blueprint reducer receives. */
export interface DelegatedChannelReducerInput {
	/** The runtime authenticates this author; an author named inside the operation is ignored. */
	readonly executionContext?: Readonly<{ readonly author: string }>;
	readonly operation: unknown;
	readonly state: DelegatedChannelState;
}

export type DelegatedChannelOutput =
	| Readonly<{ readonly accepted: true; readonly guildEpoch: number }>
	| Readonly<{ readonly accepted: false; readonly reason: string }>;

export interface DelegatedChannelReducerResult {
	readonly output: DelegatedChannelOutput;
	readonly state: DelegatedChannelState;
}

export type DelegatedChannelReducer = (input: DelegatedChannelReducerInput) => DelegatedChannelReducerResult;

export interface DelegatedChannelBlueprintAdapter {
	readonly initialState: DelegatedChannelState;
	readonly operationDiscriminator: "action";
	readonly reducers: Readonly<Record<DelegatedChannelOperation["action"], DelegatedChannelReducer>>;
}

/** States this module built from verified parts. They are frozen, so what was verified cannot go out of date. */
const verifiedStates = new WeakSet<DelegatedChannelState>();

function verifiedState(state: DelegatedChannelState): DelegatedChannelState {
	const frozen = Object.freeze(state);
	verifiedStates.add(frozen);
	return frozen;
}

function refuse(reason: string): ChannelRejection {
	return Object.freeze({ ok: false, reason });
}

function captureGroups(groups: readonly LatchedAclGroup[] | undefined): readonly LatchedAclGroup[] {
	const selected = [...new Set(groups ?? DEFAULT_GROUPS)].sort();
	if (selected.length === 0 || selected.some((group) => !GROUPS.includes(group))) {
		throw new TypeError("requiredGroups must name at least one known guild group per action");
	}
	return Object.freeze(selected);
}

function captureConfig(input: DelegatedChannelConfigInput): DelegatedChannelConfig {
	if (!isValidObjectId(input.channelObjectId)) throw new TypeError("invalid channelObjectId");
	const pin = createObjectTrustPin(input.guildTrustPin);
	if (pin.objectId === input.channelObjectId) throw new TypeError("a channel cannot pin itself as its guild");
	for (const signer of pin.genesisAuthority.signers) Object.freeze(signer);
	Object.freeze(pin.genesisAuthority.signers);
	Object.freeze(pin.genesisAuthority);
	return Object.freeze({
		channelObjectId: input.channelObjectId,
		guildTrustPin: Object.freeze(pin),
		requiredGroups: Object.freeze({
			"post-message": captureGroups(input.requiredGroups?.["post-message"]),
			"set-topic": captureGroups(input.requiredGroups?.["set-topic"]),
		}),
	});
}

function observedHandoffs({ handoffs }: AuthorityChain): readonly ObservedGuildHandoff[] {
	return Object.freeze(
		handoffs.map(({ effectiveEpoch, nextAuthorityDigest }) => Object.freeze({ effectiveEpoch, nextAuthorityDigest }))
	);
}

/**
 * Verifies a channel state that came from outside this module, such as a restored checkpoint. The guild certificate is
 * checked against the pinned guild again, and the ACL, its digest, the guild epoch and the observed handoffs must all
 * be the ones that certificate proves. Never throws.
 *
 * Messages and topic are taken as they are: no guild certificate covers them. An older state that is consistent in
 * itself also passes, because nothing in it reveals that a newer one exists.
 * @param state - Untrusted channel state.
 * @returns A detached, verified state, or the reason the state was refused. A verified state is returned as it is.
 */
export function hydrateDelegatedChannelState(state: DelegatedChannelState): ChannelTransitionResult {
	if (verifiedStates.has(state)) return Object.freeze({ ok: true, state });
	try {
		const detached = deepFreeze(deepCloneCanonical(state)) as DelegatedChannelState;
		if (detached.kind !== "ts-drp-delegated-channel-state" || detached.version !== 1) {
			return refuse("invalid-channel-state-header");
		}
		const config = captureConfig(detached.config);
		const { guildAcl, guildAclDigest, guildHandoffs, latestGuildCert, latestGuildEpoch } = detached;
		if (latestGuildCert === null) {
			return guildAcl === null &&
				guildAclDigest === null &&
				guildHandoffs.length === 0 &&
				latestGuildEpoch === config.guildTrustPin.genesisEpoch
				? Object.freeze({ ok: true, state: verifiedState({ ...detached, config }) })
				: refuse("guild-acl-state-invalid");
		}
		if (latestGuildCert === undefined || guildAcl === null) return refuse("guild-acl-state-invalid");
		const verified = verifyGuildStateCert(latestGuildCert, config.guildTrustPin);
		if (!verified.ok) return refuse(`guild-cert-state-invalid:${verified.reason}`);
		const { cert, acl } = verified;
		const provenHandoffs = observedHandoffs(cert.authorityChain);
		if (
			cert.guildEpoch !== latestGuildEpoch ||
			cert.aclDigest !== guildAclDigest ||
			encodeCanonicalGuildAclSnapshot(guildAcl).aclDigest !== guildAclDigest ||
			bytesToHex(encodeCanonical(provenHandoffs)) !== bytesToHex(encodeCanonical(guildHandoffs))
		) {
			return refuse("guild-acl-state-invalid");
		}
		return Object.freeze({
			ok: true,
			state: verifiedState({
				...detached,
				config,
				guildAcl: acl,
				latestGuildCert: cert,
				guildHandoffs: provenHandoffs,
			}),
		});
	} catch {
		return refuse("malformed-channel-state");
	}
}

// Accepts only text the canonical codec returns unchanged: no lone surrogates, no leading byte-order mark.
function isStableText(value: unknown, maxLength: number): value is string {
	if (typeof value !== "string" || value.length > maxLength) return false;
	try {
		return decodeCanonical(encodeCanonical(value)) === value;
	} catch {
		return false;
	}
}

// `state` must be verified: the decision rests on its ACL alone.
function authorizeAction(
	state: DelegatedChannelState,
	author: string,
	action: RoleGatedChannelAction
): ChannelAdmissionResult {
	const acl = state.guildAcl;
	if (acl === null) return refuse("guild-state-cert-not-observed");
	if (!isAuthorAuthorizedByGuildAcl(acl, author, state.config.requiredGroups[action])) {
		return refuse("author-revoked-or-unauthorized");
	}
	return Object.freeze({ ok: true, guildEpoch: state.latestGuildEpoch, groups: guildAclGroups(acl, author) });
}

/**
 * Creates a channel that takes its roles from the pinned guild. Until a guild certificate is accepted, every
 * role-gated operation is refused.
 * @param input - Channel identity, guild trust root, required groups, and an optional first guild certificate.
 * @returns The initial channel state.
 * @throws {TypeError} When the configuration or the first certificate is invalid.
 */
export function createDelegatedChannelState(
	input: DelegatedChannelConfigInput & { readonly initialGuildCert?: GuildStateCert }
): DelegatedChannelState {
	const config = captureConfig(input);
	const state = verifiedState({
		kind: "ts-drp-delegated-channel-state",
		version: 1,
		config,
		latestGuildEpoch: config.guildTrustPin.genesisEpoch,
		guildAcl: null,
		guildAclDigest: null,
		latestGuildCert: null,
		guildHandoffs: Object.freeze([]),
		messages: Object.freeze([]),
		topic: null,
	});
	if (input.initialGuildCert === undefined) return state;
	const advanced = advanceChannelGuildCert(state, input.initialGuildCert);
	if (!advanced.ok) throw new TypeError(`invalid initialGuildCert: ${advanced.reason}`);
	return advanced.state;
}

/**
 * Moves the channel to a guild certificate at or above its guild epoch watermark. The new ACL governs every later
 * operation. A second, different ACL for the epoch already held is refused, so a guild authority that signs two
 * cannot switch a revocation back off.
 * @param state - Current channel state.
 * @param cert - Untrusted guild certificate.
 * @returns The advanced state, or the reason the certificate was refused.
 */
export function advanceChannelGuildCert(state: DelegatedChannelState, cert: GuildStateCert): ChannelTransitionResult {
	const hydrated = hydrateDelegatedChannelState(state);
	if (!hydrated.ok) return hydrated;
	const current = hydrated.state;
	const verified = verifyGuildStateCert(cert, current.config.guildTrustPin, {
		minAcceptedGuildEpoch: current.latestGuildEpoch,
		observedHandoffs: current.guildHandoffs,
	});
	if (!verified.ok) return verified;
	const { aclDigest, authorityChain, guildEpoch } = verified.cert;
	const sameEpoch = current.guildAclDigest !== null && guildEpoch === current.latestGuildEpoch;
	if (sameEpoch && aclDigest !== current.guildAclDigest) return refuse("guild-epoch-equivocation");
	const learnedHandoffs = authorityChain.handoffs.length > current.guildHandoffs.length;
	if (sameEpoch && !learnedHandoffs) return hydrated;
	// The new chain may omit announced handoffs that are not in effect yet. The certificate also verifies under the
	// longer chain, and keeping that one is what lets a restored state prove the handoffs it remembers.
	const longestChain = learnedHandoffs ? authorityChain : (current.latestGuildCert?.authorityChain ?? authorityChain);
	return Object.freeze({
		ok: true,
		state: verifiedState({
			...current,
			latestGuildEpoch: guildEpoch,
			guildAcl: verified.acl,
			guildAclDigest: aclDigest,
			latestGuildCert: Object.freeze({ ...verified.cert, authorityChain: longestChain }),
			guildHandoffs: learnedHandoffs ? observedHandoffs(authorityChain) : current.guildHandoffs,
		}),
	});
}

/**
 * Applies one operation. Any author may submit a guild certificate, because the certificate proves itself; the other
 * actions need a guild role. A state this module did not produce is verified first (`hydrateDelegatedChannelState`).
 * A refusal leaves the state as it was. Never throws.
 * @param untrustedState - Current channel state.
 * @param author - Author the caller has already authenticated.
 * @param operation - Untrusted operation.
 * @returns The next state, or the reason the operation was refused.
 */
export function applyChannelOperation(
	untrustedState: DelegatedChannelState,
	author: string,
	operation: DelegatedChannelOperation
): ChannelTransitionResult {
	try {
		if (!isDigestHex(author)) return refuse("author-not-authenticated");
		const hydrated = hydrateDelegatedChannelState(untrustedState);
		if (!hydrated.ok) return hydrated;
		const { state } = hydrated;
		switch (operation.action) {
			case "update-guild-cert":
				return advanceChannelGuildCert(state, operation.cert);
			case "post-message": {
				const { body, messageId } = operation;
				if (!isValidIdentifier(messageId) || !isStableText(body, MAX_BODY_LENGTH) || body.length === 0) {
					return refuse("malformed-channel-operation");
				}
				const admission = authorizeAction(state, author, "post-message");
				if (!admission.ok) return admission;
				// Scoped to the author, so nobody can block another member's message by taking its ID first.
				if (state.messages.some((message) => message.author === author && message.messageId === messageId)) {
					return refuse("duplicate-message-id");
				}
				const message = Object.freeze({ author, body, guildEpoch: admission.guildEpoch, messageId });
				return Object.freeze({
					ok: true,
					state: verifiedState({ ...state, messages: Object.freeze([...state.messages, message]) }),
				});
			}
			case "set-topic": {
				const text = operation.topic;
				if (!isStableText(text, MAX_TOPIC_LENGTH)) return refuse("malformed-channel-operation");
				const admission = authorizeAction(state, author, "set-topic");
				if (!admission.ok) return admission;
				const topic = Object.freeze({ author, guildEpoch: admission.guildEpoch, text });
				return Object.freeze({ ok: true, state: verifiedState({ ...state, topic }) });
			}
			default:
				return refuse("unknown-channel-operation");
		}
	} catch {
		return refuse("malformed-channel-operation");
	}
}

/**
 * Decides whether `applyChannelOperation` would accept an operation, without changing the channel.
 * @param state - Current channel state.
 * @param author - Author the caller has already authenticated.
 * @param operation - Untrusted operation.
 * @returns The guild epoch and groups behind the decision, or the reason for refusal.
 */
export function admitChannelOperation(
	state: DelegatedChannelState,
	author: string,
	operation: DelegatedChannelOperation
): ChannelAdmissionResult {
	const applied = applyChannelOperation(state, author, operation);
	if (!applied.ok) return applied;
	const { guildAcl, latestGuildEpoch } = applied.state;
	return Object.freeze({
		ok: true,
		guildEpoch: latestGuildEpoch,
		groups: guildAcl === null ? [] : guildAclGroups(guildAcl, author),
	});
}

/**
 * Exposes the channel as v3 reducers: `({ operation, state, executionContext }) => ({ output, state })`. A refused
 * operation returns the state it was given and says why in `output`. The reducers refuse a state whose configuration
 * differs from this adapter's, so a substituted state cannot swap the pinned guild, and they verify a restored state's
 * guild certificate against that guild, so it cannot swap the ACL either.
 * @param input - Channel identity, guild trust root, required groups, and an optional first guild certificate.
 * @returns The initial state and one reducer per action.
 * @throws {TypeError} When the configuration or the first certificate is invalid.
 */
export function createDelegatedChannelBlueprintAdapter(
	input: DelegatedChannelConfigInput & { readonly initialGuildCert?: GuildStateCert }
): DelegatedChannelBlueprintAdapter {
	const initialState = createDelegatedChannelState(input);
	const pinnedConfig = bytesToHex(encodeCanonical(initialState.config));

	const reduce = (
		action: DelegatedChannelOperation["action"],
		{ executionContext, operation, state }: DelegatedChannelReducerInput
	): ChannelTransitionResult => {
		try {
			if (bytesToHex(encodeCanonical(state.config)) !== pinnedConfig) return refuse("channel-config-mismatch");
			const candidate = operation as DelegatedChannelOperation;
			if (candidate.action !== action) return refuse("unknown-channel-operation");
			return applyChannelOperation(state, executionContext?.author ?? "", candidate);
		} catch {
			return refuse("malformed-channel-operation");
		}
	};
	const reducerFor =
		(action: DelegatedChannelOperation["action"]): DelegatedChannelReducer =>
		(reducerInput) => {
			const result = reduce(action, reducerInput);
			return result.ok
				? { output: { accepted: true, guildEpoch: result.state.latestGuildEpoch }, state: result.state }
				: { output: { accepted: false, reason: result.reason }, state: reducerInput.state };
		};
	return Object.freeze({
		initialState,
		operationDiscriminator: "action",
		reducers: Object.freeze({
			"post-message": reducerFor("post-message"),
			"set-topic": reducerFor("set-topic"),
			"update-guild-cert": reducerFor("update-guild-cert"),
		}),
	});
}
