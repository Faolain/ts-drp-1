"""Render received controls in a pinned Crimson session. Stdout is the fixture protocol."""

import gc
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import secrets
from queue import SimpleQueue
from threading import Event, Lock, Thread
import tempfile
import time
from contextlib import ExitStack
from functools import lru_cache

import msgspec
from websockets.exceptions import ConnectionClosed
from websockets.sync.server import serve
from crimson.aim_schemes import AimScheme
from crimson.modes.replay_playback_mode import ReplayPlaybackMode
from crimson.movement_controls import MovementControlType
from crimson.render.world import draw
from crimson.replay import ReplayTick, load_replay_file
from crimson.replay.checkpoints import load_checkpoints_file
from crimson.replay.driver.prepare import ReplayPreparation, prepare_replay
from crimson.replay.input_codec import pack_tick
from crimson.sim.input import PlayerInput
from crimson.world.terrain_history import TerrainHistory
from grim.assets import load_runtime_resources, unload_runtime_resources
from grim.canvas import Canvas
from grim.config import ensure_crimson_cfg
from grim.console import create_console, register_core_cvars
from grim.geom import Vec2
from grim.raylib_api import rl
from grim.view import ViewContext

WIDTH, HEIGHT = 800, 600
SOURCE = Path("tests/fixtures/replays/rules2-survival-coop.crd")
FRAME = struct.Struct("<ffffI")
# Same one-player packet budget as crimson-controls.ts (two uint32 header fields).
MAX_PENDING = (1024 - 8) // FRAME.size


def now():
    return time.time_ns() / 1_000_000


def controls(action, x, y):
    return PlayerInput(
        move_mode=MovementControlType.STATIC, aim_scheme=AimScheme.MOUSE,
        move_forward_down=action == "move", move_backward_down=False,
        turn_left_down=False, turn_right_down=False,
        aim=Vec2(x, y), fire_down=action == "fire", fire_pressed=action == "fire",
    )


def cache_sprite_colours(stack):
    # The pinned renderer recomputes the same f32 blends and byte conversions
    # for every active creature on every draw. Cache only its pure render helpers.
    # RGBA is frozen and the resulting Raylib Color is passed by value.
    for helper in (
        draw.creature_render_tint,
        draw.creature_color_to_rl,
        draw.creature_shadow_alpha,
        draw.creature_color_byte,
    ):
        stack.callback(setattr, draw, helper.__name__, helper)
        setattr(draw, helper.__name__, lru_cache(maxsize=512)(helper))


