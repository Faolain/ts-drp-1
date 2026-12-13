// Phase 7c formal model: per-segment AEAD encryption, epoch/segment DEK lifecycle,
// and cryptographic key-erasure preserving Merkle `archiveRoot` structural integrity.
//
// Models `packages/compaction/src/archive-encryption.ts`:
//   - Per-segment encrypted envelopes whose `ciphertextDigest` is committed into the archive
//     Merkle tree (`pinnedArchiveRoot`) so untrusted mirrors verify segment integrity blindly
//     without possessing plaintext DEKs;
//   - Key-ring management and cryptographic key erasure (`eraseSegmentKey`, `eraseEpochKeys`,
//     `eraseBeforeEpoch`): zeroizes erased DEKs (`NO_KEY`), records monotonic erasure tombstones,
//     refuses key re-import (zero key resurrection), preserves Merkle `archiveRoot` integrity
//     unchanged after erasure, and keeps all non-erased sibling segments readable.
//
// Apalache-friendly encoding:
//   - Flat fixed-domain maps with constant-index lookups (zero symbolic-index mapBy, zero nonlinear ops);
//   - Collision-free linear ciphertext commitment (`5 * pt + k`) and base-23 Merkle root fold;
//   - Proved unboundedly for all depths via Apalache `--inductive-invariant` (`inductiveSafety`),
//     plus 4 `expect: "violation"` mutants in both PR simulation and Nightly Apalache verify.
//
// Invariants:
//   merkleRootPreservedAfterErasure - `pinnedArchiveRoot` always equals the Merkle root of committed
//                                     `ciphertextDigest`s and ciphertext digests never mutate on erasure;
//   zeroKeyResurrection             - erased segments have zeroized DEK (`NO_KEY`), refuse key re-import,
//                                     and can never be decrypted again;
//   nonErasedSegmentsReadable       - every committed non-erased segment retains its exact original DEK
//                                     and remains decryptable.
//
// Mutants (each must violate its target invariant in both PR simulation and Apalache verify):
//   zeroizeBreaksMerkle    - overwrites `segCiphertextDigest` on erasure, breaking Merkle root integrity;
//   retainKeyAfterErasure  - marks segment erased without zeroizing its DEK, allowing post-erasure decrypt;
//   allowKeyResurrection   - re-imports a DEK for an already-erased segment tombstone;
//   eraseCorruptsSibling   - erases a sibling non-erased segment's DEK when erasing a single segment.
module archiveSegmentErasure {
  pure val NUM_EPOCHS = 3
  pure val EPOCHS = Set(0, 1, 2)
  pure val NUM_SEGS = 4
  pure val SEGS = Set(0, 1, 2, 3)
  pure val SEGS_LIST = [0, 1, 2, 3]
  pure val PLAINTEXTS = Set(1, 2, 3)
  pure val KEYS = Set(1, 2, 3, 4)
  pure val NO_KEY = 0
  pure val EMPTY_ROOT = 1

  // Epoch assignment: epoch 0 has two segments (0, 1); epoch 1 has segment 2; epoch 2 has segment 3.
  pure def segEpochOf(s: int): int =
    if (s == 0 or s == 1) 0 else if (s == 2) 1 else 2

  // Collision-free ciphertext digest binding plaintext and per-segment DEK (range 6..19).
  pure def cipherDigest(pt: int, k: int): int = 5 * pt + k

  // Collision-free RFC 9162 Merkle root abstraction over committed ciphertext digests.
  pure def merkleRootOf(ct: int -> int, committed: int -> bool): int =
    SEGS_LIST.foldl(EMPTY_ROOT, (acc, s) =>
      if (committed.get(s)) (23 * acc + ct.get(s)) else acc
    )

  // Committed encrypted archive envelopes (visible to blind mirrors).
  var segCommitted: int -> bool
  var segPlaintext: int -> int
  var segOrigKey: int -> int
  var segCiphertextDigest: int -> int
  var pinnedArchiveRoot: int

  // Local key-ring and monotonic erasure tombstones.
  var keyRing: int -> int
  var erased: int -> bool

  // Ghost audit flags and witness counters.
  var resurrectedKey: bool
  var erasedDecrypted: bool
  var readOkCount: int
  var erasedTombstoneReadCount: int

