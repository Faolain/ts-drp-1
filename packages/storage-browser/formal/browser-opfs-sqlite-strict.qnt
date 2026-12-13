// Browser OPFS + SQLite-WASM (`opfs-sahpool`) Strict Single-Writer & Atomic Commit formal model
// (Track 13a Wave 3 Rank 10, rows 519-524; strengthened Track 14a Wave 4 Item #1, rows 551-556).
//
// Models the four core safety properties of the DedicatedWorker `opfs-sqlite-strict` backend:
//   1. Exclusive OS-level `FileSystemSyncAccessHandle` pool (`opfs-sahpool`) lock (G12):
//      at most one worker holds the room's OPFS database handle at any point; a competing worker
//      opening the same room is refused fail-closed until the owning worker closes or crashes.
//   2. Single-commit `BEGIN IMMEDIATE ... COMMIT` + synchronous `SyncAccessHandle.flush()`
//      (G1/G14/G15 crash-atomicity, `PRAGMA synchronous=FULL`, `PRAGMA journal_mode=PERSIST`):
//      AHE generation staging, issuance, live-journal append, and retirement control revision
//      advance in ONE flushed transaction. Abrupt worker crash or termination mid-transaction
//      rolls back all uncommitted writes and releases the OS handle, leaving zero half-staged
//      orphans and zero split issuance/journal commits.
//   3. No split-brain storage backend (`invNoSplitBrainBackend`): a room initialized under
//      `idb-strict` never silently opens a second empty `opfs-sqlite-strict` database (and vice
//      versa); `"auto"` selection pins every room to one durable backend for its lifetime.
//   4. Coalesced AHE staged-generation atomic barrier (`invCoalescedMemberInstallAtomic`):
//      `AHE_STAGED_GENERATION_BATCH_SYMBOL` (`commitStagedGenerationBatch`, invoked during
//      epoch rollover / `member-install` generation staging) executes `beginGeneration +
//      putCachedBlob + promoteReference + completeGeneration` + retirement control revision
//      advance inside ONE `BEGIN IMMEDIATE ... COMMIT` barrier with synchronous
//      `SyncAccessHandle.flush()` (`PRAGMA synchronous=FULL`, `PRAGMA journal_mode=PERSIST`).
//      A mid-staging worker crash leaves ZERO partial begun/blob/promotion state (either prior
//      generation intact or new generation completely begun, promoted, and completed).
//
// Negative-control mutants (each violated in PR simulation and Nightly Apalache):
//   stepDualWorkerHandleMutant     - lets a second worker open the room concurrently (violates
//                                    invExclusiveSahpoolLock).
//   stepUnflushedCommitMutant      - commits without synchronous SyncAccessHandle.flush() (violates
//                                    invStrictFlushDurability).
//   stepSplitBrainBackendMutant    - opens opfs-sqlite-strict on a room that already exists in
//                                    idb-strict (violates invNoSplitBrainBackend).
//   stepHalfStagedCrashMutant      - flushes a half-staged AHE generation before atomic commit and
//                                    crashes (violates invAtomicSingleCommit).
//   stepPartialMemberInstallMutant - persists AHE beginGeneration separately before blob promotion
//                                    and generation completion commit, then crashes
//                                    (violates invCoalescedMemberInstallAtomic).
module browserOpfsSqliteStrict {
  pure val WORKERS = Set(1, 2)
  pure val MAX_COMMIT = 2
  pure val GENS = Set(1, 2)
  pure val BACKENDS = Set("none", "idb-strict", "opfs-sqlite-strict")
  pure val TX_KINDS = Set("none", "ordinary", "member-install")

  // Backend selection / split-brain persistence state.
  var idbExists: bool
  var opfsExists: bool
  var activeBackend: str

  // Exclusive OS-level OPFS SyncAccessHandle pool lock holders (subset of WORKERS).
  var sahHolders: Set[int]

