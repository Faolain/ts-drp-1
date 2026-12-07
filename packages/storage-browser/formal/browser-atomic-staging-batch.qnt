// Browser IDB Hold & Atomic Generation Staging Batch formal model (Track 11a, rows 449-454).
//
// Models two core browser storage invariants on the version-7 room database:
//   1. Single-transaction `commitStagedGenerationBatch` on AHE (`idb-adapter.ts` +
//      `creator-adoption-commit.ts`): executes `beginGeneration` + all `putCachedBlob`s + all
//      `promoteReference`s + `completeGeneration` + single `advanceBrowserRetirementControl`
//      inside ONE `durability: "strict"` IndexedDB transaction. A crash or abort mid-transaction
//      rolls back every staged write atomically, leaving zero half-staged orphans; every committed
//      generation has every required blob, every promoted reference, and a matching retirement
//      control revision.
//   2. Shared room-DB `HeldReadView` across the 5 room owners (`ahe`, `issuance`, `journal`,
//      `signing`, `snapshot` = owners 1..5 in `native-read-reservation.ts`): while active, the
//      single shared readonly transaction pins one consistent database version `viewSnap` across
//      all participating owners and excludes conflicting writers until every holder releases.
//
// Invariants (all proved inductively for all depths via `inductiveSafety` in Apalache):
//   invAtomicGenerationStaging     - zero half-staged orphans on disk; every committed generation
//                                    has complete blobs, complete promoted refs, `Complete` state,
//                                    and matching retirement control revision.
//   invStrictDurabilityPreserved   - every committed write transaction requested and retained
//                                    `durability == "strict"` (zero relaxed commits).
//   invSharedHeldReadViewIsolation - while a shared room-DB `HeldReadView` is held, committed
//                                    storage version matches `viewSnap` and every active owner
//                                    observes the exact same consistent snapshot (zero torn/stale reads).
//
// Negative-control mutants (each violated in PR simulation and Nightly Apalache):
//   stepSplitUnatomic      - commits generation header before blobs/refs in separate txns; a crash
//                            leaves half-staged orphan state (violates invAtomicGenerationStaging).
//   stepRelaxedDurability  - commits a staging batch with `durability: "relaxed"` (violates
//                            invStrictDurabilityPreserved).
//   stepSkipControlAdvance - commits generation+blobs+refs without advancing retirement control
//                            revision in the same tx (violates invAtomicGenerationStaging).
//   stepTornSharedView     - permits a writer commit while the shared room-DB HeldReadView is
//                            active across the 5 owners (violates invSharedHeldReadViewIsolation).
module browserAtomicStagingBatch {
  pure val MAX_GEN = 2
  pure val GENS = Set(1, 2)
  pure val BLOBS = Set(1, 2)
  pure val REFS = Set(1, 2)
  // 5 room-DB owners: 1=ahe, 2=issuance, 3=journal, 4=signing, 5=snapshot
  pure val OWNERS = Set(1, 2, 3, 4, 5)
  pure val VERSIONS = Set(0, 1, 2)

  // Durable committed AHE state (persisted on disk).
  var committedGen: int              // 0..MAX_GEN: highest committed generation id
  var genState: int -> str           // gen -> "none" | "staged" | "complete"
  var genBlobs: int -> Set[int]      // gen -> durable blobs written for gen
  var genRefs: int -> Set[int]       // gen -> durable promoted refs written for gen
  var controlRev: int                // durable AHE retirement control revision (starts at 0)

  // In-flight single-transaction staging batch state (uncommitted until commit or rollback).
  var txActive: bool
  var txGen: int                     // 0 when inactive, else 1..MAX_GEN
  var txStep: int                    // 0=idle, 1=begun, 2=blobs, 3=refs, 4=completed, 5=controlAdvanced
  var txStrict: bool                 // whether the active write tx enforces durability == "strict"

