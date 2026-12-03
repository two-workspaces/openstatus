#!/bin/sh
# Tinybird Local from 2026-12-03 refuses a datasource whose TTL is shorter than its
# partition period ("TTL interval (7 Day) ... shorter than the partition key period
# (Month)"), and upstream's monthly-partitioned 1/7/14/30-day tables all hit it.
# Give those tables a partition no longer than their TTL: weekly for 7-30 days,
# daily for 1 day. Only how ClickHouse groups parts changes; no column or query does.
set -e
cd "$1"
for f in datasources/*.datasource; do
  grep -q 'ENGINE_PARTITION_KEY "toYYYYMM(time)"' "$f" || continue
  days=$(sed -n 's/^ENGINE_TTL "time + toIntervalDay(\([0-9]*\))"$/\1/p' "$f")
  [ -n "$days" ] || continue
  if [ "$days" -lt 7 ]; then key='toYYYYMMDD(time)'
  elif [ "$days" -le 30 ]; then key='toMonday(time)'
  else continue; fi
  sed -i "s/^ENGINE_PARTITION_KEY \"toYYYYMM(time)\"$/ENGINE_PARTITION_KEY \"$key\"/" "$f"
  echo "partition $key for $f (TTL $days days)"
done