  // Durable committed single-file SQLite state (persisted after SyncAccessHandle.flush()).
  var committedGen: int
  var committedIssuanceSeq: int
  var committedJournalSeq: int
  var controlRev: int
  var aheBegunEpoch: int
  var ahePromotedEpoch: int
  var aheCompletedEpoch: int
  var genState: int -> str

  // In-flight single-commit BEGIN IMMEDIATE transaction state (uncommitted until flush+commit).
  var txActive: bool
  var txKind: str
  var txWorker: int
  var txGen: int
  var txStep: int

  // Audit flag (always false in fixed mode; tripped only by unflushed-commit mutant).
  var everUnflushedCommit: bool

  // Non-vacuity witnesses.
  var everOpfsAtomicCommit: bool
  var everCoalescedMemberInstallCommit: bool
  var everWorkerCrashRollback: bool
  var everMemberInstallCrashRollback: bool
  var everSecondWorkerRefused: bool
  var everIdbFallbackPreserved: bool

  action init = all {
    idbExists' = false,
    opfsExists' = false,
    activeBackend' = "none",
    sahHolders' = Set(),
    committedGen' = 0,
    committedIssuanceSeq' = 0,
    committedJournalSeq' = 0,
    controlRev' = 0,
    aheBegunEpoch' = 0,
    ahePromotedEpoch' = 0,
    aheCompletedEpoch' = 0,
    genState' = GENS.mapBy(_ => "none"),
    txActive' = false,
    txKind' = "none",
    txWorker' = 0,
    txGen' = 0,
    txStep' = 0,
    everUnflushedCommit' = false,
    everOpfsAtomicCommit' = false,
    everCoalescedMemberInstallCommit' = false,
    everWorkerCrashRollback' = false,
    everMemberInstallCrashRollback' = false,
    everSecondWorkerRefused' = false,
    everIdbFallbackPreserved' = false,
  }

  // Open or reopen the room on the fallback `idb-strict` backend (main thread, unsupported browser,
  // or existing IDB room). Never allowed once OPFS state exists for this room.
  action openIdbRoom: bool = all {
    not(opfsExists),
    sahHolders == Set(),
    not(txActive),
    idbExists' = true,
    opfsExists' = opfsExists,
    activeBackend' = "idb-strict",
    sahHolders' = sahHolders,
    committedGen' = committedGen,
    committedIssuanceSeq' = committedIssuanceSeq,
    committedJournalSeq' = committedJournalSeq,
    controlRev' = controlRev,
    aheBegunEpoch' = aheBegunEpoch,
    ahePromotedEpoch' = ahePromotedEpoch,
    aheCompletedEpoch' = aheCompletedEpoch,
    genState' = genState,
    txActive' = txActive,
    txKind' = txKind,
    txWorker' = txWorker,
    txGen' = txGen,
    txStep' = txStep,
    everUnflushedCommit' = everUnflushedCommit,
    everOpfsAtomicCommit' = everOpfsAtomicCommit,
    everCoalescedMemberInstallCommit' = everCoalescedMemberInstallCommit,
    everWorkerCrashRollback' = everWorkerCrashRollback,
    everMemberInstallCrashRollback' = everMemberInstallCrashRollback,
    everSecondWorkerRefused' = everSecondWorkerRefused,
    everIdbFallbackPreserved' = true,
  }

