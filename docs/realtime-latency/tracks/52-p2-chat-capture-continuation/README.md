# P2: the Chat window capture continues from the projection it holds

Decision row 182 (approved under owner standing rule #28, 2026-12-04, P2). Model:
`packages/node/formal/chat-window-capture-delta.qnt`. Builds on P1 (row 181,
`docs/realtime-latency/tracks/51-p1-projection-fold`).

## Why

After P1, a Chat fold step still finished by re-capturing the reducer's whole state through its canonical bytes:
capture, encode, decode, capture again, encode again, compare. That is about nine whole-state passes per operation.
At the window cap (about 17 KB in the per-move harness's room) the capture cost 3.7 ms of the 6.3 ms commit per
Writer move, summed over both peers. It grew with the window, not with the move.

## The continuation

`continueShippingChatWindowCapture(prior, value)` (examples/chat/src/v3-chat-window.ts) returns exactly what
`restoreShippingChatWindowState(shippingChatWindowStateBytes(value))` returns, and throws where that would throw.
`prior` is a window state this module captured. Beside that state's frozen messages array, the module keeps what the
capture proved: each message's exact canonical size, and its index by identity. That memo is in memory and is never
authority.

- **Messages the prior capture proved.** A message whose four fields equal a prior message with the same identity
  keeps that frozen message and its measured size.
- **Every other message** gets the full round trip on its own: capture, encode, decode, re-capture, canonical check.
- **Over the whole window,** as the full capture does: identities are unique, every member's charge (the sum of its
  messages' sizes) is within its ceiling.
- **The capacity** must equal the prior's field by field. It then passed the prior capture's overbooking check and
  is reused. A changed capacity goes to the full capture.
- **The byte limit.** The state's bytes are the empty state's bytes, at most two bytes of extra messages-array count
  framing, and the messages' sizes. That total is checked against the limit; a window that could exceed it goes to
  the full capture.

The shipping Chat projector (examples/chat/src/v3-chat-projection-fold.ts) takes an optional
`continueFinish(prior, state, epoch)`. A fold step from a projection the projector produced finishes through it. The
full projection, and a fold from a projection the projector did not produce, keep the full capture. Only the window
format (the default for new rooms) declares the continuation; the lifetime and shares formats are unchanged.

## Debug cross-check

With `TS_DRP_DEBUG_PROJECTION_FOLD=1` the continuation also runs the full capture and throws a plain Error (not a
TypeError, so the room never treats it as a refusal) when the canonical bytes differ. The room's P1 cross-check also
still compares the whole fold with the full projection.

## What remains per move

What a Chat fold step still costs in proportion to the window:

- The blueprint application (packages/protocol-v3 `applyPreparedBlueprintOperation`) clones the reducer's input
  state and its output state through canonical bytes: two whole-window encodes and decodes per operation. Removing
  them changes the reducer isolation boundary, which is the subject of row 183.
- The continuation walks the window once, comparing fields by reference and summing sizes. That is linear in the
  number of messages, with no encoding.