  // Shared room-DB HeldReadView state across the 5 room owners.
  var viewActive: bool
  var viewSnap: int                  // pinned database version (0..MAX_GEN) when viewActive
  var viewHolders: Set[int]          // subset of OWNERS currently holding the shared view
  var ownerObservedSnap: int -> int  // owner -> last snapshot version read under active view (-1 if none)

  // Audit flags (always false in FIXED mode; tripped only by broken mutants).
  var everRelaxedCommit: bool
  var everTornRead: bool

  // Non-vacuity witnesses.
  var everAtomicCommit: bool
  var everMidTxCrashRollback: bool
  var everSharedViewAllFive: bool
  var everPostReleaseCommit: bool

  action init = all {
    committedGen' = 0,
    genState' = GENS.mapBy(_ => "none"),
    genBlobs' = GENS.mapBy(_ => Set()),
    genRefs' = GENS.mapBy(_ => Set()),
    controlRev' = 0,
    txActive' = false,
    txGen' = 0,
    txStep' = 0,
    txStrict' = true,
    viewActive' = false,
    viewSnap' = 0,
    viewHolders' = Set(),
    ownerObservedSnap' = OWNERS.mapBy(_ => -1),
    everRelaxedCommit' = false,
    everTornRead' = false,
    everAtomicCommit' = false,
    everMidTxCrashRollback' = false,
    everSharedViewAllFive' = false,
    everPostReleaseCommit' = false,
  }

  // Open a new single-transaction staging batch for `committedGen + 1`.
  // In FIXED mode, native IDB readwrite transactions wait until any active HeldReadView ends
  // (blocked while viewActive) and always request `durability: "strict"`.
  action beginBatchTx(mode: str): bool = all {
    not(txActive),
    committedGen < MAX_GEN,
    (not(viewActive) or mode == "tornSharedView"),
    txActive' = true,
    txGen' = committedGen + 1,
    txStep' = 1,
    txStrict' = (mode != "relaxedDurability"),
    committedGen' = committedGen,
    genState' = genState,
    genBlobs' = genBlobs,
    genRefs' = genRefs,
    controlRev' = controlRev,
    viewActive' = viewActive,
    viewSnap' = viewSnap,
    viewHolders' = viewHolders,
    ownerObservedSnap' = ownerObservedSnap,
    everRelaxedCommit' = everRelaxedCommit,
    everTornRead' = everTornRead,
    everAtomicCommit' = everAtomicCommit,
    everMidTxCrashRollback' = everMidTxCrashRollback,
    everSharedViewAllFive' = everSharedViewAllFive,
    everPostReleaseCommit' = everPostReleaseCommit,
  }

  // Advance in-transaction staging steps (1->2 blobs, 2->3 refs, 3->4 complete, 4->5 control).
  // In FIXED mode, nothing becomes durable until `commitBatchTx` commits the whole tx atomically.
  // In `splitUnatomic` mutant, step 1->2 flushes `genState[txGen] = "staged"` directly to disk
  // as its own separate transaction, exposing a half-staged orphan if a crash follows.
  action advanceBatchStep(mode: str): bool = all {
    txActive,
    txStep >= 1,
    txStep < 5,
    val nextStep = txStep + 1
    all {
      txActive' = true,
      txGen' = txGen,
      txStep' = nextStep,
      txStrict' = txStrict,
      committedGen' = committedGen,
      genState' = if (mode == "splitUnatomic" and txStep == 1) genState.set(txGen, "staged") else genState,
      genBlobs' = if (mode == "splitUnatomic" and txStep == 2) genBlobs.set(txGen, BLOBS) else genBlobs,
      genRefs' = genRefs,
      controlRev' = controlRev,
      viewActive' = viewActive,
      viewSnap' = viewSnap,
      viewHolders' = viewHolders,
      ownerObservedSnap' = ownerObservedSnap,
      everRelaxedCommit' = everRelaxedCommit,
      everTornRead' = everTornRead,
      everAtomicCommit' = everAtomicCommit,
      everMidTxCrashRollback' = everMidTxCrashRollback,
      everSharedViewAllFive' = everSharedViewAllFive,
      everPostReleaseCommit' = everPostReleaseCommit,
    }
  }

