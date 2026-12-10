#!/bin/sh
# Fake rclone for upload e2e tests. Config: file `mode` next to this script
# (hang_first | hang_always | slow | ok). Records calls in `calls.log`, pid per copy in `pid.N`.
# Fake "remote" = a local directory; `copy` skips if dest/<name> exists (like real rclone).
D="$(dirname "$0")"
case "$1" in
  lsf) ls -1 "$2" 2>/dev/null; exit 0 ;;
  deletefile) echo "delete $2" >> "$D/calls.log"; rm -f "$2"; exit 0 ;;
  copy) ;;
  *) exit 0 ;;
esac
src="$2"; dest="$3"; name=$(basename "$src")
n=$(grep -c '^copy ' "$D/calls.log" 2>/dev/null); n=$((n + 1))
echo "copy $src $dest" >> "$D/calls.log"
echo $$ > "$D/pid.$n"
emit() { printf '{"level":"info","msg":"stats","stats":{"bytes":%s,"totalBytes":100,"bytesPerSecond":10}}\n' "$1" >&2; }
if [ -f "$dest/$name" ]; then echo "skip $name" >> "$D/calls.log"; emit 100; exit 0; fi
case "$(cat "$D/mode")" in
  hang_first) if [ "$n" = 1 ]; then : > "$dest/$name.abc.partial"; emit 50; emit 99; exec sleep 300; fi ;;
  hang_always) : > "$dest/$name.abc.partial"; emit 99; exec sleep 300 ;;
  slow) for b in 10 25 40 55 70 85 99; do emit $b; sleep 0.3; done ;;
esac
emit 99
cp "$src" "$dest/$name"
echo "uploaded $name" >> "$D/calls.log"
emit 100
exit 0
