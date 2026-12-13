// Reusable v3-room ephemeral channel manager and room-worker boundary across epoch rollovers,
// successor redirects, worker disconnects, and terminal room close (G4).
//
// Facts the model takes from the code (examples/v3-room/src/ephemeral.ts,
// packages/room-worker/src/{client,server,protocol}.ts, packages/node/src/ephemeral.ts):
//   - A v3-room ephemeral manager owns at most one active bound channel (`activeChannel`) for the
//     current active session (`sessionId`), attaching exactly one forwarding listener to that
//     channel and fanning delivered frames out to the application's registered subscribers.
//   - On epoch rollover (`rolloverEpoch`), the room advances `epoch -> epoch + 1`. Reconciling on
//     the same session either keeps the existing channel (no duplicate listener attached) or binds a
//     replacement channel while detaching and retiring the previous channel. Adjacent-epoch
//     authority handoff (`epoch - 1` or `epoch`) keeps delivery uninterrupted.
//   - On successor redirect (`redirectSession`), the active session switches to a new target room
//     session (`sessionId + 1`). The manager synchronously detaches and closes the retired channel,
//     discards any queued publishes bound to the retired session, and binds a single forwarding
//     listener to the successor's channel.
//   - On room close (`closeRoom`) or worker disconnect (`disconnectWorker`), the binding enters a
//     terminal G4 state (`closed` or `workerDisconnected`): the active channel is closed, all
//     channel listeners are detached, pending publishes are aborted/dropped, and subsequent open,
//     rebind, redirect, subscribe, or publish attempts are refused and never resurrect a channel.
//   - Delivery classes are strictly isolated: when raw unreliable WebRTC transport is unavailable
//     (`not(rawUnreliableAvailable)`), `unreliable-sequenced` and `unreliable-unordered` publishes
//     return false and never silently fall back to reliable libp2p streams.
//
// Properties:
//   noStaleEpochSend            - queued or new ephemeral publishes never emit on retired/closed sessions.
//   rolloverContinuityPreserved - adjacent-epoch handoff keeps subscriptions live with exactly one
//                                 listener on the active channel, zero on retired/closed channels,
//                                 and zero duplicate deliveries.
//   closedNeverResurrects       - G4: once closed or worker-disconnected, no action resurrects a
//                                 channel or leaves queued sends alive.
//   noSilentReliableFallback    - unreliable delivery classes never downgrade to reliable transport.
//
// Mutants (broken controls), each violating its target property:
//   sendOnRetiredSession        - emits queued/new publish on a retired or closed channel
//                                 [noStaleEpochSend].
//   duplicateListenerOnRollover - attaches a second listener on rollover/redirect without detaching
//                                 the prior listener [rolloverContinuityPreserved].
//   resurrectAfterClose         - allows open/redirect after close or worker disconnect
//                                 [closedNeverResurrects].
//   fallbackToReliable          - downgrades unreliable publishes to reliable transport when raw
//                                 WebRTC is unavailable [noSilentReliableFallback].
module roomEphemeralRolloverBinding {
  pure val MAX_EPOCH = 3
  pure val MAX_CHANNELS = 4
  pure val MAX_QUEUE = 2
  pure val CHANNELS = Set(1, 2, 3, 4)

  pure def zeroChannelMap: int -> int = CHANNELS.mapBy(_ => 0)

  type QueuedPublish = { channelId: int, unreliable: bool }

  var mode: str
  var sessionId: int
  var epoch: int
  var nextChannelId: int
  var activeChannel: int
  var retiredChannels: Set[int]
  var closed: bool
  var workerDisconnected: bool
  var rawUnreliableAvailable: bool
  var hasSubscriber: bool
  var channelListeners: int -> int
  var queued: List[QueuedPublish]

  // Safety violation trackers.
  var staleSendCount: int
  var duplicateDeliveryCount: int
  var missedAdjacentDelivery: bool
  var resurrectedAfterClose: bool
  var reliableFallbackCount: int

