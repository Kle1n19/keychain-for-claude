#!/bin/sh
# claude-keys launcher: runs one command with keys from the system keychain.
usage() { echo "Usage: keys run NAME [NAME...] -- command [arguments]" >&2; exit 2; }
[ "$1" = run ] || usage
shift
[ "$1" != -- ] || usage
while [ $# -gt 0 ] && [ "$1" != -- ]; do
  case $1 in ''|[0-9]*|*[!A-Za-z0-9_]*) echo "keys: bad key name: $1" >&2; exit 2;; esac
  if [ "$(uname)" = Darwin ]; then
    v=$(security find-generic-password -s claude-keys -a "$1" -w 2>/dev/null)
  else
    v=$(secret-tool lookup service claude-keys name "$1")
  fi
  [ -n "$v" ] || { echo "keys: $1 is not saved, or the keychain is locked" >&2; exit 1; }
  export "$1=$v"
  shift
done
[ "$1" = -- ] && shift
[ $# -gt 0 ] || usage
unset v
exec "$@"
