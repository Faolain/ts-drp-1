"""Check the preserved evidence without building the workspace. Run with Python 3.9+."""
import hashlib
import json
import re
from pathlib import Path
from statistics import mean, median

base = Path(__file__).resolve().parent


def read(name):
    return (base / name).read_text()


def data(name):
    return json.loads(read(name))


def lines(name):
    return [json.loads(s) for s in read(name).splitlines() if s.startswith('{"')]


if not __debug__:
    raise SystemExit("Run without -O to enable checks")
manifest = base / 'SHA256SUMS'
assert manifest.is_file(), "Missing SHA256SUMS"
for entry in manifest.read_text().splitlines():
    checksum, path = entry.split("  ", 1)
    assert hashlib.sha256((base / path).read_bytes()).hexdigest() == checksum, path
print("Checksums verified")
for md in base.rglob("*.md"):
    for ref in re.findall(r'\]\(([^)]+)\)', md.read_text()):
        if not ref.startswith(("http:", "https:", "#")):
            assert (md.parent / ref.split("#")[0]).exists(), (md, ref)
files = data("survey/files.json")["files"]
assert len(files) == 3113 and sum(x["lines"] for x in files) == 1141660
assert not any(x["parseDiagnostics"] for x in files)
rt = lines("linux/richtext.jsonl")
assert any(x.get('tested') == 6170 for x in rt)
assert {x["mutantKilled"] for x in rt if "mutantKilled" in x} == {"endpoint","missing-anchor","equal-start"}
assert any(x.get("schedules") == 120 for x in rt)
for x in (x for x in rt if 'steps' in x):
    n = x['n']
    assert x['baselineSameMarkSpanCalls'] == n * (n+1) // 2
    assert x['adapterSameMarkSpanCalls'] == n and x['steps'] == n + 1
for name, variant in (("insert-random-1449","copy"), ("delete-random-1449","copy"), ("insert+PM-1024","adapter")):
    row = next(x["outputs"] for x in rt if x.get("name") == name)
    a, b = row["baseline"]["wall"], row[variant]["wall"]
    assert len(a) == len(b) == 9 and all(i > j for i,j in zip(a,b))
    print(name, median(a), "->", median(b), "us")
for engine in ("firefox","chromium"):
    x = data("editor/reuse/"+engine+".json")
    c = x["counts"]
    assert not x["errors"] and c["segments"] == 2500 and c["dom"] == 36
    for mode in ("mixedFocused","mixedBlurred","tailFocused","tailBlurred"):
        assert c[mode]["frames"] == 160 and c[mode]["retainedRoots"] == (132 if mode.startswith("tail") else 0)
    print(engine, "tail ms", next(t["medianMs"] for t in x["timings"] if t["n"] == 1024 and t["kind"] == "render"))
assert data("editor/reuse/broad-firefox.json")["counts"]["difftrue"][0] == 1
assert data("linux/browser/chrome.json")["layoutsPerFrame"] == [49,1]
sync = lines("linux/sync.jsonl")[0]
assert (sync["plans"],sync["batches"],sync["errors"]) == (7408,19340,0)
assert lines("linux/churn.jsonl")[0]["failures"] == 0
for row in lines("sync/wan.jsonl"):
    if "rtt" in row:
        assert (row["received"],row["orderedFrames"]) == (192,12)
    else:
        assert row["released"] == 1 and row["peak"] <= 4
storage = lines("linux/browser/store.jsonl")
assert sum(x.get("verify",False) for x in storage) == 24
assert len({x["digest"] for x in storage if "digest" in x}) == 1
for z in (x for x in storage if "totals" in x and not x.get("verify")):
    assert z["totals"]["commits"] == 90
    assert z["totals"]["flush"] == (360 if z["mode"] == "persist" else 96)
aoi = data("linux/aoi.json")
assert (aoi["distances"],aoi["outputsAndPackets"]) == (1000000,10000)
assert aoi["maxError"] <= 4096
assert "21366 signatures" in read("linux/batch.txt") and "8688 scalar values" in read("linux/batch.txt")
assert "matchedFolds: 64, matchedRejections: 64" in read("linux/refold.txt")
arc = [x for x in lines("linux/browser/arch.txt") if x["name"].startswith("Chromium") and "readArchive" in x["name"]]
assert len(arc)==2 and all(x["pairs"] == x["wins"] == 17 for x in arc)
assert "Chromium compared 4000 preimages" in read("linux/browser/arch.txt")
for log in ("combined/combined.txt", "combined/focused.txt"):
    assert "10 passed (10)" in read(log) and "69 passed (69)" in read(log)
