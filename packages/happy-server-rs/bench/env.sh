# Sourced by the bench scripts. WORK holds the throwaway Postgres cluster, logs
# and server data dirs (default: <repo>/.context/bench, gitignored).
BENCH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$BENCH/../../.." && pwd)"
# On a host under write pressure point WORK at a tmpfs (WORK=/tmp/happy-bench).
export WORK="${WORK:-$ROOT/.context/bench}"
PGPORT="${PGPORT:-55487}"
export PGHOST=127.0.0.1 PGPORT
# Third-party endpoints (Expo, GitHub) go here instead of the real services.
BENCH_MOCK="${BENCH_MOCK:-http://127.0.0.1:3299}"
export BENCH_MOCK
mkdir -p "$WORK"
