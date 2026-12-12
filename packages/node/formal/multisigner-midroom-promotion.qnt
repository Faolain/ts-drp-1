// Phase 5 Mid-Room Signer Set Promotion, Rotation & Single-Creator->BFT Upgrade formal model.
//
// Models dynamic epoch-boundary signer-set rotation across epochs 0 -> 1 -> 2 starting from
// EITHER a single-creator signer set ({S0}, q=1) OR a 3-of-4 BFT signer set ({S0,S1,S2,S3}, q=3):
//   - At epoch e -> e+1, a certified CutValue carrying `nextSignerSet = S_{e+1}` (promoting a
//     late-joining player P_new=4 and/or removing/demoting an old signer, or upgrading solo
//     {S0} q=1 to 3-of-4 {S0,S1,S2,S3} q=3) is authenticated strictly by q_e of S_e via CommitQC_e.
//   - Epoch e+1 voting, leadership, and CommitQC_{e+1} verification enforce strictly S_{e+1} & q_{e+1}.
//   - When original Creator S0 crashes in epoch 1, newly promoted signers participate in q_1 to
//     seal epoch 1 -> 2 and keep the room alive.
//   - A cold/offline peer at epoch 0 (holding only S_0) must authenticate S_0 -> S_1 -> S_2
//     sequentially and cannot skip epoch 1 to accept CommitQC_1 under S_0.
//
// Invariants (all proved inductively for all depths via `inductiveSafety` in Apalache):
//   rotationOnlyAtCertifiedCut             - S_{e+1} changes ONLY via a valid CommitQC certified by q_e of S_e.
//   removedSignerCannotVoteNextEpoch       - a signer removed in S_{e+1} cannot vote or contribute to CommitQC_{e+1}.
//   promotedSignerEnablesCreatorDropSurvival - when S0 crashes in e=1, sealing 1->2 is backed by q_1 active signers
//                                              excluding S0 and necessarily uses promoted signers after promotion/upgrade.
//   sequentialCatchupVerifiesEachEpochSignerSet - every peer at epoch k holds authenticated S_k with all prior
//                                                 CommitQCs verified sequentially; skipping e=1 under S_0 is impossible.
//
// Negative-control mutants (each violated in both PR simulation and Nightly Apalache):
//   unauthenticatedRotation - mutates epochCfg[e+1] without a valid q_e-of-S_e CommitQC;
//   removedSignerVotes      - lets a signer removed in S_1 still vote and contribute to CommitQC_1;
//   skipEpochCatchup        - lets a cold peer at e=0 skip e=1 and jump directly to e=2 under S_0;
//   subQuorumRotation       - seals and rotates S_e -> S_{e+1} with q_e - 1 votes instead of q_e;
//   staleSignerSetOnAnchor  - successor anchor keeps S_0 instead of binding nextSignerSet S_1.
module multisignerMidroomPromotion {
  // Participants:
  //   0 = original Creator (S0)
  //   1, 2, 3 = initial co-signers (in 3-of-4 mode) or writers upgraded to BFT signers (in 1-of-1 -> 3-of-4 mode)
  //   4 = late-joining player P_new (starts as non-signer writer in Epoch 0, promoted at Epoch 0->1)
  pure val PARTICIPANTS = Set(0, 1, 2, 3, 4)
  pure val PARTICIPANTS_LIST = [0, 1, 2, 3, 4]
  // Peers include participants 0..4 plus cold/offline observer peer 5.
  pure val PEERS = Set(0, 1, 2, 3, 4, 5)
  pure val EPOCHS = Set(0, 1, 2)
  pure val CUT_EPOCHS = Set(0, 1)
  pure val MAX_EPOCH = 2

  // Signer set configurations (finite domain for exact Apalache inductive verification):
  //   0 = NONE (uninitialized future epoch)
  //   1 = SOLO:            {0},             q = 1  (single-creator genesis)
  //   2 = BFT4:            {0, 1, 2, 3},    q = 3  (3-of-4 genesis OR solo->BFT upgrade target)
  //   3 = ROTATED_REPLACE: {0, 1, 2, 4},    q = 3  (promote late-joiner 4, demote/remove signer 3)
  //   4 = PROMOTED_5:      {0, 1, 2, 3, 4}, q = 4  (promote late-joiner 4 into 4-of-5)
  //   5 = DELEGATED_2OF3:  {0, 1, 2},       q = 2  (delegated-trusted-v1 2-of-3 lobby promotion)
  //   6 = HANDOFF_SOLO:    {4},             q = 1  (direct 1-of-1 creator handoff to NewHost 4)
  //   7 = BACKUP_1OF2:     {0, 4},          q = 1  (delegated-trusted-v1 1-of-2 automatic backup host)
  pure val CFG_NONE = 0
  pure val CFG_SOLO = 1
  pure val CFG_BFT4 = 2
  pure val CFG_ROTATED_REPLACE = 3
  pure val CFG_PROMOTED_5 = 4
  pure val CFG_DELEGATED_2OF3 = 5
  pure val CFG_HANDOFF_SOLO = 6
  pure val CFG_BACKUP_1OF2 = 7

  pure val GENESIS_CFGS = Set(1, 2)
  pure val VALID_CFGS = Set(1, 2, 3, 4, 5, 6, 7)
  pure val CFG_OR_NONE = Set(0, 1, 2, 3, 4, 5, 6, 7)

  var curEpoch: int
  var epochCfg: int -> int
  var epochCertified: int -> bool
  var epochNextCfg: int -> int
  var epochQcSigners: int -> int -> bool

  var crashed0: bool
  var sealed1WithoutCreator: bool

  // Active epoch sealing round state.
  var curProposalNextCfg: int
  var curPrepVotes: int -> bool
  var curPrepQc: bool
  var curCommitVotes: int -> bool

  // Per-peer installed trust state.
  var peerEpoch: int -> int
  var peerCfg: int -> int
  var peerSkippedEpoch: int -> bool

