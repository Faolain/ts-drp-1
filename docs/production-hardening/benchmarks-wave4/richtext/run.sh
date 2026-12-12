#!/bin/sh
set -eu
ROOT="$(cd "${1:-.}" && pwd)"
cd "$(dirname "$0")"
SHA=${SHA:-745a1660feee67d058c7d0ea88617ff117976497}
for v in baseline copy candidate full adapter; do
  mkdir -p "$v/richtext/adapters"
  for f in yata-peritext.ts compact-ops.ts internal-proved-ops.ts types.ts adapters/tiptap-prosemirror.ts; do
    git -C "$ROOT" show "$SHA:packages/blueprints/src/richtext/$f" > "$v/richtext/$f"
  done
  if [ "$v" != baseline ] && [ "$v" != adapter ]; then (cd "$v" && patch -s -p4 < ../01-copy.patch); fi
  if [ "$v" = candidate ] || [ "$v" = full ]; then (cd "$v" && patch -s -p4 < ../02-projection.patch); fi
  if [ "$v" = full ] || [ "$v" = adapter ]; then (cd "$v" && patch -s -p4 < ../03-adapter.patch); fi
  echo 'export * from "./richtext/yata-peritext.ts"; export * from "./richtext/adapters/tiptap-prosemirror.ts";' > "$v/index.ts"
  "$ROOT/node_modules/.bin/esbuild" "$v/index.ts" --bundle --format=esm --platform=node --target=es2023 --outfile="$v/core.mjs" --log-level=error
done
"$ROOT/node_modules/.bin/tsc" --noEmit --strict --skipLibCheck --target es2023 --module nodenext full/richtext/adapters/tiptap-prosemirror.ts
node bench.mjs
node controls.mjs
node count.mjs
