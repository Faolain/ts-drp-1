// -*- mode: Bluespec; -*-
//
// Model-first unbounded inductive proof for Track 14d (Wave 4 Item #5, rows 569-574):
// Real 128/256-Writer Sharded R10 Endurance & Injected WAN Chaos Convergence.
//
// Models an adversarial WAN network (seeded 1-5% packet loss, reordering, duplication,
// 50-200 ms RTT delay buckets, and asymmetric creator/minority network partitions) running
// 64/128/256-writer rooms with:
//   - Binary AuthorSequenceVector v2 (`SV v2`) catch-up recovery,
//   - Ephemeral compact header v4 (`v4`) 128 Hz continuity across adjacent epoch rollovers,
//   - 3-of-4 BFT multi-signer pacemaker failover (`N=4, f=1, q=3`),
//   - Binary ACL v4 + Compact Frontiers + Columnar Snapshot v2 proof-cap scaling.
//
// Proved invariants (`inductiveSafety => safety` for all depths 0..infinity via Apalache):
//   1. invWanConvergenceAfterHeal:
//        Post-heal SV v2 recovery safety/completeness: convergence is never claimed while
//        partitioned or while WAN-dropped ops remain unrecovered (`minorityOps == majorityOps`,
//        `wanDroppedOps == Set()`, zero silent drops). Reachability of post-heal recovery after
//        injected packet loss + reordering is verified by `witnessWanLossReorderedAndRecovered`.
//   2. invBftSafetyUnderWanPartition:
//        Under asymmetric WAN partition isolating minority signer 0 (`<= f = 1`), the minority
//        NEVER seals a conflicting epoch (`< QUORUM`); the majority (`>= 2f+1 = 3`) seals
//        safely and the minority catches up monotonically to the exact committed cut history.
//   3. invEphemeralMonotoneUnderReorder:
//        Reordered or duplicated v4 ephemeral frames NEVER regress receiver sequence state
//        (`ephAcceptedSeqs.forall(s => s <= ephReceiverMaxSeq)`) and NEVER bypass epoch/ACL
//        authority checks across live rollovers.
//   4. invProofCapUnder256Writers:
//        Parameterized over the externally measured Wave 3 Rank 11 carrier bounds (Row 529,
//        `binary-acl-v4-and-columnar-snapshot-v2`): scaling beyond 64 writers to 128 or 256
//        active concurrent writers is gated on Binary ACL v4 + Compact Frontiers + Columnar
//        Snapshot v2 so modeled ordinary proof bytes stay within `1.25 MiB` (`1,310,720 B`)
//        and maintenance proof bytes stay within `4.00 MiB` (`4,194,304 B`).
//        (Note: live multi-zone R10 currently measures per-zone 64w v3 proof caps plus
//        global 128w/256w v4/v2 carrier verification until v3-live migrates its internal proof book.)
//
// Required negative-control violation mutants (PR simulation + Nightly Apalache verify):
//   - stepSilentDropOnLossMutant         -> breaks invWanConvergenceAfterHeal
//   - stepMinoritySealPartitionMutant    -> breaks invBftSafetyUnderWanPartition
//   - stepEphemeralRegressOnReorderMutant -> breaks invEphemeralMonotoneUnderReorder
//   - stepEphemeralBypassAuthMutant      -> breaks invEphemeralMonotoneUnderReorder (ACL/contextTag bypass)
//   - stepUnbounded256wProofMutant       -> breaks invProofCapUnder256Writers
module wanChaos256wConvergence {
  // ---- Finite domains (Apalache-friendly, strictly linear) ----
  pure val OPS = Set(1, 2, 3, 4)
  pure val EPOCHS = Set(0, 1, 2)
  pure val MAX_EPOCH = 2
  pure val CUT_VALS = Set(0, 1, 2)
  pure val NONZERO_CUTS = Set(1, 2)
  pure val QUORUM = 3
  pure val QC_COUNTS = Set(0, 1, 2, 3, 4)
  pure val EPH_SEQS = Set(0, 1, 2, 3, 4)
  pure val EPH_POSITIVE_SEQS = Set(1, 2, 3, 4)
  pure val DELAY_BUCKETS = Set(50, 100, 150, 200)
  pure val WRITER_TIERS = Set(64, 128, 256)

  pure val ORD_PROOF_CAP_BYTES = 1310720
  pure val MAINT_PROOF_CAP_BYTES = 4194304
  // Conservative 1 KiB-rounded upper bounds matching Row 529 measured Wave 3 Rank 11 carriers
  // (64w: 0.443 / 0.863 MiB; 128w: 0.685 / 1.523 MiB; 256w: 1.168 / 2.843 MiB) plus live 64w v3 baseline.
  pure val REACHABLE_SAFE_ORD_PROOFS = Set(465000, 719000, 1073641, 1225000)
  pure val REACHABLE_SAFE_MAINT_PROOFS = Set(905000, 1245696, 1597000, 2982000)

  pure def maxInt(a: int, b: int): int =
    if (a >= b) a else b

  pure def ordProofBytesFor(v4Enabled: bool, writers: int): int =
    if (v4Enabled) (
      if (writers == 64) 465000
      else if (writers == 128) 719000
      else 1225000
    ) else (
      if (writers == 64) 1073641
      else if (writers == 128) 1680000
      else 1931000
    )

  pure def maintProofBytesFor(v4Enabled: bool, writers: int): int =
    if (v4Enabled) (
      if (writers == 64) 905000
      else if (writers == 128) 1597000
      else 2982000
    ) else (
      if (writers == 64) 1245696
      else if (writers == 128) 2250000
      else 4350000
    )

  // ---- WAN Chaos & SV v2 Recovery State ----
  var wanPartitioned: bool
  var wanInFlightOps: Set[int]
  var wanDroppedOps: Set[int]
  var wanLastDelayMs: int
  var majorityOps: Set[int]
  var minorityOps: Set[int]
  var svRequested: bool
  var convergenceClaimed: bool

  // ---- 3-of-4 BFT Failover under Partition State ----
  var curEpoch: int
  var sealedCut: int -> int
  var sealedQcCount: int -> int
  var minorityEpoch: int
  var minorityCut: int -> int