  // Audit flags (always false in sound mode; tripped by negative-control mutants).
  var everUnauthenticatedRotation: bool
  var everRemovedSignerVoted: bool

  // Non-vacuity witnesses.
  var everPromotedSurvival: bool
  var everSoloUpgradedToBft: bool
  var everColdPeerCaughtUp: bool
  var everDemotedExcluded: bool

  pure def inRoster(cfg: int, s: int): bool =
    if (cfg == CFG_SOLO) (s == 0)
    else if (cfg == CFG_BFT4) (s == 0 or s == 1 or s == 2 or s == 3)
    else if (cfg == CFG_ROTATED_REPLACE) (s == 0 or s == 1 or s == 2 or s == 4)
    else if (cfg == CFG_PROMOTED_5) (s == 0 or s == 1 or s == 2 or s == 3 or s == 4)
    else if (cfg == CFG_DELEGATED_2OF3) (s == 0 or s == 1 or s == 2)
    else if (cfg == CFG_HANDOFF_SOLO) (s == 4)
    else if (cfg == CFG_BACKUP_1OF2) (s == 0 or s == 4)
    else false

  pure def quorumOf(cfg: int): int =
    if (cfg == CFG_SOLO) 1
    else if (cfg == CFG_BFT4) 3
    else if (cfg == CFG_ROTATED_REPLACE) 3
    else if (cfg == CFG_PROMOTED_5) 4
    else if (cfg == CFG_DELEGATED_2OF3) 2
    else if (cfg == CFG_HANDOFF_SOLO) 1
    else if (cfg == CFG_BACKUP_1OF2) 1
    else 0

  pure def countSigners(votes: int -> bool): int =
    PARTICIPANTS_LIST.foldl(0, (acc, s) => if (votes.get(s)) acc + 1 else acc)

  pure def isRemovedFromPrev(prevCfg: int, nextCfg: int, s: int): bool =
    (inRoster(prevCfg, s) and not(inRoster(nextCfg, s)))

  pure def isNewlyPromoted(prevCfg: int, nextCfg: int, s: int): bool =
    (not(inRoster(prevCfg, s)) and inRoster(nextCfg, s))

  def canVoteNow(s: int, cfg: int, mode: str): bool =
    not(s == 0 and crashed0) and (
      inRoster(cfg, s) or (
        mode == "removedSignerVotes" and
        curEpoch == 1 and
        isRemovedFromPrev(epochCfg.get(0), cfg, s)
      )
    )

  // Nondeterministically initialize from EITHER single-creator (CFG_SOLO, q=1)
  // OR 3-of-4 BFT (CFG_BFT4, q=3).
  action init = {
    nondet gCfg = oneOf(GENESIS_CFGS)
    all {
      curEpoch' = 0,
      epochCfg' = EPOCHS.mapBy(e => if (e == 0) gCfg else CFG_NONE),
      epochCertified' = EPOCHS.mapBy(_ => false),
      epochNextCfg' = EPOCHS.mapBy(_ => CFG_NONE),
      epochQcSigners' = EPOCHS.mapBy(_ => PARTICIPANTS.mapBy(_ => false)),
      crashed0' = false,
      sealed1WithoutCreator' = false,
      curProposalNextCfg' = CFG_NONE,
      curPrepVotes' = PARTICIPANTS.mapBy(_ => false),
      curPrepQc' = false,
      curCommitVotes' = PARTICIPANTS.mapBy(_ => false),
      peerEpoch' = PEERS.mapBy(_ => 0),
      peerCfg' = PEERS.mapBy(_ => gCfg),
      peerSkippedEpoch' = PEERS.mapBy(_ => false),
      everUnauthenticatedRotation' = false,
      everRemovedSignerVoted' = false,
      everPromotedSurvival' = false,
      everSoloUpgradedToBft' = false,
      everColdPeerCaughtUp' = false,
      everDemotedExcluded' = false,
    }
  }

  // Deterministic initializers for unit tests & focused Apalache mutant verification.
  action initWithGenesis(gCfg: int): bool = all {
    GENESIS_CFGS.contains(gCfg),
    curEpoch' = 0,
    epochCfg' = EPOCHS.mapBy(e => if (e == 0) gCfg else CFG_NONE),
    epochCertified' = EPOCHS.mapBy(_ => false),
    epochNextCfg' = EPOCHS.mapBy(_ => CFG_NONE),
    epochQcSigners' = EPOCHS.mapBy(_ => PARTICIPANTS.mapBy(_ => false)),
    crashed0' = false,
    sealed1WithoutCreator' = false,
    curProposalNextCfg' = CFG_NONE,
    curPrepVotes' = PARTICIPANTS.mapBy(_ => false),
    curPrepQc' = false,
    curCommitVotes' = PARTICIPANTS.mapBy(_ => false),
    peerEpoch' = PEERS.mapBy(_ => 0),
    peerCfg' = PEERS.mapBy(_ => gCfg),
    peerSkippedEpoch' = PEERS.mapBy(_ => false),
    everUnauthenticatedRotation' = false,
    everRemovedSignerVoted' = false,
    everPromotedSurvival' = false,
    everSoloUpgradedToBft' = false,
    everColdPeerCaughtUp' = false,
    everDemotedExcluded' = false,
  }

