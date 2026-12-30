"""Replay a local fresh match through two unchanged graphical viewers without ts-drp."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import time

from websockets.sync.client import connect

from runner import FRAME, MAX_PENDING, now

HERE = Path(__file__).resolve().parent
TICKS, PERIOD = 2050, 16


def controls(trace):
    a, b = trace["samples"]
    if trace["tickMs"] != PERIOD or any(len(s["sent"]) != TICKS * FRAME.size for s in (a, b)):
        raise ValueError("Expected one 2,050-tick match at 16 ms")
    if a["sent"] != b["controls"] or b["sent"] != a["controls"]:
        raise ValueError("Integrated controls disagree")
    # Reproduce the same action times relative to tick zero. A browser event
    # can arrive after its assigned tick deadline if capture itself was late.
    release = [tick * PERIOD for tick in range(TICKS)]
    for sample in (a, b):
        for event in sample["events"]:
            tick = event["tick"]
            offset = event["at"] - trace["start"]
            if not 0 <= tick < TICKS or not 0 <= offset <= TICKS * PERIOD + 2000:
                raise ValueError("Invalid event timestamp or tick")
            release[tick] = max(release[tick], offset)
    messages = []
    for i in range(TICKS):
        frame = slice(i * FRAME.size, (i + 1) * FRAME.size)
        message = {"first": i, "bytes": a["sent"][frame] + b["sent"][frame]}
        messages.append(json.dumps(message, separators=(",", ":")))
    return release, messages


def feed(socket, start, release, messages):
    confirmed = 0
    sent = []

    def receive():
        nonlocal confirmed
        count = json.loads(socket.recv(timeout=5))["count"]
        if not confirmed < count <= len(sent):
            raise ValueError("Invalid viewer acknowledgement")
        confirmed = count

    for offset, message in zip(release, messages, strict=True):
        # Read acknowledgements only for flow control. Never wait for the
        # previous draw before sending a pair that fits in the window.
        if len(sent) - confirmed == MAX_PENDING:
            receive()
        while (remaining := start + offset - now()) > 0:
            time.sleep(remaining / 1000)
        sent.append(now())
        socket.send(message)
    while confirmed < TICKS:
        receive()
    return sent


def play(root, trace, output):
    release, messages = controls(trace)
    output.mkdir(parents=True)
    with ExitStack() as stack:
        viewers = []
        for seat in (0, 1):
            env = dict(
                os.environ, CRIMSON_SEAT=str(seat), CRIMSON_FRESH="1", CRIMSON_MATCHES="1",
                CRIMSON_GRAPHICS_LOG=str(output / f"graphics-{seat}.jsonl"),
            )
            child = stack.enter_context(subprocess.Popen(
                [sys.executable, HERE / "runner.py"], cwd=root, env=env,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            ))
            stack.callback(child.kill)
            viewers.append(child)

        sockets = []
        for seat, child in enumerate(viewers):
            url = child.stdout.readline().strip()
            if not url.startswith("ws://127.0.0.1:"):
                raise RuntimeError("Could not start local viewer")
            for action in ("move", "stop", "fire"):
                pos = 80 if action == "fire" else 0
                event = dict(seat=1 - seat, control=action, x=pos, y=pos)
                print(json.dumps(event), file=child.stdin, flush=True)
                response = json.loads(child.stdout.readline())
                if (
                    (action == "move" and response["dy"] >= 0)
                    or (action == "stop" and response["dy"] != 0)
                    or (action == "fire" and response["shots"] != 1)
                ):
                    raise ValueError("Viewer gesture preflight failed")
            sockets.append(stack.enter_context(connect(
                url, proxy=None, origin="http://127.0.0.1:4182", compression=None,
            )))

        start = now() + 2000
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(feed, socket, start, release, messages) for socket in sockets]
            submitted = [job.result() for job in jobs]
        for child in viewers:
            if child.wait(timeout=10):
                raise RuntimeError("Viewer failed during shutdown")

    # Keep the evidence distinct from a live capture. The event timestamps
    # represent the recorded stimulus schedule, never newly sampled events.
    samples = []
    for sample in trace["samples"]:
        events = [dict(e, at=start + (e["at"] - trace["start"])) for e in sample["events"]]
        samples.append(dict(sent=sample["sent"], events=events))
    replay = dict(start=start, tickMs=PERIOD, samples=samples, submitted=submitted)
    (output / "control.json").write_text(json.dumps(replay))


def compare(source, output):
    # Both pairs must reproduce every state and the same ending. Draws may
    # coalesce different ticks, so compare pixels only at common indices.
    expected = None
    pixels = {}
    common = None
    failures = []
    for label, path in (("WebRTC", source), ("native control", output / "control.json")):
        data = json.loads(path.read_bytes())
        if not math.isfinite(data["start"]):
            raise ValueError("Invalid match start")
        for seat in (0, 1):
            log = path.with_name(f"graphics-{seat}.jsonl")
            rows = list(map(json.loads, log.read_bytes().splitlines()))
            states = [row for row in rows if row[0] in ("checkpoint", "completed")]
            if expected is None:
                expected = states
            if len(states) != TICKS + 1 or states != expected:
                raise ValueError("Mismatched checkpoints or game result")
            sampled = set()
            ages = []
            frames = 0
            for row in rows:
                if row[0] == "rgb" and isinstance(row[1], int):
                    if pixels.setdefault(row[1], row[3]) != row[3]:
                        raise ValueError(f"Framebuffer mismatch at tick {row[1]}")
                    sampled.add(row[1])
                if row[0] != "present" or not isinstance(row[1], int):
                    continue
                if not len(ages) < row[1] <= TICKS or not math.isfinite(row[3]):
                    raise ValueError("Invalid render time or tick")
                frames += 1
                for tick in range(len(ages), row[1]):
                    ages.append(row[3] - data["start"] - tick * PERIOD)
            if len(ages) != TICKS or min(ages) < 0 or TICKS not in sampled:
                raise ValueError("Incomplete or premature presentation")
            common = sampled if common is None else common & sampled
            ages.sort()
            stats = [ages[math.ceil(TICKS * q) - 1] for q in (0.5, 0.95, 0.99, 1)]
            print(label, "seat", seat, "draws", frames, "scheduled to native p50 p95 p99 max (ms)", stats)
            if any(value > limit for value, limit in zip(stats[1:], (50, 100, 200), strict=True)):
                failures.append(f"{label} seat {seat} scheduled to native")
    print("Matching framebuffer samples across all four logs", sorted(common))
    if failures:
        raise ValueError("Exceeded 50/100/200 ms budgets: " + ", ".join(failures))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fresh", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.fresh.with_name("remote.json").exists():
        parser.error("Use a local match on one clock")
    root = Path(os.environ["CRIMSON_ROOT"]).resolve()
    play(root, json.loads(args.fresh.read_bytes()), args.output.resolve())
    print("Native control with replayed event offsets", flush=True)
    audit = [sys.executable, HERE / "audit.py", (args.output / "control.json").resolve()]
    status = subprocess.run(audit, cwd=root)
    compare(args.fresh, args.output)
    status.check_returncode()
