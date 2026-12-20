# Deployment

This document describes how to deploy the Happy backend (`packages/happy-server-rs`) and the infrastructure it expects.

## Runtime overview
- **App server:** `happy-server-rs serve` (HTTP + Socket.IO, one process per database).
- **Database:** Postgres (Prisma-format schema and migrations in `packages/happy-server-rs/migrations`).
- **Object storage:** S3-compatible storage for user-uploaded assets (MinIO works).
- **Metrics:** Optional Prometheus `/metrics` server on a separate port.

## Required services
1. **Postgres**
   - Required for all persisted data.
   - Configure via `DATABASE_URL`.

2. **S3-compatible storage** (optional)
   - Used for avatars and other uploaded assets.
   - Configure via `S3_HOST`, `S3_PORT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_PUBLIC_URL`, `S3_USE_SSL`.
   - If `S3_HOST` is unset, the server falls back to local filesystem storage (`./data/files/`).

## Environment variables
**Required**
- `DATABASE_URL`: Postgres connection string.
- `HANDY_MASTER_SECRET`: master key for auth tokens and server-side encryption.

**Common**
- `PORT`: API server port (default `3005`).
- `METRICS_ENABLED`: set to `false` to disable metrics server.
- `METRICS_PORT`: metrics server port (default `9090`).
- `HAPPY_WORKERS`: worker threads (default: the CPUs the container may use).
- `HAPPY_REGISTRATION`: `closed` refuses unknown keys at `/v1/auth` once an account exists.
- `DATA_DIR`: local storage root (default `./data`), used when `S3_HOST` is unset.
- S3: `S3_HOST`, `S3_PORT`, `S3_USE_SSL` (default `true`), `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_REGION`, `S3_PUBLIC_URL`.

**Optional integrations**
- GitHub OAuth: `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_REDIRECT_URL` (the OAuth callback).
- Debug logging: `DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING` (enables file logging + dev log endpoint).

## Docker image

### Web portal

