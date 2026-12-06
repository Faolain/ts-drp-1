// Immediate latest-wins coalescing for outbound `unreliable-sequenced` frames
// (perf/ephemeral-fps-v1; packages/ephemeral/src/index.ts, createEphemeralChannel).
//
// Facts the model takes from the code:
//   - Outbound work shares a bounded retention budget (`QUEUE_CAPACITY`) across:
//     (a) in-flight sends (at most 1 reliable + 1 unreliable because each lane drains sequentially),
//     (b) `reliableQueue` (FIFO `reliable-unordered`), and
//     (c) `unreliableQueue` (FIFO `unreliable-unordered` and `unreliable-sequenced`).
//   - `reliable-unordered` admits only while `retainedCount < QUEUE_CAPACITY - UNRELIABLE_QUEUE_RESERVE`,
//     preserving `UNRELIABLE_QUEUE_RESERVE` slots for unreliable traffic.
//   - On `publish` / `publishTo` for `unreliable-sequenced`, the channel assigns a strictly increasing
//     sequence and immediately looks up any already-queued outbound entry for the exact same
//     `(key, targetSet)` (collision-free key). If present, it replaces that queued entry in place
//     (preserving its queue slot and incrementing `dropped`), without waiting for `QUEUE_CAPACITY`
//     to be reached and without disturbing `reliableQueue`. Once `drain(false)` shifts an entry to
//     in-flight, it is removed from the coalescing map so a subsequent publish queues as the next
//     single pending entry.
//
// Modes:
//   fix                     - shipped immediate per-(key, targetSet) latest-wins coalescing.
//   keepOlderOnCoalesce     - mutant: keeps the older queued entry instead of replacing with the newer
//                             sequence; violates `monotonicDeliveredSequence`.
//   coalesceAcrossKeys      - mutant: coalesces onto any queued sequenced entry regardless of
//                             `(key, targetSet)`; violates `coalescedCountExact`.
//   evictReliableOnSequenced - mutant: evicts a queued reliable entry when a sequenced frame meets a
//                             full queue; violates `reliableIsolated`.
//   unboundedSequencedQueue - mutant (pre-fix): appends sequenced frames without coalescing while
//                             below `QUEUE_CAPACITY`; violates `sequencedBoundedByActiveKeys`.
module ephemeralSequencedCoalesce {
  pure val QUEUE_CAPACITY = 4
  pure val UNRELIABLE_QUEUE_RESERVE = 1
  pure val KEYS = Set("k1", "k2")
  pure val TARGETS = Set("all", "p1")

  type UnreliableEntry = { isSeq: bool, key: str, target: str, seq: int }
  type Kt = (str, str)

  pure val ALL_KT: Set[Kt] = tuples(KEYS, TARGETS)

  pure def zeroKtMap: Kt -> int = ALL_KT.mapBy(_ => 0)

  pure def findMatchIdx(q: List[UnreliableEntry], k: str, t: str, crossKey: bool): int =
    range(0, QUEUE_CAPACITY).foldl(-1, (acc, i) =>
      if (acc >= 0) acc
      else if (i < q.length() and q[i].isSeq and (crossKey or (q[i].key == k and q[i].target == t))) i
      else -1
    )

  pure def countKt(q: List[UnreliableEntry], k: str, t: str): int =
    q.foldl(0, (acc, e) => if (e.isSeq and e.key == k and e.target == t) acc + 1 else acc)

  pure def countAllSeq(q: List[UnreliableEntry]): int =
    q.foldl(0, (acc, e) => if (e.isSeq) acc + 1 else acc)

  var mode: str
  var nextSeq: int
  var nextReliableId: int
  var reliableQueue: List[int]
  var reliableActive: int
  var reliableSentCount: int
  var unreliableQueue: List[UnreliableEntry]
  var unreliableActive: bool
  var lastWireSeq: Kt -> int
  var wireMonotonicOk: bool
  var coalesceOrderOk: bool
  var noCrossKeyOk: bool
  var reliableDropped: int
  var reliableAdmittedWithinReserve: bool
  var lastReliableSent: int
  var reliableFifoOk: bool
  var seqAccepted: int
  var seqSent: int
  var coalescedDrops: int
  var capacityDrops: int
  var ktAccepted: Kt -> int
  var ktSent: Kt -> int
  var ktCoalesced: Kt -> int

