"""Run with python3 -m unittest discover -s tests/fixtures/crimson/graphics."""

import unittest

from remote_clock import skew_bounds


def window(offset):
    # 1 ms outbound, 9 ms inbound, 3 ms processing. The member's clock
    # reads offset ms ahead. A midpoint would underestimate it by 4 ms.
    exchanges = [
        dict(sent=i, received=i + 1 + offset, replied=i + 4 + offset, returned=i + 13)
        for i in range(0, 400, 20)
    ]
    samples = [dict(at=-10, end=-10) for _ in range(10)] + [dict(at=500, end=500) for _ in range(10)]
    return [
        dict(lower=-1, upper=1, samples=samples, exchanges=exchanges),
        dict(lower=-20, upper=20, samples=samples),
    ]


class ClockTest(unittest.TestCase):
    def setUp(self):
        self.info = dict(before=window(4), after=window(6), offset=3)

    def test_asymmetric_delay_and_independent_endpoints(self):
        self.assertEqual(skew_bounds(self.info, "before"), (-8.2, 2.2))
        self.assertAlmostEqual(skew_bounds(self.info, "after")[1], 4.2)
        self.assertEqual(self.info["offset"], 3)

    def test_tighter_controller_bounds(self):
        self.info["before"][1].update(lower=1, upper=3)
        self.assertEqual(skew_bounds(self.info, "before"), (-3, 1))

    def test_inconsistent_clocks(self):
        self.info["after"][1].update(lower=-20, upper=-15)
        with self.assertRaisesRegex(ValueError, "Inconsistent"):
            skew_bounds(self.info, "after")

    def test_nonmonotonic_exchange(self):
        self.info["after"][0]["exchanges"][7]["replied"] = 10
        with self.assertRaisesRegex(ValueError, "Invalid"):
            skew_bounds(self.info, "after")

    def test_exchange_outside_window(self):
        self.info["before"][0]["samples"][9]["end"] = 50
        with self.assertRaisesRegex(ValueError, "outside calibration"):
            skew_bounds(self.info, "before")

    def test_incomplete_recording(self):
        del self.info["before"][0]["exchanges"]
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            skew_bounds(self.info, "before")

    def test_historical_recording(self):
        for phase in ("before", "after"):
            del self.info[phase][0]["exchanges"]
        self.assertEqual(skew_bounds(self.info, "before"), (-24, 18))
