#!/bin/bash
# Debug: every 5 s, the node processes holding the most memory and the last records each wrote.
R=bench/.work/$1/node_modules/.vitant/session/results
while :; do
  echo "== $(date -u +%T) $(free -m | awk '/Mem:/{print "used="$3" avail="$7}') cg=$(cat /sys/fs/cgroup/vitant/memory.current 2>/dev/null) $(grep oom_kill /sys/fs/cgroup/vitant/memory.events 2>/dev/null | tr '\n' ' ')"
  ps -C node -o pid=,ppid=,rss=,etime= | sort -k3 -nr | head -n 8 | while read -r pid ppid rss et; do
    last=""
    [ -d "$R" ] && last=$(grep -h "\"pid\":$pid}" "$R"/*.jsonl 2>/dev/null | grep -v '"type":"heartbeat"' | tail -n 2 | cut -c 1-350 | tr '\n' ' ')
    echo "$pid $ppid ${rss}k $et | $last"
  done
  sleep 5
done