  // Reachable post-epoch-0 rotation state (CFG_BFT4 -> CFG_ROTATED_REPLACE where signer 3 was removed
  // and late-joiner 4 was promoted) for fast Apalache mutant refutation.
  action initPostRotationEpoch1 = all {
    curEpoch' = 1,
    epochCfg' = EPOCHS.mapBy(e => if (e == 0) CFG_BFT4 else if (e == 1) CFG_ROTATED_REPLACE else CFG_NONE),
    epochCertified' = EPOCHS.mapBy(e => (e == 0)),
    epochNextCfg' = EPOCHS.mapBy(e => if (e == 0) CFG_ROTATED_REPLACE else CFG_NONE),
    epochQcSigners' = EPOCHS.mapBy(e => PARTICIPANTS.mapBy(s => (e == 0 and (s == 0 or s == 1 or s == 2)))),
    crashed0' = false,
    sealed1WithoutCreator' = false,
    curProposalNextCfg' = CFG_NONE,
    curPrepVotes' = PARTICIPANTS.mapBy(_ => false),
    curPrepQc' = false,
    curCommitVotes' = PARTICIPANTS.mapBy(_ => false),
    peerEpoch' = PEERS.mapBy(p => if (p == 5) 0 else 1),
    peerCfg' = PEERS.mapBy(p => if (p == 5) CFG_BFT4 else CFG_ROTATED_REPLACE),
    peerSkippedEpoch' = PEERS.mapBy(_ => false),
    everUnauthenticatedRotation' = false,
    everRemovedSignerVoted' = false,
    everPromotedSurvival' = false,
    everSoloUpgradedToBft' = false,
    everColdPeerCaughtUp' = false,
    everDemotedExcluded' = false,
  }

