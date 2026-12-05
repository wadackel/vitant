#!/usr/bin/env bash
# Temporary: freelens download-logs with the plain suite on a busy machine.
set -u
ROOT=$PWD
FL=$ROOT/bench/.work/freelens
OUT=$ROOT/bench/debug/out
mkdir -p "$OUT"
export TZ=UTC
T=packages/core/src/features/pod-logs/download-logs.test.tsx
cd "$FL"
busyp=() runp=()
for b in $(seq 1 "$(nproc)"); do ( while :; do :; done ) & busyp+=($!); done
for k in 1 2 3 4; do ( for i in $(seq 1 25); do node_modules/.bin/vitest run -c vitest.config.ts --project @freelensapp/core "$T" > "$OUT/busy-$k-$i.log" 2>&1; echo "busy exit $?" >> "$OUT/busy-exits.txt"; done ) & runp+=($!); done
wait "${runp[@]}"
sort "$OUT/busy-exits.txt" | uniq -c | tee "$OUT/plain-summary.txt"
for p in "${busyp[@]}"; do kill "$p" 2>/dev/null; done
