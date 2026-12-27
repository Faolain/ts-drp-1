"""Recompute browser and native response independent of Playwright's assertions."""
from pathlib import Path
import json, math, sys
def result(ages):
    assert len(ages)==51250 and all(math.isfinite(v) for v in ages)
    failed=[]
    for m in range(25):
        a=sorted(ages[m*2050:(m+1)*2050])
        if any(round(a[math.ceil(p*2050)-1],1)>limit for p,limit in [(0.95,50),(0.99,100),(1,200)]):
            failed.append(m+1)
    return dict(p95_p99_max=[round(sorted(ages)[math.ceil(p*len(ages))-1],2) for p in (.95,.99,1)],failed=failed)
for arg in sys.argv[1:]:
    path=Path(arg)
    doc=json.loads(path.read_bytes())
    by_seat=[]
    hashes=[]
    for i,s in enumerate(doc["samples"]):
        presents=[]
        finals=[]
        for line in path.with_name('graphics-'+str(i)+'.jsonl').open():
            row=json.loads(line)
            if row[0]=='present' and type(row[1]) is int:
                assert len(presents)<row[1]<=51250
                presents.extend([row[3]]*(row[1]-len(presents)))
            if row[0]=='rgb' and type(row[1]) is int and row[1]%2050==0:
                assert row[1]==(len(finals)+1)*2050
                finals.append(row[3])
        hashes.append(finals)
        offsets=[doc["start"]+j*16 for j in range(51250)]
        elapsed=lambda a:[v-t for v,t in zip(a,offsets)]
        assert len(presents)==len(s["ready"])==len(offsets)
        by_seat.append(dict(seat=i, native=result(elapsed(presents)), browser=result(elapsed(s["ready"]))))
    assert len(hashes[0])==25 and hashes[0]==hashes[1]
    print(arg,json.dumps(by_seat))
