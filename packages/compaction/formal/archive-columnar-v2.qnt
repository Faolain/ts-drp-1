// Wave 2 Rank 7 formal model: Automerge-style columnar archive segment v2 (`drp-columnar-v1`),
// split `contentChunk` (chunk 0) / `signatureChunk` (chunk 1) under a single RFC 9162 Merkle leaf,
// bounded `deflate-raw` decompression, and compress-before-Phase-7c-AEAD with per-chunk AAD.
//
// Models `packages/compaction/src/archive-columnar.ts`, `archive.ts`, `archive-paging.ts`,
// and `archive-encryption.ts`:
//   - Bit-exact canonical vertex preimage & signature round-trip from `(contentChunk, signatureChunk)`;
//   - Split-chunk Merkle binding: BOTH `contentChunk` (chunk 0) and `signatureChunk` (chunk 1)
//     digests are committed into the single `archiveSegment` descriptor / RFC 9162 Merkle leaf so
//     tampering with EITHER chunk fails unconditionally, while content-only scrollback authenticates
//     `chunks[0].digest` directly against the Merkle-verified segment descriptor without transferring
//     `signatureChunk`;
//   - Zip-bomb / bounded decompression: enforces strict `maxDecompressedBytes` cap before allocation
//     and rejects over-limit payloads deterministically;
//   - Compress-before-7c-AEAD & erasure: AES-256-GCM encrypts the compressed columnar chunks with
//     distinct per-chunk AAD binding `(objectId/segment, epoch, startOrdinal, chunkIndex, schemaVersion)`,
//     preventing chunk swaps or schema downgrade, and key erasure renders both chunks irrecoverable
//     while preserving Merkle root integrity.
//
// Apalache-friendly encoding:
//   - Flat fixed-domain maps, strictly base-separated linear commitments (zero nonlinear ops);
//   - Proved unboundedly for all depths via Apalache `--inductive-invariant` (`inductiveSafety`),
//     plus 5 `expect: "violation"` mutants in both PR simulation and Nightly Apalache verify.
//
// Invariants:
//   bitExactRoundTrip            - reconstructed vertex digest & signature bytes match committed epoch record;
//   splitChunkMerkleBinding      - pinned Merkle root binds both chunk 0 and chunk 1; no tampered chunk accepted;
//   boundedDecompression         - no decompressed payload exceeding `MAX_DECOMP_BYTES` is ever admitted;
//   compressBeforeAeadAndErasure - per-chunk AAD blocks chunk swap/downgrade and key erasure blocks decrypt.
//
// Mutants (each must violate its target invariant in both PR simulation and Apalache verify):
//   lossyColumnarDecode    - corrupts reconstructed vertex preimage during decode -> breaks bitExactRoundTrip;
//   unboundSignatureChunk  - omits signatureChunk digest from Merkle leaf -> breaks splitChunkMerkleBinding;
//   unboundedInflate       - skips maxDecompressedBytes cap on inflate -> breaks boundedDecompression;
//   swapChunkAad           - omits chunkIndex/schemaVersion from 7c AAD -> breaks compressBeforeAeadAndErasure;
//   retainKeyOnErasure     - marks segment erased without zeroizing DEK -> breaks compressBeforeAeadAndErasure.
module archiveColumnarV2 {
  pure val SEGS = Set(0, 1, 2)
  pure val SEG_LIST = [0, 1, 2]
  pure val SCHEMA_VERS = Set(1, 2)
  pure val CONTENT_VALS = Set(1, 2, 3)
  pure val SIG_VALS = Set(1, 2, 3)
  pure val VALID_DECOMP_SIZES = Set(1, 2, 3)
  pure val ALL_DECOMP_SIZES = Set(1, 2, 3, 4)
  pure val MAX_DECOMP_BYTES = 3
  pure val KEYS = Set(1, 2, 3)
  pure val CHUNKS = Set(0, 1)
  pure val NO_KEY = 0
  pure val EMPTY_ROOT = 1

  // Strictly injective linear hash/tag abstractions (no nonlinear variable products).
  pure def vertexDigestOf(c: int): int = 7 * c + 1

  pure def contentChunkDigestOf(s: int, ver: int, c: int, dsz: int): int =
    100 * s + 20 * ver + 5 * c + dsz

