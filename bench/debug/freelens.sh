#!/usr/bin/env bash
# Temporary: freelens download-logs "uses a fresh timestamp for each download" in copies.
set -u
exit 0
ROOT=$PWD
FL=$ROOT/bench/.work/freelens
OUT=$ROOT/bench/debug/out
mkdir -p "$OUT"
export TZ=UTC
T=packages/core/src/features/pod-logs/download-logs.test.tsx
cd "$FL"
for i in $(seq 1 10); do node_modules/.bin/vitest run -c vitest.config.ts --project @freelensapp/core "$T" > "$OUT/plain-$i.log" 2>&1; echo "plain exit $?"; done | sort | uniq -c | tee "$OUT/plain-summary.txt"
cd "$ROOT"
export VITANT_PROBE_TEST="uses a fresh timestamp for each download"
for i in $(seq 1 "${RUNS:-6}"); do
  node src/cli.ts --root "$FL" --project @freelensapp/core --mutate 'packages/core/src/common/utils/async-computed.ts' --report "$OUT/fl-$i.json" pod-logs/download-logs.test.tsx > "$OUT/fl-$i.log" 2>&1
  echo "fl $i exit $? $(tail -1 "$OUT/fl-$i.log")" | tee -a "$OUT/vitant-summary.txt"
  mkdir -p "$OUT/fl-$i-records" && cp "$FL"/node_modules/.vitant/session/results/*.jsonl "$OUT/fl-$i-records/"
done
