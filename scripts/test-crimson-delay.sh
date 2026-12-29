#!/usr/bin/env bash
# Keep every fixture and all traffic shaping in a private Linux namespace.
# Only IPv4 UDP is delayed. Both clients and their verifiers share one clock.
set -euo pipefail
: "${CRIMSON_ROOT:?Set CRIMSON_ROOT to the prepared Crimson checkout}"
delay=${CRIMSON_DELAY_MS:-5}
jitter=${CRIMSON_JITTER_MS:-1}
[[ $delay =~ ^[0-9]+$ && $jitter =~ ^[0-9]+$ ]] || { echo "Expected integer millisecond delays" >&2; exit 2; }
unshare --user --map-root-user --net -- bash -eu -c '
  ip link set lo up
  ip link add dev dummy0 type dummy
  ip addr add 10.99.1.1/24 dev dummy0
  ip link set dummy0 up
  ip route add default dev dummy0
  tc qdisc add dev lo root handle 1: prio
  tc qdisc add dev lo parent 1:3 handle 30: netem delay "${1}ms" "${2}ms" distribution normal
  tc filter add dev lo protocol ip parent 1: prio 1 u32 match ip protocol 17 0xff flowid 1:3
  tc filter add dev lo protocol ip parent 1: prio 2 u32 match u32 0 0 flowid 1:1
  shift 2
  trap "tc -s qdisc show dev lo" EXIT
  pnpm exec playwright test -c playwright.crimson.config.ts --workers=1 "$@"
' crimson "$delay" "$jitter" "$@"
