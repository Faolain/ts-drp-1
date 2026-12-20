# OS input and history sign-off

[Browser coverage](../e2e/) drives Chromium’s composition engine and checks the contenteditable range, cancellation and commit. The live room test checks convergence and local undo and redo through keyboard shortcuts, browser input events and the controller. Chromium automation supplies the candidate text. Only a device run can verify candidate selection, keyboard dismissal and OS menu routing.

## Device pass

Use two peers. Select text beside an emoji and start composing. Have the other peer insert a prefix while the candidate list is open. Cancel once, then repeat and commit. The draft stays local, cancellation reveals the peer edit, and both peers receive the committed text exactly once. Check the caret and selection direction.

Undo, let the peer add a suffix, then redo. Both peer edits must survive on both screens. Check that a fresh local edit after undo clears redo. Repeat with a dead key where available.

| Platform | Input and native history controls | Result |
| --- | --- | --- |
| macOS | Safari, Japanese conversion and Option-E, Edit menu and Command-Z / Shift-Command-Z | Pending |
| Windows | Edge, Microsoft Pinyin and US International, Ctrl-Z / Ctrl-Y | Pending |
| iOS | Safari, Kana conversion, three-finger undo and redo | Pending |
| Android | Chrome, Gboard Korean and Pinyin, keyboard history controls or hardware shortcuts | Pending |

Record tester, date, revision, OS, browser and keyboard versions beside each result. Note unavailable controls explicitly. Link a reproduction for any divergence or caret jump.
