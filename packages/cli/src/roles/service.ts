import { generateKeyPairFromSeed } from "@libp2p/crypto/keys";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import type { OperatorOptions, Role } from "../program.js";
import { mirror } from "./mirror.js";
import { relay } from "./relay.js";
import { signer } from "./signer.js";

export interface Service {
	status(): object;
	handle?(method: string, url: URL, body: Uint8Array): Promise<object | undefined>;
	close(): Promise<void>;
}
export interface Identity {
	seed: Uint8Array;
	publicKey: Uint8Array;
	peerId: string;
	sign(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
}
export interface OperatorHost {
	port: number;
	close(): Promise<void>;
}
function identitySeed(options: OperatorOptions): Uint8Array {
	if (options.seed && options.keyfile) throw new Error("choose one identity source");
	const file = options.keyfile ?? (options.dataDir && join(options.dataDir, "identity.hex"));
	let hex = options.seed;
	if (hex === undefined && file) {
		if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
		hex = readFileSync(file, "utf8").trim();
	}
	if (hex === undefined) return new Uint8Array(randomBytes(32));
	if (!/^[a-f0-9]{64}$/iu.test(hex)) throw new Error("invalid Ed25519 seed");
	return new Uint8Array(Buffer.from(hex, "hex"));
}

export async function startOperator(role: Role, options: OperatorOptions): Promise<OperatorHost> {
	const port = Number(options.healthPort);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("invalid health port");
	if (options.dataDir) mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
	const seed = identitySeed(options);
	const key = await generateKeyPairFromSeed("Ed25519", seed);
	const identity: Identity = {
		seed,
		publicKey: new Uint8Array(key.publicKey.raw),
		peerId: key.publicKey.toString(),
		sign: key.sign.bind(key),
	};
	const service =
		role === "relay"
			? await relay(options, key)
			: role === "signer"
				? signer(options, identity)
				: mirror(options, identity);
	const server = createServer((req, res) => {
		void (async (): Promise<void> => {
			try {
				const url = new URL(req.url ?? "/", "http://localhost");
				const chunks: Buffer[] = [];
				let size = 0;
				for await (const chunk of req) {
					size += chunk.length;
					if (size > 4 * 1024 * 1024) {
						res.writeHead(413).end();
						return;
					}
					chunks.push(chunk);
				}
				const result =
					req.method === "GET" && url.pathname === "/health"
						? {
								role,
								operatorGroup: options.operatorGroup,
								publicKey: Buffer.from(identity.publicKey).toString("hex"),
								...service.status(),
							}
						: await service.handle?.(req.method ?? "", url, new Uint8Array(Buffer.concat(chunks)));
				if (!result) {
					res.writeHead(404).end();
					return;
				}
				if (result instanceof Uint8Array)
					res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(result);
				else
					res
						.writeHead(200, { "Content-Type": "application/json" })
						.end(
							JSON.stringify(result, (_, value: unknown) =>
								value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value
							)
						);
			} catch {
				res.writeHead(400).end("invalid request");
			}
		})();
	});
	try {
		server.listen(port, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("missing HTTP address");
		return {
			port: address.port,
			async close(): Promise<void> {
				await new Promise<void>((resolve) => {
					server.close(() => resolve());
				});
				await service.close();
			},
		};
	} catch (error) {
		await service.close();
		throw error;
	}
}