  def activeCount: int = (if (reliableActive > 0) 1 else 0) + (if (unreliableActive) 1 else 0)
  def retainedCount: int = activeCount + reliableQueue.length() + unreliableQueue.length()

  action initWith(m: str): bool = all {
    mode' = m,
    nextSeq' = 1,
    nextReliableId' = 1,
    reliableQueue' = List(),
    reliableActive' = 0,
    reliableSentCount' = 0,
    unreliableQueue' = List(),
    unreliableActive' = false,
    lastWireSeq' = zeroKtMap,
    wireMonotonicOk' = true,
    coalesceOrderOk' = true,
    noCrossKeyOk' = true,
    reliableDropped' = 0,
    reliableAdmittedWithinReserve' = true,
    lastReliableSent' = 0,
    reliableFifoOk' = true,
    seqAccepted' = 0,
    seqSent' = 0,
    coalescedDrops' = 0,
    capacityDrops' = 0,
    ktAccepted' = zeroKtMap,
    ktSent' = zeroKtMap,
    ktCoalesced' = zeroKtMap,
  }

  action init = initWith("fix")
  action initKeepOlderOnCoalesce = initWith("keepOlderOnCoalesce")
  action initCoalesceAcrossKeys = initWith("coalesceAcrossKeys")
  action initEvictReliableOnSequenced = initWith("evictReliableOnSequenced")
  action initUnboundedSequencedQueue = initWith("unboundedSequencedQueue")

  action unchangedAccounting = all {
    mode' = mode,
    lastWireSeq' = lastWireSeq,
    wireMonotonicOk' = wireMonotonicOk,
    coalesceOrderOk' = coalesceOrderOk,
    noCrossKeyOk' = noCrossKeyOk,
    reliableDropped' = reliableDropped,
    reliableAdmittedWithinReserve' = reliableAdmittedWithinReserve,
    lastReliableSent' = lastReliableSent,
    reliableFifoOk' = reliableFifoOk,
    seqAccepted' = seqAccepted,
    seqSent' = seqSent,
    coalescedDrops' = coalescedDrops,
    capacityDrops' = capacityDrops,
    ktAccepted' = ktAccepted,
    ktSent' = ktSent,
    ktCoalesced' = ktCoalesced,
  }

  action publishReliable = all {
    retainedCount < QUEUE_CAPACITY - UNRELIABLE_QUEUE_RESERVE,
    reliableQueue' = reliableQueue.append(nextReliableId),
    nextReliableId' = nextReliableId + 1,
    reliableAdmittedWithinReserve' = (reliableAdmittedWithinReserve and retainedCount < QUEUE_CAPACITY - UNRELIABLE_QUEUE_RESERVE),
    mode' = mode,
    nextSeq' = nextSeq,
    reliableActive' = reliableActive,
    reliableSentCount' = reliableSentCount,
    unreliableQueue' = unreliableQueue,
    unreliableActive' = unreliableActive,
    lastWireSeq' = lastWireSeq,
    wireMonotonicOk' = wireMonotonicOk,
    coalesceOrderOk' = coalesceOrderOk,
    noCrossKeyOk' = noCrossKeyOk,
    reliableDropped' = reliableDropped,
    lastReliableSent' = lastReliableSent,
    reliableFifoOk' = reliableFifoOk,
    seqAccepted' = seqAccepted,
    seqSent' = seqSent,
    coalescedDrops' = coalescedDrops,
    capacityDrops' = capacityDrops,
    ktAccepted' = ktAccepted,
    ktSent' = ktSent,
    ktCoalesced' = ktCoalesced,
  }

