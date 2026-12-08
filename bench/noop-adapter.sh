#!/bin/sh
# External adapter that does no work: measures matest's own per-file overhead.
M=${BENCH_M:-10}
printf '\n@@matest {"event":"hello","protocol":"0.1","adapter":"noop","adapter_version":"1"}\n'
i=0; while [ $i -lt $M ]; do printf '\n@@matest {"event":"test_end","name":"t%s","status":"passed","ms":0}\n' $i; i=$((i+1)); done
printf '\n@@matest {"event":"done"}\n'