class Client:
    def __init__(self, stack, seat, assets, log):
        started = now()
        self.log = log
        self.hashes = set()
        self.replay = load_replay_file(SOURCE)
        self.reference = load_checkpoints_file(Path(str(SOURCE) + ".chk")).checkpoints
        if len(self.reference) != len(self.replay.ticks) or len(self.reference) != 2050:
            raise ValueError("Expected one checkpoint per tick of the pinned co-op replay")
        self.replay.ticks[:] = [None] * len(self.reference)

        if not (assets / "crimson.paq").is_file():
            raise FileNotFoundError(f"Set CRIMSON_ASSETS_DIR to an installed graphics directory: {assets}")
        base = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        cfg = ensure_crimson_cfg(base)
        console = create_console(base, assets_dir=assets)
        register_core_cvars(console, width=WIDTH, height=HEIGHT)

        os.environ.setdefault("LP_NUM_THREADS", str(min(4, max(1, (os.process_cpu_count() or 2) // 2))))
        rl.set_trace_log_level(rl.TraceLogLevel.LOG_ERROR)
        rl.init_window(WIDTH, HEIGHT, f"Crimson co-op · seat {seat}")
        if not rl.is_window_ready():
            raise RuntimeError("Could not open a graphical display")
        stack.callback(rl.close_window)
        rl.set_window_position(20 + seat * (WIDTH + 20), 100)
        self.canvas = Canvas(WIDTH, HEIGHT)
        stack.callback(self.canvas.close)
        self.canvas.fit()
        textures = load_runtime_resources(assets)
        stack.callback(unload_runtime_resources, textures)
        if rl.is_audio_device_ready():
            raise RuntimeError("Graphical test requires silent playback")
        self.write("window", WIDTH, HEIGHT, len(textures.textures), False)

        cache_colours = os.environ.get("CRIMSON_CACHE_SPRITE_COLOURS") == "1"
        if cache_colours:
            cache_sprite_colours(stack)
        self.write("cacheSpriteColours", cache_colours)

        self.mode = ReplayPlaybackMode(
            ViewContext(assets_dir=assets), replay=self.replay, config=cfg, console=console,
            audio=None, plays_music=False,
        )
        self.mode.open()
        stack.callback(self.mode.close)
        self.driver = self.mode.driver
        # Observe the actual steps consumed by the renderer, never a parallel simulation.
        self.step_error = None
        self.step = self.driver.step_tick
        self.driver.step_tick = self.observe
        stack.callback(setattr, self.driver, "step_tick", self.step)
        self.present("loaded", 0, True)

        # Keep only the viewer's initial keyframe and pristine ground in GPU memory.
        # All subsequent tick inputs arrive from the room. Reuse this setup for gestures
        # and every match instead of regenerating the terrain inside a timed step.
        self.prep = ReplayPreparation(self.replay, background=False)
        stack.callback(self.prep.close)
        self.key = next(prepare_replay(self.replay)).key
        if self.key is None or self.key.tick != 0 or self.key.bakes != 0:
            raise RuntimeError("Initial viewer keyframe unavailable")
        resources = self.mode.runtime.render_resources
        self.history = TerrainHistory(resources, self.driver.terrain_setup)
        stack.callback(self.history.close)
        self.history._shoot(resources.ground, 0, 0)
        if not self.history.shots:
            raise RuntimeError("Could not retain the initial terrain")
        self.write("startupMs", now() - started)

    def write(self, *items):
        self.log.write(msgspec.json.encode(items) + b"\n")

    def observe(self, tick_index, **kwargs):
        # The viewer catches ReplayRunnerError and only reports the refused tick.
        try:
            tick = self.step(tick_index, **kwargs)
        except Exception as error:
            self.step_error = f"{type(error).__name__}: {error}"
            raise
        self.checkpoint = self.driver.build_checkpoint(tick_result=tick)
        return tick

    def advance(self, index, inputs):
        self.replay.ticks[index] = inputs
        if self.mode.tick_index != index or self.mode.run(1, quiet=True) != 1:
            raise RuntimeError(f"Playback could not advance tick {index}")
        if self.checkpoint.tick_index != index:
            raise RuntimeError(f"Missing checkpoint at tick {index}")

    def rewind(self):
        self.replay.ticks[:] = [None] * len(self.reference)
        self.mode.restore(self.key)
        self.history.rebuild(self.prep, 0)
        self.mode.settle_hud()

    def present(self, index, ticks, sample=False):
        if self.mode.runtime.world is not self.mode.driver.world:
            raise RuntimeError("Renderer disconnected from the verified world")
        if rl.window_should_close():
            raise RuntimeError("Game window closed")
        before = now()
        self.mode.set_frame_dt(ticks / 60)
        rl.begin_drawing()
        try:
            self.canvas.draw(self.mode.draw)
            if sample:
                rl.rl_draw_render_batch_active()
                image = rl.load_image_from_screen()
                try:
                    if (image.width, image.height) != (WIDTH, HEIGHT):
                        raise RuntimeError("Unexpected framebuffer size")
                    pixels = bytes(rl.ffi.buffer(image.data, WIDTH * HEIGHT * 4))
                    colours = len({pixels[j:j+3] for j in range(0, len(pixels), 4 * 47)})
                    if colours < 32:
                        raise RuntimeError(f"Blank frame at {index}")
                    digest = hashlib.sha256(pixels).hexdigest()
                    self.hashes.add(digest)
                    self.write("rgb", index, colours, digest)
                finally:
                    rl.unload_image(image)
        finally:
            rl.end_drawing()
        self.write("present", index, before, now())

    def gestures(self, endpoint):
        idle = pack_tick([controls("stop", 0, 0)] * 2)
        for i in range(90):
            self.advance(i, idle)
        self.present("idle", 90, True)
        print(endpoint, flush=True)
        for i, action in enumerate(("move", "stop", "fire"), 90):
            event = json.loads(sys.stdin.readline())
            seat = event["seat"]
            if event["control"] != action or seat not in (0, 1):
                raise ValueError("Unexpected player action")
            players = [controls("stop", 0, 0)] * 2
            players[seat] = controls(action, event["x"], event["y"])
            player = self.driver.world.players[seat]
            y, shots = player.pos.y, self.driver.world.state.shots_fired
            self.advance(i, pack_tick(players))
            self.present(action, 1, True)
            print(json.dumps({"dy": player.pos.y - y, "shots": self.driver.world.state.shots_fired - shots}), flush=True)
        self.rewind()
        self.present("reset", 0, True)

    def play(self, socket, matches, fresh):
        size = len(self.reference)
        total = matches * size
        count = drawn = 0
        for line in socket:
            # The browser may submit controls while we draw. Consume only complete
            # requests already waiting, without delaying a ready frame for more input.
            data = bytearray()
            batch_end = count
            while True:
                request = json.loads(line)
                chunk = bytes(request["bytes"])
                if request["first"] != batch_end or not chunk or len(chunk) % (2 * FRAME.size):
                    raise ValueError(f"Invalid control batch at {batch_end}")
                data.extend(chunk)
                batch_end += len(chunk) // (2 * FRAME.size)
                if batch_end > total or batch_end - count > MAX_PENDING:
                    raise ValueError("Control window exceeded")
                if batch_end == total or batch_end - count == MAX_PENDING:
                    break
                try:
                    line = socket.recv(timeout=0)
                except (TimeoutError, ConnectionClosed):
                    # Record any inputs already received before reporting a closed socket.
                    break
            seats = FRAME.iter_unpack(data)
            for a, b in zip(seats, seats, strict=True):
                i = count % size
                if count and i == 0:
                    self.rewind()
                try:
                    self.advance(i, ReplayTick(inputs=[a, b]))
                except Exception as error:
                    # The browser cannot write fresh.json if either simulator stops early.
                    # Include the refused tick, but never treat it as a completed checkpoint.
                    if fresh:
                        try:
                            self.write("stopped", i, {
                                "error": str(error),
                                "next_tick": self.mode.tick_index,
                                "reason": self.mode.stopped_reason,
                                "step_error": self.step_error,
                                "result": self.driver.build_result(),
                                "inputs": [tick.inputs for tick in self.replay.ticks[:i + 1]],
                            })
                            self.log.flush()
                        except Exception as diagnostic:
                            error.add_note(f"Could not save fresh playback diagnostics: {diagnostic}")
                    raise
                if fresh:
                    digest = hashlib.sha256(msgspec.json.encode(self.checkpoint)).hexdigest()
                    self.write("checkpoint", i, digest)
                elif self.checkpoint != self.reference[i]:
                    raise ValueError(f"State mismatch at {count}")
                count += 1
                if count % size == 0:
                    result = self.driver.build_result()
                    if not fresh and (result != self.replay.result or not self.mode.played_as_recorded):
                        raise ValueError(f"Run result mismatch at {count}")
                    self.present(count, 1, True)
                    drawn = count
                    self.write("completed" if fresh else "matched", count, result)
                elif count < batch_end:
                    # The pinned replay viewer smooths survival XP once per draw.
                    # Its integer step depends on the current target, so combining
                    # ticks into one larger delta changes the visible counter.
                    # Step omitted draws here. The actual draw takes the last step.
                    self.mode._hud_state.smooth_xp(self.driver.world.players[0].experience, 1000 / 60)
            if count > total:
                raise ValueError("Extra controls after end of session")
            if drawn < count:
                self.present(count, 1, count // 250 != drawn // 250)
                drawn = count
            if count == total and len(self.hashes) < 10:
                raise RuntimeError("Insufficient distinct framebuffer samples")
            self.log.flush()
            socket.send(json.dumps({"count": count, "hp": [p.health for p in self.driver.world.players]}))
            if count == total:
                return
        raise EOFError(f"Controls stopped at {count}")


def serve_client(client):
    # Keep the graphics context and every draw on the main thread.
    session = SimpleQueue()
    claim = Lock()
    done = Event()
    token = "/" + secrets.token_urlsafe()

    def connect(socket):
        if socket.request.path != token or not claim.acquire(blocking=False):
            socket.close(1008)
            return
        session.put(socket)
        done.wait()

    with serve(connect, "127.0.0.1", 0, origins=["http://127.0.0.1:4182"], compression=None) as server:
        client.gestures(f"ws://127.0.0.1:{server.socket.getsockname()[1]}{token}")
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            client.play(session.get(timeout=60), int(os.environ.get("CRIMSON_MATCHES", "1")), os.environ.get("CRIMSON_FRESH") == "1")
        finally:
            done.set()


if __name__ == "__main__":
    # Leave stdout exclusively to protocol replies even if a native library logs.
    sys.stdout = os.fdopen(os.dup(1), "w")
    os.dup2(2, 1)
    with ExitStack() as stack:
        stream = stack.enter_context(open(os.environ["CRIMSON_GRAPHICS_LOG"], "wb"))
        client = Client(stack, int(os.environ["CRIMSON_SEAT"]), Path(os.environ["CRIMSON_ASSETS_DIR"]), stream)
        # Reclaim startup objects before timing. Keep cyclic collection enabled
        # throughout play and record long pauses on the same clock as frame logs.
        gc.collect()
        def observe_gc(phase, info):
            global started_gc
            if phase == "start":
                started_gc = now()
            elif phase == "stop":
                elapsed = now() - started_gc
                if elapsed >= 1 or info["generation"] == 2:
                    client.write("gc", info["generation"], started_gc, elapsed)

        gc.callbacks.append(observe_gc)
        stack.callback(gc.callbacks.remove, observe_gc)
        serve_client(client)
