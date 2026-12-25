/** What a page says while other players answer through a relay but no direct connection to them works. */
export const V3_ROOM_NO_DIRECT_CONNECTION_NOTICE =
	"No direct connection to the other players is possible. They are online, but a strict network (a company or " +
	"school network, a VPN or a firewall) probably blocks it. Try another network, such as a phone hotspot, or " +
	"turn off the VPN. This page keeps trying.";

/** What a member sees instead of V3_ROOM_HOST_GONE_NOTICE while the host answers but cannot be reached directly. */
export const V3_ROOM_HOST_OUT_OF_REACH_NOTICE =
	"The host is online, but this device has no direct connection to it. This room can only be viewed until there " +
	"is one. Changes made just before are kept on this device and are saved once it is there.";

interface NetworkNode {
	getControlPlaneConnections?(): readonly Readonly<{ readonly multiaddr: string }>[];
	getPeersWithoutDirectPath?(): readonly string[];
}

/**
 * The page's notice about direct connections. A page with a direct connection to any player stays silent.
 * @param networkNode - The room's network node.
 * @returns The text, or null when there is nothing to say.
 */
export function v3RoomNoDirectConnectionNotice(networkNode: NetworkNode): string | null {
	if ((networkNode.getPeersWithoutDirectPath?.() ?? []).length === 0) return null;
	// A relayed connection's address never names WebRTC; a direct one between browsers always does.
	const direct = networkNode.getControlPlaneConnections?.().some(({ multiaddr }) => multiaddr.includes("/webrtc"));
	return direct === true ? null : V3_ROOM_NO_DIRECT_CONNECTION_NOTICE;
}

const NOTICE_ID = "noDirectConnection";

/**
 * Shows or removes the notice at the top of the page.
 * @param notice - What v3RoomNoDirectConnectionNotice returned.
 */
export function showV3RoomNoDirectConnectionNotice(notice: string | null): void {
	let element = document.getElementById(NOTICE_ID);
	if (notice === null) {
		element?.remove();
		document.body.style.paddingTop = "";
		return;
	}
	if (element === null) {
		element = document.createElement("div");
		element.id = NOTICE_ID;
		element.dataset.testid = "no-direct-connection";
		element.setAttribute("role", "status");
		element.style.cssText =
			"position:fixed;top:0;left:0;right:0;z-index:10000;padding:10px 16px;background:#7a2e0e;color:#fff;" +
			"font:14px/1.4 system-ui,sans-serif;text-align:center;pointer-events:none";
		document.body.prepend(element);
	}
	if (element.textContent !== notice) element.textContent = notice;
	// The page starts below it, so that no other notice (changes cannot be saved, the host has left) is covered.
	document.body.style.paddingTop = `${element.offsetHeight}px`;
}
