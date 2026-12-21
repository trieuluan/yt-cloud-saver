#!/bin/sh
# Fake rclone for upload e2e tests. Config: file `mode` next to this script
# (hang_first | hang_always | churn100 | slow | ok | rc_*). Records calls in `calls.log`, pid per copy in `pid.N`.
# Fake "remote" = a local directory; `copy` skips if dest/<name> exists (like real rclone).
D="$(dirname "$0")"
case "$1" in
  copyto) printf 'QA fake video\n' > "$3"; exit $? ;;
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
RC=0; for a in "$@"; do [ "$a" = "--rc" ] && RC=1; done
echo "args $*" >> "$D/args.log"; echo "rc=$RC pass_len=${#RCLONE_RC_PASS} user=$RCLONE_RC_USER" >> "$D/args.log"
printf '{"level":"error","msg":"probe token=FAKESECRET999 RCLONE_RC_PASS=FAKESECRET888"}\n' >&2
announce() { printf '{"level":"notice","msg":"Serving remote control on http://127.0.0.1:%s/"}\n' "$(cat "$D/rc_port")" >&2; }
finish() { cp "$src" "$dest/$name"; echo "uploaded $name" >> "$D/calls.log"; emit 100; exit 0; }
case "$(cat "$D/mode")" in
  # --- rc modes: the Rust test serves core/stats on rc_port; raw stderr bytes keep growing (retransmits)
  rc_bindfail) if [ "$RC" = 1 ]; then
      echo '{"level":"critical","msg":"Failed to start remote control: failed to init server: listen tcp 127.0.0.1:1: bind: address already in use"}' >&2; exit 1; fi ;;
  rc_deadserver) [ "$RC" = 1 ] && announce
    for b in 10 30 50 70 90; do emit $b; sleep 0.4; done; finish ;;
  rc_ok) announce; for b in 20 40 60 80; do emit $b; sleep 0.3; done; finish ;;
  rc_finalize_ok) announce; : > "$dest/$name.abc.partial"; b=100; i=0
    while [ $i -lt 12 ]; do emit $b; b=$((b + 100)); i=$((i + 1)); sleep 0.2; done; finish ;;
  rc_retransmit|rc_finalize_hang) announce; : > "$dest/$name.abc.partial"; b=100
    while :; do emit $b; b=$((b + 100)); sleep 0.2; done ;;
  hang_first) if [ "$n" = 1 ]; then : > "$dest/$name.abc.partial"; emit 50; emit 99; exec sleep 300; fi ;;
  hang_always) : > "$dest/$name.abc.partial"; emit 99; exec sleep 300 ;;
  churn100) # stuck at "100%": stats keep flowing with growing wire bytes (retransfers), never finishes
    : > "$dest/$name.abc.partial"; b=200; i=0
    while [ $i -lt 100 ]; do emit $b; b=$((b + 200)); i=$((i + 1)); sleep 0.2; done
    exit 1 ;;
  slow) for b in 10 25 40 55 70 85 99; do emit $b; sleep 0.3; done ;;
esac
emit 99
cp "$src" "$dest/$name"
echo "uploaded $name" >> "$D/calls.log"
emit 100
exit 0
