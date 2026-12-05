#!/usr/bin/env bash
# Temporary: reproduces element-plus popconfirm's Escape race for mutant use-popper/index.ts:45:8 -> {}.
set -u
ROOT=$PWD
E=$ROOT/bench/.work/element-plus
OUT=$ROOT/bench/debug/out
mkdir -p "$OUT"
F=packages/hooks/use-popper/index.ts
T=packages/components/popconfirm/__tests__/popconfirm.test.tsx
cd "$E"
cp "$F" "$OUT/use-popper.orig.ts"
mutate() { node -e "const fs=require('fs');const f='$F';const s=fs.readFileSync(f,'utf8');const from=\"{ name: 'applyStyles', enabled: false }\";if(s.split(from).length!==2)throw 1;fs.writeFileSync(f,s.split(from).join('{}'))"; }
restore() { cp "$OUT/use-popper.orig.ts" "$F"; }
plain() { # label count parallel busy
  local label=$1 count=$2 par=$3 busy=$4 busyp=() runp=()
  for b in $(seq 1 "$busy"); do ( while :; do :; done ) & busyp+=($!); done
  for k in $(seq 1 "$par"); do ( for i in $(seq 1 "$count"); do node_modules/.bin/vitest run --no-file-parallelism "$T" > "$OUT/plain-$label-$k-$i.log" 2>&1; echo "plain $label exit $?"; done ) & runp+=($!); done
  wait "${runp[@]}"
  for p in "${busyp[@]}"; do kill "$p" 2>/dev/null; done
}
{
  plain unmutated 20 1 0
  mutate
  plain seq 40 1 0
  plain par4 10 4 0
  plain busy 10 4 "$(nproc)"
  restore
} | sort | uniq -c | tee "$OUT/plain-summary.txt"
cd "$ROOT"
export VITANT_PROBE_TEST="should close the Popconfirm when pressing Escape"
for i in $(seq 1 "${NARROW:-20}"); do
  node src/cli.ts --root "$E" --mutate "$F" --report "$OUT/narrow-$i.json" "$T" > "$OUT/narrow-$i.log" 2>&1
  status=$(jq -r '.mutants[] | select(.location.start.line==45 and .replacement=="{}") | .status' "$OUT/narrow-$i.json")
  echo "narrow $i $status" | tee -a "$OUT/vitant-summary.txt"
  mkdir -p "$OUT/narrow-$i-records" && cp "$E"/node_modules/.vitant/session/results/*.jsonl "$OUT/narrow-$i-records/"
done
for i in $(seq 1 "${WIDE:-2}"); do
  node src/cli.ts --root "$E" --mutate "$F" --report "$OUT/wide-$i.json" > "$OUT/wide-$i.log" 2>&1
  status=$(jq -r '.mutants[] | select(.location.start.line==45 and .replacement=="{}") | .status' "$OUT/wide-$i.json")
  echo "wide $i $status" | tee -a "$OUT/vitant-summary.txt"
  mkdir -p "$OUT/wide-$i-records" && cp "$E"/node_modules/.vitant/session/results/*.jsonl "$OUT/wide-$i-records/"
done
