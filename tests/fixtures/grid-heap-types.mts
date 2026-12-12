// Structural view of the isolated MemLab graph. The workload does not install MemLab.
interface Edge {
	type: string;
	name_or_index: string | number;
	fromNode: SnapshotNode;
	toNode: SnapshotNode;
}
export interface SnapshotNode {
	id: number;
	name: string;
	type: string;
	nodeIndex: number;
	self_size: number;
	retainedSize: number;
	pathEdge?: Edge | null;
	dominatorNode?: SnapshotNode | null;
	references: Edge[];
	referrers: Edge[];
	isString: boolean;
	toStringNode(): { stringValue: string };
	getReferenceNode(name: string, type: string): SnapshotNode | null | undefined;
}
export interface SnapshotGraph {
	nodes: { length: number; forEach(callback: (node: SnapshotNode) => void): void };
	edges: { length: number };
	getNodeById(id: number): SnapshotNode | null | undefined;
}