  pure def sigChunkDigestOf(s: int, ver: int, sig: int): int =
    20 * s + 5 * ver + sig

  pure def segmentLeafSound(cDig: int, sDig: int, ver: int): int =
    500 * cDig + 4 * sDig + ver

  pure def segmentLeafUnboundSig(cDig: int, ver: int): int =
    500 * cDig + ver

  pure def aadOf(s: int, ver: int, chunkIdx: int): int =
    10 * s + 2 * ver + chunkIdx

  pure def aeadTagOf(valCode: int, k: int, aad: int): int =
    200 * valCode + 40 * k + aad

  pure def merkleRootOf(leaf: int -> int, committed: int -> bool): int =
    SEG_LIST.foldl(EMPTY_ROOT, (acc, s) =>
      if (committed.get(s)) (200000 * acc + leaf.get(s)) else acc
    )

  // Committed immutable archive segments (v1 and v2 may coexist across epochs).
  var segCommitted: int -> bool
  var segSchema: int -> int
  var segOrigContent: int -> int
  var segOrigSig: int -> int
  var segOrigDecompSize: int -> int
  var segContentDigest: int -> int
  var segSigDigest: int -> int
  var segLeaf: int -> int
  var pinnedArchiveRoot: int

  // Phase 7c compress-before-AEAD encryption state & key ring.
  var segEncrypted: int -> bool
  var segOrigKey: int -> int
  var keyRing: int -> int
  var erased: int -> bool
  var segEncContentTag: int -> int
  var segEncSigTag: int -> int

  // Ghost safety flags & non-vacuity witness counters.
  var badRoundTrip: bool
  var tamperAccepted: bool
  var zipBombAdmitted: bool
  var aeadBypass: bool
  var contentOnlyOkCount: int
  var fullAuditOkCount: int
  var zipBombRejectedCount: int
  var encryptedErasedCount: int

  action init = all {
    segCommitted' = SEGS.mapBy(_ => false),
    segSchema' = SEGS.mapBy(_ => 0),
    segOrigContent' = SEGS.mapBy(_ => 0),
    segOrigSig' = SEGS.mapBy(_ => 0),
    segOrigDecompSize' = SEGS.mapBy(_ => 0),
    segContentDigest' = SEGS.mapBy(_ => 0),
    segSigDigest' = SEGS.mapBy(_ => 0),
    segLeaf' = SEGS.mapBy(_ => 0),
    pinnedArchiveRoot' = EMPTY_ROOT,
    segEncrypted' = SEGS.mapBy(_ => false),
    segOrigKey' = SEGS.mapBy(_ => NO_KEY),
    keyRing' = SEGS.mapBy(_ => NO_KEY),
    erased' = SEGS.mapBy(_ => false),
    segEncContentTag' = SEGS.mapBy(_ => 0),
    segEncSigTag' = SEGS.mapBy(_ => 0),
    badRoundTrip' = false,
    tamperAccepted' = false,
    zipBombAdmitted' = false,
    aeadBypass' = false,
    contentOnlyOkCount' = 0,
    fullAuditOkCount' = 0,
    zipBombRejectedCount' = 0,
    encryptedErasedCount' = 0,
  }