assert "23.21%" in read("combined/combined.txt")
print("Component, browser, build and focused test evidence consistent")


def runs(name):
    return [x for x in lines(name) if "leg" in x]


def summary(rows):
    return mean(x["wallMs"] for x in rows)/1000, median(t for x in rows for t in x["series"])


placement = runs("r10/r10-5.jsonl")
initial = runs("combined/combined-r10.jsonl")
matched = runs("combined/abba.jsonl")
assert len(placement) == len(matched) == 4 and len(initial) == 2
assert read("combined/abba-order.txt").splitlines() == ["baseline",".",".","baseline"]
for row in placement + initial + matched:
    assert row["world"] == placement[0]["world"] and len(row["world"]) == 6
    assert row["options"] == placement[0]["options"] and len(row["series"]) == 5
    assert row["digestMismatches"] == row["proofExhaustions"] == row["processes"]["orphanCount"] == 0
    assert row["processes"]["cleanExitCount"] == 8 and row["peakOrdinaryProofBytes"] == 1073641
    assert (row["totalMovesAdmitted"],row["totalOfflineCohortReturns"],row["totalDisplacedRecovered"]) == (384,40,10)
for name, rows in (("Placement",placement),("Combined",matched)):
    a,b = summary(rows[::3]),summary(rows[1:3])
    print(name, "A vs B (mean s, pooled median install ms)", a,b,"wall change %", 100*(b[0]/a[0]-1))
print("10 live room runs consistent")

# Generate the PR's component table from the records and check the report for drift.
def browser_pair(path, kind):
    item = next(r for r in data(path)["timings"] if r["kind"] == kind and r["n"] == 1024)
    assert all(len(samples) == 14 for samples in item["samplesMs"])
    return item["medianMs"]


def pair(row, first, second):
    return row[first], row[second]


def table_row(label, values, unit, scale=1, approx=False):
    a, b = (n / scale for n in values)
    ratio = f"≈{a/b:.0f}" if approx else f"{a/b:.2f}"
    return f"| {label} | {a:.2f} {unit} | {b:.2f} {unit} | {ratio}× |"


table = [
    "| Operation and fixture | Baseline | Prototype | Speedup |",
    "|---|---:|---:|---:|",
]
for name, variant, title, scale in (
    ("insert-random-1449", "copy", "YATA random insert, 1,449 runs", 1),
    ("delete-random-1449", "copy", "YATA random delete, 1,449 runs", 1),
    ("insert+PM-1024", "adapter", "Insert and ProseMirror steps, 1,024 spans", 1000),
):
    row = next(x["outputs"] for x in rt if x.get("name") == name)
    values = [median(row[arm]["wall"]) for arm in ("baseline", variant)]
    table.append(table_row(title, values, "µs" if scale == 1 else "ms", scale))
table.append(table_row("Firefox, unformatted tail append or delete, 1,024 marks",
                       browser_pair("editor/reuse/firefox.json", "render"), "ms", approx=True))
table.append(table_row("Chromium, 32 remote cursors, 1,024 marks",
                       browser_pair("linux/browser/chrome.json", "cursor32"), "ms"))
fanout = next(x for x in lines("linux/sync.jsonl") if x.get("label") == "256x4 fanout16-incl-cold")
table.append(table_row("Sync planning, 16 requests including index build (CPU)",
                       pair(fanout, "baseline_us", "indexed_us"), "ms", 1000))
chat = next(r for r in arc if r["name"].startswith("Chromium chat "))
table.append(table_row("Chromium, verified content read, 1,000 chat records",
                       pair(chat, "baselineMs", "candidateMs"), "ms"))
fold = next(r for r in lines("linux/refold.txt") if r["n"] == 4095 and r["ctrl"] == 0)
table.append(table_row("DAG refold, 4,095 operations without control vertices (CPU)",
                       (median(fold["a"]), median(fold["b"])), "ms"))
dense = next(r for r in aoi["cases"] if r["label"] == "dense select n=1024")
table.append(table_row("Grid, select nearest 32 of 1,024 dense candidates",
                       pair(dense, "baseUs", "newUs"), "µs"))
report_table = "\n".join(table)
assert report_table in read("README.md"), report_table
print(report_table)


