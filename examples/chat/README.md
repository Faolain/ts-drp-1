# DRP Example

This is an example of a DRP usage in a chat system where a user can create or connect to a chat room, send and read the messages sent in the group chat.

## Specifics

Messages are represented as strings in the format (timestamp, content, senderId). Chat is a class which extends DRPObject and stores the list of messages.

The room runs in a dedicated room worker (`@ts-drp/room-worker`), so the page's main thread keeps only rendering and input. Open the page with `?mainThread` to run the room on the main thread instead; a browser that cannot host the room in a worker does that by itself. Both run the same room module (`src/chat-room.ts`).

## How much history a room keeps

The creator's device keeps the archive of all closed epochs, which "Load older" reads. By default it may use 128 MiB (`CHAT_ARCHIVE_DEFAULT_BUDGET_BYTES` in `src/archive-history.ts`). When that is nearly used up, or the browser has no storage left, the oldest epochs are deleted in the background and the room goes on. "Load older" then ends with "Older messages are no longer kept". Someone who is reading old messages while the room archives another epoch keeps the pages and the place: "Load older" first loads what was added since, then goes on with older pages.

"Keep all history on this device" (a checkbox for new rooms) never deletes anything and has no limit but the device's. The page warns when storage runs low. When the storage is full, the creator's own new messages are refused and every page says so. Members can go on writing: their messages stay on their devices and are delivered once there is room again, when the room goes on by itself.

The mechanism is `rollingArchivePolicy` and `keepEverythingArchivePolicy` in `@ts-drp/storage`; any app that opens a creator archive can choose between them.

## How to run locally

After cloning the repository, run the following commands:

```bash
cd ts-drp/examples/chat
pnpm i
pnpm dev
```
