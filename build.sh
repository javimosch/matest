#!/bin/sh
# Generate src/gen_fw.src (embeds adapters/mfl/mtfw.src), then build ./matest.
set -e
cd "$(dirname "$0")"
printf 'func mfl_fw() { return base64_decode("%s") }\n' "$(base64 -w0 adapters/mfl/mtfw.src)" > src/gen_fw.src
machin encode src/*.src > matest.mfl
machin build matest.mfl -o matest
echo "built ./matest"
