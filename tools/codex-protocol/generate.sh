#!/bin/sh
# Regenerate the Codex app-server protocol types from the installed codex's
# own schema command. Pinned: the output must come from the version in
# tools/compat-sweep/compat-matrix.json; the nightly sweep runs this and fails
# on any diff.
#
#   tools/codex-protocol/generate.sh
#
# The only change made to codex's output: relative imports get the `.js`
# extension that the repository's module resolution (NodeNext) requires.
set -eu
EXPECTED="0.165.0"
VERSION=$(codex --version | awk '{print $2}')
if [ "$VERSION" != "$EXPECTED" ]; then
  echo "codex $VERSION is installed; these types are pinned to $EXPECTED" >&2
  exit 1
fi
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/packages/adapters/src/codex/protocol"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# A throwaway CODEX_HOME, so the user's own config cannot shape the output.
mkdir -p "$WORK/home" "$WORK/out"
env -i "HOME=$WORK/home" "PATH=$PATH" "CODEX_HOME=$WORK/home" codex app-server generate-ts --out "$WORK/out"
node "$(dirname "$0")/add-extensions.mjs" "$WORK/out"
rm -rf "$OUT"
mkdir -p "$OUT"
cp -R "$WORK/out/." "$OUT/"
printf '%s\n' "$EXPECTED" > "$OUT/CODEX_VERSION"
echo "wrote $(find "$OUT" -name '*.ts' | wc -l | tr -d ' ') files for codex $EXPECTED to $OUT"
