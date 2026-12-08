#!/usr/bin/env bash
# matest phpunit vs plain phpunit on conformance/phpunit-compat, per test.
# usage: PHPUNIT=/path/to/vendor/bin/phpunit conformance/phpunit-compat.sh ./matest   (PHPUnit 5.7 fixture; PHP=php5.6 if needed)
set -u
M=$(realpath "$1"); D=$(cd "$(dirname "$0")" && pwd); PHP=${PHP:-php}
[ -n "${PHPUNIT:-}" ] || { echo "skip phpunit-compat: set PHPUNIT"; exit 0; }
mkdir -p /tmp/matest-phpunit-compat
trap 'rm -r /tmp/matest-phpunit-compat' EXIT
T=/tmp/matest-phpunit-compat
cd "$D/phpunit-compat"
timeout 60 "$PHP" "$PHPUNIT" --log-teamcity "$T/tc.txt" > /dev/null 2>&1
PHP=$PHP MATEST_PHPUNIT_BIN=$PHPUNIT MATEST_SCRATCH=$T/s timeout 60 "$M" phpunit > "$T/m.json" 2>/dev/null
python3 "$D/phpunit-diff.py" "$T/tc.txt" "$T/m.json"