  // ---- v4 Ephemeral Monotonicity & Rollover Continuity State ----
  var ephSenderSeq: int
  var ephReceiverMaxSeq: int
  var ephAcceptedSeqs: Set[int]
  var ephAcceptedAtRecvEpoch: int -> int
  var ephInFlightSeqs: Set[int]
  var ephFrameEpoch: int -> int
  var ephFrameAuthorized: int -> bool
  var ephSenderEpoch: int
  var ephReceiverEpoch: int

  // ---- 128/256-Writer Proof-Cap Scaling State ----
  var activeWriters: int
  var aclV4ColumnarV2Enabled: bool
  var peakOrdProofBytes: int
  var peakMaintProofBytes: int

  // ---- Audit flags (always false in safe mode; tripped only by violation mutants) ----
  var everSilentDrop: bool
  var everMinorityForgedQc: bool

  // ---- Non-vacuity witness flags ----
  var everWanLossRecovered: bool
  var everWanReordered: bool
  var everWanDuplicated: bool
  var everEphReordered: bool
  var everEphDuplicated: bool
  var everMajorityBftFailover: bool
  var everMinorityCaughtUp: bool
  var everEphemeralRolloverAccepted: bool
  var everScaledTo256Writers: bool

  // ---- Initialization ----
  action init = all {
    wanPartitioned' = false,
    wanInFlightOps' = Set(),
    wanDroppedOps' = Set(),
    wanLastDelayMs' = 50,
    majorityOps' = Set(),
    minorityOps' = Set(),
    svRequested' = false,
    convergenceClaimed' = true,

    curEpoch' = 0,
    sealedCut' = EPOCHS.mapBy(_ => 0),
    sealedQcCount' = EPOCHS.mapBy(_ => 0),
    minorityEpoch' = 0,
    minorityCut' = EPOCHS.mapBy(_ => 0),

    ephSenderSeq' = 0,
    ephReceiverMaxSeq' = 0,
    ephAcceptedSeqs' = Set(),
    ephAcceptedAtRecvEpoch' = EPH_POSITIVE_SEQS.mapBy(_ => 0),
    ephInFlightSeqs' = Set(),
    ephFrameEpoch' = EPH_POSITIVE_SEQS.mapBy(_ => 0),
    ephFrameAuthorized' = EPH_POSITIVE_SEQS.mapBy(_ => false),
    ephSenderEpoch' = 0,
    ephReceiverEpoch' = 0,

    activeWriters' = 64,
    aclV4ColumnarV2Enabled' = false,
    peakOrdProofBytes' = 1073641,
    peakMaintProofBytes' = 1245696,

    everSilentDrop' = false,
    everMinorityForgedQc' = false,

    everWanLossRecovered' = false,
    everWanReordered' = false,
    everWanDuplicated' = false,
    everEphReordered' = false,
    everEphDuplicated' = false,
    everMajorityBftFailover' = false,
    everMinorityCaughtUp' = false,
    everEphemeralRolloverAccepted' = false,
    everScaledTo256Writers' = false,
  }

  // ---- Unchanged helper groups ----
  action unchangedWanSv = all {
    wanPartitioned' = wanPartitioned,
    wanInFlightOps' = wanInFlightOps,
    wanDroppedOps' = wanDroppedOps,
    wanLastDelayMs' = wanLastDelayMs,
    majorityOps' = majorityOps,
    minorityOps' = minorityOps,
    svRequested' = svRequested,
    convergenceClaimed' = convergenceClaimed,
  }

  action unchangedBft = all {
    curEpoch' = curEpoch,
    sealedCut' = sealedCut,
    sealedQcCount' = sealedQcCount,
    minorityEpoch' = minorityEpoch,
    minorityCut' = minorityCut,
  }

  action unchangedEph = all {
    ephSenderSeq' = ephSenderSeq,
    ephReceiverMaxSeq' = ephReceiverMaxSeq,
    ephAcceptedSeqs' = ephAcceptedSeqs,
    ephAcceptedAtRecvEpoch' = ephAcceptedAtRecvEpoch,
    ephInFlightSeqs' = ephInFlightSeqs,
    ephFrameEpoch' = ephFrameEpoch,
    ephFrameAuthorized' = ephFrameAuthorized,
    ephSenderEpoch' = ephSenderEpoch,
    ephReceiverEpoch' = ephReceiverEpoch,
  }

  action unchangedProof = all {
    activeWriters' = activeWriters,
    aclV4ColumnarV2Enabled' = aclV4ColumnarV2Enabled,
    peakOrdProofBytes' = peakOrdProofBytes,
    peakMaintProofBytes' = peakMaintProofBytes,
  }

  action unchangedAudit = all {
    everSilentDrop' = everSilentDrop,
    everMinorityForgedQc' = everMinorityForgedQc,
  }

  action unchangedWitnesses = all {
    everWanLossRecovered' = everWanLossRecovered,
    everWanReordered' = everWanReordered,
    everWanDuplicated' = everWanDuplicated,
    everEphReordered' = everEphReordered,
    everEphDuplicated' = everEphDuplicated,
    everMajorityBftFailover' = everMajorityBftFailover,
    everMinorityCaughtUp' = everMinorityCaughtUp,
    everEphemeralRolloverAccepted' = everEphemeralRolloverAccepted,
    everScaledTo256Writers' = everScaledTo256Writers,
  }

  // ---- WAN Chaos + SV v2 Recovery Actions ----

  // 1. Majority writer issues the next sequential op onto the chaotic WAN (with 50-200 ms delay).
  //    Issuing in strictly increasing sequence order (`op == majorityOps.size() + 1`) ensures op IDs
  //    reflect true transmission order so out-of-order delivery detection is exact.
  action actIssueWanOp(op: int, delayMs: int): bool = all {
    OPS.contains(op),
    DELAY_BUCKETS.contains(delayMs),
    op == majorityOps.size() + 1,
    not(majorityOps.contains(op)),
    majorityOps' = majorityOps.union(Set(op)),
    wanInFlightOps' = wanInFlightOps.union(Set(op)),
    wanDroppedOps' = wanDroppedOps,
    wanLastDelayMs' = delayMs,
    wanPartitioned' = wanPartitioned,
    minorityOps' = minorityOps,
    svRequested' = false,
    convergenceClaimed' = false,
    unchangedBft,
    unchangedEph,
    unchangedProof,
    unchangedAudit,
    unchangedWitnesses,
  }