  // Witness counters.
  var rolloverDeliveries: int
  var redirectDeliveries: int
  var unreliableDropsNoFallback: int
  var closedRefusals: int

  def isTerminal: bool = closed or workerDisconnected

  action initWith(m: str): bool = all {
    mode' = m,
    sessionId' = 1,
    epoch' = 0,
    nextChannelId' = 1,
    activeChannel' = 0,
    retiredChannels' = Set(),
    closed' = false,
    workerDisconnected' = false,
    rawUnreliableAvailable' = true,
    hasSubscriber' = false,
    channelListeners' = zeroChannelMap,
    queued' = List(),
    staleSendCount' = 0,
    duplicateDeliveryCount' = 0,
    missedAdjacentDelivery' = false,
    resurrectedAfterClose' = false,
    reliableFallbackCount' = 0,
    rolloverDeliveries' = 0,
    redirectDeliveries' = 0,
    unreliableDropsNoFallback' = 0,
    closedRefusals' = 0,
  }

  action init = initWith("fix")
  action initSendOnRetiredSession = initWith("sendOnRetiredSession")
  action initDuplicateListenerOnRollover = initWith("duplicateListenerOnRollover")
  action initResurrectAfterClose = initWith("resurrectAfterClose")
  action initFallbackToReliable = initWith("fallbackToReliable")

  action unchangedTrackers = all {
    staleSendCount' = staleSendCount,
    duplicateDeliveryCount' = duplicateDeliveryCount,
    missedAdjacentDelivery' = missedAdjacentDelivery,
    resurrectedAfterClose' = resurrectedAfterClose,
    reliableFallbackCount' = reliableFallbackCount,
    rolloverDeliveries' = rolloverDeliveries,
    redirectDeliveries' = redirectDeliveries,
    unreliableDropsNoFallback' = unreliableDropsNoFallback,
    closedRefusals' = closedRefusals,
  }

  // Open the initial channel (or attempt to reopen after terminal close/disconnect).
  action openChannel = all {
    activeChannel == 0,
    nextChannelId <= MAX_CHANNELS,
    if (isTerminal) {
      if (mode == "resurrectAfterClose") {
        val cid = nextChannelId
        all {
          activeChannel' = cid,
          nextChannelId' = cid + 1,
          channelListeners' = channelListeners.set(cid, 1),
          resurrectedAfterClose' = true,
          closedRefusals' = closedRefusals,
          mode' = mode,
          sessionId' = sessionId,
          epoch' = epoch,
          retiredChannels' = retiredChannels,
          closed' = closed,
          workerDisconnected' = workerDisconnected,
          rawUnreliableAvailable' = rawUnreliableAvailable,
          hasSubscriber' = hasSubscriber,
          queued' = queued,
          staleSendCount' = staleSendCount,
          duplicateDeliveryCount' = duplicateDeliveryCount,
          missedAdjacentDelivery' = missedAdjacentDelivery,
          reliableFallbackCount' = reliableFallbackCount,
          rolloverDeliveries' = rolloverDeliveries,
          redirectDeliveries' = redirectDeliveries,
          unreliableDropsNoFallback' = unreliableDropsNoFallback,
        }
      } else all {
        activeChannel' = activeChannel,
        nextChannelId' = nextChannelId,
        channelListeners' = channelListeners,
        resurrectedAfterClose' = resurrectedAfterClose,
        closedRefusals' = closedRefusals + 1,
        mode' = mode,
        sessionId' = sessionId,
        epoch' = epoch,
        retiredChannels' = retiredChannels,
        closed' = closed,
        workerDisconnected' = workerDisconnected,
        rawUnreliableAvailable' = rawUnreliableAvailable,
        hasSubscriber' = hasSubscriber,
        queued' = queued,
        staleSendCount' = staleSendCount,
        duplicateDeliveryCount' = duplicateDeliveryCount,
        missedAdjacentDelivery' = missedAdjacentDelivery,
        reliableFallbackCount' = reliableFallbackCount,
        rolloverDeliveries' = rolloverDeliveries,
        redirectDeliveries' = redirectDeliveries,
        unreliableDropsNoFallback' = unreliableDropsNoFallback,
      }
    } else {
      val cid = nextChannelId
      all {
        activeChannel' = cid,
        nextChannelId' = cid + 1,
        channelListeners' = channelListeners.set(cid, 1),
        mode' = mode,
        sessionId' = sessionId,
        epoch' = epoch,
        retiredChannels' = retiredChannels,
        closed' = closed,
        workerDisconnected' = workerDisconnected,
        rawUnreliableAvailable' = rawUnreliableAvailable,
        hasSubscriber' = hasSubscriber,
        queued' = queued,
        unchangedTrackers,
      }
    }
  }