# Keep the implementation separate from the ten-patch prototype reported above.
prod = "implementation/"
live = runs(prod + "rooms.jsonl")
assert len(live) == 8
for index, row in enumerate(live):
    sequence = ("ABBA", "BAAB")[index // 4]
    assert (row["order"], row["slot"]) == (sequence, 1 + index % 4)
    assert row["build"] == {"A": "baseline", "B": "production"}[sequence[index % 4]]
    assert row["leg"] == "a" and row["options"] == matched[0]["options"]
    assert len(row["world"]) == 6 and row["world"] == live[0]["world"]
    assert (row["totalMovesAdmitted"], row["totalOfflineCohortReturns"], row["totalDisplacedRecovered"]) == (384, 40, 10)
    assert row["digestMismatches"] == row["proofExhaustions"] == row["processes"]["orphanCount"] == 0
    assert row["processes"]["spawnedCount"] == row["processes"]["cleanExitCount"] == 8
    assert (row["peakOrdinaryProofBytes"], row["peakMaintenanceProofBytes"]) == (1073641, 1245696)
    assert len(row["series"]) == 5 and row["creatorRestarts"] == 3 and row["wallMs"] > 0
room_table = []
for label, group in [("ABBA", live[:4]), ("BAAB", live[4:]), ("Both", live)]:
    a, b = [mean(x["wallMs"] for x in group if x["build"] == kind) / 1000 for kind in ("baseline", "production")]
    room_table.append(f"| {label} | {a:.2f} s | {b:.2f} s | {100*(b/a-1):+.1f}% |")
assert "\n".join(room_table) in read(prod + "README.md")
print("\n".join(room_table))
for engine in ("chromium", "firefox"):
    record = data(prod + "bench-" + engine + ".json")
    assert not record["errors"] and record["info"]["engine"] == engine
    assert record["counts"]["segments"] == 2500 and record["counts"]["dom"] == 36
    for kind in ("mixedFocused", "mixedBlurred", "tailFocused", "tailBlurred"):
        assert record["counts"][kind] == {"frames": 160, "retainedRoots": 132 if kind.startswith("tail") else 0}
    for kind in ("render", "cursor32"):
        print(engine, kind, "ms", browser_pair(prod + "bench-" + engine + ".json", kind))
assert data(prod + "bench-chromium.json")["layoutsPerFrame"] == [49, 1]
grid = data(prod + "grid-final.json")
assert grid["distances"] == 1000000 and grid["outputsAndPackets"] == 10000 and grid["maxError"] <= 4096
for row in grid["cases"]:
    assert len(row["pairsUs"]) == 15
    assert [median(col) for col in zip(*row["pairsUs"])] == [row["baseUs"], row["newUs"]]
for name in ("sync.jsonl", "sync-replay.jsonl"):
    rows = lines(prod + name)
    assert (rows[0]["plans"], rows[0]["vectors"], rows[0]["batches"], rows[0]["fallbacks"], rows[0]["errors"]) == (7408, 1165, 19340, 1107, 0)
    query = next(r for r in rows if r.get("label") == "256x4 fanout16-incl-cold")
    print("SV 16 peers CPU (µs)", pair(query, "baseline_us", "indexed_us"))
assert "vertices: 27435, ranks: 98969, full: 766" in read(prod + "ranks.txt")
assert "matchedFolds: 64, matchedRejections: 64" in read(prod + "refold.txt")
for row in lines(prod + "ranks.txt") + lines(prod + "refold.txt"):
    assert len(row["a"]) == len(row["b"]) == 7
    assert [median(row[k]) for k in ("a", "b")] == [row["old_ms"], row["new_ms"]]
for row in lines(prod + "archive.jsonl"):
    assert len(row["rows"]) == 2 and all(len(samples) == row["pairs"] == 17 for samples in row["rows"])
    assert all(abs(median(samples) - row[key]) < 0.0001 for samples, key in zip(row["rows"], ("baselineMs", "candidateMs")))
assert len([r for r in lines(prod + "archive.jsonl") if "readArchive" in r["name"] and r["wins"] == 17]) == 2
store = lines(prod + "opfs.jsonl")
assert len(store) == 10 and {store[0]["name"], store[5]["name"]} == {"chromium", "firefox"}
for i in (1, 6):
    assert store[i]["mode"] == "persist" and store[i]["totals"]["commits"] == 90
    assert store[i]["totals"]["flush"] == 360 and all(r["verify"] for r in store[i+1:i+4])
assert len({r["digest"] for r in store if "digest" in r}) == 1
for name in ("pr", "nightly"):
    checked = read(prod + "quint-" + name + ".txt")
    assert checked.count("\nPASS ") == 65 and "65 checks, 0 failed" in checked
assert "21366 signatures" in read(prod + "batch.txt") and "8688 scalar values" in read(prod + "batch.txt")
assert "167 passed (167)" in read(prod + "integrated.txt")
wan = read(prod + "wan.txt")
assert "8 passed (8)" in wan and "128w]" in wan and "256w]" in wan and wan.count("mismatches=0 orphans=0") == 2
print("PR #18 implementation evidence consistent")
