module verifiedVertexCarry {
  // Decision row 156 (S9b, under R3 = owner decision #20: a live install/adopt is not an open; owner
  // rule #28). A room session keeps one ledger of vertex extraction facts across its installs
  // (createCreatorCensusVertexFacts, forked install to install). Each fact is the result of a fresh
  // extraction of exact row bytes under one tuple (anchor, parameters, ACL). A later replay or census in
  // any later install of the SAME session may answer from a fact instead of extracting again, but only:
  // - for the exact bytes it has just read from native custody (the custody recheck: a fact is found by
  //   the bytes now in custody, never by a row position or a remembered read);
  // - under the same anchor, the same parameters (the prepared admission's blueprint digest) and the same
  //   ACL snapshot (all three are in the key);
  // - with the same admission object, or a digest-equal one, when both the fact's object (when the fact
  //   was stored) and the check's object have been seen to succeed in a fresh extraction in this session.
  //   Admission objects are process-local capabilities: a digest-equal object that never succeeded may be
  //   a lookalike, which the kernel rejects, and a failure under a lookalike says nothing about a genuine
  //   object;
  // - inside the session that extracted it. A reopen starts a new ledger and a new proven set: object
  //   identities (admissions, ACL snapshots) are re-minted by the new process.
  // A row whose own anchor differs from the expected anchor is answered "fail" from its bytes: the kernel
  // fails such a row before it consults a key, an admission or a signature.
  //
  // The extraction is an arbitrary pure function of (bytes, parameters, membership) for a row checked
  // under its own anchor, fixed at init (`table`). Membership is a pure function of the ACL snapshot's
  // content (`member`). An ACL epoch's snapshot can be replaced within the epoch (a revocation): the
  // key must name the snapshot, not the epoch.
  //
  // Safety (exactCarry): every check answers exactly what a fresh extraction of the bytes now in custody,
  // under the check's tuple and admission object, answers.
  // Mutants (each violates exactCarry): a key without the anchor; without the parameters; without the
  // ACL; keyed by the ACL epoch label instead of its snapshot (a revocation within the epoch); a carry
  // that answers from a remembered read instead of the bytes now in custody; a ledger kept across a
  // reopen; a digest-equal admission carried without the proven-in-session check.
  pure val ROWS = Set(0, 1)
  pure val BYTES = Set(0, 1, 2)
  pure val ANCHORS = Set(0, 1)
  pure val DIGESTS = Set(0, 1)
  pure val OBJECTS = Set(0, 1, 2)
  pure val ACLS = Set(0, 1)
  pure val SNAPSHOTS = Set(0, 1, 2)
  pure val NONE = -1
  pure val MAX_REOPENS = 2

  // obj: the admission object the fact was extracted under; digest: its blueprint digest, kept only when that
  // object was proven in this session when the fact was stored (NONE otherwise), so it matches by identity only.
  type Fact = { bytes: int, anchor: int, obj: int, digest: int, snapshot: int, result: bool }

  // Fixed at init: the outcome per (bytes, blueprint digest, membership) under the row's own anchor.
  var table: (int, int, bool) -> bool
  // Fixed at init: each byte string's own anchor.
  var ownAnchor: int -> int
  // Fixed at init: membership of the signer in each ACL snapshot content.
  var member: int -> bool
  // Per session (re-minted at reopen): each admission object's digest, and whether it is genuine.
  var objDigest: int -> int
  var objGenuine: int -> bool
  // The ACL epoch label's current snapshot (a revocation within the epoch replaces it).
  var aclOf: int -> int
  // Native custody: row -> exact bytes (NONE: absent).
  var custody: int -> int
  // The current install's anchor, admission object and ACL label.
  var anchor: int
  var admission: int
  var acl: int
  var ledger: Set[Fact]
  var proven: Set[int]
  var lastRead: int -> int
  var reopens: int
  var installs: int
  // The last check.
  var lastBytes: int
  var lastAnchor: int
  var lastAdmission: int
  var lastSnapshot: int
  var lastAnswer: bool
  var lastPath: str

  pure def fresh(t: (int, int, bool) -> bool, own: int -> int, mem: int -> bool, dig: int -> int, gen: int -> bool,
                 bytes: int, a: int, o: int, s: int): bool =
    bytes != NONE and own.get(bytes) == a and gen.get(o) and t.get((bytes, dig.get(o), mem.get(s)))