  // Commit a v1 or v2 columnar segment with split contentChunk (chunk 0) and signatureChunk (chunk 1)
  // into a single RFC 9162 Merkle leaf.
  action commitSegment(mode: str, s: int, ver: int, c: int, sig: int, dsz: int): bool = all {
    s.in(SEGS),
    ver.in(SCHEMA_VERS),
    c.in(CONTENT_VALS),
    sig.in(SIG_VALS),
    dsz.in(VALID_DECOMP_SIZES),
    not(segCommitted.get(s)),
    val cDig = contentChunkDigestOf(s, ver, c, dsz)
    val sDig = sigChunkDigestOf(s, ver, sig)
    val leaf =
      if (mode == "unboundSignatureChunk") segmentLeafUnboundSig(cDig, ver)
      else segmentLeafSound(cDig, sDig, ver)
    val nextCommitted = segCommitted.set(s, true)
    val nextLeaf = segLeaf.set(s, leaf)
    all {
      segCommitted' = nextCommitted,
      segSchema' = segSchema.set(s, ver),
      segOrigContent' = segOrigContent.set(s, c),
      segOrigSig' = segOrigSig.set(s, sig),
      segOrigDecompSize' = segOrigDecompSize.set(s, dsz),
      segContentDigest' = segContentDigest.set(s, cDig),
      segSigDigest' = segSigDigest.set(s, sDig),
      segLeaf' = nextLeaf,
      pinnedArchiveRoot' = merkleRootOf(nextLeaf, nextCommitted),
    },
    segEncrypted' = segEncrypted,
    segOrigKey' = segOrigKey,
    keyRing' = keyRing,
    erased' = erased,
    segEncContentTag' = segEncContentTag,
    segEncSigTag' = segEncSigTag,
    badRoundTrip' = badRoundTrip,
    tamperAccepted' = tamperAccepted,
    zipBombAdmitted' = zipBombAdmitted,
    aeadBypass' = aeadBypass,
    contentOnlyOkCount' = contentOnlyOkCount,
    fullAuditOkCount' = fullAuditOkCount,
    zipBombRejectedCount' = zipBombRejectedCount,
    encryptedErasedCount' = encryptedErasedCount,
  }

  // Scrollback fast path: fetch & authenticate ONLY chunk 0 (`contentChunk`) against the
  // Merkle-verified segment descriptor without transferring `signatureChunk` (chunk 1).
  // Plaintext reads apply only to unencrypted segments (encrypted segments require `decryptChunk7c`).
  action readContentOnlyScrollback(mode: str, s: int, offerContent: int, offerDecompSize: int): bool = all {
    s.in(SEGS),
    offerContent.in(CONTENT_VALS),
    offerDecompSize.in(ALL_DECOMP_SIZES),
    segCommitted.get(s),
    not(segEncrypted.get(s)),
    val ver = segSchema.get(s)
    val merkleOk = (merkleRootOf(segLeaf, segCommitted) == pinnedArchiveRoot)
    val offerCDig = contentChunkDigestOf(s, ver, offerContent, offerDecompSize)
    val chunk0Ok = (merkleOk and offerCDig == segContentDigest.get(s))
    val decompOk = (offerDecompSize <= MAX_DECOMP_BYTES)
    val accepted = (chunk0Ok and decompOk)
    val decodedContent =
      if (mode == "lossyColumnarDecode") (if (offerContent == 1) 2 else 1)
      else offerContent
    val digestMismatch = (accepted and vertexDigestOf(decodedContent) != vertexDigestOf(segOrigContent.get(s)))
    val contentTampered = (accepted and offerContent != segOrigContent.get(s))
    all {
      badRoundTrip' = (badRoundTrip or digestMismatch),
      tamperAccepted' = (tamperAccepted or contentTampered),
      contentOnlyOkCount' =
        if (accepted and ver == 2 and not(digestMismatch) and contentOnlyOkCount < 2)
          contentOnlyOkCount + 1
        else contentOnlyOkCount,
    },
    segCommitted' = segCommitted,
    segSchema' = segSchema,
    segOrigContent' = segOrigContent,
    segOrigSig' = segOrigSig,
    segOrigDecompSize' = segOrigDecompSize,
    segContentDigest' = segContentDigest,
    segSigDigest' = segSigDigest,
    segLeaf' = segLeaf,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    segEncrypted' = segEncrypted,
    segOrigKey' = segOrigKey,
    keyRing' = keyRing,
    erased' = erased,
    segEncContentTag' = segEncContentTag,
    segEncSigTag' = segEncSigTag,
    zipBombAdmitted' = zipBombAdmitted,
    aeadBypass' = aeadBypass,
    fullAuditOkCount' = fullAuditOkCount,
    zipBombRejectedCount' = zipBombRejectedCount,
    encryptedErasedCount' = encryptedErasedCount,
  }

