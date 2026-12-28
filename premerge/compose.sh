#!/usr/bin/env bash
# Run from a full checkout with git merge-tree --write-tree support and a Git identity.
# Only objects are created. No ref, index or working file is changed.
set -eu
prev=ab4bfdc2a543ece93733ce002166e30b69f55a6d
while read -r number ref; do
  git cat-file -e "$ref^{commit}" || { echo "Fetch pull/$number/head from Faolain/ts-drp-1 to include $ref" >&2; exit 1; }
  tree=$(git merge-tree --write-tree "$prev" "$ref")
  prev=$(git commit-tree "$tree" -p "$prev" -p "$ref" -m "Verification of #$number")
  echo "$number $tree"
done <<'REVISIONS'
132 0c4a27ff68a069d281406ba050001d358b225f84
137 1e41e36dd2b19079c151be71539f726cce8c649a
138 fb5251ff0d1e25e955c072c36285445530896827
125 f5285b9d2b41db71095b311fe7c79623a4193b22
145 b508b79b1bf4808a27cf674286f242902359549e
146 cc83d7a651aba7072f2639dca706b722981a3df8
149 3a9227ecb18148da9d45900af08954060c506a11
150 43d1695cc28f054669e23a6d776cd5b532891684
147 a54cf7b66d2385e55af478ff6a032196e166bdf3
148 c0c7020710f4022265d96d383a8dd60b53d42829
151 279fdf9dd0a0ab518137773e50431eef60e2069c
139 14cf799268c3f159e98889942ee095c324c4aaa7
REVISIONS
test "$tree" = bc40d05623189e9c987a1487d5450a1e1853c618
# In a disposable checkout, populate the working tree and run the targeted tests with
# git checkout --detach <the temporary commit printed on the last line>, then
# pnpm install --frozen-lockfile and the Vitest command in combined/combo-run.sh.
echo "$prev"
