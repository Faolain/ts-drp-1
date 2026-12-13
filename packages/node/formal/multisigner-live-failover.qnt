// Phase 5 Multi-Signer / BFT Live Room Sealing & Leader Failover formal model.
//
// Models a live multi-signer BFT room (N=4 signers {0,1,2,3}, q=3, f=1) plus a
// non-signer writer/observer peer (peer 4) sealing across multiple epochs
// (0 -> 1 -> 2) with real view/round-change pacemaker failover when the primary
// leader (Signer 0 / original Creator) stalls or crashes mid-epoch, Byzantine
// equivocation containment under f < N/3, and post-crash catch-up on reopen.
//
// Invariants (all proved inductively for all depths via `inductiveSafety`):
//   noConflictingPrepareQc          - at most one cut value can obtain a PrepareQC in any (epoch, view);
//   noConflictingCommitQc           - at most one cut value can obtain a CommitQC across ALL views of an epoch;
//   lockRespectsCommitQc            - once a CommitQC forms at view r for value v, no higher view r' > r
//                                     can form a PrepareQC for any conflicting value v' != v;
//   epochChainVerifiedAndConvergent - every installed epoch is backed by a verified q-of-N CommitQC,
//                                     no peer skips or forges an epoch, and peers at any installed epoch
//                                     agree on the exact committed cut history.
//
// Negative-control mutants (each violated in both PR simulation and Nightly Apalache):
//   subQuorumQc            - assembles a QC / NewRoundCert with q-1 = 2 votes instead of q = 3;
//   skipLockOnViewChange   - honest signer ignores its prepare lock on view change and votes for conflicting value;
//   allowEquivocatingVote  - honest signer overwrites its prepare vote slot in the same (epoch, view);
//   installWithoutCommitQc - peer installs a successor epoch directly from a PrepareQC without CommitQC.
module multisignerLiveFailover {
  pure val SIGNERS = Set(0, 1, 2, 3)
  pure val SIGNERS_LIST = [0, 1, 2, 3]
  pure val PEERS = Set(0, 1, 2, 3, 4)
  pure val EPOCHS = Set(0, 1, 2)
  pure val MAX_EPOCH = 2
  pure val VIEWS = Set(0, 1, 2)
  pure val MAX_VIEW = 2
  pure val VALUES = Set(1, 2)
  pure val NONE = 0
  pure val VAL_OR_NONE = Set(0, 1, 2)
  pure val VIEW_OR_NONE = Set(-1, 0, 1, 2)
  pure val QC_COUNTS = Set(0, 1, 2, 3, 4)
  pure val QUORUM = 3

  pure val FAULT_NONE = 0
  pure val FAULT_CRASH_LEADER0 = 1
  pure val FAULT_BYZ_SIGNER3 = 2

  var curEpoch: int
  var committedCut: int -> int
  var commitQcSigners: int -> int
  var peerInstalledEpoch: int -> int
  var peerCutHistory: int -> int -> int

  var faultMode: int
  var crashed0: bool
  var everFailedOver: bool
  var everCaughtUpAfterCrash: bool
  var everByzEquivocated: bool

  var enteredView: int -> int
  var lockedView: int -> int
  var lockedVal: int -> int
  var prepVoted: int -> int -> int
  var commitVoted: int -> int -> int
  var byzPrepBoth: int -> bool
  var byzCommitBoth: int -> bool
  var prepQcFormed: int -> int -> bool
  var commitQcFormed: int -> int -> bool
  var rcSent: int -> int -> bool
  var rcHighView: int -> int -> int
  var rcHighVal: int -> int -> int
  var proposalVal: int -> int

  pure def otherVal(v: int): int =
    if (v == 1) 2 else 1

  pure def leaderFor(v: int): int =
    if (v == 0) 0 else if (v == 1) 1 else 2

  pure def isByzSigner(s: int, fm: int): bool =
    (fm == FAULT_BYZ_SIGNER3 and s == 3)

  pure def isHonestSigner(s: int, fm: int): bool =
    (SIGNERS.contains(s) and not(isByzSigner(s, fm)))

  pure def signerVotedPrep(
    v: int,
    s: int,
    valId: int,
    pv: int -> int -> int,
    bpb: int -> bool,
    fm: int
  ): bool =
    (pv.get(v).get(s) == valId or (isByzSigner(s, fm) and bpb.get(v)))

  pure def signerVotedCommit(
    v: int,
    s: int,
    valId: int,
    cv: int -> int -> int,
    bcb: int -> bool,
    fm: int
  ): bool =
    (cv.get(v).get(s) == valId or (isByzSigner(s, fm) and bcb.get(v)))

  pure def prepVoteCount(
    v: int,
    valId: int,
    pv: int -> int -> int,
    bpb: int -> bool,
    fm: int
  ): int =
    SIGNERS_LIST.foldl(0, (acc, s) =>
      if (signerVotedPrep(v, s, valId, pv, bpb, fm)) acc + 1 else acc
    )