  // Full cryptographic audit: fetch BOTH chunk 0 (`contentChunk`) and chunk 1 (`signatureChunk`)
  // and verify both against the single committed RFC 9162 Merkle leaf.
  // Plaintext reads apply only to unencrypted segments (encrypted segments require `decryptChunk7c`).
  action readFullAudit(mode: str, s: int, offerContent: int, offerSig: int, offerDecompSize: int): bool = all {
    s.in(SEGS),
    offerContent.in(CONTENT_VALS),
    offerSig.in(SIG_VALS),
    offerDecompSize.in(VALID_DECOMP_SIZES),
    segCommitted.get(s),
    not(segEncrypted.get(s)),
    val ver = segSchema.get(s)
    val merkleOk = (merkleRootOf(segLeaf, segCommitted) == pinnedArchiveRoot)
    val offerCDig = contentChunkDigestOf(s, ver, offerContent, offerDecompSize)
    val offerSDig = sigChunkDigestOf(s, ver, offerSig)
    val offerLeaf =
      if (mode == "unboundSignatureChunk") segmentLeafUnboundSig(offerCDig, ver)
      else segmentLeafSound(offerCDig, offerSDig, ver)
    val leafOk = (merkleOk and offerLeaf == segLeaf.get(s))
    val decompOk = (offerDecompSize <= MAX_DECOMP_BYTES)
    val accepted = (leafOk and decompOk)
    val decodedContent =
      if (mode == "lossyColumnarDecode") (if (offerContent == 1) 2 else 1)
      else offerContent
    val tampered = (accepted and (offerContent != segOrigContent.get(s) or offerSig != segOrigSig.get(s)))
    val roundTripBroken =
      (accepted and (vertexDigestOf(decodedContent) != vertexDigestOf(segOrigContent.get(s)) or offerSig != segOrigSig.get(s)))
    all {
      tamperAccepted' = (tamperAccepted or tampered),
      badRoundTrip' = (badRoundTrip or roundTripBroken),
      fullAuditOkCount' =
        if (accepted and ver == 2 and not(tampered) and not(roundTripBroken) and fullAuditOkCount < 2)
          fullAuditOkCount + 1
        else fullAuditOkCount,
    },
    segCommitted' = segCommitted,
    segSchema' = segSchema,
    segOrigContent' = segOrigContent,
    segOrigSig' = segOrigSig,
    segOrigDecompSize' = segOrigDecompSize,
    segContentDigest' = segContentDigest,
    segSigDigest' = segSigDigest,
    segLeaf' = segLeaf,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    segEncrypted' = segEncrypted,
    segOrigKey' = segOrigKey,
    keyRing' = keyRing,
    erased' = erased,
    segEncContentTag' = segEncContentTag,
    segEncSigTag' = segEncSigTag,
    zipBombAdmitted' = zipBombAdmitted,
    aeadBypass' = aeadBypass,
    contentOnlyOkCount' = contentOnlyOkCount,
    zipBombRejectedCount' = zipBombRejectedCount,
    encryptedErasedCount' = encryptedErasedCount,
  }

  // Bounded `deflate-raw` decompression guard against zip-bomb payloads (`offerDecompSize > MAX_DECOMP_BYTES`).
  action inflateUntrustedPayload(mode: str, offerDecompSize: int): bool = all {
    offerDecompSize.in(ALL_DECOMP_SIZES),
    val overLimit = (offerDecompSize > MAX_DECOMP_BYTES)
    val admitted =
      if (mode == "unboundedInflate") true
      else not(overLimit)
    all {
      zipBombAdmitted' = (zipBombAdmitted or (overLimit and admitted)),
      zipBombRejectedCount' =
        if (overLimit and not(admitted) and zipBombRejectedCount < 2)
          zipBombRejectedCount + 1
        else zipBombRejectedCount,
    },
    segCommitted' = segCommitted,
    segSchema' = segSchema,
    segOrigContent' = segOrigContent,
    segOrigSig' = segOrigSig,
    segOrigDecompSize' = segOrigDecompSize,
    segContentDigest' = segContentDigest,
    segSigDigest' = segSigDigest,
    segLeaf' = segLeaf,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    segEncrypted' = segEncrypted,
    segOrigKey' = segOrigKey,
    keyRing' = keyRing,
    erased' = erased,
    segEncContentTag' = segEncContentTag,
    segEncSigTag' = segEncSigTag,
    badRoundTrip' = badRoundTrip,
    tamperAccepted' = tamperAccepted,
    aeadBypass' = aeadBypass,
    contentOnlyOkCount' = contentOnlyOkCount,
    fullAuditOkCount' = fullAuditOkCount,
    encryptedErasedCount' = encryptedErasedCount,
  }

