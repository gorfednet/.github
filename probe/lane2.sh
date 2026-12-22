#!/usr/bin/env bash
# lane seconds limit extra-flag : like the canary runner, the command's output goes to a pipe.
lane="$1"; seconds="$2"; limit="$3"; flag="$4"; out="$RUNNER_TEMP/out/lane-$lane"; mkdir -p "$out"
runs=0; hangs=0; bad=0; full=0; end=$((SECONDS + seconds))
while [ $SECONDS -lt $end ] && [ $hangs -lt 3 ]; do
  runs=$((runs + 1)); began=$SECONDS; : > "$out/reads"
  READS_LOG="$out/reads" NODE_OPTIONS="--require=$RUNNER_TEMP/probe/reads.cjs" setsid node --test $flag 'test/orgWorkflows.test.mjs' < /dev/null 2>&1 > >(cat > "$out/last.txt") &
  pid=$!
  while kill -0 "$pid" 2>/dev/null && [ $((SECONDS - began)) -lt "$limit" ]; do sleep 0.1; done
  grep -q '^65536 ' "$out/reads" && full=$((full + 1))
  hit=no; grep -qE ' (..)*ff0f(..){0,3}ff$' "$out/reads" && { hit=yes; bad=$((bad + 1)); }
  if kill -0 "$pid" 2>/dev/null; then
    hangs=$((hangs + 1)); d="$out/hang-$hangs"; mkdir -p "$d"; cp "$out/reads" "$out/last.txt" "$d/"
    { echo "bad split in this run: $hit"; ps -eo pid,ppid,sid,stat,etimes,time,pcpu,args --forest | awk -v s="$pid" 'NR==1 || $3==s' | cut -c1-200; } > "$d/tree.txt"
    kill -KILL -- "-$pid"
  elif [ $hit = yes ]; then cp "$out/reads" "$out/bad-but-ended-$runs.txt"; fi
  wait "$pid" 2>/dev/null
done
echo "lane=$lane runs=$runs hangs=$hangs bad_split_runs=$bad full_read_runs=$full" | tee "$out/summary.txt"