  // 2. WAN injects packet loss (1-5% drop) or drops packet during asymmetric partition.
  action actWanDropOp(op: int): bool = all {
    wanInFlightOps.contains(op),
    wanInFlightOps' = wanInFlightOps.exclude(Set(op)),
    wanDroppedOps' = (if (minorityOps.contains(op)) wanDroppedOps else wanDroppedOps.union(Set(op))),
    wanPartitioned' = wanPartitioned,
    wanLastDelayMs' = wanLastDelayMs,
    majorityOps' = majorityOps,
    minorityOps' = minorityOps,
    svRequested' = svRequested,
    convergenceClaimed' = false,
    unchangedBft,
    unchangedEph,
    unchangedProof,
    unchangedAudit,
    unchangedWitnesses,
  }

  // 3. WAN delivers an in-flight op (possibly reordered or duplicated) when not partitioned.
  action actWanDeliverOp(op: int, duplicateOnWire: bool): bool = all {
    not(wanPartitioned),
    wanInFlightOps.contains(op),
    // True packet reordering: either an earlier op is still in flight when a later op arrives,
    // or a previously undelivered earlier op arrives after a numerically greater op was already delivered.
    val isInFlightReorder = wanInFlightOps.exists(earlier => earlier < op and not(minorityOps.contains(earlier)))
    val isLateUndeliveredReorder = not(minorityOps.contains(op)) and minorityOps.exists(later => later > op)
    val nextMinorityOps = minorityOps.union(Set(op))
    val nextDroppedOps = wanDroppedOps.exclude(Set(op))
    all {
      majorityOps' = majorityOps,
      minorityOps' = nextMinorityOps,
      // If duplicated on wire, keep in flight so a subsequent duplicate delivery can be observed.
      wanInFlightOps' = (if (duplicateOnWire) wanInFlightOps else wanInFlightOps.exclude(Set(op))),
      wanDroppedOps' = nextDroppedOps,
      wanPartitioned' = wanPartitioned,
      wanLastDelayMs' = wanLastDelayMs,
      svRequested' = (if (nextMinorityOps == majorityOps and nextDroppedOps == Set()) false else svRequested),
      convergenceClaimed' = (convergenceClaimed or (nextMinorityOps == majorityOps and nextDroppedOps == Set())),
      everWanReordered' = (everWanReordered or isInFlightReorder or isLateUndeliveredReorder),
      everWanDuplicated' = (everWanDuplicated or minorityOps.contains(op)),
      everEphReordered' = everEphReordered,
      everEphDuplicated' = everEphDuplicated,
      everWanLossRecovered' = everWanLossRecovered,
      everMajorityBftFailover' = everMajorityBftFailover,
      everMinorityCaughtUp' = everMinorityCaughtUp,
      everEphemeralRolloverAccepted' = everEphemeralRolloverAccepted,
      everScaledTo256Writers' = everScaledTo256Writers,
      unchangedBft,
      unchangedEph,
      unchangedProof,
      unchangedAudit,
    }
  }

  // 4. Inject asymmetric WAN partition isolating minority signer 0 from majority {1, 2, 3}.
  action actStartWanPartition: bool = all {
    not(wanPartitioned),
    wanPartitioned' = true,
    wanInFlightOps' = wanInFlightOps,
    wanDroppedOps' = wanDroppedOps,
    wanLastDelayMs' = 200,
    majorityOps' = majorityOps,
    minorityOps' = minorityOps,
    svRequested' = false,
    convergenceClaimed' = false,
    unchangedBft,
    unchangedEph,
    unchangedProof,
    unchangedAudit,
    unchangedWitnesses,
  }

  // 5. Heal WAN partition.
  action actHealWanPartition: bool = all {
    wanPartitioned,
    wanPartitioned' = false,
    wanInFlightOps' = wanInFlightOps,
    wanDroppedOps' = wanDroppedOps,
    wanLastDelayMs' = 100,
    majorityOps' = majorityOps,
    minorityOps' = minorityOps,
    svRequested' = svRequested,
    convergenceClaimed' = convergenceClaimed,
    unchangedBft,
    unchangedEph,
    unchangedProof,
    unchangedAudit,
    unchangedWitnesses,
  }

  // 6. Lagging peer sends binary SV v2 catch-up request after partition heals or drops occur.
  action actRequestSvV2Catchup: bool = all {
    not(wanPartitioned),
    minorityOps != majorityOps,
    not(svRequested),
    wanPartitioned' = wanPartitioned,
    wanInFlightOps' = wanInFlightOps,
    wanDroppedOps' = wanDroppedOps,
    wanLastDelayMs' = wanLastDelayMs,
    majorityOps' = majorityOps,
    minorityOps' = minorityOps,
    svRequested' = true,
    convergenceClaimed' = false,
    unchangedBft,
    unchangedEph,
    unchangedProof,
    unchangedAudit,
    unchangedWitnesses,
  }

  // 7. Majority computes exact SV v2 delta batch and reconciles ALL missing/dropped ops (0 silent drops).
  action actCompleteSvV2DeltaSync: bool = all {
    not(wanPartitioned),
    svRequested,
    wanPartitioned' = wanPartitioned,
    wanInFlightOps' = Set(),
    wanDroppedOps' = Set(),
    wanLastDelayMs' = wanLastDelayMs,
    majorityOps' = majorityOps,
    minorityOps' = majorityOps,
    svRequested' = false,
    convergenceClaimed' = true,
    everWanLossRecovered' = (everWanLossRecovered or (wanDroppedOps != Set())),
    everWanReordered' = everWanReordered,
    everWanDuplicated' = everWanDuplicated,
    everEphReordered' = everEphReordered,
    everEphDuplicated' = everEphDuplicated,
    everMajorityBftFailover' = everMajorityBftFailover,
    everMinorityCaughtUp' = everMinorityCaughtUp,
    everEphemeralRolloverAccepted' = everEphemeralRolloverAccepted,
    everScaledTo256Writers' = everScaledTo256Writers,
    unchangedBft,
    unchangedEph,
    unchangedProof,
    unchangedAudit,
  }