  action init = all {
    segCommitted' = SEGS.mapBy(_ => false),
    segPlaintext' = SEGS.mapBy(_ => 0),
    segOrigKey' = SEGS.mapBy(_ => NO_KEY),
    segCiphertextDigest' = SEGS.mapBy(_ => 0),
    pinnedArchiveRoot' = EMPTY_ROOT,
    keyRing' = SEGS.mapBy(_ => NO_KEY),
    erased' = SEGS.mapBy(_ => false),
    resurrectedKey' = false,
    erasedDecrypted' = false,
    readOkCount' = 0,
    erasedTombstoneReadCount' = 0,
  }

  // Encrypt a segment with a fresh per-segment DEK and commit its ciphertext digest into the Merkle tree.
  action commitEncryptedSegment(s: int, pt: int, k: int): bool = all {
    s.in(SEGS),
    pt.in(PLAINTEXTS),
    k.in(KEYS),
    not(segCommitted.get(s)),
    not(erased.get(s)),
    val ct = cipherDigest(pt, k)
    val nextCommitted = segCommitted.set(s, true)
    val nextCt = segCiphertextDigest.set(s, ct)
    all {
      segCommitted' = nextCommitted,
      segPlaintext' = segPlaintext.set(s, pt),
      segOrigKey' = segOrigKey.set(s, k),
      segCiphertextDigest' = nextCt,
      pinnedArchiveRoot' = merkleRootOf(nextCt, nextCommitted),
      keyRing' = keyRing.set(s, k),
    },
    erased' = erased,
    resurrectedKey' = resurrectedKey,
    erasedDecrypted' = erasedDecrypted,
    readOkCount' = readOkCount,
    erasedTombstoneReadCount' = erasedTombstoneReadCount,
  }

  // Cryptographically erase one segment's DEK while keeping its ciphertext & Merkle commitment intact.
  action eraseSegmentKey(mode: str, s: int): bool = all {
    s.in(SEGS),
    segCommitted.get(s),
    not(erased.get(s)),
    val sibling = if (s == 0) 1 else 0
    all {
      erased' = erased.set(s, true),
      keyRing' =
        if (mode == "retainKeyAfterErasure") keyRing
        else if (mode == "eraseCorruptsSibling") keyRing.set(s, NO_KEY).set(sibling, NO_KEY)
        else keyRing.set(s, NO_KEY),
      segCiphertextDigest' =
        if (mode == "zeroizeBreaksMerkle") segCiphertextDigest.set(s, 0)
        else segCiphertextDigest,
    },
    segCommitted' = segCommitted,
    segPlaintext' = segPlaintext,
    segOrigKey' = segOrigKey,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    resurrectedKey' = resurrectedKey,
    erasedDecrypted' = erasedDecrypted,
    readOkCount' = readOkCount,
    erasedTombstoneReadCount' = erasedTombstoneReadCount,
  }

