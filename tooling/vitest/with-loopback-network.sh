set -eu

if [ "$(uname -s)" = Linux ]; then
  if command -v ip >/dev/null && command -v unshare >/dev/null &&
    unshare --map-current-user --keep-caps --net -- true 2>/dev/null; then
    exec unshare --map-current-user --keep-caps --net -- sh -ec '
      ip link set lo up
      exec "$@"
    ' sh "$@"
  fi
  printf '%s\n' 'Browser integration is using the host network (loopback namespace unavailable).' >&2
fi

exec "$@"
