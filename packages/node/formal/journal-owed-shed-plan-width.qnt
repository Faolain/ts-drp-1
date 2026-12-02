// MODEL (fix/to-split-owed-shed-plan-width): the single-epoch plan bound measures an issue's own journal rows
// over the capture as the issue's shed leaves it.
//
// Observed: cand/int7-c5 (93ee9e8ad), tests/track-o-room-retention-split.test.ts, creator, "kill right after the
// transaction carrying signing-evidence #1" (and signing-summary #1): after the reopen the epoch-6 issue failed with
// "creator issuance maintenance prefix sizing is unavailable: MAINTENANCE_JOURNAL_POSTIMAGE_NOT_GROWN:18224:16641".
// Bisected to cb78ab115 (track 50 candidate B); its parent passes.
//
// Facts taken from the code:
//   - Candidate B: acknowledging a completed journal drain keeps the journal image and leaves the drained closed
//     scopes owed in the control (owedScopes, at most LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX = 7). The next genuine
//     mutation (an issue's append) sheds every owed scope's closed membership witness in the same write
//     (journalRetirementMutationShedScopes; journalFutureAppendPostimageWidths forecasts the same edit in afterLocal).
//   - closedJournalCurrentEpochPlanWidthForSizing (readiness and the template evaluator) measures the issue's own rows
//     as the postimage's growth: afterLocal's canonical row bytes minus the capture's. It refuses a growth <= 0
//     (MAINTENANCE_JOURNAL_POSTIMAGE_NOT_GROWN) and charges a received row that growth as its exact native frame.
//   - A witness is a closed epoch's membership (packed vertex digests, local witnesses): KBs. An issue's local row is
//     ~150 B; a received row ~1.1 KB.
//
// Abstraction: one room's journal as byte counts. `rows` is everything but the closed witnesses; `kept` the witnesses
// of closed scopes not yet drained; `owed` the witnesses of drained scopes an acknowledgement left owed. Every issue
// captures the journal as it is (a current capture) and appends one row of `a` bytes.
//
// Variants (`mode`):
//   pre   (cb78ab115 .. 93ee9e8ad) growth = afterLocal - capture: the shed is netted out of the issue's own row.
//   fix   growth = afterLocal - (capture - shed) (journalMutationShedWitnessBytes): the issue's own bytes.
//
// Invariants:
//   neverRefused    a current capture's issue is never refused by the plan bound (pre: violated when the owed
//                   witnesses outweigh the row: the track-o failure);
//   chargedExactly  an admitted issue's own row is charged its real bytes, never fewer (pre: violated when a smaller
//                   owed witness is netted out of a received row: an undersized plan bound, G22);
//   safety = both.
// Witness (violated = reachable): neverShrank, an issue whose real postimage is smaller than its capture.
//
// Commands (packages/node/formal; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH):
//   quint typecheck journal-owed-shed-plan-width.qnt
//   quint test journal-owed-shed-plan-width.qnt --main=journalOwedShedPlanWidth --match 'Test$'
//   quint run journal-owed-shed-plan-width.qnt --main=journalOwedShedPlanWidth --init init --step step \
//     --invariant safety --max-samples 20000 --max-steps 12 --seed 7                                 # [ok]
//   quint run ... --init init ... --invariant neverShrank                                          # violation (witness)
//   quint run ... --init initPreFix ... --invariant neverRefused                                   # violation
//   quint run ... --init initPreFix ... --invariant chargedExactly                                 # violation
//   quint verify journal-owed-shed-plan-width.qnt --main=journalOwedShedPlanWidth --init init --step step \
//     --backend apalache --apalache-version=0.56.1 --max-steps=6 --invariants safety                # [ok]
//   quint verify ... --init initPreFix ... --invariants neverRefused                               # violation
module journalOwedShedPlanWidth {
  pure val MAX_OWED = 7                 // LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX
  pure val MAX_CLOSED = 7               // closed scopes the model keeps (bounds the state)
  pure val WITNESS = Set(40, 1600, 2048)
  pure val APPEND = Set(150, 1105)      // a local row; a received row