  // DedicatedWorker `w` opens the room on `opfs-sqlite-strict` via exclusive `opfs-sahpool`.
  // Fixed mode enforces both single-writer exclusion (`sahHolders == Set()`) and split-brain
  // prevention (`not(idbExists)`).
  action openOpfsWorker(w: int, mode: str): bool = all {
    WORKERS.contains(w),
    not(sahHolders.contains(w)),
    not(txActive),
    (not(idbExists) or mode == "splitBrainBackend"),
    (sahHolders == Set() or mode == "dualWorkerHandle"),
    idbExists' = idbExists,
    opfsExists' = true,
    activeBackend' = "opfs-sqlite-strict",
    sahHolders' = sahHolders.union(Set(w)),
    committedGen' = committedGen,
    committedIssuanceSeq' = committedIssuanceSeq,
    committedJournalSeq' = committedJournalSeq,
    controlRev' = controlRev,
    aheBegunEpoch' = aheBegunEpoch,
    ahePromotedEpoch' = ahePromotedEpoch,
    aheCompletedEpoch' = aheCompletedEpoch,
    genState' = genState,
    txActive' = txActive,
    txKind' = txKind,
    txWorker' = txWorker,
    txGen' = txGen,
    txStep' = txStep,
    everUnflushedCommit' = everUnflushedCommit,
    everOpfsAtomicCommit' = everOpfsAtomicCommit,
    everCoalescedMemberInstallCommit' = everCoalescedMemberInstallCommit,
    everWorkerCrashRollback' = everWorkerCrashRollback,
    everMemberInstallCrashRollback' = everMemberInstallCrashRollback,
    everSecondWorkerRefused' = everSecondWorkerRefused,
    everIdbFallbackPreserved' = everIdbFallbackPreserved,
  }

  // A second worker attempts to open the room while `sahHolders` is already held:
  // `createSyncAccessHandle()` refuses fail-closed with NoModificationAllowedError / busy lock.
  action refuseSecondWorker(w: int): bool = all {
    WORKERS.contains(w),
    opfsExists,
    sahHolders != Set(),
    not(sahHolders.contains(w)),
    idbExists' = idbExists,
    opfsExists' = opfsExists,
    activeBackend' = activeBackend,
    sahHolders' = sahHolders,
    committedGen' = committedGen,
    committedIssuanceSeq' = committedIssuanceSeq,
    committedJournalSeq' = committedJournalSeq,
    controlRev' = controlRev,
    aheBegunEpoch' = aheBegunEpoch,
    ahePromotedEpoch' = ahePromotedEpoch,
    aheCompletedEpoch' = aheCompletedEpoch,
    genState' = genState,
    txActive' = txActive,
    txKind' = txKind,
    txWorker' = txWorker,
    txGen' = txGen,
    txStep' = txStep,
    everUnflushedCommit' = everUnflushedCommit,
    everOpfsAtomicCommit' = everOpfsAtomicCommit,
    everCoalescedMemberInstallCommit' = everCoalescedMemberInstallCommit,
    everWorkerCrashRollback' = everWorkerCrashRollback,
    everMemberInstallCrashRollback' = everMemberInstallCrashRollback,
    everSecondWorkerRefused' = true,
    everIdbFallbackPreserved' = everIdbFallbackPreserved,
  }

  // Cleanly close worker `w`'s OPFS SyncAccessHandle when no transaction is open.
  action closeOpfsWorker(w: int): bool = all {
    WORKERS.contains(w),
    sahHolders.contains(w),
    not(txActive) or txWorker != w,
    idbExists' = idbExists,
    opfsExists' = opfsExists,
    activeBackend' = activeBackend,
    sahHolders' = sahHolders.exclude(Set(w)),
    committedGen' = committedGen,
    committedIssuanceSeq' = committedIssuanceSeq,
    committedJournalSeq' = committedJournalSeq,
    controlRev' = controlRev,
    aheBegunEpoch' = aheBegunEpoch,
    ahePromotedEpoch' = ahePromotedEpoch,
    aheCompletedEpoch' = aheCompletedEpoch,
    genState' = genState,
    txActive' = txActive,
    txKind' = txKind,
    txWorker' = txWorker,
    txGen' = txGen,
    txStep' = txStep,
    everUnflushedCommit' = everUnflushedCommit,
    everOpfsAtomicCommit' = everOpfsAtomicCommit,
    everCoalescedMemberInstallCommit' = everCoalescedMemberInstallCommit,
    everWorkerCrashRollback' = everWorkerCrashRollback,
    everMemberInstallCrashRollback' = everMemberInstallCrashRollback,
    everSecondWorkerRefused' = everSecondWorkerRefused,
    everIdbFallbackPreserved' = everIdbFallbackPreserved,
  }