  action publishUnordered = {
    val canPush = retainedCount < QUEUE_CAPACITY
    val entry: UnreliableEntry = { isSeq: false, key: "", target: "all", seq: 0 }
    all {
      unreliableQueue' = (if (canPush) unreliableQueue.append(entry) else unreliableQueue),
      capacityDrops' = (if (canPush) capacityDrops else capacityDrops + 1),
      mode' = mode,
      nextSeq' = nextSeq,
      nextReliableId' = nextReliableId,
      reliableQueue' = reliableQueue,
      reliableActive' = reliableActive,
      reliableSentCount' = reliableSentCount,
      unreliableActive' = unreliableActive,
      lastWireSeq' = lastWireSeq,
      wireMonotonicOk' = wireMonotonicOk,
      coalesceOrderOk' = coalesceOrderOk,
      noCrossKeyOk' = noCrossKeyOk,
      reliableDropped' = reliableDropped,
      reliableAdmittedWithinReserve' = reliableAdmittedWithinReserve,
      lastReliableSent' = lastReliableSent,
      reliableFifoOk' = reliableFifoOk,
      seqAccepted' = seqAccepted,
      seqSent' = seqSent,
      coalescedDrops' = coalescedDrops,
      ktAccepted' = ktAccepted,
      ktSent' = ktSent,
      ktCoalesced' = ktCoalesced,
    }
  }

  action publishSequenced(k: str, t: str): bool = {
    val s = nextSeq
    val kt: Kt = (k, t)
    val crossKey = mode == "coalesceAcrossKeys"
    val idx = findMatchIdx(unreliableQueue, k, t, crossKey)
    val entry: UnreliableEntry = { isSeq: true, key: k, target: t, seq: s }
    val full = retainedCount >= QUEUE_CAPACITY
    val doCoalesce = (idx >= 0) and (mode != "unboundedSequencedQueue" or full)
    val doEvictReliable = not(doCoalesce) and full and mode == "evictReliableOnSequenced" and reliableQueue.length() > 0
    val doPush = not(doCoalesce) and (not(full) or doEvictReliable)
    all {
      nextSeq' = nextSeq + 1,
      mode' = mode,
      nextReliableId' = nextReliableId,
      reliableActive' = reliableActive,
      reliableSentCount' = reliableSentCount,
      unreliableActive' = unreliableActive,
      lastWireSeq' = lastWireSeq,
      wireMonotonicOk' = wireMonotonicOk,
      reliableAdmittedWithinReserve' = reliableAdmittedWithinReserve,
      lastReliableSent' = lastReliableSent,
      reliableFifoOk' = reliableFifoOk,
      seqSent' = seqSent,
      ktSent' = ktSent,
      if (doCoalesce) {
        val old = unreliableQueue[idx]
        val kept = if (mode == "keepOlderOnCoalesce") old else entry
        all {
          unreliableQueue' = unreliableQueue.replaceAt(idx, kept),
          reliableQueue' = reliableQueue,
          reliableDropped' = reliableDropped,
          coalesceOrderOk' = (coalesceOrderOk and kept.seq == s and kept.seq > old.seq),
          noCrossKeyOk' = (noCrossKeyOk and old.key == k and old.target == t),
          seqAccepted' = seqAccepted + 1,
          coalescedDrops' = coalescedDrops + 1,
          capacityDrops' = capacityDrops,
          ktAccepted' = ktAccepted.set(kt, ktAccepted.get(kt) + 1),
          ktCoalesced' = ktCoalesced.set(kt, ktCoalesced.get(kt) + 1),
        }
      } else if (doPush) {
        all {
          unreliableQueue' = unreliableQueue.append(entry),
          reliableQueue' = (if (doEvictReliable) reliableQueue.tail() else reliableQueue),
          reliableDropped' = (if (doEvictReliable) reliableDropped + 1 else reliableDropped),
          coalesceOrderOk' = coalesceOrderOk,
          noCrossKeyOk' = noCrossKeyOk,
          seqAccepted' = seqAccepted + 1,
          coalescedDrops' = coalescedDrops,
          capacityDrops' = capacityDrops,
          ktAccepted' = ktAccepted.set(kt, ktAccepted.get(kt) + 1),
          ktCoalesced' = ktCoalesced,
        }
      } else {
        all {
          unreliableQueue' = unreliableQueue,
          reliableQueue' = reliableQueue,
          reliableDropped' = reliableDropped,
          coalesceOrderOk' = coalesceOrderOk,
          noCrossKeyOk' = noCrossKeyOk,
          seqAccepted' = seqAccepted,
          coalescedDrops' = coalescedDrops,
          capacityDrops' = capacityDrops + 1,
          ktAccepted' = ktAccepted,
          ktCoalesced' = ktCoalesced,
        }
      }
    }
  }