  pure def commitVoteCount(
    v: int,
    valId: int,
    cv: int -> int -> int,
    bcb: int -> bool,
    fm: int
  ): int =
    SIGNERS_LIST.foldl(0, (acc, s) =>
      if (signerVotedCommit(v, s, valId, cv, bcb, fm)) acc + 1 else acc
    )

  pure def rcCount(v: int, rs: int -> int -> bool): int =
    SIGNERS_LIST.foldl(0, (acc, s) =>
      if (rs.get(v).get(s)) acc + 1 else acc
    )

  pure def hasPrepQcThrough(
    loExclusive: int,
    hiInclusive: int,
    valId: int,
    pqc: int -> int -> bool
  ): bool =
    VIEWS.exists(m => m > loExclusive and m <= hiInclusive and pqc.get(m).get(valId))

  def canSignerPrepare(s: int, v: int, valId: int, mode: str): bool =
    not(s == 0 and crashed0) and
    v >= enteredView.get(s) and
    (not(prepQcFormed.get(v).get(valId)) or mode == "allowEquivocatingVote") and
    (proposalVal.get(v) == valId or mode == "allowEquivocatingVote") and
    (prepVoted.get(v).get(s) == NONE or (
      mode == "allowEquivocatingVote" and prepVoted.get(v).get(s) != valId
    )) and
    (
      mode == "skipLockOnViewChange" or
      lockedView.get(s) == -1 or
      lockedVal.get(s) == valId or
      hasPrepQcThrough(lockedView.get(s), v - 1, valId, prepQcFormed)
    )

  def canSignerCommit(s: int, v: int, valId: int): bool =
    not(s == 0 and crashed0) and
    prepQcFormed.get(v).get(valId) and
    v >= enteredView.get(s) and
    v >= lockedView.get(s) and
    commitVoted.get(v).get(s) == NONE

  action init = all {
    curEpoch' = 0,
    committedCut' = EPOCHS.mapBy(_ => NONE),
    commitQcSigners' = EPOCHS.mapBy(_ => 0),
    peerInstalledEpoch' = PEERS.mapBy(_ => 0),
    peerCutHistory' = PEERS.mapBy(_ => EPOCHS.mapBy(_ => NONE)),
    faultMode' = FAULT_NONE,
    crashed0' = false,
    everFailedOver' = false,
    everCaughtUpAfterCrash' = false,
    everByzEquivocated' = false,
    enteredView' = SIGNERS.mapBy(_ => 0),
    lockedView' = SIGNERS.mapBy(_ => -1),
    lockedVal' = SIGNERS.mapBy(_ => NONE),
    prepVoted' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => NONE)),
    commitVoted' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => NONE)),
    byzPrepBoth' = VIEWS.mapBy(_ => false),
    byzCommitBoth' = VIEWS.mapBy(_ => false),
    prepQcFormed' = VIEWS.mapBy(_ => VALUES.mapBy(_ => false)),
    commitQcFormed' = VIEWS.mapBy(_ => VALUES.mapBy(_ => false)),
    rcSent' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => false)),
    rcHighView' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => -1)),
    rcHighVal' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => NONE)),
    proposalVal' = VIEWS.mapBy(_ => NONE),
  }

  // Primary leader (Signer 0 / Creator) crashes or stalls mid-epoch (f = 1 crash fault).
  action crashLeader0: bool = all {
    faultMode == FAULT_NONE,
    not(crashed0),
    faultMode' = FAULT_CRASH_LEADER0,
    crashed0' = true,
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    enteredView' = enteredView, lockedView' = lockedView, lockedVal' = lockedVal,
    prepVoted' = prepVoted, commitVoted' = commitVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
    proposalVal' = proposalVal,
  }

  // Crashed former Leader 0 comes back online to catch up via verified CommitQCs.
  action rejoinLeader0: bool = all {
    crashed0,
    curEpoch > peerInstalledEpoch.get(0),
    crashed0' = false,
    faultMode' = faultMode,
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    enteredView' = enteredView, lockedView' = lockedView, lockedVal' = lockedVal,
    prepVoted' = prepVoted, commitVoted' = commitVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
    proposalVal' = proposalVal,
  }

  // Byzantine signer 3 equivocates by double-voting in view v (f = 1 Byzantine fault).
  action byzantineEquivocate(v: int): bool = all {
    VIEWS.contains(v),
    (faultMode == FAULT_NONE or faultMode == FAULT_BYZ_SIGNER3),
    not(byzPrepBoth.get(v) and byzCommitBoth.get(v)),
    faultMode' = FAULT_BYZ_SIGNER3,
    everByzEquivocated' = true,
    byzPrepBoth' = byzPrepBoth.set(v, true),
    byzCommitBoth' = byzCommitBoth.set(v, true),
    crashed0' = crashed0,
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    enteredView' = enteredView, lockedView' = lockedView, lockedVal' = lockedVal,
    prepVoted' = prepVoted, commitVoted' = commitVoted,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
    proposalVal' = proposalVal,
  }

