#!/usr/bin/env bash
# One lane: run the mutated test over and over; when a run sticks, keep the evidence.
lane="$1"; seconds="$2"; limit="$3"; out="probe-out/lane-$lane"; mkdir -p "$out"
runs=0; hangs=0; odd=0; slow=0; end=$((SECONDS + seconds))
while [ $SECONDS -lt $end ]; do
  runs=$((runs + 1)); began=$SECONDS
  setsid node --test 'test/orgWorkflows.test.mjs' > "$out/last.txt" 2>&1 < /dev/null &
  pid=$!
  while kill -0 "$pid" 2>/dev/null && [ $((SECONDS - began)) -lt "$limit" ]; do sleep 0.1; done
  took=$((SECONDS - began)); [ "$took" -gt "$slow" ] && [ "$took" -lt "$limit" ] && slow=$took
  if kill -0 "$pid" 2>/dev/null; then
    hangs=$((hangs + 1)); d="$out/hang-$hangs"; mkdir -p "$d"
    ps -eo pid,ppid,pgid,sid,stat,etimes,time,wchan:28,args --forest | awk -v s="$pid" 'NR==1 || $4==s' | cut -c1-400 > "$d/tree.txt"
    cp "$out/last.txt" "$d/output.txt"
    for p in $(ps -eo pid,sid,comm | awk -v s="$pid" '$2==s && $3 ~ /node/ {print $1}'); do
      { for t in /proc/"$p"/task/*; do echo "$(cat "$t/comm") $(sudo cat "$t/wchan")"; done
        command -v gdb >/dev/null && sudo timeout 60 gdb -batch -nx -ex 'set debuginfod enabled off' -ex 'thread apply all bt 30' -p "$p" 2>/dev/null | cut -c1-260; } > "$d/stack-$p.txt" 2>&1
    done
    kill -KILL -- "-$pid"
  fi
  wait "$pid" 2>/dev/null; code=$?
  [ "$code" -ne 1 ] && [ "$code" -ne 137 ] && odd=$((odd + 1))
done
echo "lane=$lane runs=$runs hangs=$hangs unexpected_exit=$odd slowest_ok=${slow}s" | tee "$out/summary.txt"
