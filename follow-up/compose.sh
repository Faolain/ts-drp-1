#!/usr/bin/env bash
# Run in a disposable full clone of Faolain/ts-drp-1. Does not move any ref.
set -euo pipefail
head=ab4bfdc2a543ece93733ce002166e30b69f55a6d
expected=d6fa2b96998fdaaaa248694ff7222733a0dc86ce
for revision in \
  0c4a27ff68a069d281406ba050001d358b225f84 \
  835f4fbe032cd5b57d7f414f20138b85a435debf \
  1e41e36dd2b19079c151be71539f726cce8c649a \
  fb5251ff0d1e25e955c072c36285445530896827 \
  e6f003165050411fd5fe4a164633091df771fcd2 \
  d235cccfc0b0605ccdcf494341a67677ea84295b \
  022b265fb369a297dd0cf0c82acc3a4c3a537a3b \
  00b9f4e322c3560c27d4a7b171cbea0d4fe03efa \
  56dc5c6745706f81542f6ee905f533898627deaf \
  19ba152f0fdc4036f9bc02cf8270a38eb4dbc12f \
  43d1695cc28f054669e23a6d776cd5b532891684
do
  git cat-file -e "$revision^{commit}" 2>/dev/null || git fetch origin "$revision"
  tree=$(git merge-tree --write-tree "$head" "$revision")
  head=$(git -c user.name="Boat verification" -c user.email="boat@example.invalid" -c commit.gpgSign=false commit-tree "$tree" -p "$head" -p "$revision" -m "Local verification")
done
test "$tree" = "$expected"
printf 'Verified tree %s\nLocal commit %s\n' "$tree" "$head"
