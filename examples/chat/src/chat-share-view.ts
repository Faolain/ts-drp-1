import type { ChatShareTelemetry } from "./v3-chat-shares";

/**
 * @param shares - Current checkpoint share queue.
 * @param author - Local writer without an installed share.
 * @returns Why the writer cannot send yet.
 */
export function unsharedWriterHint(shares: ChatShareTelemetry, author: string): string {
	if (shares.overflowWriters.includes(author))
		return `You are a Writer, but this room has reached its limit of ${shares.maxShareHolders} share holders. You can send when a share becomes available.`;
	return "You are a Writer; waiting for the admin's page to give you a share of the window.";
}

interface ShareNoticeRoot {
	getElementById(id: string): Pick<HTMLElement, "textContent"> | null;
}

/**
 * @param root - Page containing the two share notices.
 * @param view - Current room view, absent before opening.
 */
export function renderShareHints(
	root: ShareNoticeRoot,
	view: (ChatShareTelemetry & { admin: boolean; sendBlocked?: string | undefined }) | undefined
): void {
	const hint = root.getElementById("sendHint");
	const warning = root.getElementById("shareWarning");
	if (!hint || !warning) throw new Error("Chat share notices missing");
	hint.textContent = view?.sendBlocked ?? "";
	warning.textContent =
		view?.admin && view.overflowWriters.length > 0
			? `Share limit reached (${view.shareHoldersCount}/${view.maxShareHolders} installed). Writers beyond the limit (${view.overflowWriters.length}) — ${view.overflowWriters.join(", ")}`
			: "";
}