  // ---- 3-of-4 BFT Failover under Asymmetric WAN Partition Actions ----

  // 8. Majority quorum (>= 3 of 4 signers) seals current epoch and advances curEpoch.
  //    Works both when unpartitioned (4-of-4) and when creator/signer 0 is partitioned (3-of-4 failover!).
  action actMajoritySealBftEpoch(cutVal: int): bool = all {
    NONZERO_CUTS.contains(cutVal),
    curEpoch < MAX_EPOCH,
    sealedCut.get(curEpoch) == 0,
    val qcSigners = if (wanPartitioned) 3 else 4
    val minorityOnlineAndCaughtUp = (not(wanPartitioned)) and (minorityEpoch == curEpoch)
    all {
      qcSigners >= QUORUM,
      curEpoch' = curEpoch + 1,
      sealedCut' = sealedCut.set(curEpoch, cutVal),
      sealedQcCount' = sealedQcCount.set(curEpoch, qcSigners),
      minorityEpoch' = (if (minorityOnlineAndCaughtUp) curEpoch + 1 else minorityEpoch),
      minorityCut' = (if (minorityOnlineAndCaughtUp) minorityCut.set(curEpoch, cutVal) else minorityCut),
      // Advance ephemeral sender epoch on majority (receiver stays at minorityEpoch until caught up).
      ephSenderEpoch' = curEpoch + 1,
      ephReceiverEpoch' = (if (minorityOnlineAndCaughtUp) curEpoch + 1 else ephReceiverEpoch),
      ephSenderSeq' = ephSenderSeq,
      ephReceiverMaxSeq' = ephReceiverMaxSeq,
      ephAcceptedSeqs' = ephAcceptedSeqs,
      ephAcceptedAtRecvEpoch' = ephAcceptedAtRecvEpoch,
      ephInFlightSeqs' = ephInFlightSeqs,
      ephFrameEpoch' = ephFrameEpoch,
      ephFrameAuthorized' = ephFrameAuthorized,
      everMajorityBftFailover' = (everMajorityBftFailover or wanPartitioned),
      everWanLossRecovered' = everWanLossRecovered,
      everWanReordered' = everWanReordered,
      everWanDuplicated' = everWanDuplicated,
      everEphReordered' = everEphReordered,
      everEphDuplicated' = everEphDuplicated,
      everMinorityCaughtUp' = everMinorityCaughtUp,
      everEphemeralRolloverAccepted' = everEphemeralRolloverAccepted,
      everScaledTo256Writers' = everScaledTo256Writers,
      unchangedWanSv,
      unchangedProof,
      unchangedAudit,
    }
  }

  // 9. Partitioned minority signer 0 reconnects after heal and installs one verified CommitQC epoch at a time.
  action actMinorityCatchUpBftEpoch: bool = all {
    not(wanPartitioned),
    minorityEpoch < curEpoch,
    sealedCut.get(minorityEpoch) != 0,
    sealedQcCount.get(minorityEpoch) >= QUORUM,
    minorityEpoch' = minorityEpoch + 1,
    minorityCut' = minorityCut.set(minorityEpoch, sealedCut.get(minorityEpoch)),
    curEpoch' = curEpoch,
    sealedCut' = sealedCut,
    sealedQcCount' = sealedQcCount,
    ephReceiverEpoch' = (if (ephReceiverEpoch < minorityEpoch + 1) minorityEpoch + 1 else ephReceiverEpoch),
    ephSenderEpoch' = ephSenderEpoch,
    ephSenderSeq' = ephSenderSeq,
    ephReceiverMaxSeq' = ephReceiverMaxSeq,
    ephAcceptedSeqs' = ephAcceptedSeqs,
    ephAcceptedAtRecvEpoch' = ephAcceptedAtRecvEpoch,
    ephInFlightSeqs' = ephInFlightSeqs,
    ephFrameEpoch' = ephFrameEpoch,
    ephFrameAuthorized' = ephFrameAuthorized,
    everMinorityCaughtUp' = true,
    everWanLossRecovered' = everWanLossRecovered,
    everWanReordered' = everWanReordered,
    everWanDuplicated' = everWanDuplicated,
    everEphReordered' = everEphReordered,
    everEphDuplicated' = everEphDuplicated,
    everMajorityBftFailover' = everMajorityBftFailover,
    everEphemeralRolloverAccepted' = everEphemeralRolloverAccepted,
    everScaledTo256Writers' = everScaledTo256Writers,
    unchangedWanSv,
    unchangedProof,
    unchangedAudit,
  }

  // ---- v4 Ephemeral Monotonicity & Rollover Continuity Actions ----

  // 10. Sender emits a sequenced v4 ephemeral frame (128 Hz stream) stamped with its emission epoch
  //     and ACL/context-tag authorization status (`authorized = true` for honest ACL writer with valid
  //     contextTag/prevContextTag; `authorized = false` for revoked/forged-context sender).
  action actSendEphemeralV4(authorized: bool): bool = all {
    ephSenderSeq < 4,
    val nextSeq = ephSenderSeq + 1
    all {
      ephSenderSeq' = nextSeq,
      ephInFlightSeqs' = ephInFlightSeqs.union(Set(nextSeq)),
      ephFrameEpoch' = ephFrameEpoch.set(nextSeq, ephSenderEpoch),
      ephFrameAuthorized' = ephFrameAuthorized.set(nextSeq, authorized),
      ephReceiverMaxSeq' = ephReceiverMaxSeq,
      ephAcceptedSeqs' = ephAcceptedSeqs,
      ephAcceptedAtRecvEpoch' = ephAcceptedAtRecvEpoch,
      ephSenderEpoch' = ephSenderEpoch,
      ephReceiverEpoch' = ephReceiverEpoch,
      unchangedWanSv,
      unchangedBft,
      unchangedProof,
      unchangedAudit,
      unchangedWitnesses,
    }
  }

