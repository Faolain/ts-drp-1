import {
	describeFailedSignature,
	describeImportantAction,
	describeSendAcrossFullDevice,
} from "./fixtures/failed-save-room.js";

// The one OPFS database of a browser's room worker, on the injected engine. See the fixture.

describeImportantAction([
	["opfs", "room", "EIO"],
	["opfs", "room", "ENOSPC"],
]);
describeFailedSignature("opfs");
describeSendAcrossFullDevice("opfs");