  // Cryptographically erase all committed segments belonging to epoch e.
  action eraseEpochKeys(e: int): bool = all {
    e.in(EPOCHS),
    SEGS.exists(s => segCommitted.get(s) and segEpochOf(s) == e and not(erased.get(s))),
    erased' = SEGS.mapBy(s =>
      if (segCommitted.get(s) and segEpochOf(s) == e) true else erased.get(s)
    ),
    keyRing' = SEGS.mapBy(s =>
      if (segCommitted.get(s) and segEpochOf(s) == e) NO_KEY else keyRing.get(s)
    ),
    segCommitted' = segCommitted,
    segPlaintext' = segPlaintext,
    segOrigKey' = segOrigKey,
    segCiphertextDigest' = segCiphertextDigest,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    resurrectedKey' = resurrectedKey,
    erasedDecrypted' = erasedDecrypted,
    readOkCount' = readOkCount,
    erasedTombstoneReadCount' = erasedTombstoneReadCount,
  }

  // Cryptographically erase all committed segments strictly before cutoffEpoch.
  action eraseBeforeEpoch(cutoffEpoch: int): bool = all {
    cutoffEpoch.in(Set(1, 2)),
    SEGS.exists(s => segCommitted.get(s) and segEpochOf(s) < cutoffEpoch and not(erased.get(s))),
    erased' = SEGS.mapBy(s =>
      if (segCommitted.get(s) and segEpochOf(s) < cutoffEpoch) true else erased.get(s)
    ),
    keyRing' = SEGS.mapBy(s =>
      if (segCommitted.get(s) and segEpochOf(s) < cutoffEpoch) NO_KEY else keyRing.get(s)
    ),
    segCommitted' = segCommitted,
    segPlaintext' = segPlaintext,
    segOrigKey' = segOrigKey,
    segCiphertextDigest' = segCiphertextDigest,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    resurrectedKey' = resurrectedKey,
    erasedDecrypted' = erasedDecrypted,
    readOkCount' = readOkCount,
    erasedTombstoneReadCount' = erasedTombstoneReadCount,
  }

  // Attempt to re-import a DEK for an already-erased segment (must fail closed for monotonic erasure).
  action attemptKeyReimport(mode: str, s: int, k: int): bool = all {
    s.in(SEGS),
    k.in(KEYS),
    erased.get(s),
    if (mode == "allowKeyResurrection") all {
      keyRing' = keyRing.set(s, k),
      resurrectedKey' = true,
    } else all {
      keyRing' = keyRing,
      resurrectedKey' = resurrectedKey,
    },
    segCommitted' = segCommitted,
    segPlaintext' = segPlaintext,
    segOrigKey' = segOrigKey,
    segCiphertextDigest' = segCiphertextDigest,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    erased' = erased,
    erasedDecrypted' = erasedDecrypted,
    readOkCount' = readOkCount,
    erasedTombstoneReadCount' = erasedTombstoneReadCount,
  }

  // Read/decrypt a committed segment after verifying its Merkle root.
  action readSegment(s: int): bool = all {
    s.in(SEGS),
    segCommitted.get(s),
    val merkleOk = (merkleRootOf(segCiphertextDigest, segCommitted) == pinnedArchiveRoot)
    val canDecrypt = (merkleOk and keyRing.get(s) != NO_KEY and keyRing.get(s) == segOrigKey.get(s))
    all {
      erasedDecrypted' = (erasedDecrypted or (erased.get(s) and canDecrypt)),
      readOkCount' =
        if (not(erased.get(s)) and canDecrypt and readOkCount < 3) readOkCount + 1
        else readOkCount,
      erasedTombstoneReadCount' =
        if (erased.get(s) and merkleOk and not(canDecrypt) and erasedTombstoneReadCount < 3)
          erasedTombstoneReadCount + 1
        else erasedTombstoneReadCount,
    },
    segCommitted' = segCommitted,
    segPlaintext' = segPlaintext,
    segOrigKey' = segOrigKey,
    segCiphertextDigest' = segCiphertextDigest,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    keyRing' = keyRing,
    erased' = erased,
    resurrectedKey' = resurrectedKey,
  }

  action stay = all {
    segCommitted' = segCommitted,
    segPlaintext' = segPlaintext,
    segOrigKey' = segOrigKey,
    segCiphertextDigest' = segCiphertextDigest,
    pinnedArchiveRoot' = pinnedArchiveRoot,
    keyRing' = keyRing,
    erased' = erased,
    resurrectedKey' = resurrectedKey,
    erasedDecrypted' = erasedDecrypted,
    readOkCount' = readOkCount,
    erasedTombstoneReadCount' = erasedTombstoneReadCount,
  }

  action stepWith(mode: str): bool = any {
    { nondet s = SEGS.oneOf()
      nondet pt = PLAINTEXTS.oneOf()
      nondet k = KEYS.oneOf()
      commitEncryptedSegment(s, pt, k) },
    { nondet s = SEGS.oneOf()
      eraseSegmentKey(mode, s) },
    { nondet e = EPOCHS.oneOf()
      eraseEpochKeys(e) },
    { nondet cutoff = Set(1, 2).oneOf()
      eraseBeforeEpoch(cutoff) },
    { nondet s = SEGS.oneOf()
      nondet k = KEYS.oneOf()
      attemptKeyReimport(mode, s, k) },
    { nondet s = SEGS.oneOf()
      readSegment(s) },
    stay,
  }

  action step = stepWith("sound")
  action stepZeroizeBreaksMerkle = stepWith("zeroizeBreaksMerkle")
  action stepRetainKeyAfterErasure = stepWith("retainKeyAfterErasure")
  action stepAllowKeyResurrection = stepWith("allowKeyResurrection")
  action stepEraseCorruptsSibling = stepWith("eraseCorruptsSibling")

  // ---- Safety invariants ----
  // 1. Structural Merkle integrity never breaks after erasure (mirrors verify ciphertext blindly).
  val merkleRootPreservedAfterErasure: bool = all {
    pinnedArchiveRoot == merkleRootOf(segCiphertextDigest, segCommitted),
    SEGS.forall(s =>
      segCommitted.get(s) implies (segCiphertextDigest.get(s) == cipherDigest(segPlaintext.get(s), segOrigKey.get(s)))
    ),
  }

  // 2. Erased segments have zeroized keys, refuse key resurrection, and can never be decrypted again.
  val zeroKeyResurrection: bool = all {
    not(resurrectedKey),
    not(erasedDecrypted),
    SEGS.forall(s => erased.get(s) implies keyRing.get(s) == NO_KEY),
  }

  // 3. Every committed non-erased segment retains its exact DEK and remains readable.
  val nonErasedSegmentsReadable: bool =
    SEGS.forall(s =>
      (segCommitted.get(s) and not(erased.get(s))) implies
        (keyRing.get(s) == segOrigKey.get(s) and keyRing.get(s) != NO_KEY)
    )

  val safety: bool = all {
    merkleRootPreservedAfterErasure,
    zeroKeyResurrection,
    nonErasedSegmentsReadable,
  }

  // Unbounded inductive invariant proved by Apalache (`maxSteps: 1`) for all depths 0..infinity.
  val inductiveSafety: bool = all {
    segCommitted.in(SEGS.setOfMaps(Bool)),
    segPlaintext.in(SEGS.setOfMaps(Set(0, 1, 2, 3))),
    segOrigKey.in(SEGS.setOfMaps(0.to(4))),
    segCiphertextDigest.in(SEGS.setOfMaps(0.to(20))),
    pinnedArchiveRoot.in(Int),
    keyRing.in(SEGS.setOfMaps(0.to(4))),
    erased.in(SEGS.setOfMaps(Bool)),
    resurrectedKey.in(Bool),
    erasedDecrypted.in(Bool),
    readOkCount.in(0.to(3)),
    erasedTombstoneReadCount.in(0.to(3)),
    SEGS.forall(s =>
      if (segCommitted.get(s)) all {
        segPlaintext.get(s).in(PLAINTEXTS),
        segOrigKey.get(s).in(KEYS),
      } else all {
        not(erased.get(s)),
        keyRing.get(s) == NO_KEY,
        segOrigKey.get(s) == NO_KEY,
        segPlaintext.get(s) == 0,
        segCiphertextDigest.get(s) == 0,
      }
    ),
    safety,
  }

  // ---- Witnesses (non-vacuity) ----
  val reachedMixedErasedAndReadable: bool = all {
    SEGS.exists(s => segCommitted.get(s) and erased.get(s)),
    SEGS.exists(s => segCommitted.get(s) and not(erased.get(s))),
    readOkCount >= 1,
    erasedTombstoneReadCount >= 1,
  }

  val reachedRangeErasure: bool = all {
    erased.get(0),
    erased.get(1),
    segCommitted.get(2),
    not(erased.get(2)),
  }

  // ---- Deterministic unit runs ----
  run soundSingleAndRangeErasureTest =
    init
      .then(commitEncryptedSegment(0, 1, 1))
      .then(commitEncryptedSegment(1, 2, 2))
      .then(commitEncryptedSegment(2, 3, 3))
      .then(eraseSegmentKey("sound", 0))
      .then(readSegment(0))
      .then(readSegment(1))
      .then(attemptKeyReimport("sound", 0, 1))
      .then(eraseBeforeEpoch(1))
      .then(readSegment(2))
      .expect(safety and reachedMixedErasedAndReadable and reachedRangeErasure)

  run zeroizeBreaksMerkleMutantTest =
    init
      .then(commitEncryptedSegment(0, 1, 1))
      .then(eraseSegmentKey("zeroizeBreaksMerkle", 0))
      .expect(not(merkleRootPreservedAfterErasure))

  run retainKeyAfterErasureMutantTest =
    init
      .then(commitEncryptedSegment(0, 1, 1))
      .then(eraseSegmentKey("retainKeyAfterErasure", 0))
      .then(readSegment(0))
      .expect(not(zeroKeyResurrection) and erasedDecrypted)

  run allowKeyResurrectionMutantTest =
    init
      .then(commitEncryptedSegment(0, 1, 1))
      .then(eraseSegmentKey("sound", 0))
      .then(attemptKeyReimport("allowKeyResurrection", 0, 1))
      .then(readSegment(0))
      .expect(not(zeroKeyResurrection) and resurrectedKey and erasedDecrypted)

  run eraseCorruptsSiblingMutantTest =
    init
      .then(commitEncryptedSegment(0, 1, 1))
      .then(commitEncryptedSegment(1, 2, 2))
      .then(eraseSegmentKey("eraseCorruptsSibling", 0))
      .expect(not(nonErasedSegmentsReadable))
}