  // Crash / abort mid-transaction before commit: in FIXED mode, the entire uncommitted batch
  // rolls back atomically with ZERO changes to durable disk state.
  action crashMidTx: bool = all {
    txActive,
    txStep >= 1,
    txActive' = false,
    txGen' = 0,
    txStep' = 0,
    txStrict' = true,
    committedGen' = committedGen,
    genState' = genState,
    genBlobs' = genBlobs,
    genRefs' = genRefs,
    controlRev' = controlRev,
    viewActive' = viewActive,
    viewSnap' = viewSnap,
    viewHolders' = viewHolders,
    ownerObservedSnap' = ownerObservedSnap,
    everRelaxedCommit' = everRelaxedCommit,
    everTornRead' = everTornRead,
    everAtomicCommit' = everAtomicCommit,
    everMidTxCrashRollback' = true,
    everSharedViewAllFive' = everSharedViewAllFive,
    everPostReleaseCommit' = everPostReleaseCommit,
  }

  // Atomically commit the entire staging batch (generation + all blobs + all promoted refs +
  // Complete state + single retirement control advance) in ONE strict IDB transaction.
  action commitBatchTx(mode: str): bool = all {
    txActive,
    (txStep == 5 or (mode == "skipControlAdvance" and txStep == 4)),
    (not(viewActive) or mode == "tornSharedView"),
    val nextControlRev = if (mode == "skipControlAdvance") controlRev else controlRev + 1
    all {
      txActive' = false,
      txGen' = 0,
      txStep' = 0,
      txStrict' = true,
      committedGen' = txGen,
      genState' = genState.set(txGen, "complete"),
      genBlobs' = genBlobs.set(txGen, BLOBS),
      genRefs' = genRefs.set(txGen, REFS),
      controlRev' = nextControlRev,
      viewActive' = viewActive,
      viewSnap' = viewSnap,
      viewHolders' = viewHolders,
      ownerObservedSnap' = ownerObservedSnap,
      everRelaxedCommit' = (everRelaxedCommit or not(txStrict)),
      everTornRead' = everTornRead,
      everAtomicCommit' = true,
      everMidTxCrashRollback' = everMidTxCrashRollback,
      everSharedViewAllFive' = everSharedViewAllFive,
      everPostReleaseCommit' = (everPostReleaseCommit or everSharedViewAllFive),
    }
  }

  // Acquire or join the single shared room-DB HeldReadView for room owner `o` in 1..5.
  // First holder opens the single readonly transaction pinning `viewSnap = committedGen` (only
  // when no write tx holds the stores in FIXED mode); subsequent owners join the exact same view.
  action acquireSharedView(o: int): bool = all {
    OWNERS.contains(o),
    not(viewHolders.contains(o)),
    (viewActive or not(txActive)),
    val nextHolders = viewHolders.union(Set(o))
    val pinned = if (viewActive) viewSnap else committedGen
    all {
      committedGen' = committedGen,
      genState' = genState,
      genBlobs' = genBlobs,
      genRefs' = genRefs,
      controlRev' = controlRev,
      txActive' = txActive,
      txGen' = txGen,
      txStep' = txStep,
      txStrict' = txStrict,
      viewActive' = true,
      viewSnap' = pinned,
      viewHolders' = nextHolders,
      ownerObservedSnap' = ownerObservedSnap.set(o, pinned),
      everRelaxedCommit' = everRelaxedCommit,
      everTornRead' = everTornRead,
      everAtomicCommit' = everAtomicCommit,
      everMidTxCrashRollback' = everMidTxCrashRollback,
      everSharedViewAllFive' = (everSharedViewAllFive or (nextHolders == OWNERS)),
      everPostReleaseCommit' = everPostReleaseCommit,
    }
  }