The [web-image workflow](../.github/workflows/web-image.yml) builds and tests
`Dockerfile.web` separately from the relay. Successful builds on `main` publish
`ghcr.io/<owner>/happy-web:sha-<short>` and `:latest`. The portal listens on
port `8080`. Set `HAPPY_SERVER_URL` to the relay origin reachable by the
browser. See [hosting the portal](../packages/happy-web/README.md#host-with-docker).

### Server

`Dockerfile.server` builds the Rust server (`packages/happy-server-rs`). The
`server-image` workflow builds it on every push to `main` that touches the server
and publishes `ghcr.io/<owner>/happy-server:sha-<short>` (and `latest`).

Key notes:
- The server defaults to port `3005` (set `PORT` explicitly in container environments).
- Migrations run with `happy-server-rs migrate` (the image has no Node or Prisma
  CLI). It applies the embedded `migrations/*/migration.sql` and records them in
  `_prisma_migrations` with the same names and checksums `prisma migrate deploy` used.
- The Rust server is one process per database: no Redis adapter, and a Postgres
  advisory lock keeps a second instance from starting. Run one replica, and deploy
  by stopping the old pod before starting the new one (`strategy: Recreate`).

## Deployment

The only deployment is a private cluster repo that pins the image by its
`sha-<short>` tag. To upgrade: push to `main`, wait for the `server-image` run to
succeed, then bump the tag there. The pod runs `happy-server-rs migrate` in an
init container before `serve`, so migrations must stay compatible with the
release still running until the pod is replaced; destructive changes need an
expand/contract rollout.

## History offload

The Rust server can move old session messages out of Postgres into object
storage (`packages/happy-server-rs/src/history.rs`):

- `HISTORY_OFFLOAD=off` (default): no background job.
- `HISTORY_OFFLOAD=shadow`: a background job copies messages older than
  `HISTORY_DB_RETENTION` (default `3d`) into pages, while every row stays in
  Postgres. Reads are served from Postgres, and each one is also compared with
  the pages off the response path.
- `HISTORY_OFFLOAD=retain`: the same job, plus it deletes from Postgres the
  rows of verified pages older than the window. The page becomes `offloaded`.
  Reads merge Postgres with the offloaded pages on every route (v1 and v3
  `GET /messages`, and the localId duplicate checks of v3 sends and socket
  messages). Clients see the same bytes as with every row in Postgres.

Reads merge in every mode once an offloaded page exists, so switching from
`retain` back to `shadow` or `off` stops the deletion but keeps old history
readable. To put every row back in Postgres: run with `HISTORY_OFFLOAD=shadow`,
then run `happy-server-rs rehydrate` once (idempotent and resumable, one
transaction per page, `--session <id>` for one session) until it reports
`done: … 0 failed`; a second run must report `done: 0 pages`.

**Pages.** A page is the rows of one session with seq in `[startSeq, endSeq]`
(1000 rows or 4 MiB at most): zstd-compressed JSON with each row's id, seq,
localId, content (the jsonb text as Postgres prints it) and ms timestamps. Pages
of a session follow each other from seq 1 and only cover a seq prefix whose rows
are all past the window, so a page never changes. Each page is indexed in
`SessionMessagePage`:
- states: `pending` → `verified` → `offloaded`, or `bad`;
- its localIds go to `SessionMessageLocalId`, so a duplicate send of a deleted
  row is still recognised. The v3 duplicate is answered with the original
  message, and the socket duplicate still burns a seq.

Both tables come from the Prisma migration
`20261112000000_add_session_message_pages` (plus
`20261112000001_session_message_page_offloaded_at` for retain). They have no
foreign keys, so
deleting a session is never blocked. The Rust server deletes a deleted
session's objects and rows after the delete commits.

**Object keys.** The format is
`history/<prefix>/<startSeq>-<endSeq>.json.zst`, in `HISTORY_S3_BUCKET`
(default `S3_BUCKET`; `DATA_DIR/history` without S3).
- `<prefix>` is the hex HMAC-SHA256 of the session id. Its key is derived from
  `HANDY_MASTER_SECRET` with the label `happy history object key`, the same way
  the auth keys are derived (PBKDF2-SHA512).
- Session ids are not secret, since they appear in URLs and logs; the prefix
  cannot be computed without the master secret.
- `SessionMessagePage.objectKey` is the key of record for reads and deletes. The
  derivation only names new pages and the prefix listed when a session is
  deleted.
- Rotating `HANDY_MASTER_SECRET` changes the prefix of new pages only. Old pages
  stay reachable through their stored keys.
- Keys are never sent to clients or logged; logs name the session and seq
  range.

History in the bucket is safe for three reasons:
- message content is encrypted on the client;
- object names carry the secret-keyed prefix;
- anonymous listing must stay disabled on the bucket.

Re-enabling anonymous ListBucket would expose every history object name.

**The job.** It runs inside the server process, one pass at a time:
- **Session scan:** each pass pages through sessions by id, 100 at a time, with
  `HISTORY_SCAN_PAUSE` (`200ms`) between chunks, then rests for
  `HISTORY_OFFLOAD_INTERVAL` (`5m`).
- **Writing a page:** insert the `pending` row, PUT the object, GET it back and
  compare it with the rows, then mark it `verified` and record its localIds in
  one transaction.
- **Retain:** before deleting, the object is compared with the rows again. The
  deletion transaction then re-checks the page (still verified, old enough, no
  bad page in the session), deletes its rows (one page, at most 1000 rows) and
  marks it `offloaded`.
- **Bad pages:** a mismatch marks the page `bad`. That stops the session's
  offload and deletion, and the log names the session and seq range.
- **Crashes:** the next pass finishes or rebuilds `pending` pages under their
  stored key. A deletion is all or nothing.
- **Verifier:** a sampled re-check (`HISTORY_VERIFY_SAMPLE` 20 pages every
  `HISTORY_VERIFY_INTERVAL` 10 m) compares verified pages with Postgres and
  checks offloaded objects.
- **Throttles:** `HISTORY_OFFLOAD_ROWS_PER_SEC` (500) and
  `HISTORY_RETAIN_ROWS_PER_SEC` (500), across `HISTORY_OFFLOAD_CONCURRENCY` (1)
  sessions at a time.
- **Settle time:** rows younger than `HISTORY_OFFLOAD_SETTLE` (`1m`) are never
  paged, whatever the retention.
- **Kill switch:** `HISTORY_OFFLOAD=off` takes effect at the next start. The
  mode is read from the environment, and changing a Deployment's environment
  restarts the pod anyway. Old history stays readable (see above).

**Metrics** (all Rust-only):
- `history_offload_backlog_rows`: old rows not yet paged. It is per session
  and updated as each pass reaches the session, so during the first pass it
  counts only the sessions seen so far. Old rows behind a younger row in the
  same session are not counted until that row ages.
- `history_pages_total{state=written|verified|offloaded|bad}`,
  `history_offloaded_bytes_total`, `history_rows_deleted_total`.
- `history_sessions_blocked`: sessions with a bad page. Alert when it is above 0.
- `history_shadow_reads_total{result=ok|mismatch|error}`: reads compared with
  verified pages.
- `history_verifier_checks_total{result=ok|mismatch}`.
- `history_storage_errors_total{op=get|put|delete}`.

Any `bad` page, shadow `mismatch` or verifier `mismatch` is a bug. Shadow
`error` means a page could not be read (see the storage errors). In retain mode
a page that cannot be read fails the read that needs it with a 500.

**Rollout plan** (not executed):
1. **Shadow.** Deploy with `HISTORY_OFFLOAD=shadow`; the init container runs the
   migration first.
   - For the first backfill, start with the defaults (500 rows/s, one session
     at a time: about 43M rows a day). If Postgres CPU and I/O stay
     comfortable, raise `HISTORY_OFFLOAD_ROWS_PER_SEC` to 2000 and
     `HISTORY_OFFLOAD_CONCURRENCY` to 2. Lower them if not. Each change
     restarts the pod.
   - Watch for some days:
     - the backlog drains to about 0;
     - `history_sessions_blocked`, shadow mismatches and verifier mismatches
       stay at 0;
     - storage errors are rare.
   - Spot-check with `SELECT "state", count(*), sum("count"), sum("bytes") FROM
     "SessionMessagePage" GROUP BY 1`.
2. **Retain.** Switch to `HISTORY_OFFLOAD=retain`. Deletion runs at
   `HISTORY_RETAIN_ROWS_PER_SEC` (500), one page per transaction. Watch
   `history_rows_deleted_total`, read latency on `/v3/sessions/:id/messages`
   and the shadow metrics. To stop deleting, switch back to `shadow`.
3. **Database size.** Watch `pg_total_relation_size('"SessionMessage"')`.
   Deleted rows free space for reuse after autovacuum, but the table file does
   not shrink by itself. Reclaiming the disk needs `pg_repack` or `VACUUM FULL`
   (which locks the table).

**Cleanup.** In `shadow` mode every page can be dropped at any time: delete the
`history/` prefix of the bucket, then `TRUNCATE "SessionMessagePage",
"SessionMessageLocalId"`. Never do this after `retain` without running
`rehydrate` first.

## Local dev
With a Postgres at `DATABASE_URL` and `HANDY_MASTER_SECRET` set, from
`packages/happy-server-rs`: `cargo run -- migrate`, then `cargo run -- serve`.
`bench/load.sh` (with `bench/withpg.sh`) runs the load generator against a
throwaway Postgres.

## Implementation references
- Entrypoint: `packages/happy-server-rs/src/main.rs`
- Dockerfile: `Dockerfile.server`
- Env usage: `packages/happy-server-rs/src/config.rs`, `packages/happy-server-rs/COMPAT.md` ("Environment variables")
