import { DatabaseSync } from "node:sqlite";

// Only installed in a disposable child. The parent kills it while the matched SQL edge is held.
export const issuanceCrashCheckpoints = Object.freeze({
	install(target, writes) {
		let armed = false;
		const checkpoints = Object.freeze({
			arm() {
				armed = true;
			},
			reach(edge) {
				if (!armed || edge === undefined || edge !== target) return;
				process.send?.({ kind: "checkpoint", edge });
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
			},
		});
		const { exec, prepare } = DatabaseSync.prototype;
		Object.assign(DatabaseSync.prototype, {
			exec(sql) {
				const commit = /^\s*COMMIT\s*;?\s*$/iu.test(sql);
				if (commit) checkpoints.reach("before-commit");
				const result = Reflect.apply(exec, this, [sql]);
				if (commit) checkpoints.reach("after-commit");
				return result;
			},
			prepare(sql) {
				const statement = Reflect.apply(prepare, this, [sql]);
				const write = writes.find(({ pattern }) => pattern.test(sql));
				if (write === undefined) return statement;
				const { run } = statement;
				return Object.assign(statement, {
					run(...args) {
						checkpoints.reach(write.before);
						const result = Reflect.apply(run, statement, args);
						checkpoints.reach(write.after);
						return result;
					},
				});
			},
		});
		return checkpoints;
	},
});