  // Start one atomic `BEGIN IMMEDIATE` transaction on the exclusive OPFS SQLite handle.
  action beginImmediateTx(w: int): bool = all {
    WORKERS.contains(w),
    opfsExists,
    activeBackend == "opfs-sqlite-strict",
    sahHolders.contains(w),
    not(txActive),
    committedIssuanceSeq < MAX_COMMIT,
    idbExists' = idbExists,
    opfsExists' = opfsExists,
    activeBackend' = activeBackend,
    sahHolders' = sahHolders,
    committedGen' = committedGen,
    committedIssuanceSeq' = committedIssuanceSeq,
    committedJournalSeq' = committedJournalSeq,
    controlRev' = controlRev,
    aheBegunEpoch' = aheBegunEpoch,
    ahePromotedEpoch' = ahePromotedEpoch,
    aheCompletedEpoch' = aheCompletedEpoch,
    genState' = genState,
    txActive' = true,
    txKind' = "ordinary",
    txWorker' = w,
    txGen' = committedIssuanceSeq + 1,
    txStep' = 1,
    everUnflushedCommit' = everUnflushedCommit,
    everOpfsAtomicCommit' = everOpfsAtomicCommit,
    everCoalescedMemberInstallCommit' = everCoalescedMemberInstallCommit,
    everWorkerCrashRollback' = everWorkerCrashRollback,
    everMemberInstallCrashRollback' = everMemberInstallCrashRollback,
    everSecondWorkerRefused' = everSecondWorkerRefused,
    everIdbFallbackPreserved' = everIdbFallbackPreserved,
  }

  // Start one coalesced AHE staged-generation atomic `BEGIN IMMEDIATE` barrier on the exclusive
  // OPFS SQLite handle (`beginGeneration + putCachedBlob + promoteReference + completeGeneration`
  // + retirement control revision advance inside ONE flushed commit, matching
  // `AHE_STAGED_GENERATION_BATCH_SYMBOL`).
  action beginMemberInstallBatch(w: int): bool = all {
    WORKERS.contains(w),
    opfsExists,
    activeBackend == "opfs-sqlite-strict",
    sahHolders.contains(w),
    not(txActive),
    committedGen < MAX_COMMIT,
    idbExists' = idbExists,
    opfsExists' = opfsExists,
    activeBackend' = activeBackend,
    sahHolders' = sahHolders,
    committedGen' = committedGen,
    committedIssuanceSeq' = committedIssuanceSeq,
    committedJournalSeq' = committedJournalSeq,
    controlRev' = controlRev,
    aheBegunEpoch' = aheBegunEpoch,
    ahePromotedEpoch' = ahePromotedEpoch,
    aheCompletedEpoch' = aheCompletedEpoch,
    genState' = genState,
    txActive' = true,
    txKind' = "member-install",
    txWorker' = w,
    txGen' = committedGen + 1,
    txStep' = 1,
    everUnflushedCommit' = everUnflushedCommit,
    everOpfsAtomicCommit' = everOpfsAtomicCommit,
    everCoalescedMemberInstallCommit' = everCoalescedMemberInstallCommit,
    everWorkerCrashRollback' = everWorkerCrashRollback,
    everMemberInstallCrashRollback' = everMemberInstallCrashRollback,
    everSecondWorkerRefused' = everSecondWorkerRefused,
    everIdbFallbackPreserved' = everIdbFallbackPreserved,
  }

