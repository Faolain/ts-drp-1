"""Adapter for the external banteg/crimson co-op fixture. No game assets required."""
import json
import os
import secrets
from pathlib import Path
import struct
import subprocess
import sys
import tempfile

from crimson.replay import ReplayTick, dump_replay_file, load_replay_file

source = Path("tests/fixtures/replays/rules2-survival-coop.crd").resolve()
recording = load_replay_file(source)
frame = struct.Struct("<ffffI")
if len(recording.ticks) != 2050 or any(len(t.inputs) != 2 or t.commands for t in recording.ticks):
    raise ValueError("Expected 2050 two-seat ticks without menu commands")


def verify(data: bytes) -> None:
    if len(data) != len(recording.ticks) * 2 * frame.size:
        raise ValueError("Incomplete replay")
    seats = iter(frame.iter_unpack(data))
    recording.ticks = [ReplayTick(inputs=[a, b]) for a, b in zip(seats, seats, strict=True)]
    crimson = Path(sys.executable).with_name("crimson")
    with tempfile.TemporaryDirectory() as tmp:
        received = Path(tmp) / "received.crd"
        dump_replay_file(received, recording)
        cli = [crimson, "replay"]
        subprocess.run([*cli, "verify-checkpoints", received, "--checkpoints", str(source) + ".chk"], check=True)
        result = json.loads(subprocess.check_output([*cli, "verify", received, "--format", "json"]))
        if (result["status"] != "ok" or result["ticks_simulated"] != 2050
                or result["result"] != result["recorded"]):
            raise ValueError(result)
        print(json.dumps(result["result"]))


def gestures(endpoint: str) -> None:
    """Accept real browser actions in a short, independent session before replay."""
    from crimson.aim_schemes import AimScheme
    from crimson.movement_controls import MovementControlType
    from crimson.replay.driver.playback_driver import PlaybackDriver
    from crimson.replay.input_codec import pack_tick
    from crimson.sim.input import PlayerInput
    from grim.geom import Vec2

    def controls(action: str, x: float, y: float) -> PlayerInput:
        return PlayerInput(
            move_mode=MovementControlType.STATIC, aim_scheme=AimScheme.MOUSE,
            move_forward_down=action == "move", move_backward_down=False,
            turn_left_down=False, turn_right_down=False,
            aim=Vec2(x, y), fire_down=action == "fire", fire_pressed=action == "fire",
        )

    warmup = PlaybackDriver(recording, warn_on_version_mismatch=False)
    # Let the initial weapon cooldown elapse without any prerecorded input.
    idle = pack_tick([controls("stop", 0, 0)] * 2)
    for tick in range(90):
        recording.ticks[tick] = idle
        warmup.step_tick(tick)
    print(endpoint, flush=True)
    for i, action in enumerate(("move", "stop", "fire"), start=90):
        event = json.loads(sys.stdin.readline())
        seat = event["seat"]
        if event["control"] != action or seat not in (0, 1):
            raise ValueError("Unexpected player action")
        players = [controls("stop", 0, 0)] * 2
        players[seat] = controls(action, event["x"], event["y"])
        recording.ticks[i] = pack_tick(players)
        player = warmup.world.players[seat]
        y = player.pos.y
        shots = warmup.world.state.shots_fired
        warmup.step_tick(i)
        print(json.dumps({"dy": player.pos.y - y, "shots": warmup.world.state.shots_fired - shots}), flush=True)


def live(connection) -> None:
    from crimson.replay.checkpoints import load_checkpoints_file
    from crimson.replay.driver.playback_driver import PlaybackDriver

    checkpoints = load_checkpoints_file(Path(str(source) + ".chk")).checkpoints
    expected = {item.tick_index: item for item in checkpoints}
    if len(expected) != len(recording.ticks):
        raise ValueError("Expected one reference state per tick")
    # Only the run settings and expected outputs survive. Each step must get fresh controls.
    recording.ticks.clear()
    recording.ticks.extend([None] * len(expected))
    matches = int(os.getenv("CRIMSON_MATCHES", "1"))
    i = 0
    for line in connection:
        batch = json.loads(line)
        if batch["first"] != i:
            raise ValueError(f"Out of order at {i}")
        seats = iter(frame.iter_unpack(bytes(batch["bytes"])))
        for a, b in zip(seats, seats, strict=True):
            index = i % len(expected)
            if index == 0:
                recording.ticks[:] = [None] * len(expected)
                driver = PlaybackDriver(recording, warn_on_version_mismatch=False)
            recording.ticks[index] = ReplayTick(inputs=[a, b])
            tick = driver.step_tick(index)
            if driver.build_checkpoint(tick_result=tick) != expected[index]:
                raise ValueError(f"State mismatch at {i}")
            i += 1
            if i % len(expected) == 0 and driver.build_result() != recording.result:
                raise ValueError(f"Live result mismatch at {i}")
        connection.send(json.dumps({"count": i, "hp": [p.health for p in driver.world.players]}))
        if i == matches * len(expected):
            return
    raise EOFError(f"Controls stopped at {i}")


if sys.argv[1] == "live":
    # One private local simulator per tab. Only the simulator RPC uses this
    # socket. The two players' actual controls must still traverse ts-drp.
    from websockets.sync.server import serve

    path = "/" + secrets.token_urlsafe()
    def simulate(connection):
        if connection.request.path != path:
            connection.close(1008)
            return
        live(connection)

    with serve(simulate, "127.0.0.1", 0, origins=["http://127.0.0.1:4182"], compression=None) as server:
        port = server.socket.getsockname()[1]
        gestures(f"ws://127.0.0.1:{port}{path}")
        server.serve_forever()
elif sys.argv[1] == "inputs":
    sys.stdout.buffer.write(b"".join(frame.pack(*seat) for t in recording.ticks for seat in t.inputs))
elif sys.argv[1] == "verify":
    verify(sys.stdin.buffer.read())
else:
    raise ValueError("Expected inputs or verify")
