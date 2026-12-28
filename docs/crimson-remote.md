# Two-machine Crimson test

Run one 32.8-second match on two dedicated Linux test machines. Each runs Chromium and the [pinned Crimson verifier](game-replay.md) locally. This is a short test of real network traffic. It does not establish geographic separation, hardware input timing or display scanout.

Use the same built checkout and Playwright version on both machines. The example assumes the project in `$HOME/ts-drp`, the prepared verifier in `$HOME/crimson-pinned`, and an SSH alias `crimson-member` on the controller for the second machine. For graphics, install the permitted game files separately on both hosts and adjust the display and assets path below.

Use disposable machines with inbound traffic restricted to the test pair. Allow direct WebRTC UDP between the two machines. Keep fixture servers and the Playwright endpoint private. The example relays normally bind to all IPv4 interfaces. In the controller's disposable checkout change only the listen address in both `configs/network-spike-relay.json` and `configs/network-spike-relay-replacement.json` from `/ip4/0.0.0.0/` to `/ip4/127.0.0.1/` before running. Use SSH with host verification and loopback forwarding. Never publish the Playwright port.

## Member

Run this from the project root and leave it running.

```sh
node -e 'require("@playwright/test").chromium.launchServer({
  host:"127.0.0.1", port:9222, wsPath:"/crimson",
  args:["--disable-features=WebRtcHideLocalIpsWithMdns","--disable-gpu","--disable-gpu-compositing"]
}).then(server=>console.log(server.wsEndpoint()))'
```

Start the member's own Vite server in another terminal, also from the project root. This keeps the development bundle off the measured network link. The command uses Node 24 and the same fixture configuration as the controller. Leave the signaling and relay addresses on loopback.

```sh
node --input-type=module -e '
import { spawn } from "node:child_process";
import config from "./examples/threejs-arena/playwright.config.ts";
const spec = config.webServer[0];
const [bin, ...args] = spec.command.split(" ");
const child = spawn(bin, [...args, "--strictPort"], { env: { ...process.env, ...spec.env }, stdio: "inherit" });
child.on("exit", code => process.exit(code ?? 1));
'
```

Save this as `$HOME/crimson-seat.sh` on the member. It accepts only a test mode or a request for the current graphics log. Use one test worker.

```bash
set -eu
umask 077
cd "$HOME/crimson-pinned"
fixture="$HOME/ts-drp/tests/fixtures/crimson"
export CRIMSON_SEAT=1 CRIMSON_GRAPHICS_LOG="$HOME/crimson-seat.jsonl"
export DISPLAY=:0 LP_NUM_THREADS=4 CRIMSON_ASSETS_DIR="$HOME/graphics-install"
case "$1" in
  log) exec cat "$CRIMSON_GRAPHICS_LOG" ;;
  simulator) exec .venv/bin/python "$fixture/replay.py" live ;;
  fresh) export CRIMSON_FRESH=1 ;;
  graphics) export CRIMSON_FRESH=0 ;;
  *) exit 1 ;;
esac
export CRIMSON_GRAPHICS=1
exec .venv/bin/python "$fixture/graphics/runner.py" live
```

## Controller

In a separate terminal, forward browser control and the three local fixture ports. Game datagrams travel independently.

```sh
ssh -N -oExitOnForwardFailure=yes \
  -L 127.0.0.1:9222:127.0.0.1:9222 \
  -R 127.0.0.1:4175:127.0.0.1:4175 \
  -R 127.0.0.1:25000:127.0.0.1:25000 -R 127.0.0.1:25002:127.0.0.1:25002 crimson-member
```

Save the following executable as `$HOME/crimson-dispatch`. It runs from the verifier directory, so use an absolute path.

```bash
#!/bin/bash
mode=simulator
if [[ ${CRIMSON_GRAPHICS:-0} == 1 ]]; then mode=graphics; fi
if [[ ${CRIMSON_FRESH:-0} == 1 ]]; then mode=fresh; fi
if [[ ${1:-} == log ]]; then mode=log; fi
exec ssh -T -oBatchMode=yes crimson-member bash crimson-seat.sh "$mode"
```

Set `CRIMSON_HOST_IP` and `CRIMSON_MEMBER_IP` to the distinct expected direct addresses in Chromium's canonical form without brackets. Run from the project root.

```sh
export CRIMSON_ROOT="$HOME/crimson-pinned" CRIMSON_REMOTE_SIMULATOR="$HOME/crimson-dispatch"
export CRIMSON_SPLIT=1 CRIMSON_SOFTWARE_HUD=1
export CRIMSON_HOST_IP CRIMSON_MEMBER_IP
pnpm exec playwright test -c playwright.crimson.config.ts --workers=1 --output=test-results/remote
export DISPLAY=:0 LP_NUM_THREADS=4 CRIMSON_ASSETS_DIR="$HOME/graphics-install" CRIMSON_GRAPHICS=1
pnpm exec playwright test -c playwright.crimson.config.ts --workers=1 --output=test-results/remote-rendered
CRIMSON_FRESH=1 pnpm exec playwright test -c playwright.crimson.config.ts --workers=1 --output=test-results/remote-fresh
```

Stop the tunnel and both member servers when done. The member keeps its last graphics log. The controller's `remote.json` contains IP addresses, so review it before sharing.

## Reading the result

Both seats must show direct host UDP candidates, an unchanged selection counter and at least 2,000 messages each way on the same raw ts-drp channel. The existing byte, state, frame and checkpoint tests still apply. The preflight gesture check uses Playwright bindings and includes remote control overhead. Each sustained simulation instead uses a loopback WebSocket. Fresh latency starts at the actual browser event and excludes the time to deliver a Playwright command.

Each peer samples its browser clock between controller send and receive timestamps 20 times before and after play. The intersection estimates offset for that sampling window. The initial midpoint aligns both schedules. The test keeps the correction fixed during play so a late tick stays late. Native draws use the local wall clock, separately bracketed by the browser.

For fresh events, a separate WebRTC connection gathers host ICE candidates and exchanges 20 timestamped messages in each calibration window, between the tenth and eleventh controller readings. It closes before gameplay starts and opens again only after play ends. Each send must precede receipt. Assuming stable clock offsets within a window, the auditor intersects the resulting browser skew bounds with that window’s controller bounds. This requires no assumption about path symmetry. Incomplete or inconsistent exchanges fail the audit. Both windows contribute independently to the upper latency estimate, which must meet the same limits as the point estimate. The probes cannot rule out clock excursions during play.

On asymmetric paths inspect both directions and RTT. Adding the two capture-to-arrival durations for the same tick cancels constant clock offsets but includes both browser and network work.
