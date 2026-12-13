interface State {
	map: Record<string, string>;
	set: string[];
	total: number;
}
interface Input<Operation> {
	state: State;
	operation: Operation;
}
interface Result {
	state: State;
	output: unknown;
}
type StateInput = { state: State };
type BytesInput = Input<{ value: { bytes: Uint8Array } }>;
type NumberInput = Input<{ value: number }>;

const closedState = (state: State, changes: Partial<State>): State => ({
	map: Object.hasOwn(changes, "map") ? (changes.map as State["map"]) : state.map,
	set: Object.hasOwn(changes, "set") ? (changes.set as State["set"]) : state.set,
	total: Object.hasOwn(changes, "total") ? (changes.total as State["total"]) : state.total,
});

const addMul = ({ operation, state }: Input<{ add: number; multiplier: number }>): Result => {
	const total = (state.total + operation.add) * operation.multiplier;
	return { state: closedState(state, { total }), output: total };
};

const emit = ({ operation, state }: Input<{ value: unknown }>): Result => ({ state, output: operation.value });

const malformedAccessor = ({ state }: StateInput): object =>
	Object.defineProperty({ output: null }, "state", { enumerable: true, get: (): State => state });

const malformedExtra = ({ state }: StateInput): Result & { extra: boolean } => ({ extra: true, output: null, state });

const malformedInherited = ({ state }: StateInput): object => Object.assign(Object.create({ output: null }), { state });

const malformedSymbol = ({ state }: StateInput): Result & Record<symbol, boolean> => ({
	output: null,
	state,
	[Symbol("extra")]: true,
});

const mapSet = ({ operation, state }: Input<{ key: string; value: string }>): Result => {
	const map = { ...state.map, [operation.key]: operation.value };
	return { state: closedState(state, { map }), output: operation.value };
};

const mutateBytes = ({ operation, state }: BytesInput): Result => {
	operation.value.bytes[0] = 255;
	return { state, output: operation.value };
};

const mutateBytesThenThrow = ({ operation }: BytesInput): never => {
	operation.value.bytes[0] = 255;
	throw new Error("fixture byte-carrier mutation failure");
};

const mutateInputs = ({ operation, state }: NumberInput): Result => {
	state.total = operation.value;
	operation.value = -1;
	return { state: closedState(state, { total: state.total }), output: state.total };
};

const mutateThenThrow = ({ operation, state }: NumberInput): never => {
	state.total = operation.value;
	operation.value = -1;
	throw new Error("fixture mutate-then-throw failure");
};

const replaceState = ({ operation }: Input<{ value: unknown }>): { state: unknown; output: null } => ({
	state: operation.value,
	output: null,
});

const returnPromise = ({ state }: StateInput): Promise<Result> => Promise.resolve({ state, output: null });

const returnThenable = ({ state }: StateInput): Result & { then(): void } => ({ state, output: null, then(): void {} });

const setAdd = ({ operation, state }: Input<{ value: string }>): Result => {
	const set = state.set.includes(operation.value) ? state.set : [...state.set, operation.value];
	return { state: closedState(state, { set }), output: operation.value };
};

const throwSync = (): never => {
	throw new Error("fixture reducer failure");
};

export const blueprint = {
	exportSchemaVersion: 1,
	artifactId: "@example/phase-4a-blueprint@1.0.0",
	runtimeProfile: "ecmascript-2024-sync-v1",
	reducers: {
		add_mul: addMul,
		emit,
		malformed_accessor: malformedAccessor,
		malformed_extra: malformedExtra,
		malformed_inherited: malformedInherited,
		malformed_symbol: malformedSymbol,
		map_set: mapSet,
		mutate_bytes: mutateBytes,
		mutate_bytes_then_throw: mutateBytesThenThrow,
		mutate_inputs: mutateInputs,
		mutate_then_throw: mutateThenThrow,
		replace_state: replaceState,
		return_promise: returnPromise,
		return_thenable: returnThenable,
		set_add: setAdd,
		throw_sync: throwSync,
	},
};
