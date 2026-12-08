#!/bin/sh
# Generate src/gen_fw.src (embeds adapters/mfl/mtfw.src), then build ./matest.
set -e
cd "$(dirname "$0")"
printf 'func mfl_fw() { return base64_decode("%s") }\n' "$(base64 -w0 adapters/mfl/mtfw.src)" > src/gen_fw.src
printf 'func c_hdr() { return base64_decode("%s") }\n' "$(base64 -w0 adapters/c/matest.h)" > src/gen_c.src
printf 'func js_rt() { return base64_decode("%s") }\n' "$(base64 -w0 adapters/js/matest-js.mjs)" > src/gen_js.src
printf 'func php_rt() { return base64_decode("%s") }\n' "$(base64 -w0 adapters/php/matest-php.php)" > src/gen_php.src
printf 'func phpunit_rt() { return base64_decode("%s") }\n' "$(base64 -w0 adapters/php/matest-phpunit.php)" > src/gen_phpunit.src
machin encode src/*.src > matest.mfl
machin build matest.mfl -o matest
echo "built ./matest"
