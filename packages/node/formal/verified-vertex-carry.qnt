module verifiedVertexCarry {
  // Decision row 156 (S9b, under R3 = owner decision #20: a live install/adopt is not an open). A room
  // session keeps one ledger of vertex verification facts across its installs. Each fact is the result of
  // a fresh verification of exact row bytes under one tuple (anchor, parameters, ACL epoch). A later
  // replay or census, in any later install of the SAME session, may answer from a fact instead of
  // verifying again, but only:
  // - for the exact bytes it has just read from native custody (the custody recheck: the fact is found by
  //   the bytes now in custody, never by a row position or a remembered read);
  // - under the same anchor, parameters and ACL epoch (all three are in the key);
  // - inside the session that verified it. A reopen starts a new ledger: an ACL epoch label (and any
  //   process-local identity) means something only inside the session that assigned it.
  //
  // The verification itself is an arbitrary pure function of (bytes, anchor, parameters, ACL membership),
  // fixed at init (`table`), so the model cannot rely on a particular outcome. ACL epoch labels name a
  // membership that is chosen per session (`aclMeaning`), re-chosen at every reopen.
  //
  // Safety (exactCarry): every check answers exactly what a fresh verification of the bytes now in custody,
  // under the check's tuple, answers. Mutants: a key without the anchor, without the parameters, without
  // the ACL epoch; a carry that answers from a remembered read instead of the bytes now in custody; a
  // ledger kept across a reopen. Each violates exactCarry.
  pure val ROWS = Set(0, 1)
  pure val BYTES = Set(0, 1, 2)
  pure val ANCHORS = Set(0, 1)
  pure val PARAMS = Set(0, 1)
  pure val ACLS = Set(0, 1)
  pure val NONE = -1
  pure val MAX_REOPENS = 2

  type Tuple = { anchor: int, params: int, acl: int }
  type Fact = { bytes: int, anchor: int, params: int, acl: int, result: bool }

  // Fixed at init: verification outcome per (bytes, anchor, params, member).
  var table: (int, int, int, bool) -> bool
  // Per session: does ACL epoch label `acl` admit the signer?
  var aclMeaning: int -> bool
  // Native custody: row -> exact bytes (NONE: absent).
  var custody: int -> int
  // The current install's tuple.
  var tuple: Tuple
  var ledger: Set[Fact]
  // What the last read of each row returned (only the noCustody mutant answers from it).
  var lastRead: int -> int
  var reopens: int
  var installs: int
  // The last check.
  var lastBytes: int
  var lastTuple: Tuple
  var lastMember: bool
  var lastAnswer: bool
  var lastPath: str

  pure def verifyFresh(t: (int, int, int, bool) -> bool, bytes: int, anchor: int, params: int, member: bool): bool =
    if (bytes == NONE) false else t.get((bytes, anchor, params, member))

  // Safety: the answer is the fresh verification of what custody held at the check, under its tuple.
  val exactCarry = lastPath == "none" or lastAnswer == verifyFresh(table, lastBytes, lastTuple.anchor, lastTuple.params, lastMember)
  val safety = exactCarry

  // Witnesses (expected violated: the carry is used, across an install, and fresh checks happen).
  val noCarry = lastPath != "carry"
  val noCarryAfterInstall = not(lastPath == "carry" and installs > 0)
  val noFresh = lastPath != "fresh"

  action init = {
    nondet t = tuples(BYTES, ANCHORS, PARAMS, Set(true, false)).setOfMaps(Bool).oneOf()
    nondet meaning = ACLS.setOfMaps(Bool).oneOf()
    nondet c = ROWS.setOfMaps(BYTES).oneOf()
    nondet a = ANCHORS.oneOf()
    nondet p = PARAMS.oneOf()
    nondet l = ACLS.oneOf()
    all {
      table' = t,
      aclMeaning' = meaning, custody' = c, tuple' = { anchor: a, params: p, acl: l },
      ledger' = Set(), lastRead' = ROWS.mapBy(r => NONE), reopens' = 0, installs' = 0,
      lastBytes' = NONE, lastTuple' = { anchor: a, params: p, acl: l }, lastMember' = false,
      lastAnswer' = false, lastPath' = "none",
    }
  }

  action keepRest = all {
    table' = table, ledger' = ledger, lastRead' = lastRead, reopens' = reopens,
    lastBytes' = lastBytes, lastTuple' = lastTuple, lastMember' = lastMember, lastAnswer' = lastAnswer, lastPath' = lastPath,
  }

  // Native custody changes: a row is rewritten, retired or replaced (any time, any session).
  action mutateCustody = {
    nondet r = ROWS.oneOf()
    nondet b = BYTES.union(Set(NONE)).oneOf()
    all { custody' = custody.set(r, b), tuple' = tuple, aclMeaning' = aclMeaning, installs' = installs, keepRest }
  }

  // A round change: the next install of the same session may carry a new anchor, parameters and ACL epoch.
  action install = {
    nondet a = ANCHORS.oneOf()
    nondet p = PARAMS.oneOf()
    nondet l = ACLS.oneOf()
    all {
      tuple' = { anchor: a, params: p, acl: l }, installs' = installs + 1, custody' = custody, aclMeaning' = aclMeaning,
      keepRest,
    }
  }

  // A reopen: a new session. ACL epoch labels get a new meaning; the ledger starts empty (keepAcross: mutant).
  action reopen(keepAcross: bool): bool = {
    nondet meaning = ACLS.setOfMaps(Bool).oneOf()
    all {
      reopens < MAX_REOPENS, reopens' = reopens + 1, aclMeaning' = meaning,
      ledger' = if (keepAcross) ledger else Set(), lastRead' = ROWS.mapBy(r => NONE),
      table' = table, custody' = custody, tuple' = tuple, installs' = installs,
      lastBytes' = lastBytes, lastTuple' = lastTuple, lastMember' = lastMember, lastAnswer' = lastAnswer, lastPath' = "none",
    }
  }

  pure def keyMatch(f: Fact, bytes: int, t: Tuple, useAnchor: bool, useParams: bool, useAcl: bool): bool =
    f.bytes == bytes and (not(useAnchor) or f.anchor == t.anchor) and (not(useParams) or f.params == t.params) and
      (not(useAcl) or f.acl == t.acl)

  // One replay/census row check under the current tuple. The custody recheck reads the row's bytes now;
  // the noCustody mutant answers from the bytes of its previous read of that row instead.
  action check(useAnchor: bool, useParams: bool, useAcl: bool, recheckCustody: bool): bool = {
    nondet r = ROWS.oneOf()
    val now = custody.get(r)
    val keyBytes = if (recheckCustody or lastRead.get(r) == NONE) now else lastRead.get(r)
    val member = aclMeaning.get(tuple.acl)
    val hits = ledger.filter(f => keyMatch(f, keyBytes, tuple, useAnchor, useParams, useAcl))
    val fresh = verifyFresh(table, now, tuple.anchor, tuple.params, member)
    val placeholder = { bytes: NONE, anchor: NONE, params: NONE, acl: NONE, result: false }
    nondet h = (if (hits == Set()) Set(placeholder) else hits).oneOf()
    all {
      now != NONE,
      if (hits != Set()) all {
        lastAnswer' = h.result, lastPath' = "carry", ledger' = ledger,
      } else all {
        lastAnswer' = fresh, lastPath' = "fresh",
        ledger' = ledger.union(Set({ bytes: now, anchor: tuple.anchor, params: tuple.params, acl: tuple.acl, result: fresh })),
      },
      lastBytes' = now, lastTuple' = tuple, lastMember' = member, lastRead' = lastRead.set(r, now),
      table' = table, custody' = custody, tuple' = tuple, aclMeaning' = aclMeaning, reopens' = reopens, installs' = installs,
    }
  }

  action stepWith(useAnchor: bool, useParams: bool, useAcl: bool, recheckCustody: bool, keepAcross: bool): bool = any {
    mutateCustody, install, reopen(keepAcross), check(useAnchor, useParams, useAcl, recheckCustody),
  }
  action step = stepWith(true, true, true, true, false)
  action stepKeyNoAnchor = stepWith(false, true, true, true, false)
  action stepKeyNoParams = stepWith(true, false, true, true, false)
  action stepKeyNoAcl = stepWith(true, true, false, true, false)
  action stepNoCustodyRecheck = stepWith(true, true, true, false, false)
  action stepAcrossReopen = stepWith(true, true, true, true, true)
}