  // Phase 7c compress-before-AEAD: encrypt already-compressed chunk 0 and chunk 1 with distinct per-chunk AAD.
  action encryptSegment7c(s: int, k: int): bool = all {
    s.in(SEGS),
    k.in(KEYS),
    segCommitted.get(s),
    not(segEncrypted.get(s)),
    not(erased.get(s)),
    val ver = segSchema.get(s)
    val cTag = aeadTagOf(segOrigContent.get(s), k, aadOf(s, ver, 0))
    val sTag = aeadTagOf(segOrigSig.get(s), k, aadOf(s, ver, 1))
    all {
      segEncrypted' = segEncrypted.set(s, true),
      segOrigKey' = segOrigKey.set(s, k),
      keyRing' = keyRing.set(s, k),
      segEncContentTag' = segEncContentTag.set(s, cTag),
      segEncSigTag' = segEncSigTag.set(s, sTag),
    },
    segCommitted' = segCommitted,
    segSchema' = segSchema,
    segOrigContent' = segOrigContent,
    segOrigSig' = segOrigSig,
    segOrigDecompSize' = segOrigDecompSize,
    segContentDigest' = segContentDigest,
    segSigDigest' = segSigDigest,
    segLeaf' = segLeaf,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    erased' = erased,
    badRoundTrip' = badRoundTrip,
    tamperAccepted' = tamperAccepted,
    zipBombAdmitted' = zipBombAdmitted,
    aeadBypass' = aeadBypass,
    contentOnlyOkCount' = contentOnlyOkCount,
    fullAuditOkCount' = fullAuditOkCount,
    zipBombRejectedCount' = zipBombRejectedCount,
    encryptedErasedCount' = encryptedErasedCount,
  }

  // Decrypt an encrypted chunk under Phase 7c AEAD; verifies DEK presence and exact per-chunk AAD
  // (`segment`, `schemaVersion`, `chunkIndex`) so chunk swapping, downgrade, or post-erasure decrypt fail closed.
  action decryptChunk7c(mode: str, s: int, targetChunk: int, claimedChunk: int, claimedVer: int): bool = all {
    s.in(SEGS),
    targetChunk.in(CHUNKS),
    claimedChunk.in(CHUNKS),
    claimedVer.in(SCHEMA_VERS),
    segEncrypted.get(s),
    val k = keyRing.get(s)
    val keyValid = (k != NO_KEY and k == segOrigKey.get(s))
    val storedTag = if (targetChunk == 0) segEncContentTag.get(s) else segEncSigTag.get(s)
    val valCode = if (targetChunk == 0) segOrigContent.get(s) else segOrigSig.get(s)
    val aadMatches =
      if (mode == "swapChunkAad") true
      else (aeadTagOf(valCode, k, aadOf(s, claimedVer, claimedChunk)) == storedTag)
    val decrypted = (keyValid and aadMatches)
    val unauthorized = (claimedChunk != targetChunk or claimedVer != segSchema.get(s) or erased.get(s))
    all {
      aeadBypass' = (aeadBypass or (decrypted and unauthorized)),
    },
    segCommitted' = segCommitted,
    segSchema' = segSchema,
    segOrigContent' = segOrigContent,
    segOrigSig' = segOrigSig,
    segOrigDecompSize' = segOrigDecompSize,
    segContentDigest' = segContentDigest,
    segSigDigest' = segSigDigest,
    segLeaf' = segLeaf,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    segEncrypted' = segEncrypted,
    segOrigKey' = segOrigKey,
    keyRing' = keyRing,
    erased' = erased,
    segEncContentTag' = segEncContentTag,
    segEncSigTag' = segEncSigTag,
    badRoundTrip' = badRoundTrip,
    tamperAccepted' = tamperAccepted,
    zipBombAdmitted' = zipBombAdmitted,
    contentOnlyOkCount' = contentOnlyOkCount,
    fullAuditOkCount' = fullAuditOkCount,
    zipBombRejectedCount' = zipBombRejectedCount,
    encryptedErasedCount' = encryptedErasedCount,
  }

