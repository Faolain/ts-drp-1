// Only the syntax surface used by the selected guards. A lease keeps a file
// alive on the server. Local node traversal needs only the decoded tree.
import * as ast from "typescript/ast";
import { API } from "typescript/sync";

interface Parser {
	createSourceFile(
		fileName: string,
		text: string,
		target: ast.ScriptTarget,
		parents: boolean,
		kind?: ast.ScriptKind
	): ast.SourceFile;
	close(): void;
}

/**
 * Open one synchronous compiler session for a sequence of syntax scans.
 * @returns Parser and session cleanup.
 */
export function openParser(): Parser {
	const api = new API();
	return {
		createSourceFile(fileName, text, target, parents, kind = ast.ScriptKind.TS): ast.SourceFile {
			if (target !== ast.ScriptTarget.Latest || parents !== true || kind !== ast.ScriptKind.TS)
				throw new Error("Only Latest TypeScript with parents is covered by the syntax pilot");
			const lease = api.createSourceFile(fileName, text, { scriptKind: kind });
			try {
				return lease.sourceFile;
			} finally {
				lease.dispose();
			}
		},
		close: (): void => api.close(),
	};
}