  action startDrainUnreliable = all {
    not(unreliableActive),
    unreliableQueue.length() > 0,
    val e = unreliableQueue.head()
    val kt: Kt = (e.key, e.target)
    all {
      unreliableQueue' = unreliableQueue.tail(),
      unreliableActive' = true,
      mode' = mode,
      nextSeq' = nextSeq,
      nextReliableId' = nextReliableId,
      reliableQueue' = reliableQueue,
      reliableActive' = reliableActive,
      reliableSentCount' = reliableSentCount,
      coalesceOrderOk' = coalesceOrderOk,
      noCrossKeyOk' = noCrossKeyOk,
      reliableDropped' = reliableDropped,
      reliableAdmittedWithinReserve' = reliableAdmittedWithinReserve,
      lastReliableSent' = lastReliableSent,
      reliableFifoOk' = reliableFifoOk,
      seqAccepted' = seqAccepted,
      coalescedDrops' = coalescedDrops,
      capacityDrops' = capacityDrops,
      ktAccepted' = ktAccepted,
      ktCoalesced' = ktCoalesced,
      if (e.isSeq) all {
        wireMonotonicOk' = (wireMonotonicOk and e.seq > lastWireSeq.get(kt)),
        lastWireSeq' = lastWireSeq.set(kt, e.seq),
        seqSent' = seqSent + 1,
        ktSent' = ktSent.set(kt, ktSent.get(kt) + 1),
      } else all {
        wireMonotonicOk' = wireMonotonicOk,
        lastWireSeq' = lastWireSeq,
        seqSent' = seqSent,
        ktSent' = ktSent,
      }
    }
  }

  action finishDrainUnreliable = all {
    unreliableActive,
    unreliableActive' = false,
    nextSeq' = nextSeq,
    nextReliableId' = nextReliableId,
    reliableQueue' = reliableQueue,
    reliableActive' = reliableActive,
    reliableSentCount' = reliableSentCount,
    unreliableQueue' = unreliableQueue,
    unchangedAccounting,
  }

  action startDrainReliable = all {
    reliableActive == 0,
    reliableQueue.length() > 0,
    val id = reliableQueue.head()
    all {
      reliableQueue' = reliableQueue.tail(),
      reliableActive' = id,
      reliableSentCount' = reliableSentCount + 1,
      lastReliableSent' = id,
      reliableFifoOk' = (reliableFifoOk and id == lastReliableSent + 1),
      nextSeq' = nextSeq,
      nextReliableId' = nextReliableId,
      unreliableQueue' = unreliableQueue,
      unreliableActive' = unreliableActive,
      mode' = mode,
      lastWireSeq' = lastWireSeq,
      wireMonotonicOk' = wireMonotonicOk,
      coalesceOrderOk' = coalesceOrderOk,
      noCrossKeyOk' = noCrossKeyOk,
      reliableDropped' = reliableDropped,
      reliableAdmittedWithinReserve' = reliableAdmittedWithinReserve,
      seqAccepted' = seqAccepted,
      seqSent' = seqSent,
      coalescedDrops' = coalescedDrops,
      capacityDrops' = capacityDrops,
      ktAccepted' = ktAccepted,
      ktSent' = ktSent,
      ktCoalesced' = ktCoalesced,
    }
  }

  action finishDrainReliable = all {
    reliableActive > 0,
    reliableActive' = 0,
    nextSeq' = nextSeq,
    nextReliableId' = nextReliableId,
    reliableQueue' = reliableQueue,
    reliableSentCount' = reliableSentCount,
    unreliableQueue' = unreliableQueue,
    unreliableActive' = unreliableActive,
    unchangedAccounting,
  }

  action step = any {
    publishReliable,
    publishUnordered,
    {
      nondet k = KEYS.oneOf()
      nondet t = TARGETS.oneOf()
      publishSequenced(k, t)
    },
    startDrainUnreliable,
    finishDrainUnreliable,
    startDrainReliable,
    finishDrainReliable,
  }