  // Advance in-transaction work (durable state remains untouched until flushed COMMIT in fixed mode):
  //   1 -> 2: stage AHE generation record (`beginGeneration`) & cached blobs (`putCachedBlob`)
  //   2 -> 3: promote closure references (`promoteReference`), complete generation (`completeGeneration`) & advance control revision
  //   3 -> 4: synchronous `FileSystemSyncAccessHandle.flush()` (`PRAGMA synchronous=FULL`, `PERSIST`)
  action stageTxStep(mode: str): bool = all {
    txActive,
    txStep >= 1 and txStep < 4,
    idbExists' = idbExists,
    opfsExists' = opfsExists,
    activeBackend' = activeBackend,
    sahHolders' = sahHolders,
    committedGen' = committedGen,
    committedIssuanceSeq' =
      if (mode == "halfStagedCrash" and txKind == "ordinary" and txStep == 1)
        txGen
      else
        committedIssuanceSeq,
    committedJournalSeq' = committedJournalSeq,
    controlRev' = controlRev,
    aheBegunEpoch' =
      if (mode == "partialMemberInstall" and txKind == "member-install" and txStep == 1)
        txGen
      else
        aheBegunEpoch,
    ahePromotedEpoch' = ahePromotedEpoch,
    aheCompletedEpoch' = aheCompletedEpoch,
    genState' =
      if (mode == "halfStagedCrash" and txKind == "member-install" and txStep == 1)
        genState.set(txGen, "staged")
      else
        genState,
    txActive' = txActive,
    txKind' = txKind,
    txWorker' = txWorker,
    txGen' = txGen,
    txStep' = txStep + 1,
    everUnflushedCommit' = everUnflushedCommit,
    everOpfsAtomicCommit' = everOpfsAtomicCommit,
    everCoalescedMemberInstallCommit' = everCoalescedMemberInstallCommit,
    everWorkerCrashRollback' = everWorkerCrashRollback,
    everMemberInstallCrashRollback' = everMemberInstallCrashRollback,
    everSecondWorkerRefused' = everSecondWorkerRefused,
    everIdbFallbackPreserved' = everIdbFallbackPreserved,
  }

  // Atomically commit the flushed `BEGIN IMMEDIATE` transaction (ordinary or coalesced
  // `member-install` barrier).
  // In fixed mode, commit is only enabled at `txStep == 4` (after `SyncAccessHandle.flush()`).
  // In `unflushedCommit` mutant mode, commit may fire at `txStep == 3` without flushing.
  action commitTx(mode: str): bool = all {
    txActive,
    (txStep == 4 or (mode == "unflushedCommit" and txStep == 3)),
    idbExists' = idbExists,
    opfsExists' = opfsExists,
    activeBackend' = activeBackend,
    sahHolders' = sahHolders,
    committedGen' = if (txKind == "member-install") txGen else committedGen,
    committedIssuanceSeq' = if (txKind == "ordinary") txGen else committedIssuanceSeq,
    committedJournalSeq' = if (txKind == "ordinary") txGen else committedJournalSeq,
    controlRev' = controlRev + 1,
    aheBegunEpoch' = if (txKind == "member-install") txGen else aheBegunEpoch,
    ahePromotedEpoch' = if (txKind == "member-install") txGen else ahePromotedEpoch,
    aheCompletedEpoch' = if (txKind == "member-install") txGen else aheCompletedEpoch,
    genState' = if (txKind == "member-install") genState.set(txGen, "complete") else genState,
    txActive' = false,
    txKind' = "none",
    txWorker' = 0,
    txGen' = 0,
    txStep' = 0,
    everUnflushedCommit' = if (txStep < 4) true else everUnflushedCommit,
    everOpfsAtomicCommit' = true,
    everCoalescedMemberInstallCommit' =
      if (txKind == "member-install") true else everCoalescedMemberInstallCommit,
    everWorkerCrashRollback' = everWorkerCrashRollback,
    everMemberInstallCrashRollback' = everMemberInstallCrashRollback,
    everSecondWorkerRefused' = everSecondWorkerRefused,
    everIdbFallbackPreserved' = everIdbFallbackPreserved,
  }

