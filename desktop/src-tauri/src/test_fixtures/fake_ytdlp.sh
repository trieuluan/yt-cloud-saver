#!/bin/sh
# Offline QA fixture: write a tiny synthetic file to the requested output path.
out=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) printf '%s\n' 'qa-fixture'; exit 0 ;;
    -o|--output) shift; [ "$#" -gt 0 ] || exit 1; out=$1 ;;
  esac
  shift
done
[ -n "$out" ] || { printf '%s\n' 'fake yt-dlp: output required' >&2; exit 1; }
printf 'QA fake video\n' > "$out"