  // Owner `o` performs a read under the active shared room-DB HeldReadView.
  // Under FIXED mode, committedGen == viewSnap so every owner reads the exact pinned snapshot.
  // Under `tornSharedView`, a concurrent writer may have advanced committedGen != viewSnap,
  // exposing a torn snapshot across the 5 owners.
  action readUnderSharedView(o: int): bool = all {
    viewActive,
    viewHolders.contains(o),
    val observed = committedGen
    all {
      committedGen' = committedGen,
      genState' = genState,
      genBlobs' = genBlobs,
      genRefs' = genRefs,
      controlRev' = controlRev,
      txActive' = txActive,
      txGen' = txGen,
      txStep' = txStep,
      txStrict' = txStrict,
      viewActive' = viewActive,
      viewSnap' = viewSnap,
      viewHolders' = viewHolders,
      ownerObservedSnap' = ownerObservedSnap.set(o, observed),
      everRelaxedCommit' = everRelaxedCommit,
      everTornRead' = (everTornRead or (observed != viewSnap)),
      everAtomicCommit' = everAtomicCommit,
      everMidTxCrashRollback' = everMidTxCrashRollback,
      everSharedViewAllFive' = everSharedViewAllFive,
      everPostReleaseCommit' = everPostReleaseCommit,
    }
  }

  // Owner `o` releases its handle on the shared room-DB HeldReadView.
  // When the last holder releases (`nextHolders == Set()`), the single shared readonly
  // transaction ends and writers may proceed.
  action releaseSharedView(o: int): bool = all {
    viewActive,
    viewHolders.contains(o),
    val nextHolders = viewHolders.exclude(Set(o))
    val stillActive = nextHolders != Set()
    all {
      committedGen' = committedGen,
      genState' = genState,
      genBlobs' = genBlobs,
      genRefs' = genRefs,
      controlRev' = controlRev,
      txActive' = txActive,
      txGen' = txGen,
      txStep' = txStep,
      txStrict' = txStrict,
      viewActive' = stillActive,
      viewSnap' = if (stillActive) viewSnap else 0,
      viewHolders' = nextHolders,
      ownerObservedSnap' = ownerObservedSnap.set(o, -1),
      everRelaxedCommit' = everRelaxedCommit,
      everTornRead' = everTornRead,
      everAtomicCommit' = everAtomicCommit,
      everMidTxCrashRollback' = everMidTxCrashRollback,
      everSharedViewAllFive' = everSharedViewAllFive,
      everPostReleaseCommit' = everPostReleaseCommit,
    }
  }

  // Room-level shared acquisition (`acquireSharedRoomReadReservation`): opens ONE shared
  // HeldReadView across all 5 room-DB namespaces atomically when no write tx is active.
  action acquireSharedRoomView: bool = all {
    not(viewActive),
    not(txActive),
    all {
      committedGen' = committedGen,
      genState' = genState,
      genBlobs' = genBlobs,
      genRefs' = genRefs,
      controlRev' = controlRev,
      txActive' = txActive,
      txGen' = txGen,
      txStep' = txStep,
      txStrict' = txStrict,
      viewActive' = true,
      viewSnap' = committedGen,
      viewHolders' = OWNERS,
      ownerObservedSnap' = OWNERS.mapBy(_ => committedGen),
      everRelaxedCommit' = everRelaxedCommit,
      everTornRead' = everTornRead,
      everAtomicCommit' = everAtomicCommit,
      everMidTxCrashRollback' = everMidTxCrashRollback,
      everSharedViewAllFive' = true,
      everPostReleaseCommit' = everPostReleaseCommit,
    }
  }

  // Room-level shared release (`SharedRoomReadReservation.release()`): releases the single
  // shared room-DB HeldReadView across all active holders so subsequent write txns proceed.
  action releaseSharedRoomView: bool = all {
    viewActive,
    all {
      committedGen' = committedGen,
      genState' = genState,
      genBlobs' = genBlobs,
      genRefs' = genRefs,
      controlRev' = controlRev,
      txActive' = txActive,
      txGen' = txGen,
      txStep' = txStep,
      txStrict' = txStrict,
      viewActive' = false,
      viewSnap' = 0,
      viewHolders' = Set(),
      ownerObservedSnap' = OWNERS.mapBy(_ => -1),
      everRelaxedCommit' = everRelaxedCommit,
      everTornRead' = everTornRead,
      everAtomicCommit' = everAtomicCommit,
      everMidTxCrashRollback' = everMidTxCrashRollback,
      everSharedViewAllFive' = everSharedViewAllFive,
      everPostReleaseCommit' = everPostReleaseCommit,
    }
  }

