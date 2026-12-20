#!/usr/bin/env bash
# A real relay and PostgreSQL cluster for one browser test. Neither the CLI
# nor the user's Happy home participates. Only our own child is stopped.
set -euo pipefail
cd "$(dirname "$0")/.."
for tool in initdb pg_ctl cargo node; do
    command -v "$tool" >/dev/null || { echo "$tool is required on PATH" >&2; exit 1; }
done
[[ -f dist/index.html ]] || { echo "Run pnpm --filter happy-web build first." >&2; exit 1; }
server="$(cd ../happy-server-rs && pwd)"
cargo build -j 3 --locked --manifest-path "$server/Cargo.toml" --bin happy-server-rs
binary="${CARGO_TARGET_DIR:-$server/target}/debug/happy-server-rs"
temp=$(mktemp -d /tmp/happy-web.XXXXXXXX)
pid=''
cleanup() {
    if [[ -n "$pid" ]]; then
        kill -TERM "$pid" 2>/dev/null || true
        wait "$pid" || true
    fi
    if [[ -e "$temp/db/postmaster.pid" ]]; then
        pg_ctl -D "$temp/db" stop -m fast -w >/dev/null
    fi
    rm -rf -- "$temp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
initdb -D "$temp/db" --username=portal_test --no-sync --auth=trust --locale=C --encoding=UTF8 >"$temp/init.log"
pg_ctl -D "$temp/db" -l "$temp/postgres.log" -o "-h '' -k $temp -p 5432" -w start >/dev/null
port=$(node -e "const s = require('node:net').createServer(); s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
url="http://127.0.0.1:$port"
# Keep inherited service, registration, upload and push settings out of the test.
relay=(env -i "PATH=$PATH" "HOME=$temp" "LD_LIBRARY_PATH=${LD_LIBRARY_PATH:-}"
    "DATABASE_URL=postgres://portal_test@localhost:5432/postgres?host=$temp"
    "HANDY_MASTER_SECRET=temporary-browser-fixture" "HOST=127.0.0.1" "PORT=$port"
    "METRICS_ENABLED=false" "HAPPY_WORKERS=2" "DATA_DIR=$temp/uploads"
    "HAPPY_RS_EXPO_PUSH_URL=$url/unused" "$binary")
"${relay[@]}" migrate >"$temp/migrate.log"
"${relay[@]}" serve >"$temp/relay.log" 2>&1 &
pid=$!
started=$SECONDS
# Wait for our own listener. Another process taking the port must not
# redirect fixture creation to a different relay.
until grep -Fq "API ready on $url" "$temp/relay.log"; do
    if ! kill -0 "$pid" 2>/dev/null || (( SECONDS - started > 60 )); then
        tail -n 20 "$temp/relay.log" >&2
        exit 1
    fi
    sleep 0.2
done
HAPPY_WEB_TEST_PORT=$port node scripts/relay-smoke.mjs
