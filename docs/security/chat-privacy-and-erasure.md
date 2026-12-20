# Chat privacy and erasure

**Verification.** A Merkle badge ties the signed message bytes to the room’s certified archive root. A matching device copy can carry the badge too. A file manifest commits to metadata and ordered chunks. Verify the separately obtained file before trusting its contents. A key reference identifies a key and never supplies it.

**Confidentiality.** Encryption is a sender choice. Sealing before issuance keeps the body and any manifest encrypted in the signed history, device archive and live window. Authors, timing, length and room traffic remain visible. The key epoch is the checkpoint at composition. A delayed send can land in a later checkpoint and still depend on the original key.

**Custody.** The admin wraps independent random epoch data keys with a room key. Writers exchange signed requests and recipient-encrypted grants privately with the admin. A grant covers one epoch. Rotate after membership changes and distribute fresh grants only to current Writers. Rotation changes wrapping keys and cannot revoke previously disclosed secrets. Browser origin access, including injected script, can compromise local key custody.

**Retention.** A local tombstone filters the device view. Erasure deletes the local wrapped epoch key and records a refusal to import it again. Other devices must erase independently. Neither action removes commitments, plaintext messages, downloaded files, backups or keys retained elsewhere. Clearing browser storage also clears local tombstones.
