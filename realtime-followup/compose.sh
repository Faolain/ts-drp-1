#!/bin/bash
# Assemble reviewed heads in a disposable checkout. Only objects are created.
set -eu
previous=aa2a7721b31846822bd7a6f29444dfc2be205e98
while read -r number head; do
  git cat-file -e "$head^{commit}" || { echo "Fetch pull/$number/head from Faolain/ts-drp-1" >&2;exit 1; }
  tree=$(git merge-tree --write-tree "$previous" "$head") || { echo "Conflict on #$number $tree";exit 2; }
  previous=$(git commit-tree "$tree" -p "$previous" -p "$head" -m "Temporary verification of #$number")
  echo "$number $tree"
done <<'HEADS'
137 1e41e36dd2b19079c151be71539f726cce8c649a
138 f6f971489d6f875ab65011d3b6a388ae93a7b7ed
125 f5285b9d2b41db71095b311fe7c79623a4193b22
145 6f43425b7e014b1e5f43706efdbef20dd6968986
146 cc83d7a651aba7072f2639dca706b722981a3df8
149 3a9227ecb18148da9d45900af08954060c506a11
150 e3fd6b217692caf31a129a020bd51f9f61da2473
147 2726fce8ba82ee23c8c9f7988b4daca76ca379f6
148 f7eaa64e5062940811051545f742268397a1d777
151 279fdf9dd0a0ab518137773e50431eef60e2069c
139 4e05799a05c591134a8e2388a35a285cdc964160
152 0a40edae39195ba487a138f7e3c87a784cb991d2
153 53a184e0525ad13389fcc7ff0cd3b74f25700856
154 a66c52a1a223e295c5ac33aff37593fd55573b4b
155 7ec5e031ae4d84ac2fbc8ad49a67188b9a224d4a
156 c4553178b28b5ade55d4b781f13a30b5024f5018
HEADS
echo "$previous"