  // Register an app-level subscriber on the manager (refused once terminal).
  action subscribeApp = all {
    not(hasSubscriber),
    not(isTerminal),
    hasSubscriber' = true,
    mode' = mode,
    sessionId' = sessionId,
    epoch' = epoch,
    nextChannelId' = nextChannelId,
    activeChannel' = activeChannel,
    retiredChannels' = retiredChannels,
    closed' = closed,
    workerDisconnected' = workerDisconnected,
    rawUnreliableAvailable' = rawUnreliableAvailable,
    channelListeners' = channelListeners,
    queued' = queued,
    unchangedTrackers,
  }

  // Toggle raw WebRTC unreliable transport availability.
  action toggleRawTransport = all {
    rawUnreliableAvailable' = not(rawUnreliableAvailable),
    mode' = mode,
    sessionId' = sessionId,
    epoch' = epoch,
    nextChannelId' = nextChannelId,
    activeChannel' = activeChannel,
    retiredChannels' = retiredChannels,
    closed' = closed,
    workerDisconnected' = workerDisconnected,
    hasSubscriber' = hasSubscriber,
    channelListeners' = channelListeners,
    queued' = queued,
    unchangedTrackers,
  }

  // Enqueue a publish on the active channel (or refuse when terminal / unbound).
  action enqueuePublish(unreliable: bool): bool = all {
    queued.length() < MAX_QUEUE,
    if (isTerminal or activeChannel == 0) {
      if (mode == "sendOnRetiredSession" and retiredChannels != Set()) {
        nondet staleCid = retiredChannels.oneOf()
        all {
          queued' = queued.append({ channelId: staleCid, unreliable: unreliable }),
          closedRefusals' = closedRefusals,
          mode' = mode,
          sessionId' = sessionId,
          epoch' = epoch,
          nextChannelId' = nextChannelId,
          activeChannel' = activeChannel,
          retiredChannels' = retiredChannels,
          closed' = closed,
          workerDisconnected' = workerDisconnected,
          rawUnreliableAvailable' = rawUnreliableAvailable,
          hasSubscriber' = hasSubscriber,
          channelListeners' = channelListeners,
          staleSendCount' = staleSendCount,
          duplicateDeliveryCount' = duplicateDeliveryCount,
          missedAdjacentDelivery' = missedAdjacentDelivery,
          resurrectedAfterClose' = resurrectedAfterClose,
          reliableFallbackCount' = reliableFallbackCount,
          rolloverDeliveries' = rolloverDeliveries,
          redirectDeliveries' = redirectDeliveries,
          unreliableDropsNoFallback' = unreliableDropsNoFallback,
        }
      } else all {
        queued' = queued,
        closedRefusals' = (if (isTerminal) closedRefusals + 1 else closedRefusals),
        mode' = mode,
        sessionId' = sessionId,
        epoch' = epoch,
        nextChannelId' = nextChannelId,
        activeChannel' = activeChannel,
        retiredChannels' = retiredChannels,
        closed' = closed,
        workerDisconnected' = workerDisconnected,
        rawUnreliableAvailable' = rawUnreliableAvailable,
        hasSubscriber' = hasSubscriber,
        channelListeners' = channelListeners,
        staleSendCount' = staleSendCount,
        duplicateDeliveryCount' = duplicateDeliveryCount,
        missedAdjacentDelivery' = missedAdjacentDelivery,
        resurrectedAfterClose' = resurrectedAfterClose,
        reliableFallbackCount' = reliableFallbackCount,
        rolloverDeliveries' = rolloverDeliveries,
        redirectDeliveries' = redirectDeliveries,
        unreliableDropsNoFallback' = unreliableDropsNoFallback,
      }
    } else all {
      queued' = queued.append({ channelId: activeChannel, unreliable: unreliable }),
      mode' = mode,
      sessionId' = sessionId,
      epoch' = epoch,
      nextChannelId' = nextChannelId,
      activeChannel' = activeChannel,
      retiredChannels' = retiredChannels,
      closed' = closed,
      workerDisconnected' = workerDisconnected,
      rawUnreliableAvailable' = rawUnreliableAvailable,
      hasSubscriber' = hasSubscriber,
      channelListeners' = channelListeners,
      unchangedTrackers,
    }
  }