  // Abrupt worker termination / browser tab kill: OS releases `SyncAccessHandle` and SQLite
  // rollback journal discards all uncommitted writes cleanly on reopen (leaving prior epoch
  // 100% intact for both ordinary and coalesced `member-install` transactions).
  action workerCrash(w: int): bool = all {
    WORKERS.contains(w),
    sahHolders.contains(w),
    idbExists' = idbExists,
    opfsExists' = opfsExists,
    activeBackend' = activeBackend,
    sahHolders' = sahHolders.exclude(Set(w)),
    committedGen' = committedGen,
    committedIssuanceSeq' = committedIssuanceSeq,
    committedJournalSeq' = committedJournalSeq,
    controlRev' = controlRev,
    aheBegunEpoch' = aheBegunEpoch,
    ahePromotedEpoch' = ahePromotedEpoch,
    aheCompletedEpoch' = aheCompletedEpoch,
    genState' = genState,
    txActive' = if (txActive and txWorker == w) false else txActive,
    txKind' = if (txActive and txWorker == w) "none" else txKind,
    txWorker' = if (txActive and txWorker == w) 0 else txWorker,
    txGen' = if (txActive and txWorker == w) 0 else txGen,
    txStep' = if (txActive and txWorker == w) 0 else txStep,
    everUnflushedCommit' = everUnflushedCommit,
    everOpfsAtomicCommit' = everOpfsAtomicCommit,
    everCoalescedMemberInstallCommit' = everCoalescedMemberInstallCommit,
    everWorkerCrashRollback' = if (txActive and txWorker == w) true else everWorkerCrashRollback,
    everMemberInstallCrashRollback' =
      if (txActive and txWorker == w and txKind == "member-install") true
      else everMemberInstallCrashRollback,
    everSecondWorkerRefused' = everSecondWorkerRefused,
    everIdbFallbackPreserved' = everIdbFallbackPreserved,
  }

  action stepWithMode(mode: str): bool = any {
    openIdbRoom,
    nondet w = WORKERS.oneOf()
    openOpfsWorker(w, mode),
    nondet w = WORKERS.oneOf()
    refuseSecondWorker(w),
    nondet w = WORKERS.oneOf()
    closeOpfsWorker(w),
    nondet w = WORKERS.oneOf()
    beginImmediateTx(w),
    nondet w = WORKERS.oneOf()
    beginMemberInstallBatch(w),
    stageTxStep(mode),
    commitTx(mode),
    nondet w = WORKERS.oneOf()
    workerCrash(w),
  }

  // Fixed (production) transition relation.
  action step = stepWithMode("fixed")

  // Negative-control mutant transition relations (each must violate its target invariant).
  action stepDualWorkerHandleMutant = stepWithMode("dualWorkerHandle")
  action stepUnflushedCommitMutant = stepWithMode("unflushedCommit")
  action stepSplitBrainBackendMutant = stepWithMode("splitBrainBackend")
  action stepHalfStagedCrashMutant = stepWithMode("halfStagedCrash")
  action stepPartialMemberInstallMutant = stepWithMode("partialMemberInstall")

  // Core safety invariants.
  val invExclusiveSahpoolLock: bool = sahHolders.size() <= 1

  val invStrictFlushDurability: bool = not(everUnflushedCommit)

  val invNoSplitBrainBackend: bool = and {
    not(idbExists and opfsExists),
    idbExists implies (activeBackend == "idb-strict"),
    opfsExists implies (activeBackend == "opfs-sqlite-strict"),
    (not(idbExists) and not(opfsExists)) implies (activeBackend == "none"),
  }

  val invAtomicSingleCommit: bool = and {
    committedIssuanceSeq == committedJournalSeq,
    controlRev == committedIssuanceSeq + committedGen,
    GENS.forall(g =>
      if (g <= committedGen) genState.get(g) == "complete"
      else genState.get(g) == "none"
    ),
  }

