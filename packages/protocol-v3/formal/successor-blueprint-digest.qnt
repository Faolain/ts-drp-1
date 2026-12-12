// Row 183 (owner decision #32), defense in depth: a room's blueprint digest, and with it the runtime profile its
// reducer runs under, never changes at an ordinary close. The creator's close preparation refuses a different digest
// (creator-close.ts prepareClose); a member opening the successor trust (openSuccessorTrust) now refuses it too, so a
// creator that bypasses its own preparation and certifies a cut with another digest is not adopted.
//
// Model: each step, the creator certifies a successor carrying some digest (honest: the room's; hostile: any), and a
// member opens it. `checkDigest` is the fix; `initNoCheck` is the pre-fix opener, which compared the digest only for
// the forward-promotion variant.
module successorBlueprintDigest {
  pure val DIGESTS = Set(1, 2, 3)

  var roomDigest: int
  var adoptedDigests: List[int]
  var refused: int
  var checkDigest: bool

  // The member's open: the certified successor is adopted unless the check is on and the digest differs.
  action open(certified: int): bool = all {
    if (checkDigest and certified != roomDigest) all {
      refused' = refused + 1,
      adoptedDigests' = adoptedDigests,
    } else all {
      refused' = refused,
      adoptedDigests' = adoptedDigests.append(certified),
    },
    roomDigest' = roomDigest,
    checkDigest' = checkDigest,
  }

  action step = nondet certified = DIGESTS.oneOf()
  open(certified)

  action initWith(check: bool): bool = all {
    roomDigest' = 1,
    adoptedDigests' = List(),
    refused' = 0,
    checkDigest' = check,
  }
  action init = initWith(true)
  action initNoCheck = initWith(false)

  // Every adopted successor runs the room's blueprint (and so its runtime profile).
  val digestKept = adoptedDigests.foldl(true, (ok, d) => ok and d == roomDigest)
  val safety = digestKept

  // Witnesses: an honest successor is adopted, and a hostile one is refused.
  val honestAdopted = adoptedDigests.length() > 0
  val hostileRefused = refused > 0

  run fixHonestTest = init.then(open(1)).expect(digestKept and adoptedDigests.length() == 1)
  run fixHostileTest = init.then(open(2)).expect(digestKept and refused == 1 and adoptedDigests.length() == 0)
  run noCheckTest = initNoCheck.then(open(2)).expect(not(digestKept))
}