  // Drain the oldest queued publish onto the transport.
  action drainPublish = all {
    queued.length() > 0,
    val entry = queued.head()
    val isStale = isTerminal or entry.channelId != activeChannel or entry.channelId.in(retiredChannels)
    val shouldDropStale = isStale and mode != "sendOnRetiredSession"
    val unreliableBlocked = entry.unreliable and not(rawUnreliableAvailable)
    val doFallback = not(shouldDropStale) and unreliableBlocked and mode == "fallbackToReliable"
    val doDropNoFallback = not(shouldDropStale) and unreliableBlocked and mode != "fallbackToReliable"
    all {
      queued' = queued.tail(),
      staleSendCount' = (if (isStale and not(shouldDropStale)) staleSendCount + 1 else staleSendCount),
      reliableFallbackCount' = (if (doFallback) reliableFallbackCount + 1 else reliableFallbackCount),
      unreliableDropsNoFallback' = (if (doDropNoFallback) unreliableDropsNoFallback + 1 else unreliableDropsNoFallback),
      mode' = mode,
      sessionId' = sessionId,
      epoch' = epoch,
      nextChannelId' = nextChannelId,
      activeChannel' = activeChannel,
      retiredChannels' = retiredChannels,
      closed' = closed,
      workerDisconnected' = workerDisconnected,
      rawUnreliableAvailable' = rawUnreliableAvailable,
      hasSubscriber' = hasSubscriber,
      channelListeners' = channelListeners,
      duplicateDeliveryCount' = duplicateDeliveryCount,
      missedAdjacentDelivery' = missedAdjacentDelivery,
      resurrectedAfterClose' = resurrectedAfterClose,
      rolloverDeliveries' = rolloverDeliveries,
      redirectDeliveries' = redirectDeliveries,
      closedRefusals' = closedRefusals,
    }
  }

  // Epoch rollover on the same active session (creator adopt or member install).
  // Reconciles the existing channel without duplicating its forwarding listener.
  action rolloverEpoch = all {
    not(isTerminal),
    activeChannel > 0,
    epoch < MAX_EPOCH,
    val nextListeners =
      if (mode == "duplicateListenerOnRollover")
        channelListeners.set(activeChannel, channelListeners.get(activeChannel) + 1)
      else channelListeners
    all {
      epoch' = epoch + 1,
      channelListeners' = nextListeners,
      mode' = mode,
      sessionId' = sessionId,
      nextChannelId' = nextChannelId,
      activeChannel' = activeChannel,
      retiredChannels' = retiredChannels,
      closed' = closed,
      workerDisconnected' = workerDisconnected,
      rawUnreliableAvailable' = rawUnreliableAvailable,
      hasSubscriber' = hasSubscriber,
      queued' = queued,
      unchangedTrackers,
    }
  }

