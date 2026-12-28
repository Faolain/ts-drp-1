# Boat verification · 27 December 2026

[Tracking issue #140](https://github.com/Faolain/ts-drp-1/issues/140) · [Verification report](REPORT.md) · [Raw evidence](evidence.tar.gz) · [SHA-256 checksums](SHA256SUMS)

This snapshot preserves both passes and failures for the game and recovery work in PRs #141 through #148. The report identifies the revisions and limits of each run. The graphical LAN pass does not establish release readiness.

Download the archive, report and checksum file to one directory. Verify before extracting into a new directory.

```sh
shasum -a 256 -c SHA256SUMS
mkdir boat-evidence
tar -xzf evidence.tar.gz -C boat-evidence
cd boat-evidence
```

See the final section of the report for the two Python commands to recompute the timing tables. The archive contains the scripts. Their saved outputs are also available as [browser timings](timings.txt) and [native renderer timings](renderer.txt).

[Review of the 20 open PRs and instructions for reconstructing the final integration source](REVIEW.md)

[Combined merge trial, short-run results and three checkpoint stalls](merge-check/README.md)

[Follow-up on checkpoint stalls, fresh controls, 25-match comparisons and Chat](follow-up/README.md)