  // ---- Safety invariants --------------------------------------------------------------------

  val monotonicDeliveredSequence = wireMonotonicOk and coalesceOrderOk

  val sequencedBoundedByActiveKeys =
    ALL_KT.forall(kt => countKt(unreliableQueue, kt._1, kt._2) <= 1)

  val reliableFifoIntact = and {
    reliableFifoOk,
    lastReliableSent == reliableSentCount,
    reliableSentCount + reliableQueue.length() == nextReliableId - 1,
  }

  val reliableIsolated = and {
    reliableDropped == 0,
    reliableFifoIntact,
    reliableAdmittedWithinReserve,
    retainedCount <= QUEUE_CAPACITY,
  }

  val coalescedCountExact = and {
    noCrossKeyOk,
    seqAccepted == seqSent + countAllSeq(unreliableQueue) + coalescedDrops,
    ALL_KT.forall(kt =>
      ktAccepted.get(kt) == ktSent.get(kt) + countKt(unreliableQueue, kt._1, kt._2) + ktCoalesced.get(kt)
    ),
  }

  val safety = and {
    monotonicDeliveredSequence,
    sequencedBoundedByActiveKeys,
    reliableIsolated,
    coalescedCountExact,
  }

  // ---- Witnesses ----------------------------------------------------------------------------

  val reachedCoalesce = coalescedDrops > 0
  val reachedMixedQueue = reliableQueue.length() > 0 and coalescedDrops > 0
  val reachedCapacityWithCoalesce = retainedCount == QUEUE_CAPACITY and coalescedDrops > 0
  val reachedBothTargets = lastWireSeq.get(("k1", "all")) > 0 and lastWireSeq.get(("k1", "p1")) > 0

  // ---- Scenario tests -----------------------------------------------------------------------

  run immediateCoalesceBelowCapacityTest =
    init
      .then(publishSequenced("k1", "all"))
      .then(startDrainUnreliable)
      .then(publishSequenced("k1", "all"))
      .then(publishSequenced("k1", "all"))
      .then(publishSequenced("k1", "all"))
      .then(publishReliable)
      .expect(and {
        safety,
        unreliableQueue.length() == 1,
        unreliableQueue[0].seq == 4,
        coalescedDrops == 2,
        reliableQueue == List(1),
      })
      .then(finishDrainUnreliable)
      .then(startDrainUnreliable)
      .then(startDrainReliable)
      .expect(and {
        safety,
        lastWireSeq.get(("k1", "all")) == 4,
        reliableSentCount == 1,
        lastReliableSent == 1,
      })

  run isolatedAcrossKeysAndTargetsTest =
    init
      .then(publishSequenced("k1", "all"))
      .then(publishSequenced("k2", "all"))
      .then(publishSequenced("k1", "p1"))
      .expect(and {
        safety,
        unreliableQueue.length() == 3,
        coalescedDrops == 0,
      })
      .then(publishSequenced("k1", "all"))
      .expect(and {
        safety,
        unreliableQueue.length() == 3,
        unreliableQueue[0].seq == 4,
        unreliableQueue[1].seq == 2,
        unreliableQueue[2].seq == 3,
        coalescedDrops == 1,
      })

  run keepOlderViolatesMonotonicTest =
    initKeepOlderOnCoalesce
      .then(publishSequenced("k1", "all"))
      .then(publishSequenced("k1", "all"))
      .expect(not(monotonicDeliveredSequence))

  run coalesceAcrossKeysViolatesExactTest =
    initCoalesceAcrossKeys
      .then(publishSequenced("k1", "all"))
      .then(publishSequenced("k2", "all"))
      .expect(not(coalescedCountExact))

  run evictReliableViolatesIsolationTest =
    initEvictReliableOnSequenced
      .then(publishReliable)
      .then(publishReliable)
      .then(publishUnordered)
      .then(publishUnordered)
      .then(publishSequenced("k1", "all"))
      .expect(not(reliableIsolated))

  run unboundedViolatesBoundTest =
    initUnboundedSequencedQueue
      .then(publishSequenced("k1", "all"))
      .then(publishSequenced("k1", "all"))
      .expect(not(sequencedBoundedByActiveKeys))
}