  // 11. Chaotic WAN delivers an in-flight v4 ephemeral frame (possibly reordered/duplicated).
  //     Receiver evaluates BOTH ACL/context-tag authority (`ephFrameAuthorized.get(seqNum)`) AND the
  //     frame's RETAINED emission epoch (`ephFrameEpoch.get(seqNum)`): accepting same-epoch, forward
  //     adjacent rollover (`prevContextTag`, frameEpoch == ephReceiverEpoch + 1), or previous-authority
  //     adjacent rollover (`frameEpoch + 1 == ephReceiverEpoch`), while rejecting unauthorized frames,
  //     frames >1 epoch behind, and non-monotonic/duplicate sequences.
  action actReceiveEphemeralV4(seqNum: int, duplicateOnWire: bool): bool = all {
    not(wanPartitioned),
    ephInFlightSeqs.contains(seqNum),
    val frameEpoch = ephFrameEpoch.get(seqNum)
    val isAuthorized = ephFrameAuthorized.get(seqNum)
    val epochAdjacentOrSame =
      (frameEpoch == ephReceiverEpoch) or
      (frameEpoch == ephReceiverEpoch + 1) or
      (frameEpoch + 1 == ephReceiverEpoch)
    val accepted = isAuthorized and epochAdjacentOrSame and (seqNum > ephReceiverMaxSeq)
    val isAdjacentRollover = (frameEpoch != ephReceiverEpoch) and accepted
    val isTrueDup = ephAcceptedSeqs.contains(seqNum)
    val isUnseenStale = (seqNum < ephReceiverMaxSeq) and not(ephAcceptedSeqs.contains(seqNum))
    val isOutOfOrderAdvance = accepted and ephInFlightSeqs.exists(smaller => smaller < seqNum and smaller > ephReceiverMaxSeq)
    all {
      ephReceiverMaxSeq' = (if (accepted) seqNum else ephReceiverMaxSeq),
      ephAcceptedSeqs' = (if (accepted) ephAcceptedSeqs.union(Set(seqNum)) else ephAcceptedSeqs),
      ephAcceptedAtRecvEpoch' = (if (accepted) ephAcceptedAtRecvEpoch.set(seqNum, ephReceiverEpoch) else ephAcceptedAtRecvEpoch),
      ephInFlightSeqs' = (if (duplicateOnWire) ephInFlightSeqs else ephInFlightSeqs.exclude(Set(seqNum))),
      ephFrameEpoch' = ephFrameEpoch,
      ephFrameAuthorized' = ephFrameAuthorized,
      ephSenderSeq' = ephSenderSeq,
      ephSenderEpoch' = ephSenderEpoch,
      ephReceiverEpoch' = ephReceiverEpoch,
      everEphReordered' = (everEphReordered or isOutOfOrderAdvance or isUnseenStale),
      everEphDuplicated' = (everEphDuplicated or isTrueDup),
      everEphemeralRolloverAccepted' = (everEphemeralRolloverAccepted or isAdjacentRollover),
      everWanLossRecovered' = everWanLossRecovered,
      everWanReordered' = everWanReordered,
      everWanDuplicated' = everWanDuplicated,
      everMajorityBftFailover' = everMajorityBftFailover,
      everMinorityCaughtUp' = everMinorityCaughtUp,
      everScaledTo256Writers' = everScaledTo256Writers,
      unchangedWanSv,
      unchangedBft,
      unchangedProof,
      unchangedAudit,
    }
  }

  // 12. Chaotic WAN drops an in-flight unreliable v4 ephemeral frame (3% loss).
  action actDropEphemeralV4(seqNum: int): bool = all {
    ephInFlightSeqs.contains(seqNum),
    ephInFlightSeqs' = ephInFlightSeqs.exclude(Set(seqNum)),
    ephFrameEpoch' = ephFrameEpoch,
    ephFrameAuthorized' = ephFrameAuthorized,
    ephSenderSeq' = ephSenderSeq,
    ephReceiverMaxSeq' = ephReceiverMaxSeq,
    ephAcceptedSeqs' = ephAcceptedSeqs,
    ephAcceptedAtRecvEpoch' = ephAcceptedAtRecvEpoch,
    ephSenderEpoch' = ephSenderEpoch,
    ephReceiverEpoch' = ephReceiverEpoch,
    unchangedWanSv,
    unchangedBft,
    unchangedProof,
    unchangedAudit,
    unchangedWitnesses,
  }

  // ---- 128/256-Writer Binary ACL v4 + Columnar v2 Scaling Actions ----

  // 13. Activate Binary ACL v4 + Compact Frontiers + Columnar Snapshot v2 at epoch boundary.
  action actEnableAclV4ColumnarV2: bool = all {
    not(aclV4ColumnarV2Enabled),
    aclV4ColumnarV2Enabled' = true,
    activeWriters' = activeWriters,
    peakOrdProofBytes' = maxInt(peakOrdProofBytes, ordProofBytesFor(true, activeWriters)),
    peakMaintProofBytes' = maxInt(peakMaintProofBytes, maintProofBytesFor(true, activeWriters)),
    unchangedWanSv,
    unchangedBft,
    unchangedEph,
    unchangedAudit,
    unchangedWitnesses,
  }

  // 14. Scale room active writer tier to 128 or 256 concurrent writers (gated on ACL v4 + Columnar v2).
  action actScaleWritersSafe(targetWriters: int): bool = all {
    WRITER_TIERS.contains(targetWriters),
    (targetWriters > 64) implies aclV4ColumnarV2Enabled,
    val ordBytes = ordProofBytesFor(aclV4ColumnarV2Enabled, targetWriters)
    val maintBytes = maintProofBytesFor(aclV4ColumnarV2Enabled, targetWriters)
    all {
      ordBytes <= ORD_PROOF_CAP_BYTES,
      maintBytes <= MAINT_PROOF_CAP_BYTES,
      activeWriters' = targetWriters,
      aclV4ColumnarV2Enabled' = aclV4ColumnarV2Enabled,
      peakOrdProofBytes' = maxInt(peakOrdProofBytes, ordBytes),
      peakMaintProofBytes' = maxInt(peakMaintProofBytes, maintBytes),
      everScaledTo256Writers' = (everScaledTo256Writers or (targetWriters == 256)),
      everWanLossRecovered' = everWanLossRecovered,
      everWanReordered' = everWanReordered,
      everWanDuplicated' = everWanDuplicated,
      everEphReordered' = everEphReordered,
      everEphDuplicated' = everEphDuplicated,
      everMajorityBftFailover' = everMajorityBftFailover,
      everMinorityCaughtUp' = everMinorityCaughtUp,
      everEphemeralRolloverAccepted' = everEphemeralRolloverAccepted,
      unchangedWanSv,
      unchangedBft,
      unchangedEph,
      unchangedAudit,
    }
  }

