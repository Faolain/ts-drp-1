"""Recheck per-match response limits and both players' edit confirmation counts."""
import json, math, sys
from pathlib import Path

def measure(a):
    s = sorted(a)
    assert s and all(map(math.isfinite, s))
    return [round(s[math.ceil(p * len(s)) - 1], 1) for p in (.95, .99, 1)]

def verify(path):
    d = json.loads(path.read_bytes())
    assert d['tickMs'] == 16 and len(d['samples']) == 2
    t = d['start']
    bad, records = set(), []
    for seat, sample in enumerate(d['samples']):
        assert all(len(sample[k]) == 51250 for k in ('arrived', 'ready', 'captured'))
        ages = [v - t - 16 * i for i, v in enumerate(sample['ready'])]
        for i in range(25):
            p = measure(ages[i*2050:(i+1)*2050])
            if any(a > b for a, b in zip(p, (50,100,200))):
                bad.add(i+1)
        records.append(dict(seat=seat, p95_p99_max=measure(ages), worst_tick=ages.index(max(ages))))
    last, starts, times = 0, [], []
    assert len(d['changes']) == 300
    for i, e in enumerate(d['changes'], 1):
        assert e['epoch'] == i and e['seat'] == (i - 1) % 2
        assert e['due'] == t+i*2600 and e['after'] == max(s['at'] for s in e['observed'])
        assert len(e['observed']) == 2 and all(s['epoch']==s['blocks']==i for s in e['observed'])
        if e['after'] < t + 820000:
            last += 1
        starts.append(e['before'] - e['due'])
        times.append(e['after'] - e['before'])
    print(path, json.dumps(dict(seats=records, failed_matches=sorted(bad), confirmed=last,
        last_ms=round(e['after']-t,1), max_start_lag_ms=round(max(starts),1), edit_to_both_ms=measure(times))))

for arg in sys.argv[1:]:
    verify(Path(arg))