  action stepWith(mode: str): bool = any {
    beginBatchTx(mode),
    advanceBatchStep(mode),
    crashMidTx,
    commitBatchTx(mode),
    acquireSharedRoomView,
    releaseSharedRoomView,
    nondet o = oneOf(OWNERS) any {
      acquireSharedView(o),
      readUnderSharedView(o),
      releaseSharedView(o),
    },
  }

  action step = stepWith("fixed")
  action stepSplitUnatomic = stepWith("splitUnatomic")
  action stepRelaxedDurability = stepWith("relaxedDurability")
  action stepSkipControlAdvance = stepWith("skipControlAdvance")
  action stepTornSharedView = stepWith("tornSharedView")

  // Invariant 1: Single-tx atomic generation staging — zero half-staged orphans on disk,
  // every committed generation 1..committedGen has state "complete", all blobs, all promoted
  // refs, every future generation > committedGen is completely absent, and retirement control
  // revision matches committedGen exactly.
  val invAtomicGenerationStaging: bool = all {
    controlRev == committedGen,
    GENS.forall(g =>
      if (g <= committedGen)
        genState.get(g) == "complete" and genBlobs.get(g) == BLOBS and genRefs.get(g) == REFS
      else
        genState.get(g) == "none" and genBlobs.get(g) == Set() and genRefs.get(g) == Set()
    ),
  }

  // Invariant 2: Every committed write transaction enforced `durability: "strict"`.
  val invStrictDurabilityPreserved: bool = not(everRelaxedCommit)

  // Invariant 3: Shared room-DB HeldReadView isolation — while held, committedGen == viewSnap,
  // no torn read ever occurred, and every active holder observed the exact same viewSnap.
  val invSharedHeldReadViewIsolation: bool = all {
    not(everTornRead),
    viewActive implies (
      committedGen == viewSnap and
      viewHolders.forall(o => ownerObservedSnap.get(o) == viewSnap)
    ),
  }

  val safety: bool = all {
    invAtomicGenerationStaging,
    invStrictDurabilityPreserved,
    invSharedHeldReadViewIsolation,
  }

  // Inductive invariant for unbounded (infinity) Apalache verification:
  //   init => inductiveSafety, inductiveSafety /\ step => inductiveSafety', inductiveSafety => safety.
  val inductiveSafety: bool = all {
    committedGen.in(VERSIONS),
    controlRev == committedGen,
    genState == GENS.mapBy(g => if (g <= committedGen) "complete" else "none"),
    genBlobs == GENS.mapBy(g => if (g <= committedGen) BLOBS else Set()),
    genRefs == GENS.mapBy(g => if (g <= committedGen) REFS else Set()),
    txActive.in(Bool),
    txGen == (if (txActive) committedGen + 1 else 0),
    txStep.in(0.to(5)),
    txStrict == true,
    viewActive.in(Bool),
    viewSnap == (if (viewActive) committedGen else 0),
    viewHolders.in(OWNERS.powerset()),
    ownerObservedSnap == OWNERS.mapBy(o =>
      if (viewActive and viewHolders.contains(o)) viewSnap else -1
    ),
    everRelaxedCommit == false,
    everTornRead == false,
    everAtomicCommit.in(Bool),
    everMidTxCrashRollback.in(Bool),
    everSharedViewAllFive.in(Bool),
    everPostReleaseCommit.in(Bool),
    txActive implies (
      GENS.contains(txGen) and
      Set(1, 2, 3, 4, 5).contains(txStep) and
      not(viewActive)
    ),
    not(txActive) implies (txStep == 0),
    viewActive implies (viewHolders != Set() and not(txActive)),
    not(viewActive) implies (viewHolders == Set()),
    safety,
  }