  // ---- Safe Next-State Relation ----
  action step = any {
    nondet op = oneOf(OPS)
    nondet delayMs = oneOf(DELAY_BUCKETS)
    actIssueWanOp(op, delayMs),

    nondet op = oneOf(OPS)
    actWanDropOp(op),

    nondet op = oneOf(OPS)
    nondet dup = oneOf(Set(false, true))
    actWanDeliverOp(op, dup),

    actStartWanPartition,
    actHealWanPartition,
    actRequestSvV2Catchup,
    actCompleteSvV2DeltaSync,

    nondet cutVal = oneOf(NONZERO_CUTS)
    actMajoritySealBftEpoch(cutVal),

    actMinorityCatchUpBftEpoch,

    nondet authorized = oneOf(Set(true, false))
    actSendEphemeralV4(authorized),

    nondet seqNum = oneOf(EPH_POSITIVE_SEQS)
    nondet dup = oneOf(Set(false, true))
    actReceiveEphemeralV4(seqNum, dup),

    nondet seqNum = oneOf(EPH_POSITIVE_SEQS)
    actDropEphemeralV4(seqNum),

    actEnableAclV4ColumnarV2,

    nondet targetWriters = oneOf(WRITER_TIERS)
    actScaleWritersSafe(targetWriters),
  }

  // =========================================================================
  // NEGATIVE-CONTROL VIOLATION MUTANTS (4 distinct broken behaviors)
  // =========================================================================

  // Mutant 1: Declares post-heal convergence WITHOUT recovering WAN-dropped ops via SV v2.
  action actSilentDropOnLossBug: bool = all {
    not(wanPartitioned),
    wanDroppedOps != Set(),
    convergenceClaimed' = true,
    everSilentDrop' = true,
    wanPartitioned' = wanPartitioned,
    wanInFlightOps' = wanInFlightOps,
    wanDroppedOps' = wanDroppedOps,
    wanLastDelayMs' = wanLastDelayMs,
    majorityOps' = majorityOps,
    minorityOps' = minorityOps,
    svRequested' = false,
    everMinorityForgedQc' = everMinorityForgedQc,
    unchangedBft,
    unchangedEph,
    unchangedProof,
    unchangedWitnesses,
  }

  action stepSilentDropOnLossMutant = any {
    step,
    actSilentDropOnLossBug,
  }

  // Mutant 2: Partitioned minority signer 0 (only 1 vote < QUORUM=3) seals a conflicting cut!
  action actMinoritySealPartitionBug: bool = all {
    wanPartitioned,
    minorityEpoch < MAX_EPOCH,
    minorityCut.get(minorityEpoch) == 0,
    val conflictingCut = if (sealedCut.get(minorityEpoch) == 1) 2 else 1
    all {
      minorityEpoch' = minorityEpoch + 1,
      minorityCut' = minorityCut.set(minorityEpoch, conflictingCut),
      curEpoch' = curEpoch,
      sealedCut' = sealedCut,
      sealedQcCount' = sealedQcCount,
      everMinorityForgedQc' = true,
      everSilentDrop' = everSilentDrop,
      unchangedWanSv,
      unchangedEph,
      unchangedProof,
      unchangedWitnesses,
    }
  }

  action stepMinoritySealPartitionMutant = any {
    step,
    actMinoritySealPartitionBug,
  }

  // Mutant 3: Reordered/stale v4 ephemeral frame overwrites receiver maxSeq (regress!).
  // Fails invEphemeralMonotoneUnderReorder strictly via state history (ephAcceptedSeqs), not a flag.
  action actEphemeralRegressOnReorderBug(seqNum: int): bool = all {
    ephInFlightSeqs.contains(seqNum),
    seqNum < ephReceiverMaxSeq,
    ephReceiverMaxSeq' = seqNum,
    ephAcceptedSeqs' = ephAcceptedSeqs,
    ephAcceptedAtRecvEpoch' = ephAcceptedAtRecvEpoch,
    ephInFlightSeqs' = ephInFlightSeqs.exclude(Set(seqNum)),
    ephFrameEpoch' = ephFrameEpoch,
    ephFrameAuthorized' = ephFrameAuthorized,
    ephSenderSeq' = ephSenderSeq,
    ephSenderEpoch' = ephSenderEpoch,
    ephReceiverEpoch' = ephReceiverEpoch,
    unchangedAudit,
    unchangedWanSv,
    unchangedBft,
    unchangedProof,
    unchangedWitnesses,
  }

  action stepEphemeralRegressOnReorderMutant = any {
    step,
    nondet seqNum = oneOf(EPH_POSITIVE_SEQS)
    actEphemeralRegressOnReorderBug(seqNum),
  }

  // Mutant 4: Receiver accepts an unauthorized (revoked ACL / mismatched contextTag) v4 ephemeral frame!
  action actEphemeralBypassAuthBug(seqNum: int): bool = all {
    not(wanPartitioned),
    ephInFlightSeqs.contains(seqNum),
    not(ephFrameAuthorized.get(seqNum)),
    seqNum > ephReceiverMaxSeq,
    ephReceiverMaxSeq' = seqNum,
    ephAcceptedSeqs' = ephAcceptedSeqs.union(Set(seqNum)),
    ephAcceptedAtRecvEpoch' = ephAcceptedAtRecvEpoch.set(seqNum, ephReceiverEpoch),
    ephInFlightSeqs' = ephInFlightSeqs.exclude(Set(seqNum)),
    ephFrameEpoch' = ephFrameEpoch,
    ephFrameAuthorized' = ephFrameAuthorized,
    ephSenderSeq' = ephSenderSeq,
    ephSenderEpoch' = ephSenderEpoch,
    ephReceiverEpoch' = ephReceiverEpoch,
    unchangedAudit,
    unchangedWanSv,
    unchangedBft,
    unchangedProof,
    unchangedWitnesses,
  }

