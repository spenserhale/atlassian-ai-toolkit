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

failed=0

# Listens on a free port, writes the port to listener.port once it accepts connections, then records
# the first line of anything that connects and closes the connection.
python3 -I - "$work/listener.port" "$work/listener.log" <<'EOF' &
import os, socket, sys
port_file, log = sys.argv[1], sys.argv[2]
server = socket.socket()
server.bind(("127.0.0.1", 0))
server.listen(8)
server.settimeout(300)
with open(port_file + ".tmp", "w") as handle:
    handle.write(str(server.getsockname()[1]))
os.rename(port_file + ".tmp", port_file)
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

# Without a listener, every "nothing connected" check below would pass, so stop if it does not start.
tries=0
while [ ! -s "$work/listener.port" ]; do
  if ! kill -0 "$listener_pid" 2>/dev/null; then
    echo "FAIL: the local listener exited before it was ready" >&2
    exit 1
  fi
  tries=$((tries + 1))
  if [ "$tries" -gt 100 ]; then
    echo "FAIL: the local listener was not ready after 10 seconds" >&2
    exit 1
  fi
  sleep 0.1
done
port=$(cat "$work/listener.port")
listener="http://127.0.0.1:$port"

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
credentials="ATLASSIAN_EMAIL=dummy@example.com ATLASSIAN_API_TOKEN=dummy-token"

# 1. bunfig.toml preload must not run.
printf 'preload = ["./preload.js"]\n' >"$work/bunfig.toml"
printf 'require("fs").writeFileSync("PRELOAD_RAN", "");\n' >"$work/preload.js"
code=$(run perl -e 'alarm 30; exec @ARGV' "$binary" --help)
if [ -e "$work/PRELOAD_RAN" ]; then fail "bunfig.toml preload ran"; fi
if [ "$code" != 0 ]; then fail "--help exited $code"; fi
rm -f "$work/bunfig.toml" "$work/preload.js"

# 2. Control for check 3: an exported proxy does reach the listener, so check 3 can see a proxied request.
: >"$work/listener.log"
# shellcheck disable=SC2086 # $credentials holds two assignments
run env HTTP_PROXY="$listener" http_proxy="$listener" ATLASSIAN_SITE_URL=http://example.invalid $credentials \
  perl -e 'alarm 30; exec @ARGV' "$binary" jira get ABC-1 >/dev/null
if [ ! -s "$work/listener.log" ]; then fail "control: an exported HTTP_PROXY never reached the listener, so check 3 proves nothing"; fi

# 3. A proxy set in .env must not apply: Bun's own .env loading has to be off.
printf 'HTTP_PROXY=%s\nhttp_proxy=%s\n' "$listener" "$listener" >"$work/.env"
: >"$work/listener.log"
# shellcheck disable=SC2086
run env ATLASSIAN_SITE_URL=http://example.invalid $credentials \
  perl -e 'alarm 30; exec @ARGV' "$binary" jira get ABC-1 >/dev/null
if [ -s "$work/listener.log" ]; then fail "a proxy from .env was used: $(head -1 "$work/listener.log")"; fi

# 4. A site URL in .env must not redirect exported credentials.
printf 'ATLASSIAN_SITE_URL=%s\n' "$listener" >"$work/.env"
: >"$work/listener.log"
# shellcheck disable=SC2086
code=$(run env $credentials perl -e 'alarm 30; exec @ARGV' "$binary" jira get ABC-1)
if [ -s "$work/listener.log" ]; then fail "a site URL from .env received exported credentials"; fi
if [ "$code" != 3 ]; then fail "a site URL from .env exited $code, expected 3"; fi

# 5. An exported site URL counts as exported even when .env holds the same one: without Bun's .env
#    loading, the binary can tell the two apart.
: >"$work/listener.log"
# shellcheck disable=SC2086
run env ATLASSIAN_SITE_URL="$listener" $credentials perl -e 'alarm 30; exec @ARGV' "$binary" jira get ABC-1 >/dev/null
if [ ! -s "$work/listener.log" ]; then fail "an exported site URL that .env also holds was refused"; fi

if [ "$failed" -ne 0 ]; then exit 1; fi
echo "binary isolation checks passed"
