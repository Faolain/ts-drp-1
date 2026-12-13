# Retired Object package

Commit `ea4eb1582` removed the Object implementation and its package manifest.
The current room API lives in [@ts-drp/node/v3-room](../node/src/v3-room.ts).
See the [Grid checks](../../examples/grid/README.md#verify) for live multi-node coverage.

The last tree containing the Object implementation and its original tests is
`ea4eb1582^`. To inspect them together in a separate checkout, run
`git worktree add --detach ../ts-drp-object-history ea4eb1582^` at the repository root.
The remaining source inspection fixtures in this directory are historical.
The [serializer benchmark](../node/tests/serializer.bench.ts) still runs against
`@ts-drp/utils` in the Serialization Performance workflow.
