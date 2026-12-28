# XP counter and frame batching

The third unrestricted two-worker trial in the contention bundle, unreserved3, reached all 2,050 checkpoints on both viewers. The time limits passed. Its final pixel hashes differed. This directory preserves a separate experiment and one live match after the change.

On the exact captured input stream, batches.py makes one native viewer render the two original presentation schedules in sequence, restoring the initial viewer state between schedules. Its offline gestures reset before measured playback. It compares every simulated checkpoint against the seat 0 trace and retains selected image buffers only in memory for channel comparisons. It reproduced both original final frame hashes on one viewer. The 1,750-tick samples matched. At 2,000 and 2,050 the differing 201 RGB components were confined to x=40–53 and y=77–86.

The pinned viewer advances its displayed survival XP during each draw. It rounds an integer step based on the frame interval and current XP target. A single batched update can therefore diverge from the equivalent individual updates. hud.patch applies the viewer’s own update to each intermediate tick, leaving one step for the draw. It retains all pixels, checkpoint checks and deadlines. The runner change is identical to a66c52a1a223e295c5ac33aff37593fd55573b4b. The measured stack was the integration tree plus route.patch and hud.patch.

After the change, fixed.py adds a single-tick draw schedule as a reference. Both captured schedules and the reference matched at all three sampled positions with zero differing components. The final hash was 212c428e356efdcd2fec661cf9d0ddf1ddcc010c74a4a4faea20dcbd51c3718f. This is an offline reproduction. It excludes network and timing effects.

A new 32.8-second test with two unrestricted normal-priority CPU workers, four Mesa threads per viewer, and fresh controls passed. See hudlive.log, hudlive.audit and summary. The slower seat’s browser p95 / p99 / maximum was 34.9 / 47.4 / 58.4 ms. Event to native completion was 43.1 / 48.75 / 56.37 ms. This single additional test cannot demonstrate reliable operation at higher CPU pressure.

## Replay on a disposable copy of the prepared Boat image

The neighboring load bundle should be unpacked at /tmp/load including the original unreserved3 inputs and schedules. Use its original movement route patch only once. Start with the runner unchanged. Place this directory at /tmp/debug.

```sh
cd /tmp/debug
export DISPLAY=:0 LP_NUM_THREADS=4
/home/user/crimson-pinned/.venv/bin/python batches.py
git -C /home/user/review-stack apply /tmp/debug/hud.patch
/home/user/crimson-pinned/.venv/bin/python fixed.py
cd /tmp/load
python3 run.py hudlive 2 4 0
python3 summarize.py hudlive
bash audit-all.sh hudlive
```