  val exactCarry = lastPath == "none" or
    lastAnswer == fresh(table, ownAnchor, member, objDigest, objGenuine, lastBytes, lastAnchor, lastAdmission, lastSnapshot)
  val safety = exactCarry

  // Witnesses (expected violated): a carry across an install, the anchor short-circuit, a fresh extraction.
  val noCarry = lastPath != "carry"
  val noCarryAfterInstall = not(lastPath == "carry" and installs > 0)
  val noShortCircuit = lastPath != "anchor"
  val noFresh = lastPath != "fresh"

  action init = {
    nondet t = tuples(BYTES, DIGESTS, Set(true, false)).setOfMaps(Bool).oneOf()
    nondet own = BYTES.setOfMaps(ANCHORS).oneOf()
    nondet mem = SNAPSHOTS.setOfMaps(Bool).oneOf()
    nondet dig = OBJECTS.setOfMaps(DIGESTS).oneOf()
    nondet gen = OBJECTS.setOfMaps(Bool).oneOf()
    nondet labels = ACLS.setOfMaps(SNAPSHOTS).oneOf()
    nondet c = ROWS.setOfMaps(BYTES).oneOf()
    nondet a = ANCHORS.oneOf()
    nondet o = OBJECTS.oneOf()
    nondet l = ACLS.oneOf()
    all {
      table' = t, ownAnchor' = own, member' = mem, objDigest' = dig, objGenuine' = gen, aclOf' = labels,
      custody' = c, anchor' = a, admission' = o, acl' = l,
      ledger' = Set(), proven' = Set(), lastRead' = ROWS.mapBy(r => NONE), reopens' = 0, installs' = 0,
      lastBytes' = NONE, lastAnchor' = a, lastAdmission' = o, lastSnapshot' = NONE, lastAnswer' = false, lastPath' = "none",
    }
  }

