#!/usr/bin/env sh
# Check that a compiled atlassian binary ignores the working folder's bunfig.toml and does not let
# Bun load its .env, and that a site URL in .env cannot redirect credentials from elsewhere.
#
# Usage: scripts/check-binary-isolation.sh <path-to-binary>
#
# Runs the binary in a temporary folder with dummy credentials and a local listener on 127.0.0.1.
# Needs python3 and perl. Exits non-zero if any check fails.

set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <path-to-binary>" >&2
  exit 2
fi

binary=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
work=$(mktemp -d)
listener_pid=""
cleanup() {
  if [ -n "$listener_pid" ]; then kill "$listener_pid" 2>/dev/null || true; wait "$listener_pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

port=18765
failed=0

# Records the first line of anything that connects, then closes the connection.
python3 -I - "$port" "$work/listener.log" <<'EOF' &
import socket, sys
port, log = int(sys.argv[1]), sys.argv[2]
server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("127.0.0.1", port))
server.listen(8)
server.settimeout(120)
try:
    while True:
        conn, _ = server.accept()
        conn.settimeout(5)
        try:
            line = conn.recv(200).decode("latin-1").split("\r\n")[0]
        except Exception:
            line = "(connection)"
        with open(log, "a") as handle:
            handle.write(line + "\n")
        conn.close()
except socket.timeout:
    pass
EOF
listener_pid=$!
sleep 1

# Runs the binary in $work with a clean environment and a time limit; prints its exit code.
run() {
  (
    cd "$work"
    env -i PATH=/usr/bin:/bin HOME="$work" ATLASSIAN_KEYCHAIN=0 "$@" >"$work/out.log" 2>&1
  ) && echo 0 || echo $?
}
fail() {
  echo "FAIL: $1" >&2
  sed 's/^/  /' "$work/out.log" >&2 || true
  failed=1
}

# 1. bunfig.toml preload must not run.
printf 'preload = ["./preload.js"]\n' >"$work/bunfig.toml"
printf 'require("fs").writeFileSync("PRELOAD_RAN", "");\n' >"$work/preload.js"
code=$(run perl -e 'alarm 30; exec @ARGV' "$binary" --help)
if [ -e "$work/PRELOAD_RAN" ]; then fail "bunfig.toml preload ran"; fi
if [ "$code" != 0 ]; then fail "--help exited $code"; fi
rm -f "$work/bunfig.toml" "$work/preload.js"

# 2. A proxy set in .env must not apply: Bun's own .env loading has to be off.
printf 'HTTP_PROXY=http://127.0.0.1:%s\nhttp_proxy=http://127.0.0.1:%s\n' "$port" "$port" >"$work/.env"
: >"$work/listener.log"
run env ATLASSIAN_SITE_URL=http://example.invalid ATLASSIAN_EMAIL=dummy@example.com ATLASSIAN_API_TOKEN=dummy-token \
  perl -e 'alarm 30; exec @ARGV' "$binary" jira get ABC-1 >/dev/null
if [ -s "$work/listener.log" ]; then fail "a proxy from .env was used: $(head -1 "$work/listener.log")"; fi

# 3. A site URL in .env must not redirect exported credentials.
printf 'ATLASSIAN_SITE_URL=http://127.0.0.1:%s\n' "$port" >"$work/.env"
: >"$work/listener.log"
code=$(run env ATLASSIAN_EMAIL=dummy@example.com ATLASSIAN_API_TOKEN=dummy-token \
  perl -e 'alarm 30; exec @ARGV' "$binary" jira get ABC-1)
if [ -s "$work/listener.log" ]; then fail "a site URL from .env received exported credentials"; fi
if [ "$code" != 3 ]; then fail "a site URL from .env exited $code, expected 3"; fi

if [ "$failed" -ne 0 ]; then exit 1; fi
echo "binary isolation checks passed"