  action stepEphemeralBypassAuthMutant = any {
    step,
    nondet seqNum = oneOf(EPH_POSITIVE_SEQS)
    actEphemeralBypassAuthBug(seqNum),
  }

  // Mutant 4: Scales room to 256 writers WITHOUT Binary ACL v4 + Columnar v2, blowing the 1.25 MiB cap!
  action actUnbounded256wProofBug: bool = all {
    not(aclV4ColumnarV2Enabled),
    activeWriters' = 256,
    aclV4ColumnarV2Enabled' = false,
    peakOrdProofBytes' = ordProofBytesFor(false, 256),
    peakMaintProofBytes' = maintProofBytesFor(false, 256),
    unchangedWanSv,
    unchangedBft,
    unchangedEph,
    unchangedAudit,
    unchangedWitnesses,
  }

  action stepUnbounded256wProofMutant = any {
    step,
    actUnbounded256wProofBug,
  }

  // =========================================================================
  // CORE SAFETY INVARIANTS & UNBOUNDED INDUCTIVE INVARIANT
  // =========================================================================

  val invWanConvergenceAfterHeal = all {
    not(everSilentDrop),
    convergenceClaimed implies (not(wanPartitioned) and minorityOps == majorityOps and wanDroppedOps == Set()),
  }

  val invBftSafetyUnderWanPartition = all {
    not(everMinorityForgedQc),
    minorityEpoch <= curEpoch,
    EPOCHS.forall(e =>
      (sealedCut.get(e) != 0) implies (sealedQcCount.get(e) >= QUORUM)
    ),
    EPOCHS.forall(e =>
      (minorityCut.get(e) != 0) implies (minorityCut.get(e) == sealedCut.get(e))
    ),
  }

  val invEphemeralMonotoneUnderReorder = all {
    ephAcceptedSeqs.forall(s =>
      ephFrameAuthorized.get(s) and
      s <= ephReceiverMaxSeq and
      (
        ephFrameEpoch.get(s) == ephAcceptedAtRecvEpoch.get(s) or
        ephFrameEpoch.get(s) == ephAcceptedAtRecvEpoch.get(s) + 1 or
        ephFrameEpoch.get(s) + 1 == ephAcceptedAtRecvEpoch.get(s)
      )
    ),
    ephReceiverMaxSeq <= ephSenderSeq,
    ephReceiverEpoch <= ephSenderEpoch,
    ephSenderEpoch <= curEpoch,
  }

  val invProofCapUnder256Writers = all {
    peakOrdProofBytes > 0,
    peakOrdProofBytes <= ORD_PROOF_CAP_BYTES,
    peakMaintProofBytes > 0,
    peakMaintProofBytes <= MAINT_PROOF_CAP_BYTES,
    (activeWriters > 64) implies aclV4ColumnarV2Enabled,
  }

  val safety = all {
    invWanConvergenceAfterHeal,
    invBftSafetyUnderWanPartition,
    invEphemeralMonotoneUnderReorder,
    invProofCapUnder256Writers,
  }

  val typeOk = all {
    wanPartitioned.in(Bool),
    wanInFlightOps.in(OPS.powerset()),
    wanDroppedOps.in(OPS.powerset()),
    wanLastDelayMs.in(DELAY_BUCKETS),
    majorityOps.in(OPS.powerset()),
    minorityOps.in(OPS.powerset()),
    svRequested.in(Bool),
    convergenceClaimed.in(Bool),
    curEpoch.in(EPOCHS),
    sealedCut.in(EPOCHS.setOfMaps(CUT_VALS)),
    sealedQcCount.in(EPOCHS.setOfMaps(QC_COUNTS)),
    minorityEpoch.in(EPOCHS),
    minorityCut.in(EPOCHS.setOfMaps(CUT_VALS)),
    ephSenderSeq.in(EPH_SEQS),
    ephReceiverMaxSeq.in(EPH_SEQS),
    ephAcceptedSeqs.in(EPH_POSITIVE_SEQS.powerset()),
    ephAcceptedAtRecvEpoch.in(EPH_POSITIVE_SEQS.setOfMaps(EPOCHS)),
    ephInFlightSeqs.in(EPH_POSITIVE_SEQS.powerset()),
    ephFrameEpoch.in(EPH_POSITIVE_SEQS.setOfMaps(EPOCHS)),
    ephFrameAuthorized.in(EPH_POSITIVE_SEQS.setOfMaps(Bool)),
    ephSenderEpoch.in(EPOCHS),
    ephReceiverEpoch.in(EPOCHS),
    activeWriters.in(WRITER_TIERS),
    aclV4ColumnarV2Enabled.in(Bool),
    peakOrdProofBytes.in(REACHABLE_SAFE_ORD_PROOFS),
    peakMaintProofBytes.in(REACHABLE_SAFE_MAINT_PROOFS),
    everSilentDrop.in(Bool),
    everMinorityForgedQc.in(Bool),
    everWanLossRecovered.in(Bool),
    everWanReordered.in(Bool),
    everWanDuplicated.in(Bool),
    everEphReordered.in(Bool),
    everEphDuplicated.in(Bool),
    everMajorityBftFailover.in(Bool),
    everMinorityCaughtUp.in(Bool),
    everEphemeralRolloverAccepted.in(Bool),
    everScaledTo256Writers.in(Bool),
  }

  val inductiveSafety = all {
    typeOk,
    safety,
    // Structural relational invariants for 1-step inductiveness across all depths:
    minorityOps.subseteq(majorityOps),
    wanInFlightOps.subseteq(majorityOps),
    wanDroppedOps.subseteq(majorityOps),
    ephInFlightSeqs.forall(s => s >= 1 and s <= ephSenderSeq),
    (ephReceiverMaxSeq > 0) implies ephAcceptedSeqs.contains(ephReceiverMaxSeq),
    EPH_POSITIVE_SEQS.forall(s => (s <= ephSenderSeq) implies (ephFrameEpoch.get(s) <= ephSenderEpoch)),
    EPH_POSITIVE_SEQS.forall(s => (s > ephSenderSeq) implies (ephFrameEpoch.get(s) == 0)),
    EPH_POSITIVE_SEQS.forall(s => (s > ephSenderSeq) implies not(ephFrameAuthorized.get(s))),
    EPOCHS.forall(e =>
      (e < curEpoch) implies (sealedCut.get(e) != 0 and sealedQcCount.get(e) >= QUORUM)
    ),
    EPOCHS.forall(e =>
      (e >= curEpoch) implies (sealedCut.get(e) == 0 and sealedQcCount.get(e) == 0)
    ),
    EPOCHS.forall(e =>
      (e < minorityEpoch) implies (minorityCut.get(e) != 0 and minorityCut.get(e) == sealedCut.get(e))
    ),
    EPOCHS.forall(e =>
      (e >= minorityEpoch) implies (minorityCut.get(e) == 0)
    ),
    ephSenderEpoch == curEpoch,
    ephReceiverEpoch == minorityEpoch,
  }