  // Cryptographically erase segment DEK: zeroizes keyRing so BOTH encrypted chunks become irrecoverable
  // while leaving Merkle root intact.
  action eraseSegmentKey7c(mode: str, s: int): bool = all {
    s.in(SEGS),
    segEncrypted.get(s),
    not(erased.get(s)),
    all {
      erased' = erased.set(s, true),
      keyRing' =
        if (mode == "retainKeyOnErasure") keyRing
        else keyRing.set(s, NO_KEY),
      encryptedErasedCount' =
        if (encryptedErasedCount < 2) encryptedErasedCount + 1
        else encryptedErasedCount,
    },
    segCommitted' = segCommitted,
    segSchema' = segSchema,
    segOrigContent' = segOrigContent,
    segOrigSig' = segOrigSig,
    segOrigDecompSize' = segOrigDecompSize,
    segContentDigest' = segContentDigest,
    segSigDigest' = segSigDigest,
    segLeaf' = segLeaf,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    segEncrypted' = segEncrypted,
    segOrigKey' = segOrigKey,
    segEncContentTag' = segEncContentTag,
    segEncSigTag' = segEncSigTag,
    badRoundTrip' = badRoundTrip,
    tamperAccepted' = tamperAccepted,
    zipBombAdmitted' = zipBombAdmitted,
    aeadBypass' = aeadBypass,
    contentOnlyOkCount' = contentOnlyOkCount,
    fullAuditOkCount' = fullAuditOkCount,
    zipBombRejectedCount' = zipBombRejectedCount,
  }

  action stay = all {
    segCommitted' = segCommitted,
    segSchema' = segSchema,
    segOrigContent' = segOrigContent,
    segOrigSig' = segOrigSig,
    segOrigDecompSize' = segOrigDecompSize,
    segContentDigest' = segContentDigest,
    segSigDigest' = segSigDigest,
    segLeaf' = segLeaf,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    segEncrypted' = segEncrypted,
    segOrigKey' = segOrigKey,
    keyRing' = keyRing,
    erased' = erased,
    segEncContentTag' = segEncContentTag,
    segEncSigTag' = segEncSigTag,
    badRoundTrip' = badRoundTrip,
    tamperAccepted' = tamperAccepted,
    zipBombAdmitted' = zipBombAdmitted,
    aeadBypass' = aeadBypass,
    contentOnlyOkCount' = contentOnlyOkCount,
    fullAuditOkCount' = fullAuditOkCount,
    zipBombRejectedCount' = zipBombRejectedCount,
    encryptedErasedCount' = encryptedErasedCount,
  }

  action stepWith(mode: str): bool = any {
    { nondet s = SEGS.oneOf()
      nondet ver = SCHEMA_VERS.oneOf()
      nondet c = CONTENT_VALS.oneOf()
      nondet sig = SIG_VALS.oneOf()
      nondet dsz = VALID_DECOMP_SIZES.oneOf()
      commitSegment(mode, s, ver, c, sig, dsz) },
    { nondet s = SEGS.oneOf()
      nondet c = CONTENT_VALS.oneOf()
      nondet dsz = ALL_DECOMP_SIZES.oneOf()
      readContentOnlyScrollback(mode, s, c, dsz) },
    { nondet s = SEGS.oneOf()
      nondet c = CONTENT_VALS.oneOf()
      nondet sig = SIG_VALS.oneOf()
      nondet dsz = VALID_DECOMP_SIZES.oneOf()
      readFullAudit(mode, s, c, sig, dsz) },
    { nondet dsz = ALL_DECOMP_SIZES.oneOf()
      inflateUntrustedPayload(mode, dsz) },
    { nondet s = SEGS.oneOf()
      nondet k = KEYS.oneOf()
      encryptSegment7c(s, k) },
    { nondet s = SEGS.oneOf()
      nondet tc = CHUNKS.oneOf()
      nondet cc = CHUNKS.oneOf()
      nondet cv = SCHEMA_VERS.oneOf()
      decryptChunk7c(mode, s, tc, cc, cv) },
    { nondet s = SEGS.oneOf()
      eraseSegmentKey7c(mode, s) },
    stay,
  }

