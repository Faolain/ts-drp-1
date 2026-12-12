/**
 * Page side of the room worker's WebRTC split. Dedicated workers expose RTCDataChannel but not
 * RTCPeerConnection, so the page owns the real peer connections: the worker's signalling calls
 * (offers, answers, descriptions, ICE) run here, and every data channel, created here or received,
 * is transferred to the worker at once. After setup no data-channel byte touches the main thread.
 */

type Post = (message: unknown, transfer?: Transferable[]) => void;

export type WorkerToPageRtc =
	| Readonly<{ t: "new"; id: number; configuration?: RTCConfiguration }>
	| Readonly<{ t: "call"; id: number; call: number; method: string; args: unknown[] }>
	| Readonly<{ t: "createDataChannel"; id: number; wid: number; label: string; init: RTCDataChannelInit }>
	| Readonly<{ t: "close"; id: number }>;

export interface PeerConnectionState {
	readonly connectionState: RTCPeerConnectionState;
	readonly iceConnectionState: RTCIceConnectionState;
	readonly iceGatheringState: RTCIceGatheringState;
	readonly signalingState: RTCSignalingState;
	readonly localDescription: RTCSessionDescriptionInit | null;
	readonly remoteDescription: RTCSessionDescriptionInit | null;
	readonly sctp: Readonly<{ maxMessageSize: number; state: string; transport: Readonly<{ state: string }> }> | null;
}

export interface BridgedChannelMeta {
	readonly label: string;
	readonly id: number | null;
	readonly readyState: RTCDataChannelState;
	readonly ordered: boolean;
	readonly maxRetransmits: number | null;
	readonly maxPacketLifeTime: number | null;
	readonly negotiated: boolean;
	readonly protocol: string;
	readonly binaryType: BinaryType;
	readonly bufferedAmount: number;
	readonly bufferedAmountLowThreshold: number;
}

export type PageToWorkerRtc =
	| Readonly<{ t: "state"; id: number; s: PeerConnectionState; event?: string; candidate?: RTCIceCandidateInit | null }>
	| Readonly<{ t: "result"; call: number; ok: boolean; value?: unknown; error?: string }>
	| Readonly<{ t: "datachannel"; id: number; channel: RTCDataChannel }>
	| Readonly<{ t: "datachannel-bridge"; id: number; port: MessagePort; meta: BridgedChannelMeta }>
	| Readonly<{ t: "channel"; wid: number; channel: RTCDataChannel }>
	| Readonly<{ t: "channel-bridge"; wid: number; port: MessagePort; meta: BridgedChannelMeta }>
	| Readonly<{ t: "channel-closed"; wid: number }>;

const description = (
	value: RTCSessionDescription | RTCSessionDescriptionInit | null
): RTCSessionDescriptionInit | null => (value === null ? null : { type: value.type, sdp: value.sdp ?? "" });

function snapshot(pc: RTCPeerConnection): PeerConnectionState {
	const sctp = pc.sctp;
	return {
		connectionState: pc.connectionState,
		iceConnectionState: pc.iceConnectionState,
		iceGatheringState: pc.iceGatheringState,
		signalingState: pc.signalingState,
		localDescription: description(pc.localDescription),
		remoteDescription: description(pc.remoteDescription),
		sctp:
			sctp === null || sctp === undefined
				? null
				: {
						maxMessageSize: sctp.maxMessageSize,
						state: sctp.state,
						transport: { state: sctp.transport?.state ?? "new" },
					},
	};
}

const CHANNEL_EVENTS = ["open", "close", "closing", "error", "message", "bufferedamountlow"] as const;

type BridgeWorkerToPage =
	| Readonly<{ t: "send"; data: string | Blob | ArrayBuffer | ArrayBufferView }>
	| Readonly<{ t: "close" }>
	| Readonly<{ t: "binaryType"; value: BinaryType }>
	| Readonly<{ t: "threshold"; value: number }>;

