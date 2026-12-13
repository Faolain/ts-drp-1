import type { RichTextEditOperation } from "./types.js";

/**
 * Package-internal proof WeakSet for deep-frozen, already-validated `RichTextEditOperation` values.
 * Intentionally NOT exported from `richtext/index.ts` or `@ts-drp/blueprints`.
 */
const provedRichTextOps = new WeakSet<RichTextEditOperation>();

export function markProvedRichTextOp<T extends RichTextEditOperation>(op: T): T {
	provedRichTextOps.add(op);
	return op;
}

export function isProvedRichTextOp(op: RichTextEditOperation): boolean {
	return provedRichTextOps.has(op);
}
