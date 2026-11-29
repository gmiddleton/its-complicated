#!/usr/bin/env bash
# Usage: vsix-unchanged.sh OLD.vsix NEW.vsix
# Exits 0 when the two packages would give users the same extension (ignoring the
# version number), 1 when they differ.
set -euo pipefail
old=$(mktemp -d); new=$(mktemp -d)
trap 'rm -rf "$old" "$new"' EXIT
unzip -q "$1" -d "$old"; unzip -q "$2" -d "$new"
for d in "$old" "$new"; do
  node -e 'const f=process.argv[1];const p=JSON.parse(require("fs").readFileSync(f,"utf8"));delete p.version;require("fs").writeFileSync(f,JSON.stringify(p,null,2))' "$d/extension/package.json"
done
diff -rq "$old/extension" "$new/extension"