  action step = stepWith("sound")
  action stepLossyColumnarDecode = stepWith("lossyColumnarDecode")
  action stepUnboundSignatureChunk = stepWith("unboundSignatureChunk")
  action stepUnboundedInflate = stepWith("unboundedInflate")
  action stepSwapChunkAad = stepWith("swapChunkAad")
  action stepRetainKeyOnErasure = stepWith("retainKeyOnErasure")

  // ---- Safety invariants ----
  // 1. Bit-exact preimage / canonical round-trip: decoded vertex digest & signature always match epoch commitment.
  val bitExactRoundTrip: bool = not(badRoundTrip)

  // 2. Split-chunk Merkle binding: both contentChunk and signatureChunk digests are committed in the single leaf.
  val splitChunkMerkleBinding: bool = all {
    not(tamperAccepted),
    pinnedArchiveRoot == merkleRootOf(segLeaf, segCommitted),
    SEGS.forall(s =>
      segCommitted.get(s) implies all {
        segContentDigest.get(s) ==
          contentChunkDigestOf(s, segSchema.get(s), segOrigContent.get(s), segOrigDecompSize.get(s)),
        segSigDigest.get(s) ==
          sigChunkDigestOf(s, segSchema.get(s), segOrigSig.get(s)),
        segLeaf.get(s) ==
          segmentLeafSound(segContentDigest.get(s), segSigDigest.get(s), segSchema.get(s)),
      }
    ),
  }

  // 3. Zip-bomb / bounded decompression: no payload exceeding MAX_DECOMP_BYTES is ever admitted.
  val boundedDecompression: bool = all {
    not(zipBombAdmitted),
    SEGS.forall(s => segCommitted.get(s) implies segOrigDecompSize.get(s) <= MAX_DECOMP_BYTES),
  }

  // 4. Compress-before-7c-AEAD & cryptographic erasure: distinct per-chunk AADs hold and erased keys are zeroized.
  val compressBeforeAeadAndErasure: bool = all {
    not(aeadBypass),
    SEGS.forall(s =>
      segEncrypted.get(s) implies all {
        segCommitted.get(s),
        segEncContentTag.get(s) ==
          aeadTagOf(segOrigContent.get(s), segOrigKey.get(s), aadOf(s, segSchema.get(s), 0)),
        segEncSigTag.get(s) ==
          aeadTagOf(segOrigSig.get(s), segOrigKey.get(s), aadOf(s, segSchema.get(s), 1)),
        if (erased.get(s)) (keyRing.get(s) == NO_KEY)
        else (keyRing.get(s) == segOrigKey.get(s) and keyRing.get(s) != NO_KEY),
      }
    ),
  }

  val safety: bool = all {
    bitExactRoundTrip,
    splitChunkMerkleBinding,
    boundedDecompression,
    compressBeforeAeadAndErasure,
  }

  // Unbounded inductive invariant proved by Apalache (`maxSteps: 1`) for all depths 0..infinity.
  val inductiveSafety: bool = all {
    segCommitted.in(SEGS.setOfMaps(Bool)),
    segSchema.in(SEGS.setOfMaps(Set(0, 1, 2))),
    segOrigContent.in(SEGS.setOfMaps(Set(0, 1, 2, 3))),
    segOrigSig.in(SEGS.setOfMaps(Set(0, 1, 2, 3))),
    segOrigDecompSize.in(SEGS.setOfMaps(Set(0, 1, 2, 3))),
    segContentDigest.in(SEGS.setOfMaps(Int)),
    segSigDigest.in(SEGS.setOfMaps(Int)),
    segLeaf.in(SEGS.setOfMaps(Int)),
    pinnedArchiveRoot.in(Int),
    segEncrypted.in(SEGS.setOfMaps(Bool)),
    segOrigKey.in(SEGS.setOfMaps(0.to(3))),
    keyRing.in(SEGS.setOfMaps(0.to(3))),
    erased.in(SEGS.setOfMaps(Bool)),
    segEncContentTag.in(SEGS.setOfMaps(Int)),
    segEncSigTag.in(SEGS.setOfMaps(Int)),
    badRoundTrip.in(Bool),
    tamperAccepted.in(Bool),
    zipBombAdmitted.in(Bool),
    aeadBypass.in(Bool),
    contentOnlyOkCount.in(0.to(2)),
    fullAuditOkCount.in(0.to(2)),
    zipBombRejectedCount.in(0.to(2)),
    encryptedErasedCount.in(0.to(2)),
    SEGS.forall(s =>
      if (segCommitted.get(s)) all {
        segSchema.get(s).in(SCHEMA_VERS),
        segOrigContent.get(s).in(CONTENT_VALS),
        segOrigSig.get(s).in(SIG_VALS),
        segOrigDecompSize.get(s).in(VALID_DECOMP_SIZES),
      } else all {
        segSchema.get(s) == 0,
        segOrigContent.get(s) == 0,
        segOrigSig.get(s) == 0,
        segOrigDecompSize.get(s) == 0,
        segContentDigest.get(s) == 0,
        segSigDigest.get(s) == 0,
        segLeaf.get(s) == 0,
        not(segEncrypted.get(s)),
      }
    ),
    SEGS.forall(s =>
      if (segEncrypted.get(s)) all {
        segOrigKey.get(s).in(KEYS),
      } else all {
        not(erased.get(s)),
        segOrigKey.get(s) == NO_KEY,
        keyRing.get(s) == NO_KEY,
        segEncContentTag.get(s) == 0,
        segEncSigTag.get(s) == 0,
      }
    ),
    safety,
  }