  var mode: str
  var rows: int                         // journal bytes other than closed witnesses
  var kept: List[int]                   // witnesses of closed scopes still kept (not drained)
  var owed: List[int]                   // witnesses of drained scopes an acknowledgement left owed
  var refused: bool                     // a current capture's issue was refused (NOT_GROWN)
  var undercharged: bool                // an admitted issue's own row was charged fewer bytes than it has
  var shrank: bool                      // ghost: an issue's real postimage was smaller than its capture

  pure def total(l: List[int]): int = l.foldl(0, (acc, x) => acc + x)

  action start(m: str): bool = all {
    mode' = m, rows' = 1000, kept' = List(), owed' = List(), refused' = false, undercharged' = false, shrank' = false,
  }
  action init = start("fix")
  action initPreFix = start("pre")

  // An epoch closes: its scope keeps its closed membership witness of `w` bytes.
  action closeWith(w: int): bool = all {
    kept.length() + owed.length() < MAX_CLOSED,
    kept' = kept.append(w),
    mode' = mode, rows' = rows, owed' = owed, refused' = refused, undercharged' = undercharged, shrank' = shrank,
  }

  // A lull drains the oldest kept scope and acknowledges the completed drain (candidate B): the image is unchanged,
  // the scope is owed. (Its drained entries leave `rows`; the next issue captures after that, so they do not matter.)
  action acknowledge: bool = all {
    kept.length() > 0, owed.length() < MAX_OWED,
    owed' = owed.append(kept.head()), kept' = kept.tail(),
    mode' = mode, rows' = rows, refused' = refused, undercharged' = undercharged, shrank' = shrank,
  }

  // The creator's issue: it captures the journal, the plan bound sizes its row from afterLocal, and the admitted
  // append sheds every owed witness while it adds its row.
  action issueWith(a: int): bool = all {
    not(refused),
    val capture = rows + total(kept) + total(owed)
    val shed = total(owed)
    val after = capture - shed + a
    val growth = if (mode == "fix") after - (capture - shed) else after - capture
    if (growth <= 0) all {
      refused' = true,
      mode' = mode, rows' = rows, kept' = kept, owed' = owed, undercharged' = undercharged, shrank' = shrank,
    } else all {
      undercharged' = (undercharged or growth < a),
      shrank' = (shrank or after < capture),
      rows' = rows + a, owed' = List(),
      mode' = mode, kept' = kept, refused' = refused,
    },
  }

  action step = any {
    nondet w = WITNESS.oneOf()
    closeWith(w),
    acknowledge,
    nondet a = APPEND.oneOf()
    issueWith(a),
  }

  val neverRefused = not(refused)
  val chargedExactly = not(undercharged)
  val safety = neverRefused and chargedExactly

  // Witness (violated = reachable): an issue whose real postimage shrank.
  val neverShrank = not(shrank)

  // The track-o shape: a 2 KB closed witness drained and acknowledged, then a local issue. The fix admits it and
  // charges its own row; before the fix the plan bound refuses it.
  run fixAdmitsShrinkingIssueTest = start("fix").then(closeWith(2048)).then(acknowledge).then(issueWith(150))
    .then(all { assert(not(refused) and not(undercharged) and shrank and owed.length() == 0), closeWith(40) })
  run preFixRefusesShrinkingIssueTest = start("pre").then(closeWith(2048)).then(acknowledge).then(issueWith(150))
    .then(all { assert(refused and not(neverRefused)), closeWith(40) })
  // A small owed witness does not refuse a received row before the fix, but the row is charged fewer bytes.
  run preFixUnderchargesReceivedTest = start("pre").then(closeWith(40)).then(acknowledge).then(issueWith(1105))
    .then(all { assert(not(refused) and undercharged and not(chargedExactly)), closeWith(40) })
  // Nothing owed (before candidate B's acknowledgement, or a kept witness): the two measures agree.
  run noOwedAgreesTest = start("pre").then(closeWith(2048)).then(issueWith(150))
    .then(all { assert(not(refused) and not(undercharged) and not(shrank)), closeWith(40) })
}