  // Reachable post-epoch-1 rotated chain (0->1->2 sealed) with cold peer 5 still at epoch 0 (holding S_0)
  // for fast Apalache skip-epoch catch-up mutant refutation.
  action initEpoch2ColdPeer = all {
    curEpoch' = 2,
    epochCfg' = EPOCHS.mapBy(e => if (e == 0) CFG_BFT4 else CFG_ROTATED_REPLACE),
    epochCertified' = EPOCHS.mapBy(e => (e == 0 or e == 1)),
    epochNextCfg' = EPOCHS.mapBy(e => if (e == 0 or e == 1) CFG_ROTATED_REPLACE else CFG_NONE),
    epochQcSigners' = EPOCHS.mapBy(e =>
      PARTICIPANTS.mapBy(s =>
        (e == 0 and (s == 0 or s == 1 or s == 2)) or
        (e == 1 and (s == 1 or s == 2 or s == 4))
      )
    ),
    crashed0' = true,
    sealed1WithoutCreator' = true,
    curProposalNextCfg' = CFG_NONE,
    curPrepVotes' = PARTICIPANTS.mapBy(_ => false),
    curPrepQc' = false,
    curCommitVotes' = PARTICIPANTS.mapBy(_ => false),
    peerEpoch' = PEERS.mapBy(p => if (p == 5) 0 else if (p == 4) 1 else 2),
    peerCfg' = PEERS.mapBy(p => if (p == 5) CFG_BFT4 else CFG_ROTATED_REPLACE),
    peerSkippedEpoch' = PEERS.mapBy(_ => false),
    everUnauthenticatedRotation' = false,
    everRemovedSignerVoted' = false,
    everPromotedSurvival' = true,
    everSoloUpgradedToBft' = false,
    everColdPeerCaughtUp' = false,
    everDemotedExcluded' = true,
  }

  // Original Creator S0 crashes/disconnects after Epoch 0 has been sealed (or anytime when alive).
  action crashCreator0: bool = all {
    not(crashed0),
    curEpoch >= 1,
    crashed0' = true,
    curEpoch' = curEpoch, epochCfg' = epochCfg, epochCertified' = epochCertified,
    epochNextCfg' = epochNextCfg, epochQcSigners' = epochQcSigners,
    sealed1WithoutCreator' = sealed1WithoutCreator,
    curProposalNextCfg' = curProposalNextCfg, curPrepVotes' = curPrepVotes,
    curPrepQc' = curPrepQc, curCommitVotes' = curCommitVotes,
    peerEpoch' = peerEpoch, peerCfg' = peerCfg, peerSkippedEpoch' = peerSkippedEpoch,
    everUnauthenticatedRotation' = everUnauthenticatedRotation,
    everRemovedSignerVoted' = everRemovedSignerVoted,
    everPromotedSurvival' = everPromotedSurvival,
    everSoloUpgradedToBft' = everSoloUpgradedToBft,
    everColdPeerCaughtUp' = everColdPeerCaughtUp,
    everDemotedExcluded' = everDemotedExcluded,
  }

  // Propose a certified CutValue for `curEpoch` naming `nextCfg` as `nextSignerSet`.
  action proposeCut(nextCfg: int): bool = all {
    curEpoch < MAX_EPOCH,
    VALID_CFGS.contains(nextCfg),
    curProposalNextCfg == CFG_NONE,
    curProposalNextCfg' = nextCfg,
    curEpoch' = curEpoch, epochCfg' = epochCfg, epochCertified' = epochCertified,
    epochNextCfg' = epochNextCfg, epochQcSigners' = epochQcSigners,
    crashed0' = crashed0, sealed1WithoutCreator' = sealed1WithoutCreator,
    curPrepVotes' = curPrepVotes, curPrepQc' = curPrepQc, curCommitVotes' = curCommitVotes,
    peerEpoch' = peerEpoch, peerCfg' = peerCfg, peerSkippedEpoch' = peerSkippedEpoch,
    everUnauthenticatedRotation' = everUnauthenticatedRotation,
    everRemovedSignerVoted' = everRemovedSignerVoted,
    everPromotedSurvival' = everPromotedSurvival,
    everSoloUpgradedToBft' = everSoloUpgradedToBft,
    everColdPeerCaughtUp' = everColdPeerCaughtUp,
    everDemotedExcluded' = everDemotedExcluded,
  }

  // Single signer casts a prepare vote for the active proposal under `epochCfg[curEpoch]`.
  action castPrepareVote(s: int, mode: str): bool = {
    val activeCfg = epochCfg.get(curEpoch)
    all {
      curEpoch < MAX_EPOCH,
      PARTICIPANTS.contains(s),
      curProposalNextCfg != CFG_NONE,
      not(curPrepVotes.get(s)),
      canVoteNow(s, activeCfg, mode),
      curPrepVotes' = curPrepVotes.set(s, true),
      everRemovedSignerVoted' = (everRemovedSignerVoted or not(inRoster(activeCfg, s))),
      curEpoch' = curEpoch, epochCfg' = epochCfg, epochCertified' = epochCertified,
      epochNextCfg' = epochNextCfg, epochQcSigners' = epochQcSigners,
      crashed0' = crashed0, sealed1WithoutCreator' = sealed1WithoutCreator,
      curProposalNextCfg' = curProposalNextCfg, curPrepQc' = curPrepQc,
      curCommitVotes' = curCommitVotes,
      peerEpoch' = peerEpoch, peerCfg' = peerCfg, peerSkippedEpoch' = peerSkippedEpoch,
      everUnauthenticatedRotation' = everUnauthenticatedRotation,
      everPromotedSurvival' = everPromotedSurvival,
      everSoloUpgradedToBft' = everSoloUpgradedToBft,
      everColdPeerCaughtUp' = everColdPeerCaughtUp,
      everDemotedExcluded' = everDemotedExcluded,
    }
  }

  // Batch prepare vote by all eligible live active signers for the active proposal.
  action liveSignersPrepare(mode: str): bool = {
    val activeCfg = epochCfg.get(curEpoch)
    all {
      curEpoch < MAX_EPOCH,
      curProposalNextCfg != CFG_NONE,
      PARTICIPANTS.exists(s => not(curPrepVotes.get(s)) and canVoteNow(s, activeCfg, mode)),
      curPrepVotes' = PARTICIPANTS.mapBy(s =>
        curPrepVotes.get(s) or canVoteNow(s, activeCfg, mode)
      ),
      everRemovedSignerVoted' = (
        everRemovedSignerVoted or
        PARTICIPANTS.exists(s => canVoteNow(s, activeCfg, mode) and not(inRoster(activeCfg, s)))
      ),
      curEpoch' = curEpoch, epochCfg' = epochCfg, epochCertified' = epochCertified,
      epochNextCfg' = epochNextCfg, epochQcSigners' = epochQcSigners,
      crashed0' = crashed0, sealed1WithoutCreator' = sealed1WithoutCreator,
      curProposalNextCfg' = curProposalNextCfg, curPrepQc' = curPrepQc,
      curCommitVotes' = curCommitVotes,
      peerEpoch' = peerEpoch, peerCfg' = peerCfg, peerSkippedEpoch' = peerSkippedEpoch,
      everUnauthenticatedRotation' = everUnauthenticatedRotation,
      everPromotedSurvival' = everPromotedSurvival,
      everSoloUpgradedToBft' = everSoloUpgradedToBft,
      everColdPeerCaughtUp' = everColdPeerCaughtUp,
      everDemotedExcluded' = everDemotedExcluded,
    }
  }

  // Assemble PrepareQC once threshold distinct prepare votes are gathered.
  action formPrepareQc(mode: str): bool = {
    val activeCfg = epochCfg.get(curEpoch)
    val q = quorumOf(activeCfg)
    val needed = if (mode == "subQuorumRotation" and q > 1) q - 1 else q
    all {
      curEpoch < MAX_EPOCH,
      curProposalNextCfg != CFG_NONE,
      not(curPrepQc),
      countSigners(curPrepVotes) >= needed,
      curPrepQc' = true,
      curEpoch' = curEpoch, epochCfg' = epochCfg, epochCertified' = epochCertified,
      epochNextCfg' = epochNextCfg, epochQcSigners' = epochQcSigners,
      crashed0' = crashed0, sealed1WithoutCreator' = sealed1WithoutCreator,
      curProposalNextCfg' = curProposalNextCfg, curPrepVotes' = curPrepVotes,
      curCommitVotes' = curCommitVotes,
      peerEpoch' = peerEpoch, peerCfg' = peerCfg, peerSkippedEpoch' = peerSkippedEpoch,
      everUnauthenticatedRotation' = everUnauthenticatedRotation,
      everRemovedSignerVoted' = everRemovedSignerVoted,
      everPromotedSurvival' = everPromotedSurvival,
      everSoloUpgradedToBft' = everSoloUpgradedToBft,
      everColdPeerCaughtUp' = everColdPeerCaughtUp,
      everDemotedExcluded' = everDemotedExcluded,
    }
  }

  // Single signer casts a commit vote after PrepareQC.
  action castCommitVote(s: int, mode: str): bool = {
    val activeCfg = epochCfg.get(curEpoch)
    all {
      curEpoch < MAX_EPOCH,
      PARTICIPANTS.contains(s),
      curPrepQc,
      not(curCommitVotes.get(s)),
      canVoteNow(s, activeCfg, mode),
      curCommitVotes' = curCommitVotes.set(s, true),
      everRemovedSignerVoted' = (everRemovedSignerVoted or not(inRoster(activeCfg, s))),
      curEpoch' = curEpoch, epochCfg' = epochCfg, epochCertified' = epochCertified,
      epochNextCfg' = epochNextCfg, epochQcSigners' = epochQcSigners,
      crashed0' = crashed0, sealed1WithoutCreator' = sealed1WithoutCreator,
      curProposalNextCfg' = curProposalNextCfg, curPrepVotes' = curPrepVotes,
      curPrepQc' = curPrepQc,
      peerEpoch' = peerEpoch, peerCfg' = peerCfg, peerSkippedEpoch' = peerSkippedEpoch,
      everUnauthenticatedRotation' = everUnauthenticatedRotation,
      everPromotedSurvival' = everPromotedSurvival,
      everSoloUpgradedToBft' = everSoloUpgradedToBft,
      everColdPeerCaughtUp' = everColdPeerCaughtUp,
      everDemotedExcluded' = everDemotedExcluded,
    }
  }

  // Batch commit vote by all eligible live active signers after PrepareQC.
  action liveSignersCommit(mode: str): bool = {
    val activeCfg = epochCfg.get(curEpoch)
    all {
      curEpoch < MAX_EPOCH,
      curPrepQc,
      PARTICIPANTS.exists(s => not(curCommitVotes.get(s)) and canVoteNow(s, activeCfg, mode)),
      curCommitVotes' = PARTICIPANTS.mapBy(s =>
        curCommitVotes.get(s) or canVoteNow(s, activeCfg, mode)
      ),
      everRemovedSignerVoted' = (
        everRemovedSignerVoted or
        PARTICIPANTS.exists(s => canVoteNow(s, activeCfg, mode) and not(inRoster(activeCfg, s)))
      ),
      curEpoch' = curEpoch, epochCfg' = epochCfg, epochCertified' = epochCertified,
      epochNextCfg' = epochNextCfg, epochQcSigners' = epochQcSigners,
      crashed0' = crashed0, sealed1WithoutCreator' = sealed1WithoutCreator,
      curProposalNextCfg' = curProposalNextCfg, curPrepVotes' = curPrepVotes,
      curPrepQc' = curPrepQc,
      peerEpoch' = peerEpoch, peerCfg' = peerCfg, peerSkippedEpoch' = peerSkippedEpoch,
      everUnauthenticatedRotation' = everUnauthenticatedRotation,
      everPromotedSurvival' = everPromotedSurvival,
      everSoloUpgradedToBft' = everSoloUpgradedToBft,
      everColdPeerCaughtUp' = everColdPeerCaughtUp,
      everDemotedExcluded' = everDemotedExcluded,
    }
  }

  // Certify CommitQC for `curEpoch` and advance `curEpoch -> curEpoch + 1`, binding
  // `epochCfg[curEpoch + 1]` strictly to `curProposalNextCfg`.
  action sealAndRotateEpoch(mode: str): bool = {
    val activeCfg = epochCfg.get(curEpoch)
    val q = quorumOf(activeCfg)
    val needed = if (mode == "subQuorumRotation" and q > 1) q - 1 else q
    val voteCnt = countSigners(curCommitVotes)
    val boundNextCfg = if (mode == "staleSignerSetOnAnchor") activeCfg else curProposalNextCfg
    val promotedContributed = (
      curEpoch == 1 and
      crashed0 and
      not(curCommitVotes.get(0)) and
      PARTICIPANTS.exists(s => isNewlyPromoted(epochCfg.get(0), activeCfg, s) and curCommitVotes.get(s))
    )
    val soloUpgradedSurvived = (
      curEpoch == 1 and
      crashed0 and
      epochCfg.get(0) == CFG_SOLO and
      activeCfg == CFG_BFT4 and
      not(curCommitVotes.get(0))
    )
    val demotedWasExcluded = (
      curEpoch == 1 and
      epochCfg.get(0) == CFG_BFT4 and
      activeCfg == CFG_ROTATED_REPLACE and
      not(curCommitVotes.get(3)) and
      curCommitVotes.get(4)
    )
    all {
      curEpoch < MAX_EPOCH,
      curPrepQc,
      curProposalNextCfg != CFG_NONE,
      voteCnt >= needed,
      curEpoch' = curEpoch + 1,
      epochCfg' = epochCfg.set(curEpoch + 1, boundNextCfg),
      epochCertified' = epochCertified.set(curEpoch, true),
      epochNextCfg' = epochNextCfg.set(curEpoch, curProposalNextCfg),
      epochQcSigners' = epochQcSigners.set(curEpoch, curCommitVotes),
      sealed1WithoutCreator' = (sealed1WithoutCreator or (curEpoch == 1 and crashed0 and not(curCommitVotes.get(0)))),
      curProposalNextCfg' = CFG_NONE,
      curPrepVotes' = PARTICIPANTS.mapBy(_ => false),
      curPrepQc' = false,
      curCommitVotes' = PARTICIPANTS.mapBy(_ => false),
      everPromotedSurvival' = (everPromotedSurvival or promotedContributed),
      everSoloUpgradedToBft' = (everSoloUpgradedToBft or soloUpgradedSurvived),
      everDemotedExcluded' = (everDemotedExcluded or demotedWasExcluded),
      crashed0' = crashed0,
      peerEpoch' = peerEpoch, peerCfg' = peerCfg, peerSkippedEpoch' = peerSkippedEpoch,
      everUnauthenticatedRotation' = everUnauthenticatedRotation,
      everRemovedSignerVoted' = everRemovedSignerVoted,
      everColdPeerCaughtUp' = everColdPeerCaughtUp,
    }
  }

  // Negative-control mutant action: mutate epochCfg without a valid CommitQC.
  action mutateSignerSetUnauthenticated(nextCfg: int): bool = all {
    curEpoch < MAX_EPOCH,
    VALID_CFGS.contains(nextCfg),
    nextCfg != epochCfg.get(curEpoch),
    epochCfg' = epochCfg.set(curEpoch, nextCfg),
    everUnauthenticatedRotation' = true,
    curEpoch' = curEpoch, epochCertified' = epochCertified,
    epochNextCfg' = epochNextCfg, epochQcSigners' = epochQcSigners,
    crashed0' = crashed0, sealed1WithoutCreator' = sealed1WithoutCreator,
    curProposalNextCfg' = curProposalNextCfg, curPrepVotes' = curPrepVotes,
    curPrepQc' = curPrepQc, curCommitVotes' = curCommitVotes,
    peerEpoch' = peerEpoch, peerCfg' = peerCfg, peerSkippedEpoch' = peerSkippedEpoch,
    everRemovedSignerVoted' = everRemovedSignerVoted,
    everPromotedSurvival' = everPromotedSurvival,
    everSoloUpgradedToBft' = everSoloUpgradedToBft,
    everColdPeerCaughtUp' = everColdPeerCaughtUp,
    everDemotedExcluded' = everDemotedExcluded,
  }

  // Peer `p` sequentially authenticates the next epoch transition `pe -> pe + 1`
  // verifying CommitQC_{pe} strictly against `peerCfg[p]` (= S_{pe}), then installs S_{pe + 1}.
  action peerInstallNextEpoch(p: int, mode: str): bool = {
    val pe = peerEpoch.get(p)
    val nextPeerEpoch = pe + 1
    val nextPeerCfg = epochNextCfg.get(pe)
    all {
      PEERS.contains(p),
      not(p == 0 and crashed0),
      pe < curEpoch,
      epochCertified.get(pe),
      peerCfg.get(p) == epochCfg.get(pe),
      peerEpoch' = peerEpoch.set(p, nextPeerEpoch),
      peerCfg' = peerCfg.set(p, nextPeerCfg),
      peerSkippedEpoch' = peerSkippedEpoch,
      everColdPeerCaughtUp' = (
        everColdPeerCaughtUp or
        (p == 5 and nextPeerEpoch == 2 and epochCfg.get(0) != epochCfg.get(1))
      ),
      curEpoch' = curEpoch, epochCfg' = epochCfg, epochCertified' = epochCertified,
      epochNextCfg' = epochNextCfg, epochQcSigners' = epochQcSigners,
      crashed0' = crashed0, sealed1WithoutCreator' = sealed1WithoutCreator,
      curProposalNextCfg' = curProposalNextCfg, curPrepVotes' = curPrepVotes,
      curPrepQc' = curPrepQc, curCommitVotes' = curCommitVotes,
      everUnauthenticatedRotation' = everUnauthenticatedRotation,
      everRemovedSignerVoted' = everRemovedSignerVoted,
      everPromotedSurvival' = everPromotedSurvival,
      everSoloUpgradedToBft' = everSoloUpgradedToBft,
      everDemotedExcluded' = everDemotedExcluded,
    }
  }

  // Negative-control mutant: cold peer at e=0 skips e=1 and jumps directly to e=2 under stale S_0.
  action peerSkipEpochCatchup(p: int): bool = all {
    PEERS.contains(p),
    not(p == 0 and crashed0),
    peerEpoch.get(p) == 0,
    curEpoch == 2,
    epochCertified.get(1),
    peerEpoch' = peerEpoch.set(p, 2),
    peerCfg' = peerCfg.set(p, epochCfg.get(0)),
    peerSkippedEpoch' = peerSkippedEpoch.set(p, true),
    everColdPeerCaughtUp' = everColdPeerCaughtUp,
    curEpoch' = curEpoch, epochCfg' = epochCfg, epochCertified' = epochCertified,
    epochNextCfg' = epochNextCfg, epochQcSigners' = epochQcSigners,
    crashed0' = crashed0, sealed1WithoutCreator' = sealed1WithoutCreator,
    curProposalNextCfg' = curProposalNextCfg, curPrepVotes' = curPrepVotes,
    curPrepQc' = curPrepQc, curCommitVotes' = curCommitVotes,
    everUnauthenticatedRotation' = everUnauthenticatedRotation,
    everRemovedSignerVoted' = everRemovedSignerVoted,
    everPromotedSurvival' = everPromotedSurvival,
    everSoloUpgradedToBft' = everSoloUpgradedToBft,
    everDemotedExcluded' = everDemotedExcluded,
  }

  action stepMode(mode: str): bool = any {
    crashCreator0,
    nondet nextCfg = oneOf(VALID_CFGS)
    proposeCut(nextCfg),
    nondet s = oneOf(PARTICIPANTS)
    castPrepareVote(s, mode),
    liveSignersPrepare(mode),
    formPrepareQc(mode),
    nondet s = oneOf(PARTICIPANTS)
    castCommitVote(s, mode),
    liveSignersCommit(mode),
    sealAndRotateEpoch(mode),
    nondet p = oneOf(PEERS)
    peerInstallNextEpoch(p, mode),
    all {
      mode == "unauthenticatedRotation",
      nondet nextCfg = oneOf(VALID_CFGS)
      mutateSignerSetUnauthenticated(nextCfg),
    },
    all {
      mode == "skipEpochCatchup",
      nondet p = oneOf(PEERS)
      peerSkipEpochCatchup(p),
    },
  }

  action step = stepMode("sound")
  action stepUnauthenticatedRotation = stepMode("unauthenticatedRotation")
  action stepRemovedSignerVotes = stepMode("removedSignerVotes")
  action stepSkipEpochCatchup = stepMode("skipEpochCatchup")
  action stepSubQuorumRotation = stepMode("subQuorumRotation")
  action stepStaleSignerSetOnAnchor = stepMode("staleSignerSetOnAnchor")

  // ---- Core Safety Invariants ----

  // 1. Signer set S_{e+1} changes ONLY via a valid CommitQC certified by q_e of S_e.
  val rotationOnlyAtCertifiedCut: bool = all {
    not(everUnauthenticatedRotation),
    GENESIS_CFGS.contains(epochCfg.get(0)),
    EPOCHS.forall(e =>
      if (e == 0)
        GENESIS_CFGS.contains(epochCfg.get(0))
      else if (e <= curEpoch) all {
        epochCertified.get(e - 1),
        VALID_CFGS.contains(epochNextCfg.get(e - 1)),
        epochCfg.get(e) == epochNextCfg.get(e - 1),
        countSigners(epochQcSigners.get(e - 1)) >= quorumOf(epochCfg.get(e - 1)),
        PARTICIPANTS.forall(s =>
          epochQcSigners.get(e - 1).get(s) implies inRoster(epochCfg.get(e - 1), s)
        ),
      } else all {
        epochCfg.get(e) == CFG_NONE,
        not(epochCertified.get(e)),
        epochNextCfg.get(e) == CFG_NONE,
      }
    ),
  }

  // 2. A signer removed in S_{e+1} cannot vote or contribute to CommitQC_{e+1}.
  val removedSignerCannotVoteNextEpoch: bool = all {
    not(everRemovedSignerVoted),
    CUT_EPOCHS.forall(e =>
      PARTICIPANTS.forall(s =>
        epochQcSigners.get(e).get(s) implies (
          epochCertified.get(e) and inRoster(epochCfg.get(e), s)
        )
      )
    ),
    (curEpoch >= 1 implies
      PARTICIPANTS.forall(s =>
        isRemovedFromPrev(epochCfg.get(0), epochCfg.get(1), s) implies all {
          not(epochQcSigners.get(1).get(s)),
          (curEpoch == 1 implies (not(curPrepVotes.get(s)) and not(curCommitVotes.get(s)))),
        }
      )
    ),
  }

  // 3. When original Creator S0 crashes in e=1, sealing 1->2 is certified without S0 by q_1
  //    active signers of S_1 and necessarily includes promoted signers after promotion/upgrade.
  val promotedSignerEnablesCreatorDropSurvival: bool = all {
    (sealed1WithoutCreator implies all {
      curEpoch == 2,
      epochCertified.get(1),
      not(epochQcSigners.get(1).get(0)),
      countSigners(epochQcSigners.get(1)) >= quorumOf(epochCfg.get(1)),
      (epochCfg.get(0) == CFG_SOLO implies
        PARTICIPANTS.exists(s => isNewlyPromoted(epochCfg.get(0), epochCfg.get(1), s) and epochQcSigners.get(1).get(s))
      ),
      ((epochCfg.get(1) == CFG_ROTATED_REPLACE or epochCfg.get(1) == CFG_PROMOTED_5 or epochCfg.get(1) == CFG_HANDOFF_SOLO or epochCfg.get(1) == CFG_BACKUP_1OF2) implies
        epochQcSigners.get(1).get(4)
      ),
    }),
    // Even without the flag, any CommitQC_1 formed without S0 must use promoted signer(s) in promoted rosters.
    ((epochCertified.get(1) and not(epochQcSigners.get(1).get(0))) implies all {
      countSigners(epochQcSigners.get(1)) >= quorumOf(epochCfg.get(1)),
      (epochCfg.get(0) == CFG_SOLO implies
        PARTICIPANTS.exists(s => isNewlyPromoted(epochCfg.get(0), epochCfg.get(1), s) and epochQcSigners.get(1).get(s))
      ),
      ((epochCfg.get(1) == CFG_ROTATED_REPLACE or epochCfg.get(1) == CFG_PROMOTED_5 or epochCfg.get(1) == CFG_HANDOFF_SOLO or epochCfg.get(1) == CFG_BACKUP_1OF2) implies
        epochQcSigners.get(1).get(4)
      ),
    }),
  }

  // 4. Cold/offline peers must verify each epoch sequentially (S_0 -> S_1 -> S_2) and can never
  //    skip e=1 or hold a stale signer set for their installed epoch.
  val sequentialCatchupVerifiesEachEpochSignerSet: bool =
    PEERS.forall(p => all {
      not(peerSkippedEpoch.get(p)),
      peerEpoch.get(p) >= 0,
      peerEpoch.get(p) <= curEpoch,
      peerCfg.get(p) == epochCfg.get(peerEpoch.get(p)),
      CUT_EPOCHS.forall(e => (e < peerEpoch.get(p)) implies epochCertified.get(e)),
    })

  val safety: bool = all {
    rotationOnlyAtCertifiedCut,
    removedSignerCannotVoteNextEpoch,
    promotedSignerEnablesCreatorDropSurvival,
    sequentialCatchupVerifiesEachEpochSignerSet,
  }

  // ---- Unbounded Inductive Invariant (proves `safety` for ALL depths in Apalache) ----

  val inductiveTypeBounds: bool = all {
    curEpoch.in(EPOCHS),
    epochCfg.in(EPOCHS.setOfMaps(CFG_OR_NONE)),
    epochCertified.in(EPOCHS.setOfMaps(Bool)),
    epochNextCfg.in(EPOCHS.setOfMaps(CFG_OR_NONE)),
    epochQcSigners.in(EPOCHS.setOfMaps(PARTICIPANTS.setOfMaps(Bool))),
    crashed0.in(Bool),
    sealed1WithoutCreator.in(Bool),
    curProposalNextCfg.in(CFG_OR_NONE),
    curPrepVotes.in(PARTICIPANTS.setOfMaps(Bool)),
    curPrepQc.in(Bool),
    curCommitVotes.in(PARTICIPANTS.setOfMaps(Bool)),
    peerEpoch.in(PEERS.setOfMaps(EPOCHS)),
    peerCfg.in(PEERS.setOfMaps(VALID_CFGS)),
    peerSkippedEpoch.in(PEERS.setOfMaps(Bool)),
    everUnauthenticatedRotation.in(Bool),
    everRemovedSignerVoted.in(Bool),
    everPromotedSurvival.in(Bool),
    everSoloUpgradedToBft.in(Bool),
    everColdPeerCaughtUp.in(Bool),
    everDemotedExcluded.in(Bool),
  }

  val inductiveActiveRoundCoupling: bool = all {
    (curEpoch == 0 implies not(crashed0)),
    (curEpoch < MAX_EPOCH implies VALID_CFGS.contains(epochCfg.get(curEpoch))),
    (curEpoch == MAX_EPOCH implies all {
      curProposalNextCfg == CFG_NONE,
      not(curPrepQc),
      PARTICIPANTS.forall(s => not(curPrepVotes.get(s)) and not(curCommitVotes.get(s))),
    }),
    (curEpoch < MAX_EPOCH implies all {
      not(epochCertified.get(curEpoch)),
      epochNextCfg.get(curEpoch) == CFG_NONE,
      PARTICIPANTS.forall(s => not(epochQcSigners.get(curEpoch).get(s))),
      (curProposalNextCfg == CFG_NONE implies all {
        not(curPrepQc),
        PARTICIPANTS.forall(s => not(curPrepVotes.get(s)) and not(curCommitVotes.get(s))),
      }),
      (curPrepQc implies (curProposalNextCfg != CFG_NONE and countSigners(curPrepVotes) >= quorumOf(epochCfg.get(curEpoch)))),
      PARTICIPANTS.forall(s => all {
        (curPrepVotes.get(s) implies inRoster(epochCfg.get(curEpoch), s)),
        (curCommitVotes.get(s) implies (curPrepQc and inRoster(epochCfg.get(curEpoch), s))),
      }),
    }),
    // Epoch 2 itself is never sealed (MAX_EPOCH = 2).
    not(epochCertified.get(2)),
    epochNextCfg.get(2) == CFG_NONE,
    PARTICIPANTS.forall(s => not(epochQcSigners.get(2).get(s))),
  }

  val inductiveSafety: bool = all {
    inductiveTypeBounds,
    inductiveActiveRoundCoupling,
    safety,
  }

  // ---- Non-Vacuity Witnesses ----

  val reachedPromotedCreatorDropSurvival: bool = everPromotedSurvival
  val reachedSoloToBftCreatorDropSurvival: bool = everSoloUpgradedToBft
  val reachedColdPeerSequentialCatchup: bool = everColdPeerCaughtUp
  val reachedDemotedSignerExcluded: bool = everDemotedExcluded

  // ---- Deterministic Unit Tests ----

  // Test 1: 3-of-4 BFT -> promote late-joiner 4 & demote signer 3 -> Creator S0 crashes ->
  // {1, 2, 4} seal Epoch 1->2 -> cold peer 5 catches up sequentially 0->1->2.
  run soundLateJoinerPromotionAndCreatorDropTest =
    initWithGenesis(CFG_BFT4)
      .then(proposeCut(CFG_ROTATED_REPLACE))
      .then(liveSignersPrepare("sound"))
      .then(formPrepareQc("sound"))
      .then(liveSignersCommit("sound"))
      .then(sealAndRotateEpoch("sound"))
      .then(peerInstallNextEpoch(4, "sound"))
      .then(crashCreator0)
      .then(proposeCut(CFG_ROTATED_REPLACE))
      .then(liveSignersPrepare("sound"))
      .then(formPrepareQc("sound"))
      .then(liveSignersCommit("sound"))
      .then(sealAndRotateEpoch("sound"))
      .then(peerInstallNextEpoch(5, "sound"))
      .then(peerInstallNextEpoch(5, "sound"))
      .then(all {
        assert(
          inductiveSafety and
          reachedPromotedCreatorDropSurvival and
          reachedDemotedSignerExcluded and
          reachedColdPeerSequentialCatchup and
          peerEpoch.get(5) == 2 and
          peerCfg.get(5) == CFG_ROTATED_REPLACE
        ),
        step,
      })

  // Test 2: Single-creator 1-of-1 ({S0}, q=1) upgraded mid-session to 3-of-4 BFT ({S0,S1,S2,S3}, q=3) ->
  // Creator S0 crashes -> {S1,S2,S3} seal Epoch 1->2 -> cold peer 5 catches up sequentially 0->1->2.
  run soundSoloToBftUpgradeAndCreatorDropTest =
    initWithGenesis(CFG_SOLO)
      .then(proposeCut(CFG_BFT4))
      .then(liveSignersPrepare("sound"))
      .then(formPrepareQc("sound"))
      .then(liveSignersCommit("sound"))
      .then(sealAndRotateEpoch("sound"))
      .then(crashCreator0)
      .then(proposeCut(CFG_BFT4))
      .then(liveSignersPrepare("sound"))
      .then(formPrepareQc("sound"))
      .then(liveSignersCommit("sound"))
      .then(sealAndRotateEpoch("sound"))
      .then(peerInstallNextEpoch(5, "sound"))
      .then(peerInstallNextEpoch(5, "sound"))
      .then(all {
        assert(
          inductiveSafety and
          reachedSoloToBftCreatorDropSurvival and
          reachedPromotedCreatorDropSurvival and
          reachedColdPeerSequentialCatchup and
          peerEpoch.get(5) == 2 and
          peerCfg.get(5) == CFG_BFT4
        ),
        step,
      })

  // Negative-control test 1: Unauthenticated rotation breaks rotationOnlyAtCertifiedCut.
  run unauthenticatedRotationViolatesTest =
    initWithGenesis(CFG_BFT4)
      .then(mutateSignerSetUnauthenticated(CFG_ROTATED_REPLACE))
      .then(all { assert(not(rotationOnlyAtCertifiedCut)), step })

  // Negative-control test 2: Removed signer 3 voting in Epoch 1 breaks removedSignerCannotVoteNextEpoch.
  run removedSignerVotesViolatesTest =
    initPostRotationEpoch1
      .then(proposeCut(CFG_ROTATED_REPLACE))
      .then(castPrepareVote(3, "removedSignerVotes"))
      .then(all { assert(not(removedSignerCannotVoteNextEpoch)), step })

  // Negative-control test 3: Cold peer skipping Epoch 1 breaks sequentialCatchupVerifiesEachEpochSignerSet.
  run skipEpochCatchupViolatesTest =
    initEpoch2ColdPeer
      .then(peerSkipEpochCatchup(5))
      .then(all { assert(not(sequentialCatchupVerifiesEachEpochSignerSet)), step })

  // Negative-control test 4: Sub-quorum rotation breaks rotationOnlyAtCertifiedCut.
  run subQuorumRotationViolatesTest =
    initWithGenesis(CFG_BFT4)
      .then(proposeCut(CFG_ROTATED_REPLACE))
      .then(castPrepareVote(0, "subQuorumRotation"))
      .then(castPrepareVote(1, "subQuorumRotation"))
      .then(formPrepareQc("subQuorumRotation"))
      .then(castCommitVote(0, "subQuorumRotation"))
      .then(castCommitVote(1, "subQuorumRotation"))
      .then(sealAndRotateEpoch("subQuorumRotation"))
      .then(all { assert(not(rotationOnlyAtCertifiedCut)), step })

  // Negative-control test 5: Stale signer set on successor anchor breaks rotationOnlyAtCertifiedCut.
  run staleSignerSetOnAnchorViolatesTest =
    initWithGenesis(CFG_BFT4)
      .then(proposeCut(CFG_ROTATED_REPLACE))
      .then(liveSignersPrepare("staleSignerSetOnAnchor"))
      .then(formPrepareQc("staleSignerSetOnAnchor"))
      .then(liveSignersCommit("staleSignerSetOnAnchor"))
      .then(sealAndRotateEpoch("staleSignerSetOnAnchor"))
      .then(all { assert(not(rotationOnlyAtCertifiedCut)), step })
}
