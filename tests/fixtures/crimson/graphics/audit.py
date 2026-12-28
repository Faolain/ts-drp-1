"""Independently replay fresh browser inputs and verify the two rendered runs."""

import hashlib
import json
import math
from pathlib import Path
import struct
import sys

import msgspec

from crimson.replay import ReplayTick, load_replay_file
from crimson.replay.driver.playback_driver import PlaybackDriver


def audit(path):
    samples = json.loads(path.read_bytes())["samples"]
    frame = struct.Struct("<ffffI")
    streams = [list(frame.iter_unpack(bytes(sample["sent"]))) for sample in samples]
    replay = load_replay_file(Path("tests/fixtures/replays/rules2-survival-coop.crd"))
    replay.ticks = [ReplayTick(inputs=[a, b]) for a, b in zip(*streams, strict=True)]
    if len(replay.ticks) != 2050:
        raise ValueError("Incomplete browser input")
    driver = PlaybackDriver(replay, warn_on_version_mismatch=False)
    expected = []
    for i in range(len(replay.ticks)):
        check = driver.build_checkpoint(tick_result=driver.step_tick(i))
        expected.append(["checkpoint", i, hashlib.sha256(msgspec.json.encode(check)).hexdigest()])
    result = json.loads(msgspec.json.encode(driver.build_result()))
    final_pixels = []
    failures = []
    for seat in (0, 1):
        rows = [json.loads(line) for line in path.with_name(f"graphics-{seat}.jsonl").read_bytes().splitlines()]
        if [row for row in rows if row[0] == "checkpoint"] != expected:
            raise ValueError(f"Seat {seat} disagrees with independently simulated inputs")
        # A GC callback can log a pause during shutdown, after the last draw.
        if [row for row in rows if row[0] != "gc"][-1] != ["completed", len(expected), result]:
            raise ValueError(f"Incorrect final result at seat {seat}")
        pixels = [row[3] for row in rows if row[:2] == ["rgb", len(expected)]]
        if len(pixels) != 1:
            raise ValueError(f"Missing final frame at seat {seat}")
        final_pixels.append(pixels[0])
        frames = []
        for row in rows:
            if row[0] == "present" and isinstance(row[1], int):
                frames.extend([row[3]] * (row[1] - len(frames)))
        age = []
        moves = 0
        for event in samples[1-seat]["events"]:
            if event["type"] == "pointermove":
                moves += 1
                captured = streams[1-seat][event["tick"]]
                aim = struct.unpack("<ff", struct.pack("<ff", event["x"], event["y"]))
                if captured[2:4] != aim:
                    raise ValueError("Captured aim does not match the browser pointer")
                continue
            tick = event["tick"]
            mask = {"KeyW": 16, "KeyS": 32, "KeyA": 64, "KeyD": 128, "": 1}[event["key"]]
            pressed = event["type"] in ("keydown", "pointerdown")
            stream = streams[1-seat]
            if bool(stream[tick][-1] & mask) != pressed or (tick and bool(stream[tick-1][-1] & mask) == pressed):
                raise ValueError(f"Missing control transition at {tick}")
            age.append(frames[tick] - event["at"])
        if moves < 32 or len(age) != 128 or len(frames) != len(expected):
            raise ValueError("Incomplete event or frame trace")
        age.sort()
        durations = [age[math.ceil(q * len(age)) - 1] for q in (0.5, 0.95, 0.99, 1)]
        times = [round(value, 2) for value in durations]
        if age[0] < 0 or any(value > limit for value, limit in zip(durations[1:], (50, 100, 200), strict=True)):
            failures.append(f"seat {seat} event-to-present p50/p95/p99/max ms {times}")
        print("Seat", seat, "128 event-to-present transitions, p50 p95 p99 max (ms)", times)
    if final_pixels[0] != final_pixels[1]:
        raise ValueError(f"Final framebuffer mismatch: {final_pixels}")
    print("Matching final framebuffer", final_pixels[0])
    print("Both rendered sessions verified against", len(expected), "fresh ticks", result)
    if failures:
        raise ValueError("Invalid latency or exceeded 50/100/200 ms budgets: " + ", ".join(failures))


if __name__ == "__main__":
    audit(Path(sys.argv[1]))