  action keepFixed = all { table' = table, ownAnchor' = ownAnchor, member' = member }
  action keepLast = all {
    lastBytes' = lastBytes, lastAnchor' = lastAnchor, lastAdmission' = lastAdmission, lastSnapshot' = lastSnapshot,
    lastAnswer' = lastAnswer, lastPath' = lastPath,
  }

  // Native custody changes: a row is rewritten, retired or replaced.
  action mutateCustody = {
    nondet r = ROWS.oneOf()
    nondet b = BYTES.union(Set(NONE)).oneOf()
    all {
      custody' = custody.set(r, b), keepFixed, keepLast,
      objDigest' = objDigest, objGenuine' = objGenuine, aclOf' = aclOf, anchor' = anchor, admission' = admission, acl' = acl,
      ledger' = ledger, proven' = proven, lastRead' = lastRead, reopens' = reopens, installs' = installs,
    }
  }

  // A round change: the next install of the same session (new anchor, admission object and ACL label).
  action install = {
    nondet a = ANCHORS.oneOf()
    nondet o = OBJECTS.oneOf()
    nondet l = ACLS.oneOf()
    all {
      anchor' = a, admission' = o, acl' = l, installs' = installs + 1, keepFixed, keepLast,
      objDigest' = objDigest, objGenuine' = objGenuine, aclOf' = aclOf, custody' = custody,
      ledger' = ledger, proven' = proven, lastRead' = lastRead, reopens' = reopens,
    }
  }

  // A revocation within the ACL epoch: the label now names another snapshot.
  action revokeWithinEpoch = {
    nondet s = SNAPSHOTS.oneOf()
    all {
      aclOf' = aclOf.set(acl, s), keepFixed, keepLast,
      objDigest' = objDigest, objGenuine' = objGenuine, custody' = custody, anchor' = anchor, admission' = admission,
      acl' = acl, ledger' = ledger, proven' = proven, lastRead' = lastRead, reopens' = reopens, installs' = installs,
    }
  }

  // A reopen: a new process re-mints admission objects; the ledger and proven set start empty
  // (keepAcross: the mutant keeps both).
  action reopen(keepAcross: bool): bool = {
    nondet dig = OBJECTS.setOfMaps(DIGESTS).oneOf()
    nondet gen = OBJECTS.setOfMaps(Bool).oneOf()
    all {
      reopens < MAX_REOPENS, reopens' = reopens + 1, objDigest' = dig, objGenuine' = gen,
      ledger' = if (keepAcross) ledger else Set(), proven' = if (keepAcross) proven else Set(),
      lastRead' = ROWS.mapBy(r => NONE), keepFixed, aclOf' = aclOf, custody' = custody, anchor' = anchor,
      admission' = admission, acl' = acl, installs' = installs,
      lastBytes' = lastBytes, lastAnchor' = lastAnchor, lastAdmission' = lastAdmission, lastSnapshot' = lastSnapshot,
      lastAnswer' = lastAnswer, lastPath' = "none",
    }
  }

  // The same admission object, or the same blueprint digest with the check's object proven (the fact's
  // digest is NONE unless its own object was proven when it was stored).
  pure def sameAdmission(f: Fact, o: int, dig: int -> int, prov: Set[int], requireProven: bool): bool =
    f.obj == o or (f.digest != NONE and f.digest == dig.get(o) and (not(requireProven) or prov.contains(o)))

  // Key shape: which tuple fields a lookup compares, and how.
  type Key = { useAnchor: bool, useDigest: bool, useAcl: bool, aclByLabel: bool, recheckCustody: bool, requireProven: bool }

  // One replay/census row check (any of the current install's planes: anchor, admission and ACL label
  // are chosen per check, the current ones or an older plane's).
  action check(k: Key): bool = {
    nondet r = ROWS.oneOf()
    nondet a = ANCHORS.oneOf()
    nondet o = OBJECTS.oneOf()
    nondet l = ACLS.oneOf()
    // The short-circuit applies only when the kernel's closed-input preconditions hold; otherwise the
    // kernel runs and its failure under the foreign anchor is retained like any other fact.
    nondet shortCircuit = Bool.oneOf()
    val now = custody.get(r)
    val keyBytes = if (k.recheckCustody or lastRead.get(r) == NONE) now else lastRead.get(r)
    val s = aclOf.get(l)
    val keyAcl = if (k.aclByLabel) l else s
    val hits = ledger.filter(f => f.bytes == keyBytes and (not(k.useAnchor) or f.anchor == a) and
      (not(k.useDigest) or sameAdmission(f, o, objDigest, proven, k.requireProven)) and
      (not(k.useAcl) or f.snapshot == keyAcl))
    val answer = fresh(table, ownAnchor, member, objDigest, objGenuine, now, a, o, s)
    val provenAfter = if (answer) proven.union(Set(o)) else proven
    val storedDigest = if (not(k.requireProven) or provenAfter.contains(o)) objDigest.get(o) else NONE
    val placeholder = { bytes: NONE, anchor: NONE, obj: NONE, digest: NONE, snapshot: NONE, result: false }
    nondet h = (if (hits == Set()) Set(placeholder) else hits).oneOf()
    all {
      now != NONE,
      if (shortCircuit and ownAnchor.get(now) != a) all {
        lastAnswer' = false, lastPath' = "anchor", ledger' = ledger, proven' = proven,
      } else if (hits != Set()) all {
        lastAnswer' = h.result, lastPath' = "carry", ledger' = ledger, proven' = proven,
      } else all {
        lastAnswer' = answer, lastPath' = "fresh",
        ledger' = ledger.union(Set({ bytes: now, anchor: a, obj: o, digest: storedDigest, snapshot: keyAcl, result: answer })),
        proven' = provenAfter,
      },
      lastBytes' = now, lastAnchor' = a, lastAdmission' = o, lastSnapshot' = s, lastRead' = lastRead.set(r, now),
      keepFixed, objDigest' = objDigest, objGenuine' = objGenuine, aclOf' = aclOf, custody' = custody,
      anchor' = anchor, admission' = admission, acl' = acl, reopens' = reopens, installs' = installs,
    }
  }

  pure val SOUND = { useAnchor: true, useDigest: true, useAcl: true, aclByLabel: false, recheckCustody: true, requireProven: true }

  action stepWith(k: Key, keepAcross: bool): bool = any {
    mutateCustody, install, revokeWithinEpoch, reopen(keepAcross), check(k),
  }
  action step = stepWith(SOUND, false)
  action stepKeyNoAnchor = stepWith(SOUND.with("useAnchor", false), false)
  action stepKeyNoParams = stepWith(SOUND.with("useDigest", false), false)
  action stepKeyNoAcl = stepWith(SOUND.with("useAcl", false), false)
  action stepKeyAclEpochLabel = stepWith(SOUND.with("aclByLabel", true), false)
  action stepNoCustodyRecheck = stepWith(SOUND.with("recheckCustody", false), false)
  action stepAcrossReopen = stepWith(SOUND, true)
  action stepNoProvenAdmission = stepWith(SOUND.with("requireProven", false), false)
}