  // Successor redirect to a new room session: synchronously closes/retires the old channel,
  // clears stale queued publishes, and attaches exactly one listener to the new channel.
  action redirectSession = all {
    not(isTerminal),
    activeChannel > 0,
    nextChannelId <= MAX_CHANNELS,
    val oldCid = activeChannel
    val newCid = nextChannelId
    val nextListeners =
      if (mode == "duplicateListenerOnRollover")
        // Bug: forgets to detach listener on oldCid while attaching on newCid.
        channelListeners.set(newCid, 1)
      else
        channelListeners.set(oldCid, 0).set(newCid, 1)
    val nextQueued =
      if (mode == "sendOnRetiredSession") queued
      else List()
    all {
      sessionId' = sessionId + 1,
      activeChannel' = newCid,
      nextChannelId' = newCid + 1,
      retiredChannels' = retiredChannels.union(Set(oldCid)),
      channelListeners' = nextListeners,
      queued' = nextQueued,
      mode' = mode,
      epoch' = epoch,
      closed' = closed,
      workerDisconnected' = workerDisconnected,
      rawUnreliableAvailable' = rawUnreliableAvailable,
      hasSubscriber' = hasSubscriber,
      unchangedTrackers,
    }
  }

  // Inbound frame delivered on a channel (including adjacent-epoch handoff after rollover/redirect).
  action deliverInbound(cid: int): bool = all {
    cid.in(CHANNELS),
    channelListeners.get(cid) > 0,
    val listenerCopies = channelListeners.get(cid)
    val isRetiredDelivery = isTerminal or cid != activeChannel or cid.in(retiredChannels)
    val isDuplicate = isRetiredDelivery or listenerCopies > 1
    val deliveredClean = not(isDuplicate) and hasSubscriber
    all {
      duplicateDeliveryCount' = (if (isDuplicate) duplicateDeliveryCount + 1 else duplicateDeliveryCount),
      rolloverDeliveries' = (if (deliveredClean and epoch > 0) rolloverDeliveries + 1 else rolloverDeliveries),
      redirectDeliveries' = (if (deliveredClean and sessionId > 1) redirectDeliveries + 1 else redirectDeliveries),
      mode' = mode,
      sessionId' = sessionId,
      epoch' = epoch,
      nextChannelId' = nextChannelId,
      activeChannel' = activeChannel,
      retiredChannels' = retiredChannels,
      closed' = closed,
      workerDisconnected' = workerDisconnected,
      rawUnreliableAvailable' = rawUnreliableAvailable,
      hasSubscriber' = hasSubscriber,
      channelListeners' = channelListeners,
      queued' = queued,
      staleSendCount' = staleSendCount,
      missedAdjacentDelivery' = missedAdjacentDelivery,
      resurrectedAfterClose' = resurrectedAfterClose,
      reliableFallbackCount' = reliableFallbackCount,
      unreliableDropsNoFallback' = unreliableDropsNoFallback,
      closedRefusals' = closedRefusals,
    }
  }

  // Room close (G4 terminal): closes active channel, detaches all listeners, drops queued publishes.
  action closeRoom = all {
    not(closed),
    val nextRetired = if (activeChannel > 0) retiredChannels.union(Set(activeChannel)) else retiredChannels
    val nextListeners = if (activeChannel > 0) channelListeners.set(activeChannel, 0) else channelListeners
    val nextQueued = if (mode == "sendOnRetiredSession") queued else List()
    all {
      closed' = true,
      activeChannel' = 0,
      retiredChannels' = nextRetired,
      channelListeners' = nextListeners,
      queued' = nextQueued,
      mode' = mode,
      sessionId' = sessionId,
      epoch' = epoch,
      nextChannelId' = nextChannelId,
      workerDisconnected' = workerDisconnected,
      rawUnreliableAvailable' = rawUnreliableAvailable,
      hasSubscriber' = hasSubscriber,
      unchangedTrackers,
    }
  }