  val invCoalescedMemberInstallAtomic: bool = and {
    aheBegunEpoch == committedGen,
    ahePromotedEpoch == committedGen,
    aheCompletedEpoch == committedGen,
  }

  val safety: bool = and {
    invExclusiveSahpoolLock,
    invStrictFlushDurability,
    invNoSplitBrainBackend,
    invAtomicSingleCommit,
    invCoalescedMemberInstallAtomic,
  }

  // Inductive invariant proved unboundedly by Apalache (`inductiveSafety => safety`).
  val inductiveSafety: bool = and {
    idbExists.in(Bool),
    opfsExists.in(Bool),
    BACKENDS.contains(activeBackend),
    sahHolders.in(WORKERS.powerset()),
    committedGen.in(0.to(MAX_COMMIT)),
    committedIssuanceSeq.in(0.to(MAX_COMMIT)),
    committedJournalSeq == committedIssuanceSeq,
    controlRev == committedIssuanceSeq + committedGen,
    aheBegunEpoch == committedGen,
    ahePromotedEpoch == committedGen,
    aheCompletedEpoch == committedGen,
    genState == GENS.mapBy(g => if (g <= committedGen) "complete" else "none"),
    txActive.in(Bool),
    TX_KINDS.contains(txKind),
    txWorker.in(0.to(2)),
    txGen == (
      if (not(txActive)) 0
      else if (txKind == "ordinary") committedIssuanceSeq + 1
      else committedGen + 1
    ),
    txStep.in(0.to(4)),
    everUnflushedCommit == false,
    everOpfsAtomicCommit.in(Bool),
    everCoalescedMemberInstallCommit.in(Bool),
    everWorkerCrashRollback.in(Bool),
    everMemberInstallCrashRollback.in(Bool),
    everSecondWorkerRefused.in(Bool),
    everIdbFallbackPreserved.in(Bool),
    not(opfsExists) implies (
      committedGen == 0 and
      committedIssuanceSeq == 0 and
      committedJournalSeq == 0 and
      controlRev == 0 and
      sahHolders == Set() and
      not(txActive)
    ),
    txActive implies (
      opfsExists and
      activeBackend == "opfs-sqlite-strict" and
      sahHolders.contains(txWorker) and
      GENS.contains(txGen) and
      Set("ordinary", "member-install").contains(txKind) and
      Set(1, 2, 3, 4).contains(txStep)
    ),
    not(txActive) implies (
      txKind == "none" and
      txWorker == 0 and
      txGen == 0 and
      txStep == 0
    ),
    safety,
  }

  // Non-vacuity witnesses.
  val reachedOpfsAtomicCommit: bool = everOpfsAtomicCommit
  val reachedCoalescedMemberInstallCommit: bool = everCoalescedMemberInstallCommit
  val reachedWorkerCrashRollback: bool = everWorkerCrashRollback
  val reachedMemberInstallCrashRollback: bool = everMemberInstallCrashRollback
  val reachedSecondWorkerRefused: bool = everSecondWorkerRefused
  val reachedIdbFallbackPreserved: bool = everIdbFallbackPreserved

  // Deterministic unit tests.
  run opfsAtomicCommitTest =
    init
      .then(openOpfsWorker(1, "fixed"))
      .then(beginImmediateTx(1))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(commitTx("fixed"))
      .then(closeOpfsWorker(1))
      .expect(
        committedGen == 0 and
        committedIssuanceSeq == 1 and
        committedJournalSeq == 1 and
        controlRev == 1 and
        aheBegunEpoch == 0 and
        ahePromotedEpoch == 0 and
        aheCompletedEpoch == 0 and
        everOpfsAtomicCommit and
        safety and
        inductiveSafety
      )