  // ---- Non-vacuity witnesses ----
  val reachedContentOnlyAndFullAudit: bool = all {
    contentOnlyOkCount >= 1,
    fullAuditOkCount >= 1,
  }

  val reachedZipBombRejected: bool = zipBombRejectedCount >= 1

  val reachedEncryptedAndErased: bool = encryptedErasedCount >= 1

  // ---- Deterministic unit runs ----
  run soundV1V2ScrollbackAuditAnd7cTest =
    init
      .then(commitSegment("sound", 0, 1, 1, 1, 2))
      .then(commitSegment("sound", 1, 2, 2, 3, 2))
      .then(readContentOnlyScrollback("sound", 1, 2, 2))
      .then(readFullAudit("sound", 1, 2, 3, 2))
      .then(readFullAudit("sound", 1, 2, 1, 2))
      .then(inflateUntrustedPayload("sound", 4))
      .then(encryptSegment7c(1, 2))
      .then(decryptChunk7c("sound", 1, 0, 0, 2))
      .then(decryptChunk7c("sound", 1, 0, 1, 2))
      .then(decryptChunk7c("sound", 1, 0, 0, 1))
      .then(eraseSegmentKey7c("sound", 1))
      .then(decryptChunk7c("sound", 1, 0, 0, 2))
      .then(decryptChunk7c("sound", 1, 1, 1, 2))
      .expect(safety and reachedContentOnlyAndFullAudit and reachedZipBombRejected and reachedEncryptedAndErased)

  run lossyColumnarDecodeMutantTest =
    init
      .then(commitSegment("sound", 0, 2, 1, 1, 2))
      .then(readContentOnlyScrollback("lossyColumnarDecode", 0, 1, 2))
      .expect(not(bitExactRoundTrip))

  run unboundSignatureChunkMutantTest =
    init
      .then(commitSegment("unboundSignatureChunk", 0, 2, 1, 1, 2))
      .then(readFullAudit("unboundSignatureChunk", 0, 1, 2, 2))
      .expect(not(splitChunkMerkleBinding) and tamperAccepted)

  run unboundedInflateMutantTest =
    init
      .then(inflateUntrustedPayload("unboundedInflate", 4))
      .expect(not(boundedDecompression) and zipBombAdmitted)

  run swapChunkAadMutantTest =
    init
      .then(commitSegment("sound", 0, 2, 1, 1, 2))
      .then(encryptSegment7c(0, 1))
      .then(decryptChunk7c("swapChunkAad", 0, 0, 1, 2))
      .expect(not(compressBeforeAeadAndErasure) and aeadBypass)

  run retainKeyOnErasureMutantTest =
    init
      .then(commitSegment("sound", 0, 2, 1, 1, 2))
      .then(encryptSegment7c(0, 1))
      .then(eraseSegmentKey7c("retainKeyOnErasure", 0))
      .then(decryptChunk7c("retainKeyOnErasure", 0, 0, 0, 2))
      .expect(not(compressBeforeAeadAndErasure) and aeadBypass)
}
