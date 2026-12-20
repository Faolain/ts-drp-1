# Key compromise response

Quarantine the affected host and pause writes, automated sealing and archive publication. Preserve read-only copies of the invite pin, durable head and external floor, signed envelopes, ACL preview, archive roots, and vault access logs. Record the earliest plausible exposure, room, author, epoch and last independently corroborated anchor. Never copy seeds into the incident record. A stolen key can produce valid signatures. A clean verification log cannot rule out theft.

Use the following SDK calls in a trusted host with already authenticated sessions. Compare independent replicas before resuming. Escalate any disagreement to creator recovery. A device fence repairs sequence continuity and cannot disable a stolen key.

## Writer

Investigate unexpected accepted operations, two signed digests for one author sequence, or a vault read outside deployment. Disconnect the device, stop its Keychain and block its peer at managed ingress. A cloned key can reconnect elsewhere. Have a separate current admin (including a pre-authorized recovery admin) stage removal in a permissioned room.

```ts
await admin.stageWriterChange({ kind: "compromise", author: exposed });
const preview = creator.previewLatchedAcl();
```

Wait for delivery. Compare the creator's staged operations and next membership against the incident plan. Reject unexpected grants. For an open-write room move to a new permissioned genesis. For a multi-role member use the admin procedure below. The old ACL remains effective until rollover.

```ts
if (!(await creator.sealEpoch()).ok) throw Error("keep quarantined");
await creator.adoptCreatorSuccessor();
```

Install the authenticated successor on replicas through the normal room sync path. Check the adopted epoch and ACL digest against the preview, then check current membership after SQLite reopen. Test that a removed replica cannot issue and a clean writer can. Review all accepted work since exposure, including the closing epoch. Revocation cannot undo it. Independently authenticate the replacement device before granting writer through `admin.issue({action:"acl",kind:"grant",group:"writer",target:freshAuthor})` and repeat the seal checks.

For **planned** replacement only, drain and close the writer session first. Store fresh random 32-byte seed material in the host vault before calling the API. Keep the peer seed independent.

```ts
const rotation = await keys.rotation.rotate({ objectId, epoch }, vaultSeed);
await admin.stageWriterChange({ kind: "rotate", rotation });
```

Archive the signed record from `keys.rotation.history()` externally. The default generated successor and history are process-local. Verify the new device's public key independently. The two signed ACL controls can fail separately. Inspect the preview after any error and reconcile missing controls before sealing. Stop competing ACL edits and rollover during staging. Reopen with a fresh Keychain configured with `private_key_seed` and `local_author_seed: vaultSeed`. Verify `localAuthorId === rotation.newPublicKey`, use that author's issuance store and signing callback, and promote the synced replica after admission. Check application quotas separately. In membership-aware Chat, issue the [share update](../../examples/chat/src/v3-chat-shares.ts) and install its checkpoint before promotion. Retire all old seed copies, including backups where feasible. Never accept a compromised author's suggested replacement.

## Admin or creator

Treat unexplained staged grants, conflicting signed closes or a durable head behind the independent floor as a stop signal. Check the invite's pinned profile. For a non-creator admin, use another current admin and a trusted creator. Inspect every group on the exposed member and every grant since exposure.

```ts
for (const group of exposedMember.groups)
	await recoveryAdmin.issue({ action: "acl", kind: "revoke", group, target: exposedMember.author });
```

Revoke unauthorized delegates too. Preserve a clean admin and verify next signers before the same rollover. If the creator, pinned signer trust or sole admin is lost, stop following that lineage. ACL edits cannot replace a pinned creator. Reconcile only independently validated state up to the safe anchor. On a clean host run `await createV3RoomCreatorInviteMaterial(cleanGenesis)` from `@ts-drp/node/v3-room` with a fresh object ID, clean signer set, profile, ACL and genesis signing callback. Distribute the new pin out of band. Open fresh databases, verify the pin on two devices and reject the old invite and old author before enabling writes. Keep disputed history isolated.

## Archive KEK, master or segment DEK

Investigate unexpected unwrap/export events, duplicate IVs under a key, or `DECRYPT_AUTH_FAILED`. Check `MERKLE_VERIFICATION_FAILED` and `ENVELOPE_INVALID` against the pinned root before trusting any plaintext. Disable vault access, suspend mirrors and inventory every wrapped or derived segment in scope. Assume copied ciphertext and exposed keys remain readable forever.

Use [archive encryption](../../packages/compaction/src/archive-encryption.ts) on an isolated host. Replace the KEK or HKDF master in the vault. For every affected v1 segment recover verified plaintext and use fresh keys even if only the wrapping key leaked.

```ts
const dek = generateSegmentDek();
try {
	const envelope = await encryptArchiveSegment({ ...coordinates, plaintextBytes, dek });
	const wrapped = await wrapSegmentDek({ ...coordinates, kek: freshKek, dek });
	// Persist wrapped in the replacement vault and collect envelope for the new tree.
} finally {
	dek.fill(0);
}
```

Bind roomId, epoch and segmentIndex to the original coordinates. Use the matching columnar format for v2. Commit the ordered replacement set with `await commitEncryptedArchiveSegments(envelopes)` and publish a separately authenticated root. Never overwrite historical commitments. Check blind inclusion, successful fresh decryption and old-key failure before cutover. In the old ring run `oldRing.eraseSegmentKey({...coordinates, erasedAtMs: Date.now()})`, persist tombstones and verify reimport refusal after restart. Keep the new ring separate. Destroy obsolete vault versions and assess disclosure obligations.

## Relay or operator

Investigate duplicate PeerIds at unfamiliar addresses, unapproved routing records and sudden reservation failures. Compare independent discovery paths. Withdraw affected multiaddrs, disable reservations and revoke registry, deployment and TLS credentials at their issuers. Rebuild on a clean host. For the environment configuration in [node config](../../packages/node/src/config.ts), inject a fresh secret through the supervisor's vault or provision in a protected shell with tracing off.

```sh
export PRIVATE_KEY_SEED="$(openssl rand -hex 32)"
```

Restart the relay via its supervisor and republish only verified new PeerId addresses per [deployment](../DEPLOYING.md). Confirm two fresh clients reserve, exchange signed work and agree on the pinned room head without the old route. Remove cached old addresses. If the seed also derived an author, apply the corresponding room procedure. Transport replacement alone leaves room authority intact.
