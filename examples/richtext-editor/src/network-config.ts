import {
	type BrowserNetworkEnv,
	buildLegacyBrowserNetworkConfig,
	buildModularBrowserNetworkConfig,
	isModularBrowserNetworkEnv,
} from "@ts-drp/example-browser-network";
import type { DRPNetworkNodeConfig } from "@ts-drp/types";

export const DEFAULT_RICHTEXT_NAMESPACE = "drp-network:v1:cmljaHRleHQtZWRpdG9yLWxvY2FsLWRlbW8";

export function isModularNetworkEnv(
	env: Pick<BrowserNetworkEnv, "networkMode" | "rendezvousEndpoints" | "nostrRelays">
): boolean {
	return isModularBrowserNetworkEnv(env);
}

export function getRichTextNetworkConfigFromEnv(env: BrowserNetworkEnv): DRPNetworkNodeConfig {
	return isModularNetworkEnv(env)
		? buildModularBrowserNetworkConfig(env, {
				defaultNamespace: DEFAULT_RICHTEXT_NAMESPACE,
				storageNamespace: "ts-drp:richtext-editor:v1",
			})
		: buildLegacyBrowserNetworkConfig(env);
}