  // Worker port disconnect / crash (G4 terminal for worker-bridged ephemeral channel).
  action disconnectWorker = all {
    not(workerDisconnected),
    val nextRetired = if (activeChannel > 0) retiredChannels.union(Set(activeChannel)) else retiredChannels
    val nextListeners = if (activeChannel > 0) channelListeners.set(activeChannel, 0) else channelListeners
    val nextQueued = if (mode == "sendOnRetiredSession") queued else List()
    all {
      workerDisconnected' = true,
      activeChannel' = 0,
      retiredChannels' = nextRetired,
      channelListeners' = nextListeners,
      queued' = nextQueued,
      mode' = mode,
      sessionId' = sessionId,
      epoch' = epoch,
      nextChannelId' = nextChannelId,
      closed' = closed,
      rawUnreliableAvailable' = rawUnreliableAvailable,
      hasSubscriber' = hasSubscriber,
      unchangedTrackers,
    }
  }

  action step = any {
    openChannel,
    subscribeApp,
    toggleRawTransport,
    {
      nondet unreliable = Set(true, false).oneOf()
      enqueuePublish(unreliable)
    },
    drainPublish,
    rolloverEpoch,
    redirectSession,
    {
      nondet cid = CHANNELS.oneOf()
      deliverInbound(cid)
    },
    closeRoom,
    disconnectWorker,
  }

  // ---- Safety invariants --------------------------------------------------------------------

  val noStaleEpochSend = staleSendCount == 0

  val rolloverContinuityPreserved = and {
    duplicateDeliveryCount == 0,
    not(missedAdjacentDelivery),
    CHANNELS.forall(c =>
      if (not(isTerminal) and activeChannel == c) channelListeners.get(c) == 1
      else channelListeners.get(c) == 0
    ),
  }

  val closedNeverResurrects = and {
    not(resurrectedAfterClose),
    isTerminal implies (activeChannel == 0 and queued.length() == 0),
  }

  val noSilentReliableFallback = reliableFallbackCount == 0

  val safety = and {
    noStaleEpochSend,
    rolloverContinuityPreserved,
    closedNeverResurrects,
    noSilentReliableFallback,
  }

  // ---- Witnesses ----------------------------------------------------------------------------

  val reachedRolloverDelivery = rolloverDeliveries > 0
  val reachedRedirectDelivery = redirectDeliveries > 0
  val reachedUnreliableDropNoFallback = unreliableDropsNoFallback > 0
  val reachedClosedRefusal = closedRefusals > 0

  // ---- Scenario tests -----------------------------------------------------------------------

  run rolloverAndRedirectContinuityTest =
    init
      .then(openChannel)
      .then(subscribeApp)
      .then(rolloverEpoch)
      .then(deliverInbound(1))
      .then(enqueuePublish(true))
      .then(redirectSession)
      .then(deliverInbound(2))
      .then(toggleRawTransport)
      .then(enqueuePublish(true))
      .then(drainPublish)
      .then(closeRoom)
      .then(openChannel)
      .expect(and {
        safety,
        rolloverDeliveries == 2,
        redirectDeliveries == 1,
        unreliableDropsNoFallback == 1,
        closedRefusals == 1,
      })

  run sendOnRetiredSessionViolatesTest =
    initSendOnRetiredSession
      .then(openChannel)
      .then(enqueuePublish(true))
      .then(redirectSession)
      .then(drainPublish)
      .expect(not(noStaleEpochSend))

  run duplicateListenerViolatesTest =
    initDuplicateListenerOnRollover
      .then(openChannel)
      .then(subscribeApp)
      .then(rolloverEpoch)
      .then(deliverInbound(1))
      .expect(not(rolloverContinuityPreserved))

  run resurrectAfterCloseViolatesTest =
    initResurrectAfterClose
      .then(openChannel)
      .then(closeRoom)
      .then(openChannel)
      .expect(not(closedNeverResurrects))

  run fallbackToReliableViolatesTest =
    initFallbackToReliable
      .then(openChannel)
      .then(toggleRawTransport)
      .then(enqueuePublish(true))
      .then(drainPublish)
      .expect(not(noSilentReliableFallback))
}