  run memberInstallCoalescedCommitTest =
    init
      .then(openOpfsWorker(1, "fixed"))
      .then(beginMemberInstallBatch(1))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(commitTx("fixed"))
      .then(beginImmediateTx(1))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(commitTx("fixed"))
      .then(closeOpfsWorker(1))
      .expect(
        committedGen == 1 and
        committedIssuanceSeq == 1 and
        committedJournalSeq == 1 and
        aheBegunEpoch == 1 and
        ahePromotedEpoch == 1 and
        aheCompletedEpoch == 1 and
        controlRev == 2 and
        everCoalescedMemberInstallCommit and
        safety and
        inductiveSafety
      )

  run memberInstallCrashRollbackTest =
    init
      .then(openOpfsWorker(1, "fixed"))
      .then(beginMemberInstallBatch(1))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(workerCrash(1))
      .then(openOpfsWorker(2, "fixed"))
      .then(beginMemberInstallBatch(2))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(commitTx("fixed"))
      .expect(
        committedGen == 1 and
        aheBegunEpoch == 1 and
        ahePromotedEpoch == 1 and
        aheCompletedEpoch == 1 and
        everMemberInstallCrashRollback and
        everCoalescedMemberInstallCommit and
        safety and
        inductiveSafety
      )

  run workerCrashRollbackAndHandoverTest =
    init
      .then(openOpfsWorker(1, "fixed"))
      .then(refuseSecondWorker(2))
      .then(beginImmediateTx(1))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(workerCrash(1))
      .then(openOpfsWorker(2, "fixed"))
      .then(beginImmediateTx(2))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(stageTxStep("fixed"))
      .then(commitTx("fixed"))
      .expect(
        committedIssuanceSeq == 1 and
        committedJournalSeq == 1 and
        committedGen == 0 and
        everSecondWorkerRefused and
        everWorkerCrashRollback and
        everOpfsAtomicCommit and
        safety and
        inductiveSafety
      )

  run idbFallbackPreservedTest =
    init
      .then(openIdbRoom)
      .expect(idbExists and not(opfsExists) and activeBackend == "idb-strict" and everIdbFallbackPreserved and safety and inductiveSafety)

  run dualWorkerHandleViolatesTest =
    init
      .then(openOpfsWorker(1, "dualWorkerHandle"))
      .then(openOpfsWorker(2, "dualWorkerHandle"))
      .expect(sahHolders.size() == 2 and not(invExclusiveSahpoolLock))

  run unflushedCommitViolatesTest =
    init
      .then(openOpfsWorker(1, "unflushedCommit"))
      .then(beginImmediateTx(1))
      .then(stageTxStep("unflushedCommit"))
      .then(stageTxStep("unflushedCommit"))
      .then(commitTx("unflushedCommit"))
      .expect(everUnflushedCommit and not(invStrictFlushDurability))

  run splitBrainBackendViolatesTest =
    init
      .then(openIdbRoom)
      .then(openOpfsWorker(1, "splitBrainBackend"))
      .expect(idbExists and opfsExists and not(invNoSplitBrainBackend))

  run halfStagedCrashViolatesTest =
    init
      .then(openOpfsWorker(1, "halfStagedCrash"))
      .then(beginImmediateTx(1))
      .then(stageTxStep("halfStagedCrash"))
      .then(workerCrash(1))
      .expect(committedIssuanceSeq == 1 and committedJournalSeq == 0 and not(invAtomicSingleCommit))

  run partialMemberInstallViolatesTest =
    init
      .then(openOpfsWorker(1, "partialMemberInstall"))
      .then(beginMemberInstallBatch(1))
      .then(stageTxStep("partialMemberInstall"))
      .then(workerCrash(1))
      .expect(
        committedGen == 0 and
        aheBegunEpoch == 1 and
        ahePromotedEpoch == 0 and
        aheCompletedEpoch == 0 and
        not(invCoalescedMemberInstallAtomic)
      )
}