  // =========================================================================
  // NON-VACUITY WITNESSES (must all be reached during PR simulation)
  // =========================================================================
  val witnessWanLossReorderedAndRecovered =
    everWanLossRecovered and everWanReordered and convergenceClaimed and (majorityOps.size() >= 2)

  val witnessMajorityBftFailoverSealed =
    everMajorityBftFailover and (curEpoch >= 1)

  val witnessPartitionHealedAndMinorityCaughtUp =
    everMajorityBftFailover and everMinorityCaughtUp and (not(wanPartitioned)) and (minorityEpoch == curEpoch)

  val witnessEphemeralReorderedAndRolledOver =
    everEphemeralRolloverAccepted and everEphReordered and everEphDuplicated and (ephReceiverMaxSeq >= 2)

  val witness256WritersWithinProofCap =
    everScaledTo256Writers and (activeWriters == 256) and aclV4ColumnarV2Enabled and (peakOrdProofBytes <= ORD_PROOF_CAP_BYTES)

  // =========================================================================
  // DETERMINISTIC PR UNIT TESTS (`quint test`)
  // =========================================================================

  run testWanLossReorderSvRecovery =
    init
      .then(actIssueWanOp(1, 100))
      .then(actIssueWanOp(2, 150))
      .then(actIssueWanOp(3, 200))
      .then(actWanDropOp(1))
      // Deliver op 3 while op 2 is still in flight (true out-of-order delivery), then deliver late op 2.
      .then(actWanDeliverOp(3, false))
      .then(actWanDeliverOp(2, false))
      .then(actRequestSvV2Catchup)
      .then(actCompleteSvV2DeltaSync)
      .then(all {
        assert(invWanConvergenceAfterHeal),
        assert(everWanLossRecovered),
        assert(everWanReordered),
        assert(minorityOps == Set(1, 2, 3)),
        assert(wanDroppedOps == Set()),
        unchangedWanSv,
        unchangedBft,
        unchangedEph,
        unchangedProof,
        unchangedAudit,
        unchangedWitnesses,
      })

  run testAsymmetricPartitionBftFailoverAndCatchup =
    init
      .then(actStartWanPartition)
      .then(actMajoritySealBftEpoch(1))
      .then(actHealWanPartition)
      .then(actMinorityCatchUpBftEpoch)
      .then(all {
        assert(invBftSafetyUnderWanPartition),
        assert(everMajorityBftFailover),
        assert(everMinorityCaughtUp),
        assert(curEpoch == 1),
        assert(minorityEpoch == 1),
        assert(minorityCut.get(0) == 1),
        assert(sealedQcCount.get(0) == 3),
        unchangedWanSv,
        unchangedBft,
        unchangedEph,
        unchangedProof,
        unchangedAudit,
        unchangedWitnesses,
      })

  run testEphemeralReorderDuplicateAndEpochRollover =
    init
      .then(actSendEphemeralV4(true))
      .then(actStartWanPartition)
      .then(actMajoritySealBftEpoch(1))
      .then(actSendEphemeralV4(true))
      .then(actSendEphemeralV4(false))
      .then(actHealWanPartition)
      .then(actReceiveEphemeralV4(2, true))
      .then(actReceiveEphemeralV4(2, false))
      .then(actReceiveEphemeralV4(1, false))
      .then(actReceiveEphemeralV4(3, false))
      .then(all {
        assert(invEphemeralMonotoneUnderReorder),
        assert(everEphemeralRolloverAccepted),
        assert(everEphDuplicated),
        assert(everEphReordered),
        assert(ephFrameEpoch.get(1) == 0),
        assert(ephFrameEpoch.get(2) == 1),
        assert(not(ephAcceptedSeqs.contains(3))),
        assert(ephReceiverMaxSeq == 2),
        unchangedWanSv,
        unchangedBft,
        unchangedEph,
        unchangedProof,
        unchangedAudit,
        unchangedWitnesses,
      })

  run testOrdinaryPostHealDeliveryConvergence =
    init
      .then(actStartWanPartition)
      .then(actIssueWanOp(1, 100))
      .then(actIssueWanOp(2, 150))
      .then(actHealWanPartition)
      // Ordinary post-heal delivery (with reordering) closes the gap without needing SV v2 catch-up.
      .then(actWanDeliverOp(2, false))
      .then(actWanDeliverOp(1, false))
      .then(all {
        assert(invWanConvergenceAfterHeal),
        assert(convergenceClaimed),
        assert(everWanReordered),
        assert(minorityOps == Set(1, 2)),
        assert(wanDroppedOps == Set()),
        unchangedWanSv,
        unchangedBft,
        unchangedEph,
        unchangedProof,
        unchangedAudit,
        unchangedWitnesses,
      })

  run test256WriterProofCapBounded =
    init
      .then(actEnableAclV4ColumnarV2)
      .then(actScaleWritersSafe(128))
      .then(actScaleWritersSafe(256))
      .then(all {
        assert(invProofCapUnder256Writers),
        assert(everScaledTo256Writers),
        assert(activeWriters == 256),
        assert(peakOrdProofBytes <= ORD_PROOF_CAP_BYTES),
        assert(peakMaintProofBytes <= MAINT_PROOF_CAP_BYTES),
        unchangedWanSv,
        unchangedBft,
        unchangedEph,
        unchangedProof,
        unchangedAudit,
        unchangedWitnesses,
      })
}