function channelMeta(channel: RTCDataChannel): BridgedChannelMeta {
	return {
		label: channel.label,
		id: channel.id ?? null,
		readyState: channel.readyState,
		ordered: channel.ordered ?? true,
		maxRetransmits: channel.maxRetransmits ?? null,
		maxPacketLifeTime: channel.maxPacketLifeTime ?? null,
		negotiated: channel.negotiated ?? false,
		protocol: channel.protocol ?? "",
		binaryType: channel.binaryType ?? "arraybuffer",
		bufferedAmount: channel.bufferedAmount ?? 0,
		bufferedAmountLowThreshold: channel.bufferedAmountLowThreshold ?? 0,
	};
}

function setArrayBufferBinaryType(channel: RTCDataChannel): void {
	try {
		channel.binaryType = "arraybuffer";
	} catch {
		// Some mock or already-closed channels disallow mutating binaryType.
	}
}

const STATE_EVENTS = [
	"connectionstatechange",
	"iceconnectionstatechange",
	"icegatheringstatechange",
	"signalingstatechange",
	"negotiationneeded",
	"icecandidateerror",
] as const;

export interface PageRtcHost {
	receive(message: unknown): void;
	close(): void;
}

/**
 * Creates the page host of the worker's peer connections.
 * @param post - Posts an RTC message to the worker.
 * @returns The host.
 */