  // Single-signer pacemaker round-change: live signer s advances to view v > enteredView[s].
  action sendRoundChange(s: int, v: int): bool = all {
    SIGNERS.contains(s),
    VIEWS.contains(v),
    v >= 1,
    not(s == 0 and crashed0),
    v > enteredView.get(s),
    not(rcSent.get(v).get(s)),
    enteredView' = enteredView.set(s, v),
    rcSent' = rcSent.set(v, rcSent.get(v).set(s, true)),
    rcHighView' = rcHighView.set(v, rcHighView.get(v).set(s, lockedView.get(s))),
    rcHighVal' = rcHighVal.set(v, rcHighVal.get(v).set(s, lockedVal.get(s))),
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    faultMode' = faultMode, crashed0' = crashed0,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    lockedView' = lockedView, lockedVal' = lockedVal,
    prepVoted' = prepVoted, commitVoted' = commitVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    proposalVal' = proposalVal,
  }

  // Cluster pacemaker timeout: all live signers behind view v advance together to view v.
  action pacemakerTimeout(v: int): bool = all {
    VIEWS.contains(v),
    v >= 1,
    SIGNERS.exists(s => not(s == 0 and crashed0) and v > enteredView.get(s) and not(rcSent.get(v).get(s))),
    enteredView' = SIGNERS.mapBy(s =>
      if (not(s == 0 and crashed0) and v > enteredView.get(s) and not(rcSent.get(v).get(s))) v
      else enteredView.get(s)
    ),
    rcSent' = rcSent.set(v, SIGNERS.mapBy(s =>
      if (not(s == 0 and crashed0) and v > enteredView.get(s) and not(rcSent.get(v).get(s))) true
      else rcSent.get(v).get(s)
    )),
    rcHighView' = rcHighView.set(v, SIGNERS.mapBy(s =>
      if (not(s == 0 and crashed0) and v > enteredView.get(s) and not(rcSent.get(v).get(s))) lockedView.get(s)
      else rcHighView.get(v).get(s)
    )),
    rcHighVal' = rcHighVal.set(v, SIGNERS.mapBy(s =>
      if (not(s == 0 and crashed0) and v > enteredView.get(s) and not(rcSent.get(v).get(s))) lockedVal.get(s)
      else rcHighVal.get(v).get(s)
    )),
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    faultMode' = faultMode, crashed0' = crashed0,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    lockedView' = lockedView, lockedVal' = lockedVal,
    prepVoted' = prepVoted, commitVoted' = commitVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    proposalVal' = proposalVal,
  }

  // Deterministic leader for view v proposes a cut value.
  // For v >= 1: requires q = 3 round-change messages (NewRoundCert) and enforces highest PrepareQC lock.
  action proposeCut(v: int, valId: int, mode: str): bool = all {
    VIEWS.contains(v),
    VALUES.contains(valId),
    proposalVal.get(v) == NONE,
    not(leaderFor(v) == 0 and crashed0),
    (v == 0 or (
      rcCount(v, rcSent) >= (if (mode == "subQuorumQc") QUORUM - 1 else QUORUM) and (
        mode == "skipLockOnViewChange" or
        not(SIGNERS.exists(s => rcSent.get(v).get(s) and rcHighView.get(v).get(s) >= 0)) or
        SIGNERS.exists(s =>
          rcSent.get(v).get(s) and
          rcHighView.get(v).get(s) >= 0 and
          rcHighVal.get(v).get(s) == valId and
          SIGNERS.forall(s2 =>
            not(rcSent.get(v).get(s2)) or rcHighView.get(v).get(s2) <= rcHighView.get(v).get(s)
          )
        )
      )
    )),
    proposalVal' = proposalVal.set(v, valId),
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    faultMode' = faultMode, crashed0' = crashed0,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    enteredView' = enteredView, lockedView' = lockedView, lockedVal' = lockedVal,
    prepVoted' = prepVoted, commitVoted' = commitVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
  }

  // Single-signer prepare vote.
  action castPrepareVote(s: int, v: int, valId: int, mode: str): bool = all {
    SIGNERS.contains(s),
    VIEWS.contains(v),
    VALUES.contains(valId),
    canSignerPrepare(s, v, valId, mode),
    enteredView' = enteredView.set(s, v),
    prepVoted' = prepVoted.set(v, prepVoted.get(v).set(s, valId)),
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    faultMode' = faultMode, crashed0' = crashed0,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    lockedView' = lockedView, lockedVal' = lockedVal,
    commitVoted' = commitVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
    proposalVal' = proposalVal,
  }

  // Synchronous batch prepare vote for all eligible live signers in view v.
  action liveSignersPrepare(v: int, valId: int, mode: str): bool = all {
    VIEWS.contains(v),
    VALUES.contains(valId),
    SIGNERS.exists(s => canSignerPrepare(s, v, valId, mode)),
    enteredView' = SIGNERS.mapBy(s =>
      if (canSignerPrepare(s, v, valId, mode)) v else enteredView.get(s)
    ),
    prepVoted' = prepVoted.set(v, SIGNERS.mapBy(s =>
      if (canSignerPrepare(s, v, valId, mode)) valId else prepVoted.get(v).get(s)
    )),
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    faultMode' = faultMode, crashed0' = crashed0,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    lockedView' = lockedView, lockedVal' = lockedVal,
    commitVoted' = commitVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
    proposalVal' = proposalVal,
  }

  // Assemble a PrepareQC for (v, valId) once threshold distinct prepare votes are collected.
  action formPrepareQc(v: int, valId: int, mode: str): bool = all {
    VIEWS.contains(v),
    VALUES.contains(valId),
    not(prepQcFormed.get(v).get(valId)),
    val needed = if (mode == "subQuorumQc") QUORUM - 1 else QUORUM
    prepVoteCount(v, valId, prepVoted, byzPrepBoth, faultMode) >= needed,
    prepQcFormed' = prepQcFormed.set(v, prepQcFormed.get(v).set(valId, true)),
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    faultMode' = faultMode, crashed0' = crashed0,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    enteredView' = enteredView, lockedView' = lockedView, lockedVal' = lockedVal,
    prepVoted' = prepVoted, commitVoted' = commitVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    commitQcFormed' = commitQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
    proposalVal' = proposalVal,
  }

  // Single-signer PrepareQC observation -> lock + commit vote.
  action observePrepareQcAndCommitVote(s: int, v: int, valId: int): bool = all {
    SIGNERS.contains(s),
    VIEWS.contains(v),
    VALUES.contains(valId),
    canSignerCommit(s, v, valId),
    enteredView' = enteredView.set(s, v),
    lockedView' = lockedView.set(s, v),
    lockedVal' = lockedVal.set(s, valId),
    commitVoted' = commitVoted.set(v, commitVoted.get(v).set(s, valId)),
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    faultMode' = faultMode, crashed0' = crashed0,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    prepVoted' = prepVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
    proposalVal' = proposalVal,
  }

  // Synchronous batch PrepareQC observation -> lock + commit vote for all eligible live signers.
  action liveSignersCommit(v: int, valId: int): bool = all {
    VIEWS.contains(v),
    VALUES.contains(valId),
    SIGNERS.exists(s => canSignerCommit(s, v, valId)),
    enteredView' = SIGNERS.mapBy(s =>
      if (canSignerCommit(s, v, valId)) v else enteredView.get(s)
    ),
    lockedView' = SIGNERS.mapBy(s =>
      if (canSignerCommit(s, v, valId)) v else lockedView.get(s)
    ),
    lockedVal' = SIGNERS.mapBy(s =>
      if (canSignerCommit(s, v, valId)) valId else lockedVal.get(s)
    ),
    commitVoted' = commitVoted.set(v, SIGNERS.mapBy(s =>
      if (canSignerCommit(s, v, valId)) valId else commitVoted.get(v).get(s)
    )),
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    faultMode' = faultMode, crashed0' = crashed0,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    prepVoted' = prepVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
    proposalVal' = proposalVal,
  }

  // Assemble a CommitQC for (v, valId) once threshold distinct commit votes are collected.
  action formCommitQc(v: int, valId: int, mode: str): bool = all {
    VIEWS.contains(v),
    VALUES.contains(valId),
    not(commitQcFormed.get(v).get(valId)),
    val needed = if (mode == "subQuorumQc") QUORUM - 1 else QUORUM
    commitVoteCount(v, valId, commitVoted, byzCommitBoth, faultMode) >= needed,
    commitQcFormed' = commitQcFormed.set(v, commitQcFormed.get(v).set(valId, true)),
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    peerInstalledEpoch' = peerInstalledEpoch, peerCutHistory' = peerCutHistory,
    faultMode' = faultMode, crashed0' = crashed0,
    everFailedOver' = everFailedOver, everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    everByzEquivocated' = everByzEquivocated,
    enteredView' = enteredView, lockedView' = lockedView, lockedVal' = lockedVal,
    prepVoted' = prepVoted, commitVoted' = commitVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
    proposalVal' = proposalVal,
  }

  // Finalize curEpoch -> curEpoch + 1 once a verified CommitQC exists for curEpoch.
  action advanceEpoch(v: int, valId: int): bool = all {
    curEpoch < MAX_EPOCH,
    VIEWS.contains(v),
    VALUES.contains(valId),
    commitQcFormed.get(v).get(valId),
    val qcSigners = commitVoteCount(v, valId, commitVoted, byzCommitBoth, faultMode)
    all {
      curEpoch' = curEpoch + 1,
      committedCut' = committedCut.set(curEpoch, valId),
      commitQcSigners' = commitQcSigners.set(curEpoch, qcSigners),
      everFailedOver' = (everFailedOver or (crashed0 and v >= 1)),
      enteredView' = SIGNERS.mapBy(_ => 0),
      lockedView' = SIGNERS.mapBy(_ => -1),
      lockedVal' = SIGNERS.mapBy(_ => NONE),
      prepVoted' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => NONE)),
      commitVoted' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => NONE)),
      byzPrepBoth' = VIEWS.mapBy(_ => false),
      byzCommitBoth' = VIEWS.mapBy(_ => false),
      prepQcFormed' = VIEWS.mapBy(_ => VALUES.mapBy(_ => false)),
      commitQcFormed' = VIEWS.mapBy(_ => VALUES.mapBy(_ => false)),
      rcSent' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => false)),
      rcHighView' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => -1)),
      rcHighVal' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => NONE)),
      proposalVal' = VIEWS.mapBy(_ => NONE),
      peerInstalledEpoch' = peerInstalledEpoch,
      peerCutHistory' = peerCutHistory,
      faultMode' = faultMode,
      crashed0' = crashed0,
      everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
      everByzEquivocated' = everByzEquivocated,
    },
  }

  // Peer p installs the next certified epoch e -> e + 1 after verifying the CommitQC for epoch e.
  action installNextEpoch(p: int, v: int, valId: int, mode: str): bool = all {
    PEERS.contains(p),
    VIEWS.contains(v),
    VALUES.contains(valId),
    not(p == 0 and crashed0),
    val pe = peerInstalledEpoch.get(p)
    if (pe < curEpoch) all {
      commitQcSigners.get(pe) >= QUORUM,
      committedCut.get(pe) != NONE,
      peerInstalledEpoch' = peerInstalledEpoch.set(p, pe + 1),
      peerCutHistory' = peerCutHistory.set(p, peerCutHistory.get(p).set(pe, committedCut.get(pe))),
      everCaughtUpAfterCrash' = (
        everCaughtUpAfterCrash or (p == 0 and faultMode == FAULT_CRASH_LEADER0 and not(crashed0))
      ),
    } else all {
      mode == "installWithoutCommitQc",
      pe == curEpoch,
      pe < MAX_EPOCH,
      prepQcFormed.get(v).get(valId),
      not(commitQcFormed.get(v).get(valId)),
      peerInstalledEpoch' = peerInstalledEpoch.set(p, pe + 1),
      peerCutHistory' = peerCutHistory.set(p, peerCutHistory.get(p).set(pe, valId)),
      everCaughtUpAfterCrash' = everCaughtUpAfterCrash,
    },
    curEpoch' = curEpoch, committedCut' = committedCut, commitQcSigners' = commitQcSigners,
    faultMode' = faultMode, crashed0' = crashed0,
    everFailedOver' = everFailedOver, everByzEquivocated' = everByzEquivocated,
    enteredView' = enteredView, lockedView' = lockedView, lockedVal' = lockedVal,
    prepVoted' = prepVoted, commitVoted' = commitVoted,
    byzPrepBoth' = byzPrepBoth, byzCommitBoth' = byzCommitBoth,
    prepQcFormed' = prepQcFormed, commitQcFormed' = commitQcFormed,
    rcSent' = rcSent, rcHighView' = rcHighView, rcHighVal' = rcHighVal,
    proposalVal' = proposalVal,
  }

  action stepMode(mode: str): bool = any {
    crashLeader0,
    rejoinLeader0,
    nondet v = oneOf(VIEWS)
    byzantineEquivocate(v),
    nondet s = oneOf(SIGNERS)
    nondet v = oneOf(VIEWS)
    sendRoundChange(s, v),
    nondet v = oneOf(VIEWS)
    pacemakerTimeout(v),
    nondet v = oneOf(VIEWS)
    nondet valId = oneOf(VALUES)
    proposeCut(v, valId, mode),
    nondet s = oneOf(SIGNERS)
    nondet v = oneOf(VIEWS)
    nondet valId = oneOf(VALUES)
    castPrepareVote(s, v, valId, mode),
    nondet v = oneOf(VIEWS)
    nondet valId = oneOf(VALUES)
    liveSignersPrepare(v, valId, mode),
    nondet v = oneOf(VIEWS)
    nondet valId = oneOf(VALUES)
    formPrepareQc(v, valId, mode),
    nondet s = oneOf(SIGNERS)
    nondet v = oneOf(VIEWS)
    nondet valId = oneOf(VALUES)
    observePrepareQcAndCommitVote(s, v, valId),
    nondet v = oneOf(VIEWS)
    nondet valId = oneOf(VALUES)
    liveSignersCommit(v, valId),
    nondet v = oneOf(VIEWS)
    nondet valId = oneOf(VALUES)
    formCommitQc(v, valId, mode),
    nondet v = oneOf(VIEWS)
    nondet valId = oneOf(VALUES)
    advanceEpoch(v, valId),
    nondet p = oneOf(PEERS)
    nondet v = oneOf(VIEWS)
    nondet valId = oneOf(VALUES)
    installNextEpoch(p, v, valId, mode),
  }

  action step = stepMode("sound")
  action stepSubQuorumQc = stepMode("subQuorumQc")
  action stepSkipLockOnViewChange = stepMode("skipLockOnViewChange")
  action stepAllowEquivocatingVote = stepMode("allowEquivocatingVote")
  action stepInstallWithoutCommitQc = stepMode("installWithoutCommitQc")

  // ---- Core Safety Invariants ----

  val noConflictingPrepareQc: bool =
    VIEWS.forall(v => not(prepQcFormed.get(v).get(1) and prepQcFormed.get(v).get(2)))

  val noConflictingCommitQc: bool =
    VIEWS.forall(v1 =>
      VIEWS.forall(v2 =>
        VALUES.forall(val1 =>
          VALUES.forall(val2 =>
            (commitQcFormed.get(v1).get(val1) and commitQcFormed.get(v2).get(val2))
              implies (val1 == val2)
          )
        )
      )
    )

  val lockRespectsCommitQc: bool =
    VIEWS.forall(r =>
      VALUES.forall(valId =>
        commitQcFormed.get(r).get(valId) implies
          VIEWS.forall(v => (v >= r) implies not(prepQcFormed.get(v).get(otherVal(valId))))
      )
    )

  val epochChainVerifiedAndConvergent: bool = all {
    EPOCHS.forall(e =>
      (e < curEpoch) implies (committedCut.get(e).in(VALUES) and commitQcSigners.get(e) >= QUORUM)
    ),
    EPOCHS.forall(e =>
      (e >= curEpoch) implies (committedCut.get(e) == NONE and commitQcSigners.get(e) == 0)
    ),
    PEERS.forall(p =>
      peerInstalledEpoch.get(p) >= 0 and
      peerInstalledEpoch.get(p) <= curEpoch and
      EPOCHS.forall(e =>
        if (e < peerInstalledEpoch.get(p))
          peerCutHistory.get(p).get(e) == committedCut.get(e)
        else
          peerCutHistory.get(p).get(e) == NONE
      )
    ),
  }

  val safety: bool = all {
    noConflictingPrepareQc,
    noConflictingCommitQc,
    lockRespectsCommitQc,
    epochChainVerifiedAndConvergent,
  }

  // ---- Inductive Invariant (proves `safety` for ALL depths in Apalache) ----

  val inductiveTypeBounds: bool = all {
    curEpoch.in(EPOCHS),
    committedCut.in(EPOCHS.setOfMaps(VAL_OR_NONE)),
    commitQcSigners.in(EPOCHS.setOfMaps(QC_COUNTS)),
    peerInstalledEpoch.in(PEERS.setOfMaps(EPOCHS)),
    peerCutHistory.in(PEERS.setOfMaps(EPOCHS.setOfMaps(VAL_OR_NONE))),
    faultMode.in(Set(FAULT_NONE, FAULT_CRASH_LEADER0, FAULT_BYZ_SIGNER3)),
    crashed0.in(Bool),
    everFailedOver.in(Bool),
    everCaughtUpAfterCrash.in(Bool),
    everByzEquivocated.in(Bool),
    enteredView.in(SIGNERS.setOfMaps(VIEWS)),
    lockedView.in(SIGNERS.setOfMaps(VIEW_OR_NONE)),
    lockedVal.in(SIGNERS.setOfMaps(VAL_OR_NONE)),
    prepVoted.in(VIEWS.setOfMaps(SIGNERS.setOfMaps(VAL_OR_NONE))),
    commitVoted.in(VIEWS.setOfMaps(SIGNERS.setOfMaps(VAL_OR_NONE))),
    byzPrepBoth.in(VIEWS.setOfMaps(Bool)),
    byzCommitBoth.in(VIEWS.setOfMaps(Bool)),
    prepQcFormed.in(VIEWS.setOfMaps(VALUES.setOfMaps(Bool))),
    commitQcFormed.in(VIEWS.setOfMaps(VALUES.setOfMaps(Bool))),
    rcSent.in(VIEWS.setOfMaps(SIGNERS.setOfMaps(Bool))),
    rcHighView.in(VIEWS.setOfMaps(SIGNERS.setOfMaps(VIEW_OR_NONE))),
    rcHighVal.in(VIEWS.setOfMaps(SIGNERS.setOfMaps(VAL_OR_NONE))),
    proposalVal.in(VIEWS.setOfMaps(VAL_OR_NONE)),
    (crashed0 implies faultMode == FAULT_CRASH_LEADER0),
    VIEWS.forall(v => (byzPrepBoth.get(v) or byzCommitBoth.get(v)) implies faultMode == FAULT_BYZ_SIGNER3),
    SIGNERS.forall(s => all {
      (lockedView.get(s) == -1 iff lockedVal.get(s) == NONE),
      (lockedView.get(s) >= 0 implies (VALUES.contains(lockedVal.get(s)) and lockedView.get(s) <= enteredView.get(s))),
    }),
    VIEWS.forall(v =>
      SIGNERS.forall(s => all {
        (rcHighView.get(v).get(s) == -1 iff rcHighVal.get(v).get(s) == NONE),
        (rcHighView.get(v).get(s) >= 0 implies VALUES.contains(rcHighVal.get(v).get(s))),
      })
    ),
  }

  val inductiveVoteAndQcCoupling: bool = all {
    VIEWS.forall(v =>
      VALUES.forall(valId => all {
        (prepQcFormed.get(v).get(valId) implies prepVoteCount(v, valId, prepVoted, byzPrepBoth, faultMode) >= QUORUM),
        (commitQcFormed.get(v).get(valId) implies commitVoteCount(v, valId, commitVoted, byzCommitBoth, faultMode) >= QUORUM),
      })
    ),
    SIGNERS.forall(s =>
      isHonestSigner(s, faultMode) implies all {
        (lockedView.get(s) >= 0 implies prepQcFormed.get(lockedView.get(s)).get(lockedVal.get(s))),
        VIEWS.forall(v => all {
          (prepVoted.get(v).get(s) != NONE implies (enteredView.get(s) >= v and prepVoted.get(v).get(s) == proposalVal.get(v))),
          (commitVoted.get(v).get(s) != NONE implies all {
            enteredView.get(s) >= v,
            prepQcFormed.get(v).get(commitVoted.get(v).get(s)),
            lockedView.get(s) >= v,
            (lockedView.get(s) == v implies lockedVal.get(s) == commitVoted.get(v).get(s)),
          }),
        }),
      }
    ),
    SIGNERS.forall(s =>
      isHonestSigner(s, faultMode) implies
        VIEWS.forall(r =>
          VALUES.forall(valId =>
            (commitVoted.get(r).get(s) == valId) implies
              VIEWS.forall(v =>
                (v > r and not(hasPrepQcThrough(r, v - 1, otherVal(valId), prepQcFormed))) implies
                  (prepVoted.get(v).get(s) != otherVal(valId) and
                   ((lockedView.get(s) < v) implies lockedVal.get(s) == valId))
              )
          )
        )
    ),
    VIEWS.forall(r =>
      VALUES.forall(valId =>
        (commitVoteCount(r, valId, commitVoted, byzCommitBoth, faultMode) >= QUORUM) implies
          VIEWS.forall(v => (v >= r) implies not(prepQcFormed.get(v).get(otherVal(valId))))
      )
    ),
  }

  val inductiveSafety: bool = all {
    inductiveTypeBounds,
    inductiveVoteAndQcCoupling,
    safety,
  }

  // Reachable post-view-0 CommitQC locked state (satisfies inductiveSafety) for fast Apalache lock-violation verification.
  action initLockedView0 = all {
    curEpoch' = 0,
    committedCut' = EPOCHS.mapBy(_ => NONE),
    commitQcSigners' = EPOCHS.mapBy(_ => 0),
    peerInstalledEpoch' = PEERS.mapBy(_ => 0),
    peerCutHistory' = PEERS.mapBy(_ => EPOCHS.mapBy(_ => NONE)),
    faultMode' = FAULT_NONE,
    crashed0' = false,
    everFailedOver' = false,
    everCaughtUpAfterCrash' = false,
    everByzEquivocated' = false,
    enteredView' = SIGNERS.mapBy(_ => 0),
    lockedView' = SIGNERS.mapBy(_ => 0),
    lockedVal' = SIGNERS.mapBy(_ => 1),
    prepVoted' = VIEWS.mapBy(v => SIGNERS.mapBy(_ => if (v == 0) 1 else NONE)),
    commitVoted' = VIEWS.mapBy(v => SIGNERS.mapBy(_ => if (v == 0) 1 else NONE)),
    byzPrepBoth' = VIEWS.mapBy(_ => false),
    byzCommitBoth' = VIEWS.mapBy(_ => false),
    prepQcFormed' = VIEWS.mapBy(v => VALUES.mapBy(valId => (v == 0 and valId == 1))),
    commitQcFormed' = VIEWS.mapBy(v => VALUES.mapBy(valId => (v == 0 and valId == 1))),
    rcSent' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => false)),
    rcHighView' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => -1)),
    rcHighVal' = VIEWS.mapBy(_ => SIGNERS.mapBy(_ => NONE)),
    proposalVal' = VIEWS.mapBy(v => if (v == 0) 1 else NONE),
  }

  // ---- Non-Vacuity Witnesses ----

  val reachedNormalMultiEpochSeal: bool = (curEpoch >= 2 and peerInstalledEpoch.get(4) >= 2)
  val reachedLeaderCrashFailover: bool = (everFailedOver and curEpoch >= 1)
  val reachedCrashedLeaderCatchup: bool = (everCaughtUpAfterCrash and peerInstalledEpoch.get(0) >= 1)
  val reachedByzantineEquivocationContained: bool = (everByzEquivocated and curEpoch >= 1)

  // ---- Deterministic Unit Tests ----

  run soundNormalMultiEpochTest =
    init
      .then(proposeCut(0, 1, "sound"))
      .then(liveSignersPrepare(0, 1, "sound"))
      .then(formPrepareQc(0, 1, "sound"))
      .then(liveSignersCommit(0, 1))
      .then(formCommitQc(0, 1, "sound"))
      .then(advanceEpoch(0, 1))
      .then(installNextEpoch(4, 0, 1, "sound"))
      .then(proposeCut(0, 2, "sound"))
      .then(liveSignersPrepare(0, 2, "sound"))
      .then(formPrepareQc(0, 2, "sound"))
      .then(liveSignersCommit(0, 2))
      .then(formCommitQc(0, 2, "sound"))
      .then(advanceEpoch(0, 2))
      .then(installNextEpoch(4, 0, 2, "sound"))
      .then(all { assert(inductiveSafety and reachedNormalMultiEpochSeal), step })

  run soundLeaderCrashFailoverAndCatchupTest =
    init
      .then(crashLeader0)
      .then(pacemakerTimeout(1))
      .then(proposeCut(1, 1, "sound"))
      .then(liveSignersPrepare(1, 1, "sound"))
      .then(formPrepareQc(1, 1, "sound"))
      .then(liveSignersCommit(1, 1))
      .then(formCommitQc(1, 1, "sound"))
      .then(advanceEpoch(1, 1))
      .then(installNextEpoch(1, 1, 1, "sound"))
      .then(installNextEpoch(4, 1, 1, "sound"))
      .then(rejoinLeader0)
      .then(installNextEpoch(0, 1, 1, "sound"))
      .then(all { assert(inductiveSafety and reachedLeaderCrashFailover and reachedCrashedLeaderCatchup), step })

  run soundByzantineEquivocationContainedTest =
    init
      .then(byzantineEquivocate(0))
      .then(proposeCut(0, 1, "sound"))
      .then(liveSignersPrepare(0, 1, "sound"))
      .then(formPrepareQc(0, 1, "sound"))
      .then(liveSignersCommit(0, 1))
      .then(formCommitQc(0, 1, "sound"))
      .then(advanceEpoch(0, 1))
      .then(all { assert(inductiveSafety and reachedByzantineEquivocationContained), step })

  run subQuorumQcViolatesTest =
    init
      .then(proposeCut(0, 1, "subQuorumQc"))
      .then(castPrepareVote(0, 0, 1, "subQuorumQc"))
      .then(castPrepareVote(1, 0, 1, "subQuorumQc"))
      .then(formPrepareQc(0, 1, "subQuorumQc"))
      .then(observePrepareQcAndCommitVote(0, 0, 1))
      .then(observePrepareQcAndCommitVote(1, 0, 1))
      .then(formCommitQc(0, 1, "subQuorumQc"))
      .then(sendRoundChange(2, 1))
      .then(sendRoundChange(3, 1))
      .then(proposeCut(1, 2, "subQuorumQc"))
      .then(castPrepareVote(2, 1, 2, "subQuorumQc"))
      .then(castPrepareVote(3, 1, 2, "subQuorumQc"))
      .then(formPrepareQc(1, 2, "subQuorumQc"))
      .then(observePrepareQcAndCommitVote(2, 1, 2))
      .then(observePrepareQcAndCommitVote(3, 1, 2))
      .then(formCommitQc(1, 2, "subQuorumQc"))
      .then(all { assert(not(noConflictingCommitQc) and not(lockRespectsCommitQc)), stepSubQuorumQc })

  run skipLockOnViewChangeViolatesTest =
    init
      .then(proposeCut(0, 1, "skipLockOnViewChange"))
      .then(liveSignersPrepare(0, 1, "skipLockOnViewChange"))
      .then(formPrepareQc(0, 1, "skipLockOnViewChange"))
      .then(liveSignersCommit(0, 1))
      .then(formCommitQc(0, 1, "skipLockOnViewChange"))
      .then(pacemakerTimeout(1))
      .then(proposeCut(1, 2, "skipLockOnViewChange"))
      .then(liveSignersPrepare(1, 2, "skipLockOnViewChange"))
      .then(formPrepareQc(1, 2, "skipLockOnViewChange"))
      .then(liveSignersCommit(1, 2))
      .then(formCommitQc(1, 2, "skipLockOnViewChange"))
      .then(all { assert(not(noConflictingCommitQc) and not(lockRespectsCommitQc)), stepSkipLockOnViewChange })

  run allowEquivocatingVoteViolatesTest =
    init
      .then(proposeCut(0, 1, "allowEquivocatingVote"))
      .then(liveSignersPrepare(0, 1, "allowEquivocatingVote"))
      .then(formPrepareQc(0, 1, "allowEquivocatingVote"))
      .then(liveSignersPrepare(0, 2, "allowEquivocatingVote"))
      .then(formPrepareQc(0, 2, "allowEquivocatingVote"))
      .then(all { assert(not(noConflictingPrepareQc)), stepAllowEquivocatingVote })

  run installWithoutCommitQcViolatesTest =
    init
      .then(proposeCut(0, 1, "installWithoutCommitQc"))
      .then(liveSignersPrepare(0, 1, "installWithoutCommitQc"))
      .then(formPrepareQc(0, 1, "installWithoutCommitQc"))
      .then(installNextEpoch(4, 0, 1, "installWithoutCommitQc"))
      .then(all { assert(not(epochChainVerifiedAndConvergent)), stepInstallWithoutCommitQc })
}
