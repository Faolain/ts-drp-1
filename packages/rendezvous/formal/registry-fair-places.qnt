module registryFairPlaces {
  // Who holds the places of one room in the HTTP registry (registry.ts RegistryServer) when the room has more members
  // than places, while one client floods it. A client is a network address. It can sign as many Peer IDs as it likes.
  // Here the honest clients 1 to 4 have one peer each, and client 0 floods with three.
  //
  // A registration is counted for its client, then checked (signature and addresses, while others run), then placed. In
  // a full room it takes the place of a random record of the client that holds the most, the newcomer counted in.
  // The registry also keeps the last sequence of each stored record, in a ledger with a bound of its own.
  //
  // Properties:
  //   bounded      - the room, the tracked clients and the ledger stay within their bounds.
  //   admitted     - an honest registration is never refused, so nobody is locked out for good.
  //   lookupServed - a lookup is never refused, whether or not its sender holds a place.
  //   fair         - an honest member loses its place only while no client holds more than one.
  //   leaverFree   - a member that leaves without holding a place costs no other member its place.
  //
  // Inits:
  //   init            - the fix: every property holds.
  //   initRefuses     - before: a full room refuses newcomers (violates admitted).
  //   initByPeer      - before: clients are told apart by the Peer ID they claim, checked or not
  //                     (violates lookupServed and admitted).
  //   initChecksEarly - before: the room is counted only before the checks, so registrations that run at the same time
  //                     exceed it (violates bounded).
  //   initAny         - rejected: a newcomer takes the place of any random record (violates fair).
  //   initKeepsLedger - rejected: a record that loses its place stays in the ledger, which fills up (violates admitted).
  //   initLeaverTakes - rejected: the short-lived record of a leaving member is placed like any other
  //                     (violates leaverFree).
  //
  // Not modelled: the number of requests of one client, the number of rooms, the choice of an answer (the tests), and
  // floods from more addresses than the registry has places.
  pure val PLACES = 3
  pure val CLIENTS = 5
  pure val LEDGER = 4
  pure val FLOODER = 0
  pure val HONEST = 1.to(4)
  type Record = { client: int, peer: int }
  pure val FLOOD: Set[Record] = 10.to(12).map(p => { client: FLOODER, peer: p })

  pure val REFUSE = 0
  pure val ANY = 1
  pure val MOST = 2
  type Mode = { full: int, byPeer: bool, checksEarly: bool, keepsLedger: bool, leaverTakes: bool }
  pure val FIX: Mode = { full: MOST, byPeer: false, checksEarly: false, keepsLedger: false, leaverTakes: false }

  // tracked: the keys counted in this request window. checking: registrations between count and placement.
  type S = { room: Set[Record], ledger: Set[Record], tracked: Set[int], checking: Set[Record],
             refused: bool, lookupRefused: bool, unfair: bool, leaverCost: bool, turns: bool }
  var mode: Mode
  var s: S

  action start(m: Mode): bool = all {
    mode' = m,
    s' = { room: Set(), ledger: Set(), tracked: Set(), checking: Set(),
           refused: false, lookupRefused: false, unfair: false, leaverCost: false, turns: false },
  }
  action init = start(FIX)
  action initRefuses = start({ ...FIX, full: REFUSE })
  action initByPeer = start({ ...FIX, byPeer: true })
  action initChecksEarly = start({ ...FIX, checksEarly: true })
  action initAny = start({ ...FIX, full: ANY })
  action initKeepsLedger = start({ ...FIX, keepsLedger: true })
  action initLeaverTakes = start({ ...FIX, leaverTakes: true })

  pure def held(room: Set[Record], client: int): int = room.filter(r => r.client == client).size()
  // The records that may lose their place to `r`.
  pure def victims(m: Mode, room: Set[Record], r: Record): Set[Record] = {
    val after = room.union(Set(r))
    val most = after.filter(a => after.forall(b => held(after, b.client) <= held(after, a.client)))
    if (m.full == ANY) room else most.exclude(Set(r))
  }
  pure def isHonest(r: Record): bool = r.client != FLOODER

  // Counts a request for its client. False when the registry tracks too many clients already.
  def tracks(key: int): bool = s.tracked.contains(key) or s.tracked.size() < CLIENTS
  def keyOf(r: Record): int = if (mode.byPeer) r.peer else r.client

  def refuseHonest(r: Record): S = { ...s, refused: s.refused or isHonest(r) }
  action beginFor(r: Record): bool = all {
    not(s.checking.contains(r)), s.checking.size() < 2,
    s' = if (not(tracks(keyOf(r))) or (mode.full == REFUSE and not(s.room.contains(r)) and s.room.size() >= PLACES))
        refuseHonest(r)
      else { ...s, tracked: s.tracked.union(Set(keyOf(r))), checking: s.checking.union(Set(r)) },
    mode' = mode,
  }
  // The checks are done: the record is stored, refreshed, or takes a place.
  action placeFor(r: Record, victim: Record, leaving: bool): bool = {
    val full = not(s.room.contains(r)) and s.room.size() >= PLACES and not(mode.checksEarly)
    val rest = { ...s, checking: s.checking.exclude(Set(r)) }
    val unfair = isHonest(victim) and s.room.union(Set(r)).exists(a => held(s.room.union(Set(r)), a.client) > 1)
    s' = if (not(s.ledger.contains(r)) and s.ledger.size() >= LEDGER)
        { ...rest, refused: s.refused or isHonest(r) }
      else if (not(full))
        { ...rest, room: s.room.union(Set(r)), ledger: s.ledger.union(Set(r)) }
      else
        { ...rest, room: s.room.exclude(Set(victim)).union(Set(r)),
                   ledger: (if (mode.keepsLedger) s.ledger else s.ledger.exclude(Set(victim))).union(Set(r)),
                   unfair: s.unfair or unfair, leaverCost: s.leaverCost or leaving,
                   turns: s.turns or (isHonest(r) and isHonest(victim)) }
  }

  action register = {
    nondet client = HONEST.oneOf()
    beginFor({ client: client, peer: client })
  }
  action flood = {
    nondet r = FLOOD.oneOf()
    beginFor(r)
  }
  action place = all {
    s.checking != Set(),
    nondet r = s.checking.oneOf()
    nondet victim = (if (victims(mode, s.room, r) == Set()) Set(r) else victims(mode, s.room, r)).oneOf()
    placeFor(r, victim, false),
    mode' = mode,
  }
  // A record with an invented Peer ID fails its checks: only its client was counted.
  action invent = {
    nondet peer = 20.to(25).oneOf()
    val key = if (mode.byPeer) peer else FLOODER
    all {
      tracks(key),
      s' = { ...s, tracked: s.tracked.union(Set(key)) },
      mode' = mode,
    }
  }
  action lookup = {
    nondet client = HONEST.oneOf()
    all {
      // With keys by claimed Peer ID, lookups were counted by address in the same table.
      val key = if (mode.byPeer) 100 + client else client
      s' = if (tracks(key)) { ...s, tracked: s.tracked.union(Set(key)) } else { ...s, lookupRefused: true },
      mode' = mode,
    }
  }
  // A member leaves: its record gives the place back, and without a place there is nothing to give back.
  action leave = {
    nondet client = HONEST.oneOf()
    val r = { client: client, peer: client }
    all {
      not(s.checking.contains(r)),
      if (s.room.contains(r)) s' = { ...s, room: s.room.exclude(Set(r)), ledger: s.ledger.exclude(Set(r)) }
      else if (mode.leaverTakes and s.room.size() >= PLACES) {
        nondet victim = victims(mode, s.room, r).oneOf()
        placeFor(r, victim, true)
      }
      else s' = s,
      mode' = mode,
    }
  }
  action nextWindow = all { s' = { ...s, tracked: Set() }, mode' = mode }
  action step = any { register, flood, place, invent, lookup, leave, nextWindow }

  val bounded = s.room.size() <= PLACES and s.tracked.size() <= CLIENTS and s.ledger.size() <= LEDGER
  val admitted = not(s.refused)
  val lookupServed = not(s.lookupRefused)
  val fair = not(s.unfair)
  val leaverFree = not(s.leaverCost)
  val safety = and { bounded, admitted, lookupServed, fair, leaverFree }

  // Reached: in a room full of honest members, one took the place of another.
  val membersTakeTurns = s.turns
  // Reached: every place is taken, and the flooder holds no more than one.
  val floodHeld = s.room.size() == PLACES and held(s.room, FLOODER) == 1

  action check(p: bool): bool = all { assert(p), s' = s, mode' = mode }
  action stored(r: Record, victim: Record): bool = beginFor(r).then(all { placeFor(r, victim, false), mode' = mode })
  pure def honest(client: int): Record = { client: client, peer: client }
  pure def bad(peer: int): Record = { client: FLOODER, peer: peer }

  // The flooder fills the room first. Three honest members still get in, each in the place of a flooder's record.
  run floodGivesWayTest =
    init.then(stored(bad(10), bad(10))).then(stored(bad(11), bad(11))).then(stored(bad(12), bad(12)))
      .then(check(victims(mode, s.room, honest(1)) == FLOOD)).then(stored(honest(1), bad(10)))
      .then(check(victims(mode, s.room, honest(2)) == Set(bad(11), bad(12)))).then(stored(honest(2), bad(11)))
      .then(check(safety and s.room == Set(honest(1), honest(2), bad(12))))
      // It holds one place now, so another record of its own can only replace that one.
      .then(check(victims(mode, s.room, bad(10)) == Set(bad(12))))

  run fullOfHonestMembersTakesTurnsTest =
    init.then(stored(honest(1), honest(1))).then(stored(honest(2), honest(2))).then(stored(honest(3), honest(3)))
      .then(check(victims(mode, s.room, honest(4)) == s.room)).then(stored(honest(4), honest(1)))
      .then(check(safety and s.room == Set(honest(2), honest(3), honest(4)) and s.ledger == s.room))
}
