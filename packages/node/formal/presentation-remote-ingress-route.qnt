module presentationRemoteIngressRoute {
  // Decision row 9 (Track G, amended): a peer's signed move is shown on arrival, on every route that
  // queues it for durable admission.
  //
  // A received v3 envelope reaches the room's live plane by one of three routes:
  //   - liveHandler: a room transport that calls the room's live ingress handler (test transports),
  //     which calls routeV3Ingress;
  //   - nodeGossip: a DRPNode's own gossip dispatch (packages/node/src/index.ts) calls routeV3Ingress
  //     on the network node directly; the room network adapter (room-network.ts) keeps only the
  //     room's retained handler, so this route never reaches the live handler. It is the only
  //     production route for a peer's live move;
  //   - retained: a direct stream copy (history repair) to the retained handler. Never presented:
  //     speculateV3IngressVertex refuses an envelope that is not on the live gossip topic.
  // routeV3Ingress queues a gossiped envelope for durable admission unless the plane's gossip
  // queue is at capacity (the copy is refused and repaired later, G23).
  //
  // Pre-fix (cand/int7-c6 1cadffa97): the room's presenter (presentRemoteIngress) is called from the
  // live handler only, so a nodeGossip envelope is queued but never handed to the presenter: no
  // remote-signed entry ever appeared outside test transports.
  // Fix: routeV3Ingress hands every envelope it queued to the room's bound presenter
  // (bindV3IngressPresentation), after the queue step; the live handler no longer calls it.
  //
  // The presenter runs in a later task and only reads; it shows the move unless the move was
  // admitted first or is not presentable (signature, scope, ACL, application operation). It never
  // touches durable admission.
  //
  // Properties:
  //   handedOnArrival   - every gossiped envelope queued for admission while presentation is on
  //                       was handed to the presenter.
  //   shownOnlyQueued   - nothing is shown that the durable step did not queue (a refused copy is
  //                       never on screen), and nothing from the retained route.
  //   durableUntouched  - admission sees exactly the queued envelopes, in queue order, whether or
  //                       not the presenter ran.
  //
  // Variants:
  //   initLiveHandlerOnly - the pre-fix wiring (violates handedOnArrival).
  //   initBeforeQueue     - mutant: the presenter is handed the envelope before the capacity check,
  //                         so a refused copy is shown (violates shownOnlyQueued).
  pure val ROWS = 3
  pure val CAPACITY = 2
  type Route = LiveHandler | NodeGossip | Retained
  type Wiring = { liveHandlerOnly: bool, beforeQueue: bool }
  pure val FIX: Wiring = { liveHandlerOnly: false, beforeQueue: false }

  var w: Wiring
  var nextRow: int
  var routeOf: int -> Route
  var presentable: int -> bool
  var queue: List[int]          // queued for durable admission, FIFO
  var queuedEver: Set[int]
  var admitted: List[int]
  var handed: Set[int]          // handed to the presenter (its task pending or run)
  var pendingPresent: Set[int]  // presenter tasks not yet run
  var shown: Set[int]
  var refused: Set[int]

  action initWith(wiring: Wiring): bool = all {
    w' = wiring,
    nextRow' = 0,
    routeOf' = Map(),
    presentable' = Map(),
    queue' = List(),
    queuedEver' = Set(),
    admitted' = List(),
    handed' = Set(),
    pendingPresent' = Set(),
    shown' = Set(),
    refused' = Set(),
  }
  action init = initWith(FIX)
  action initLiveHandlerOnly = initWith({ ...FIX, liveHandlerOnly: true })
  action initBeforeQueue = initWith({ ...FIX, beforeQueue: true })

  // An envelope arrives on a route. Gossip routes go through routeV3Ingress (capacity check, queue,
  // then the presenter); the retained route queues without presenting.
  action arrive(route: Route, ok: bool): bool = all {
    nextRow < ROWS,
    val row = nextRow
    val gossip = route != Retained
    val queues = queue.length() < CAPACITY
    val presenterCalled =
      if (not(gossip)) false
      else if (w.liveHandlerOnly) route == LiveHandler and queues
      else if (w.beforeQueue) true
      else queues
    all {
      queue' = if (queues) queue.append(row) else queue,
      queuedEver' = if (queues) queuedEver.union(Set(row)) else queuedEver,
      refused' = if (queues) refused else refused.union(Set(row)),
      handed' = if (presenterCalled) handed.union(Set(row)) else handed,
      pendingPresent' = if (presenterCalled) pendingPresent.union(Set(row)) else pendingPresent,
      routeOf' = routeOf.put(row, route),
      presentable' = presentable.put(row, ok),
      nextRow' = row + 1,
    },
    w' = w, admitted' = admitted, shown' = shown,
  }

  // The presenter's task runs: it shows a presentable move not yet admitted.
  action present(row: int): bool = all {
    pendingPresent.contains(row),
    pendingPresent' = pendingPresent.exclude(Set(row)),
    shown' = if (presentable.get(row) and not(admitted.foldl(false, (acc, r) => acc or r == row)))
      shown.union(Set(row)) else shown,
    w' = w, nextRow' = nextRow, routeOf' = routeOf, presentable' = presentable, queue' = queue,
    queuedEver' = queuedEver, admitted' = admitted, handed' = handed, refused' = refused,
  }

  // Durable admission takes the queue's head (FIFO); a shown move is then confirmed (left shown).
  action admit = all {
    queue.length() > 0,
    admitted' = admitted.append(queue[0]),
    queue' = queue.slice(1, queue.length()),
    w' = w, nextRow' = nextRow, routeOf' = routeOf, presentable' = presentable,
    queuedEver' = queuedEver, handed' = handed, pendingPresent' = pendingPresent, shown' = shown,
    refused' = refused,
  }

  action step = any {
    nondet route = Set(LiveHandler, NodeGossip, Retained).oneOf()
    nondet ok = Set(true, false).oneOf()
    arrive(route, ok),
    nondet row = 0.to(ROWS - 1).oneOf()
    present(row),
    admit,
  }

  def queuedGossip(row: int): bool = queuedEver.contains(row) and routeOf.get(row) != Retained

  val handedOnArrival: bool = queuedEver.forall(row => not(queuedGossip(row)) or handed.contains(row))

  val shownOnlyQueued: bool = shown.forall(row => queuedEver.contains(row) and routeOf.get(row) != Retained)

  // The admitted moves, then the queue, are exactly the queued moves in arrival order.
  val durableUntouched: bool = {
    val order = admitted.concat(queue)
    order.length() == queuedEver.size() and
    order.indices().forall(i => queuedEver.contains(order[i])) and
    order.indices().forall(i => order.indices().forall(j => i < j implies order[i] < order[j]))
  }

  val safety: bool = handedOnArrival and shownOnlyQueued and durableUntouched

  // Witnesses: each route shows a move; a refused copy; a move admitted before its presenter ran.
  val reachedNodeGossipShown: bool = shown.exists(row => routeOf.get(row) == NodeGossip)
  val reachedLiveHandlerShown: bool = shown.exists(row => routeOf.get(row) == LiveHandler)
  val reachedRefused: bool = refused.size() > 0
  val reachedAdmittedFirst: bool =
    handed.exists(row => not(pendingPresent.contains(row)) and not(shown.contains(row)) and presentable.get(row))
}
