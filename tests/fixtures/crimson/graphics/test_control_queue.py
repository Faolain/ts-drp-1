"""Run with the pinned Crimson Python. No window or assets are required."""

import json
from types import SimpleNamespace
import unittest

from websockets.exceptions import ConnectionClosedOK

from runner import Client, FRAME, MAX_PENDING

SIZE = 60


class Socket:
    """Each round of requests is waiting before the corresponding draw starts."""

    def __init__(self, *rounds, closed=False):
        self.rounds = [
            [json.dumps({"first": a, "bytes": [0] * (2 * FRAME.size * (b - a))}) for a, b in requests]
            for requests in rounds
        ]
        self.waiting = []
        self.closed = closed
        self.acks = []

    def __iter__(self):
        while self.waiting or self.rounds:
            if not self.waiting:
                self.waiting = self.rounds.pop(0)
            yield self.waiting.pop(0)

    def recv(self, timeout):
        assert timeout == 0
        if self.waiting:
            return self.waiting.pop(0)
        raise ConnectionClosedOK(None, None) if self.closed else TimeoutError

    def send(self, message):
        if self.closed:
            raise ConnectionClosedOK(None, None)
        self.acks.append(json.loads(message)["count"])


def play(socket, matches=1):
    client = Client.__new__(Client)
    log = []
    players = [SimpleNamespace(health=100, experience=0)] * 2
    client.reference = [None] * SIZE
    client.checkpoint = None
    client.hashes = set(range(10))
    client.log = SimpleNamespace(flush=lambda: None)
    client.write = lambda *items: None
    client.replay = SimpleNamespace(result=None)
    client.driver = SimpleNamespace(world=SimpleNamespace(players=players), build_result=lambda: None)
    client.mode = SimpleNamespace(
        played_as_recorded=True, _hud_state=SimpleNamespace(smooth_xp=lambda *_: log.append("xp")),
    )
    client.advance = lambda i, _: log.append(i)
    client.rewind = lambda: log.append("rewind")
    client.present = lambda count, *_: log.append(("draw", count))
    try:
        client.play(socket, matches, False)
    except Exception as error:
        return log, error
    return log, None


class ControlQueue(unittest.TestCase):
    def test_waiting_requests_share_a_draw_with_one_xp_step_per_tick(self):
        socket = Socket(((0, 1), (1, 3), (3, SIZE - 20)), ((SIZE - 20, SIZE),))
        log, error = play(socket)
        self.assertIsNone(error)
        self.assertEqual(socket.acks, [SIZE - 20, SIZE])
        self.assertEqual([item for item in log if isinstance(item, int)], list(range(SIZE)))
        draws = [item for item in log if isinstance(item, tuple)]
        self.assertEqual(draws, [("draw", SIZE - 20), ("draw", SIZE)])
        self.assertEqual(log.count("xp") + len(draws), SIZE)

    def test_batches_stop_at_the_window_and_cross_a_match(self):
        socket = Socket([(i, i + 1) for i in range(2 * SIZE)])
        log, error = play(socket, matches=2)
        self.assertIsNone(error)
        self.assertEqual(socket.acks, [MAX_PENDING, 2 * MAX_PENDING, 2 * SIZE])
        self.assertEqual(log.index("rewind"), log.index(("draw", SIZE)) + 1)
        self.assertEqual(log.count("xp") + sum(isinstance(item, tuple) for item in log), 2 * SIZE)

    def test_rejects_gaps_repeats_and_oversized_requests(self):
        for requests in (((1, 2),), ((0, 2), (3, 4)), ((0, 2), (1, 3)), ((0, 2), (0, 2)), ((0, MAX_PENDING + 1),)):
            with self.subTest(requests):
                socket = Socket(requests)
                log, error = play(socket)
                self.assertIsInstance(error, ValueError)
                self.assertEqual((log, socket.acks), ([], []))

    def test_steps_received_inputs_before_reporting_a_closed_socket(self):
        log, error = play(Socket(((0, 1), (1, 3)), closed=True))
        self.assertIsInstance(error, ConnectionClosedOK)
        self.assertEqual([item for item in log if isinstance(item, int)], [0, 1, 2])


if __name__ == "__main__":
    unittest.main()
