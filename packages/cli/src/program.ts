import { Command } from "commander";

import { VERSION } from "./version.js";

export type Role = "relay" | "mirror" | "signer";
export interface OperatorOptions {
	healthPort: string;
	keyfile?: string;
	seed?: string;
	operatorGroup: string;
	listen?: string[];
	dataDir?: string;
	trust?: string;
	subscription?: string;
}

/** Build a parser without opening any sockets. */
export function createCliProgram(select?: (role: Role, options: OperatorOptions) => void): Command {
	const root = new Command()
		.name("drp")
		.version(VERSION)
		.option("-c, --config <file>", "trusted local v3 Canvas daemon configuration")
		.action(({ config }: { config?: string }) => {
			if (!config) root.error("required option '--config <file>' missing");
		});
	for (const role of ["relay", "mirror", "signer"] as const) {
		const command = root
			.command(role)
			.option("--health-port <port>", "loopback HTTP port", "0")
			.option("--operator-group <group>", "operator group", "default")
			.option("--seed <hex>", "32 byte Ed25519 seed")
			.option("--keyfile <path>", "private seed file (created if missing)")
			.action((options: OperatorOptions) => {
				select?.(role, options);
			});
		if (role === "relay") command.option("--listen <multiaddr...>", "TCP or WebSocket listen multiaddrs");
		else command.requiredOption("--data-dir <path>", "persistent custody directory");
		if (role === "signer") command.requiredOption("--trust <path>", "pinned certified genesis JSON");
		if (role === "mirror")
			command.requiredOption("--subscription <path>", "pinned archive manifest, limits and upstream URL JSON");
	}
	return root;
}
