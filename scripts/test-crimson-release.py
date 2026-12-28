"""Run a graphical match or endurance campaign with an independent edit budget."""
import argparse
import csv
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


def sample(log, workers):
    if any(worker.poll() is not None for worker in workers):
        raise RuntimeError("A CPU competitor stopped before the match ended")
    ticks = [int(Path(f"/proc/{worker.pid}/stat").read_text().split()[13]) for worker in workers]
    cpu = Path("/proc/stat").read_text().splitlines()[0].split()[1:9]
    log.writerow([time.time(), *cpu, *ticks])


def run(scenario, count, output):
    if os.environ.get("CRIMSON_REMOTE_SIMULATOR"):
        raise ValueError("This local CPU comparison needs both players on one Linux host")
    output.mkdir(parents=True)
    natural = scenario == "natural"
    env = dict(os.environ, CRIMSON_SPLIT="1", CRIMSON_GRAPHICS="1", CRIMSON_SOFTWARE_HUD="1",
               CRIMSON_MATCHES="1" if natural else "25", CRIMSON_FRESH=str(int(natural)),
               CRIMSON_NATURAL=str(int(natural)))
    workers = []
    result = output / "playwright"
    try:
        # Use the invoking user's ordinary scheduling policy. No reserved cores.
        for _ in range(count):
            workers.append(subprocess.Popen([sys.executable, "-c",
                "import signal; signal.alarm(1500)\nwhile True: pass"]))
        with (output / "cpu.csv").open("w", buffering=1) as stream:
            log = csv.writer(stream)
            log.writerow(["utc", "user", "nice", "sys", "idle", "wait", "irq", "softirq", "steal",
                          *[f"worker{i}" for i in range(count)]])
            sample(log, workers)
            if workers:
                time.sleep(5)
            cmd = ["bash", "scripts/test-crimson-delay.sh", f"--output={result}"]
            with subprocess.Popen(cmd, env=env, start_new_session=True) as test:
                try:
                    while test.poll() is None:
                        sample(log, workers)
                        try:
                            test.wait(timeout=1)
                        except subprocess.TimeoutExpired:
                            pass
                finally:
                    if test.poll() is None:
                        os.killpg(test.pid, signal.SIGTERM)
                sample(log, workers)
    finally:
        for worker in workers:
            worker.terminate()
        for worker in workers:
            worker.wait()
    # A Playwright timing failure may still have a complete recording.
    paths = list(result.rglob("fresh.json" if natural else "input-timing.json"))
    if len(paths) != 1:
        raise RuntimeError(f"Expected one complete {scenario} recording, got {len(paths)}")
    check = subprocess.run(["pnpm", "tsx", "scripts/check-crimson-budget.ts", scenario, paths[0]],
                           stdout=subprocess.PIPE, text=True)
    (output / "budget.json").write_text(check.stdout)
    print(check.stdout)
    return int(bool(test.returncode or check.returncode))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scenario", choices=["natural", "forced"])
    parser.add_argument("output", type=Path, help="New output directory")
    parser.add_argument("--competitors", type=int, choices=[0, 6], required=True)
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    sys.exit(run(args.scenario, args.competitors, args.output))
