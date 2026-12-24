// A member that was offline while it was made a member again stops following the room.
//
// The member's client goes from the epoch it last installed (the source) straight to the room's current one,
// which can be several epochs later. When the source epoch's ACL does not hold the member, recovery accepts
// that epoch as the source of the member's own old rows only on the certified frontier of the target epoch.
// The frontier records the epoch the member was admitted in. The check asked for an admission in the target
// epoch itself, so a member admitted while it was away, with one more epoch closed before it came back, was
// refused, and coming back again asked the same question.
//
// Rule under test: the admission is later than the source epoch and not later than the target. A member the
// source ACL lacks and the target ACL holds always satisfies it. A removed member has no admission, and its
// own rows pass on that (unchanged).
//   SOUND: that rule.   base: the shipped check, admission in the target epoch.
module memberReturnSkippedEpochs {
  pure val MAX_EPOCH = 6
  pure val NONE = -1

  var exact: bool          // the shipped check
  var room: int            // the room's epoch
  var admission: int       // the member's certified admission epoch there; NONE when it is not a member
  var members: Set[int]    // the epochs whose ACL holds the member
  var client: int          // the epoch the member's client is in
  var refused: bool        // its last install was refused

  action initWith(e: bool): bool = all {
    exact' = e, room' = 0, admission' = 0, members' = Set(0), client' = 0, refused' = false,
  }
  action init = initWith(false)
  action initBase = initWith(true)

  // The creator closes the epoch; the member is in the next ACL or not.
  action close(member: bool): bool = all {
    room < MAX_EPOCH,
    room' = room + 1,
    admission' = if (not(member)) NONE else if (admission == NONE) room + 1 else admission,
    members' = if (member) members.union(Set(room + 1)) else members,
    exact' = exact, client' = client, refused' = refused,
  }

  def sourceAccepted: bool =
    members.contains(client) or admission == NONE or
      (if (exact) admission == room else client < admission and admission <= room)

  // The member's client comes back and installs the room's current epoch.
  action install: bool = all {
    client < room,
    refused' = not(sourceAccepted),
    client' = if (sourceAccepted) room else client,
    exact' = exact, room' = room, admission' = admission, members' = members,
  }

  action step = any { nondet member = Set(true, false).oneOf() close(member), install }

  val follows: bool = not(refused)
  // Reached: a client of an epoch without the member, two or more epochs behind its admission or the room.
  val reachedAdmittedWhileAway: bool =
    not(members.contains(client)) and admission > client and room > admission

  run returnsAfterAdmissionTest = init
    .then(close(false)).then(install).then(close(true)).then(close(true)).then(close(true)).then(install)
    .expect(client == 4 and follows)
  run baseRefusesReturnTest = initBase
    .then(close(false)).then(install).then(close(true)).then(close(true)).then(install)
    .expect(client == 1 and not(follows))
  run baseReturnsInAdmissionEpochTest = initBase
    .then(close(false)).then(install).then(close(true)).then(install)
    .expect(client == 2 and follows)
}
