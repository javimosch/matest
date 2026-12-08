#!/bin/sh
# setup-real.sh DIR — node 22 + pinned jest 29.7 / babel-jest / jest-environment-jsdom / vitest 4.1 / vite / happy-dom
# into DIR (throwaway; remove it by hand with a literal path when done).
set -e
D=$1; mkdir -p "$D/js"; cd "$D"
V=$(curl -fsS https://nodejs.org/dist/latest-v22.x/ | grep -o 'node-v[0-9.]*-linux-x64.tar.xz' | head -1)
[ -d node ] || { curl -fsS "https://nodejs.org/dist/latest-v22.x/$V" | tar -xJ && mv node-v*-linux-x64 node; }
cd js && PATH="$D/node/bin:$PATH" npm init -y >/dev/null
# two steps: babel-jest 29 needs Babel 7; vitest's optional browser peers trip npm's resolver (--legacy-peer-deps)
PATH="$D/node/bin:$PATH" npm i --no-audit --no-fund jest@29.7.0 babel-jest@29.7.0 jest-environment-jsdom@29.7.0 @babel/core@7 @babel/preset-env@7
PATH="$D/node/bin:$PATH" npm i --no-audit --no-fund --legacy-peer-deps vitest@4.1.4 vite@8.0.8 happy-dom@20.9.0
PATH="$D/node/bin:$PATH" node -v; PATH="$D/node/bin:$PATH" ./node_modules/.bin/jest --version; PATH="$D/node/bin:$PATH" ./node_modules/.bin/vitest --version