export function createPageRtcHost(post: Post): PageRtcHost {
	const connections = new Map<number, RTCPeerConnection>();
	const bridgedPorts = new Set<MessagePort>();
	const bridgeChannel = (
		channel: RTCDataChannel
	): { readonly port: MessagePort; readonly meta: BridgedChannelMeta } => {
		const { port1, port2 } = new MessageChannel();
		bridgedPorts.add(port1);
		const cleanup = (): void => {
			bridgedPorts.delete(port1);
			port1.onmessage = null;
			try {
				port1.close();
			} catch {
				// Ignore double-close.
			}
		};
		for (const type of CHANNEL_EVENTS) {
			channel.addEventListener(type, (event) => {
				const base = {
					t: "event" as const,
					type,
					readyState: channel.readyState,
					id: channel.id ?? null,
					bufferedAmount: channel.bufferedAmount ?? 0,
				};
				try {
					if (type === "message") {
						const data = (event as MessageEvent).data;
						if (data instanceof ArrayBuffer) {
							port1.postMessage({ ...base, data }, [data]);
						} else if (ArrayBuffer.isView(data)) {
							const copy = new Uint8Array(data.byteLength);
							copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
							port1.postMessage({ ...base, data: copy.buffer }, [copy.buffer]);
						} else {
							port1.postMessage({ ...base, data });
						}
					} else if (type === "error") {
						const rtcError = (event as RTCErrorEvent).error;
						port1.postMessage({
							...base,
							error: rtcError === undefined || rtcError === null ? "RTCDataChannel error" : String(rtcError),
						});
					} else {
						port1.postMessage(base);
					}
				} catch {
					// Worker closed or port detached.
				}
				if (type === "close") cleanup();
			});
		}
		port1.onmessage = (event: MessageEvent): void => {
			const message = event.data as BridgeWorkerToPage | null;
			if (message === null || typeof message !== "object") return;
			switch (message.t) {
				case "send":
					try {
						channel.send(message.data as never);
						port1.postMessage({
							t: "sync",
							readyState: channel.readyState,
							id: channel.id ?? null,
							bufferedAmount: channel.bufferedAmount ?? 0,
						});
					} catch (error) {
						try {
							port1.postMessage({
								t: "event",
								type: "error",
								readyState: channel.readyState,
								id: channel.id ?? null,
								bufferedAmount: channel.bufferedAmount ?? 0,
								error: String(error),
							});
						} catch {
							// Port closed.
						}
					}
					return;
				case "close":
					try {
						channel.close();
					} catch {
						// Already closed.
					}
					cleanup();
					return;
				case "binaryType":
					try {
						channel.binaryType = message.value;
					} catch {
						// Ignore unsupported binaryType change.
					}
					return;
				case "threshold":
					try {
						channel.bufferedAmountLowThreshold = message.value;
					} catch {
						// Ignore threshold update on closed channel.
					}
					return;
			}
		};
		return { port: port2, meta: channelMeta(channel) };
	};
	const deliverInboundChannel = (id: number, channel: RTCDataChannel): void => {
		setArrayBufferBinaryType(channel);
		try {
			post({ t: "datachannel", id, channel }, [channel as unknown as Transferable]);
		} catch {
			// Fallback when the engine rejects RTCDataChannel transfer (e.g. DataCloneError / InvalidStateError).
			const { port, meta } = bridgeChannel(channel);
			post({ t: "datachannel-bridge", id, port, meta }, [port]);
		}
	};
	const deliverCreatedChannel = (wid: number, channel: RTCDataChannel): void => {
		setArrayBufferBinaryType(channel);
		try {
			post({ t: "channel", wid, channel }, [channel as unknown as Transferable]);
		} catch {
			// Fallback when the engine rejects RTCDataChannel transfer (e.g. DataCloneError / InvalidStateError).
			const { port, meta } = bridgeChannel(channel);
			post({ t: "channel-bridge", wid, port, meta }, [port]);
		}
	};
	const run = async (pc: RTCPeerConnection, method: string, args: unknown[]): Promise<unknown> => {
		switch (method) {
			case "createOffer":
				return description(await pc.createOffer(args[0] as RTCOfferOptions | undefined));
			case "createAnswer":
				return description(await pc.createAnswer(args[0] as RTCAnswerOptions | undefined));
			case "setLocalDescription":
				return pc.setLocalDescription(args[0] as RTCSessionDescriptionInit | undefined);
			case "setRemoteDescription":
				return pc.setRemoteDescription(args[0] as RTCSessionDescriptionInit);
			case "addIceCandidate":
				return pc.addIceCandidate(args[0] as RTCIceCandidateInit | undefined);
			case "getStats":
				return Array.from((await pc.getStats()).entries());
			default:
				throw new Error(`RTC method ${method} is not bridged`);
		}
	};
	return {
		receive(raw: unknown): void {
			const message = raw as WorkerToPageRtc;
			switch (message.t) {
				case "new": {
					const pc = new RTCPeerConnection(message.configuration);
					const id = message.id;
					connections.set(id, pc);
					for (const name of STATE_EVENTS)
						pc.addEventListener(name, () => post({ t: "state", id, s: snapshot(pc), event: name }));
					pc.addEventListener("icecandidate", (event) =>
						post({
							t: "state",
							id,
							s: snapshot(pc),
							event: "icecandidate",
							candidate: event.candidate?.toJSON() ?? null,
						})
					);
					pc.addEventListener("datachannel", (event) => {
						post({ t: "state", id, s: snapshot(pc) });
						deliverInboundChannel(id, event.channel);
					});
					return;
				}
				case "call": {
					const pc = connections.get(message.id);
					const { id, call } = message;
					if (pc === undefined) {
						post({ t: "result", call, ok: false, error: "RTCPeerConnection is closed" });
						return;
					}
					run(pc, message.method, message.args).then(
						(value) => {
							post({ t: "state", id, s: snapshot(pc) });
							post({ t: "result", call, ok: true, value });
						},
						(error: unknown) => {
							post({ t: "state", id, s: snapshot(pc) });
							post({ t: "result", call, ok: false, error: String(error) });
						}
					);
					return;
				}
				case "createDataChannel": {
					const pc = connections.get(message.id);
					if (pc === undefined) {
						post({ t: "channel-closed", wid: message.wid });
						return;
					}
					let channel: RTCDataChannel;
					try {
						channel = pc.createDataChannel(message.label, message.init);
					} catch {
						post({ t: "channel-closed", wid: message.wid });
						return;
					}
					deliverCreatedChannel(message.wid, channel);
					return;
				}
				case "close":
					connections.get(message.id)?.close();
					connections.delete(message.id);
					return;
			}
		},
		close(): void {
			for (const port of bridgedPorts) {
				port.onmessage = null;
				try {
					port.close();
				} catch {
					// Ignore double-close.
				}
			}
			bridgedPorts.clear();
			for (const pc of connections.values()) pc.close();
			connections.clear();
		},
	};
}
