"""Bound relative browser skew in each short calibration window independently."""

import math


def skew_bounds(info, phase):
    host, member = info[phase]
    lower = member["lower"] - host["upper"]
    upper = member["upper"] - host["lower"]
    if not all(map(math.isfinite, (lower, upper))) or lower > upper:
        raise ValueError(f"Invalid controller clock bounds {phase} play")
    # Retain compatibility with archived matches captured before direct probes.
    if any("exchanges" in info[p][0] for p in ("before", "after")):
        probes = host.get("exchanges", [])
        if len(probes) != 20:
            raise ValueError(f"Incomplete clock exchange {phase} play")
        for seat, (start, end) in ((host, ("sent", "returned")), (member, ("received", "replied"))):
            samples = seat["samples"]
            if len(samples) != 20 or not (
                samples[9]["end"] <= probes[0][start] <= probes[-1][end] <= samples[10]["at"]
            ):
                raise ValueError(f"Clock exchange outside calibration window {phase} play")
        previous = -math.inf
        last_reply = -math.inf
        for probe in probes:
            sent, received, replied, returned = (
                probe[key] for key in ("sent", "received", "replied", "returned")
            )
            if not all(map(math.isfinite, (sent, received, replied, returned))) or not (
                previous <= sent <= returned and last_reply <= received <= replied
            ):
                raise ValueError(f"Invalid clock exchange {phase} play")
            # Each send precedes its receipt, even on asymmetric routes.
            # Allow 0.2 ms for the two browser timers on each observation.
            lower = max(lower, replied - returned - 0.2)
            upper = min(upper, received - sent + 0.2)
            previous, last_reply = returned, replied
        if lower > upper:
            raise ValueError(f"Inconsistent browser clock bounds {phase} play")
    return lower - info["offset"], upper - info["offset"]
