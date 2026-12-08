#!/bin/sh
# setup-js.sh DIR — node + jest + vitest into DIR (throwaway dir; remove it by hand with a literal path).
set -e
D=$1; mkdir -p "$D/js"; cd "$D"
V=$(curl -fsS https://nodejs.org/dist/latest-v22.x/ | grep -o 'node-v[0-9.]*-linux-x64.tar.xz' | head -1)
curl -fsS "https://nodejs.org/dist/latest-v22.x/$V" | tar -xJ && mv node-v*-linux-x64 node
cd js && PATH="$D/node/bin:$PATH" npm init -y >/dev/null && PATH="$D/node/bin:$PATH" npm i --no-audit --no-fund --silent jest vitest
PATH="$D/node/bin:$PATH" node -v; PATH="$D/node/bin:$PATH" ./node_modules/.bin/jest --version; PATH="$D/node/bin:$PATH" ./node_modules/.bin/vitest --version