  // Non-vacuity witnesses.
  val reachedAtomicCommit: bool = everAtomicCommit
  val reachedMidTxCrashRollback: bool = everMidTxCrashRollback
  val reachedSharedViewAllFiveOwners: bool = everSharedViewAllFive
  val reachedPostViewReleaseCommit: bool = everPostReleaseCommit

  // Deterministic unit tests.
  run atomicBatchCommitTest =
    init
      .then(beginBatchTx("fixed"))
      .then(advanceBatchStep("fixed"))
      .then(advanceBatchStep("fixed"))
      .then(advanceBatchStep("fixed"))
      .then(advanceBatchStep("fixed"))
      .then(commitBatchTx("fixed"))
      .expect(committedGen == 1 and controlRev == 1 and safety and inductiveSafety)

  run midTxCrashLeavesZeroOrphansTest =
    init
      .then(beginBatchTx("fixed"))
      .then(advanceBatchStep("fixed"))
      .then(advanceBatchStep("fixed"))
      .then(crashMidTx)
      .expect(committedGen == 0 and genState.get(1) == "none" and genBlobs.get(1) == Set() and safety and inductiveSafety)

  run sharedViewAllFiveOwnersIsolatedTest =
    init
      .then(acquireSharedView(1))
      .then(acquireSharedView(2))
      .then(acquireSharedView(3))
      .then(acquireSharedView(4))
      .then(acquireSharedView(5))
      .then(readUnderSharedView(3))
      .then(readUnderSharedView(5))
      .then(releaseSharedView(1))
      .then(releaseSharedView(2))
      .then(releaseSharedView(3))
      .then(releaseSharedView(4))
      .then(releaseSharedView(5))
      .then(beginBatchTx("fixed"))
      .then(advanceBatchStep("fixed"))
      .then(advanceBatchStep("fixed"))
      .then(advanceBatchStep("fixed"))
      .then(advanceBatchStep("fixed"))
      .then(commitBatchTx("fixed"))
      .expect(everSharedViewAllFive and everPostReleaseCommit and committedGen == 1 and safety and inductiveSafety)

  run splitUnatomicCrashLeavesOrphanTest =
    init
      .then(beginBatchTx("splitUnatomic"))
      .then(advanceBatchStep("splitUnatomic"))
      .then(crashMidTx)
      .expect(committedGen == 0 and genState.get(1) == "staged" and not(invAtomicGenerationStaging))

  run relaxedDurabilityViolatesTest =
    init
      .then(beginBatchTx("relaxedDurability"))
      .then(advanceBatchStep("relaxedDurability"))
      .then(advanceBatchStep("relaxedDurability"))
      .then(advanceBatchStep("relaxedDurability"))
      .then(advanceBatchStep("relaxedDurability"))
      .then(commitBatchTx("relaxedDurability"))
      .expect(not(invStrictDurabilityPreserved))

  run skipControlAdvanceViolatesTest =
    init
      .then(beginBatchTx("skipControlAdvance"))
      .then(advanceBatchStep("skipControlAdvance"))
      .then(advanceBatchStep("skipControlAdvance"))
      .then(advanceBatchStep("skipControlAdvance"))
      .then(commitBatchTx("skipControlAdvance"))
      .expect(committedGen == 1 and controlRev == 0 and not(invAtomicGenerationStaging))

  run tornSharedViewViolatesTest =
    init
      .then(acquireSharedView(1))
      .then(acquireSharedView(2))
      .then(beginBatchTx("tornSharedView"))
      .then(advanceBatchStep("tornSharedView"))
      .then(advanceBatchStep("tornSharedView"))
      .then(advanceBatchStep("tornSharedView"))
      .then(advanceBatchStep("tornSharedView"))
      .then(commitBatchTx("tornSharedView"))
      .then(readUnderSharedView(2))
      .expect(everTornRead and not(invSharedHeldReadViewIsolation))
}
