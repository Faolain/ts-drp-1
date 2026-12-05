// Durability E, decision row 264 (owner option A, 2026-12-05): a room's retained-history exchange reports its
// holdings only when no received row still waits in durable-worker ingest.
//
// A room (B) receives a peer's (A's) rows by the network; each delivered row is queued as an ingress job whose
// durable admission (the journal save in the durable worker) completes later. B's retained summary (what it sends
// with a request, and what decides an ask-back) is read from its admitted plane. Read while a delivered row is still
// in ingest, the summary leaves that row out, and A re-sends a row B already received: the re-offer costs a second
// copy, a second signature check and cover lookups, and in a harness the exchange looks finished (the network is
// idle) while the room still works. Before the durable worker the save finished inside the delivery's own turn, so
// "the network is idle" implied "ingest drained"; through the worker it does not.
//
// The fix: the room's summary provider says whether its plane is ingress-settled (`v3PlaneIngressSettled`: no ingress
// job queued or running, none of the retained pending ingress draining; a job settles only after its durable
// admission), and the transport reads the summary, answers a summarized request and decides an ask-back only once it
// is, waiting at most a bound (then it proceeds: the exchange is still correct, at worst redundant; a slow or busy
// room never stalls repair).
//
// Modes:
//   fix         - the exchange waits for ingress-settled (or the bound). Holds.
//   networkIdle - the exchange runs once the network is idle, ingest not drained [noHeldResent, idleExact].
//
// Invariants:
//   idleExact     - whenever the room reports itself settled, no delivered row waits in ingest.
//   noHeldResent  - an exchange that ran settled (not by the bound) never has a row B already received re-sent.
module retainedSummarySettled {
  pure val ROWS = Set(1, 2, 3)
  // Row 3 is lost on the network: the one row a correct exchange re-sends.
  pure val LOST = 3

  var mode: str
  var net: List[int]        // A's copies on the network, not yet delivered to B
  var ingest: List[int]     // delivered to B, durable admission pending in the worker
  var admitted: Set[int]    // B's plane (what its summary reports)
  var delivered: Set[int]   // every row the network delivered to B
  var expired: bool         // the wait bound passed
  var exchanged: bool
  var resent: Set[int]
  var idleWhilePending: bool
  var heldResent: bool

  action initWith(m: str): bool = all {
    mode' = m,
    net' = [1, 2],
    ingest' = List(),
    admitted' = Set(),
    delivered' = Set(),
    expired' = false,
    exchanged' = false,
    resent' = Set(),
    idleWhilePending' = false,
    heldResent' = false,
  }
  action init = initWith("fix")
  action initNetworkIdle = initWith("networkIdle")

  // The settled signal B's transport reads. fix: the plane's ingress-settled (no job queued or running). The
  // mutant: the network alone (what a delivery completing in `route` tells).
  def settled: bool = if (mode == "fix") (net.length() == 0 and ingest.length() == 0) else net.length() == 0

  // The network delivers one copy: `route` queues the ingress job and returns.
  action deliver = all {
    net.length() > 0,
    val r = net.head()
    all {
      net' = net.tail(),
      ingest' = ingest.append(r),
      delivered' = delivered.union(Set(r)),
    },
    mode' = mode, admitted' = admitted, expired' = expired, exchanged' = exchanged, resent' = resent,
    idleWhilePending' = idleWhilePending, heldResent' = heldResent,
  }

  // The durable worker saves the oldest queued row; its ingress job settles.
  action workerSave = all {
    ingest.length() > 0,
    admitted' = admitted.union(Set(ingest.head())),
    ingest' = ingest.tail(),
    mode' = mode, net' = net, delivered' = delivered, expired' = expired, exchanged' = exchanged, resent' = resent,
    idleWhilePending' = idleWhilePending, heldResent' = heldResent,
  }

  // The room reports idle (the signal a lull, a harness or the exchange below waits for).
  action reportIdle = all {
    settled,
    idleWhilePending' = idleWhilePending or ingest.length() > 0,
    mode' = mode, net' = net, ingest' = ingest, admitted' = admitted, delivered' = delivered, expired' = expired,
    exchanged' = exchanged, resent' = resent, heldResent' = heldResent,
  }

  // The wait bound passes (a busy room): the exchange may then run unsettled.
  action expire = all {
    not(expired),
    expired' = true,
    mode' = mode, net' = net, ingest' = ingest, admitted' = admitted, delivered' = delivered, exchanged' = exchanged,
    resent' = resent, idleWhilePending' = idleWhilePending, heldResent' = heldResent,
  }

  // B's retained exchange with A: B's summary is its admitted plane; A re-sends every row it holds that B's summary
  // lacks. It runs when settled, or (fix) once the bound passed.
  action exchange = all {
    not(exchanged),
    settled or (mode == "fix" and expired),
    val sent = ROWS.exclude(admitted)
    all {
      resent' = sent,
      heldResent' = heldResent or (settled and not(expired) and sent.intersect(delivered) != Set()),
      exchanged' = true,
    },
    mode' = mode, net' = net, ingest' = ingest, admitted' = admitted, delivered' = delivered, expired' = expired,
    idleWhilePending' = idleWhilePending,
  }

  action stutter = all {
    mode' = mode, net' = net, ingest' = ingest, admitted' = admitted, delivered' = delivered, expired' = expired,
    exchanged' = exchanged, resent' = resent, idleWhilePending' = idleWhilePending, heldResent' = heldResent,
  }

  action step = any { deliver, workerSave, reportIdle, expire, exchange, stutter }

  val idleExact = not(idleWhilePending)
  val noHeldResent = not(heldResent)
  val safety = idleExact and noHeldResent

  // The exchange ran settled and re-sent exactly the lost row.
  val exactWitness = exchanged and not(expired) and resent == Set(LOST)
  val expiredWitness = exchanged and expired

  run settledExchangeTest = init
    .then(deliver).then(deliver).then(workerSave).then(workerSave).then(reportIdle).then(exchange)
    .expect(resent == Set(LOST) and safety)
  run pendingIngestWaitsTest = init
    .then(deliver).then(deliver).then(workerSave)
    .expect(not(settled) and ingest.length() == 1)
  run boundTest = init
    .then(deliver).then(expire).then(exchange)
    .expect(exchanged and expired and safety)
  run networkIdleTest = initNetworkIdle
    .then(deliver).then(deliver).then(reportIdle).then(exchange)
    .expect(not(idleExact) and not(noHeldResent))
}
