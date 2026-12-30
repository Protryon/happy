//! `presence/sessionCache.ts` (ActivityCache) on sharded maps.

use crate::metrics::Metrics;
use crate::util::{ms_to_naive, now_ms};
use dashmap::DashMap;
use sqlx::PgPool;
use std::sync::Arc;

const CACHE_TTL: i64 = 30_000;
const UPDATE_THRESHOLD: i64 = 30_000;
const STOPPED_TTL: i64 = 60_000;
pub const BATCH_INTERVAL_MS: u64 = 5_000;
pub const CLEANUP_INTERVAL_MS: u64 = 5 * 60_000;

struct SessionEntry {
    valid_until: i64,
    last_update_sent: i64,
    pending_update: Option<i64>,
    user_id: String,
}

struct MachineEntry {
    valid_until: i64,
    last_update_sent: i64,
    pending_update: Option<i64>,
    user_id: String,
    active: bool,
}

pub struct ActivityCache {
    pool: PgPool,
    metrics: Arc<Metrics>,
    sessions: DashMap<String, SessionEntry>,
    machines: DashMap<String, MachineEntry>,
    /// Until when a stopped session's heartbeats are ignored, and its owner.
    stopped: DashMap<String, (i64, String)>,
}

impl ActivityCache {
    pub fn new(pool: PgPool, metrics: Arc<Metrics>) -> ActivityCache {
        ActivityCache { pool, metrics, sessions: DashMap::new(), machines: DashMap::new(), stopped: DashMap::new() }
    }

    fn cache_op(&self, op: &str, result: &str) {
        self.metrics.session_cache.with_label_values(&[op, result]).inc();
    }

    fn is_session_stopped(&self, id: &str, now: i64) -> bool {
        let Some(until) = self.stopped.get(id).map(|v| v.0) else { return false };
        if until <= now {
            self.stopped.remove_if(id, |_, v| v.0 <= now);
            return false;
        }
        true
    }

    pub async fn is_session_valid(&self, session_id: &str, user_id: &str) -> bool {
        let now = now_ms();
        if self.is_session_stopped(session_id, now) {
            self.cache_op("session_validation", "stopped");
            return false;
        }
        if let Some(e) = self.sessions.get(session_id) {
            if e.valid_until > now && e.user_id == user_id {
                self.cache_op("session_validation", "hit");
                return true;
            }
        }
        self.cache_op("session_validation", "miss");
        let row: Result<Option<(chrono::NaiveDateTime,)>, _> =
            sqlx::query_as(r#"SELECT "lastActiveAt" FROM "Session" WHERE "id" = $1 AND "accountId" = $2 LIMIT 1"#)
                .bind(session_id)
                .bind(user_id)
                .fetch_optional(&self.pool)
                .await;
        match row {
            Ok(Some((last,))) => {
                if self.is_session_stopped(session_id, now_ms()) {
                    self.cache_op("session_validation", "stopped");
                    return false;
                }
                self.sessions.insert(
                    session_id.to_string(),
                    SessionEntry {
                        valid_until: now + CACHE_TTL,
                        last_update_sent: crate::util::naive_to_ms(last),
                        pending_update: None,
                        user_id: user_id.to_string(),
                    },
                );
                true
            }
            Ok(None) => false,
            Err(e) => {
                tracing::error!(module = "session-cache", "Error validating session {}: {}", session_id, e);
                false
            }
        }
    }

    pub async fn is_machine_valid(&self, machine_id: &str, user_id: &str) -> bool {
        let now = now_ms();
        if let Some(e) = self.machines.get(machine_id) {
            if e.valid_until > now && e.user_id == user_id {
                self.cache_op("machine_validation", "hit");
                return true;
            }
        }
        self.cache_op("machine_validation", "miss");
        let row: Result<Option<(chrono::NaiveDateTime, bool)>, _> =
            sqlx::query_as(r#"SELECT "lastActiveAt", "active" FROM "Machine" WHERE "accountId" = $1 AND "id" = $2 LIMIT 1"#)
                .bind(user_id)
                .bind(machine_id)
                .fetch_optional(&self.pool)
                .await;
        match row {
            Ok(Some((last, active))) => {
                self.machines.insert(
                    machine_id.to_string(),
                    MachineEntry {
                        valid_until: now + CACHE_TTL,
                        last_update_sent: crate::util::naive_to_ms(last),
                        pending_update: None,
                        user_id: user_id.to_string(),
                        active,
                    },
                );
                true
            }
            Ok(None) => false,
            Err(e) => {
                tracing::error!(module = "session-cache", "Error validating machine {}: {}", machine_id, e);
                false
            }
        }
    }

    pub fn queue_session_update(&self, session_id: &str, timestamp: i64) -> bool {
        if self.is_session_stopped(session_id, now_ms()) {
            self.metrics.database_updates_skipped.with_label_values(&["session"]).inc();
            return false;
        }
        let Some(mut e) = self.sessions.get_mut(session_id) else { return false };
        if (timestamp - e.last_update_sent).abs() > UPDATE_THRESHOLD {
            e.pending_update = Some(timestamp);
            return true;
        }
        drop(e);
        self.metrics.database_updates_skipped.with_label_values(&["session"]).inc();
        false
    }

    pub fn queue_machine_update(&self, machine_id: &str, timestamp: i64) -> bool {
        let Some(mut e) = self.machines.get_mut(machine_id) else { return false };
        if !e.active || (timestamp - e.last_update_sent).abs() > UPDATE_THRESHOLD {
            e.pending_update = Some(timestamp);
            return true;
        }
        drop(e);
        self.metrics.database_updates_skipped.with_label_values(&["machine"]).inc();
        false
    }

    /// Only for a session known to be `user_id`'s.
    pub fn clear_session_updates(&self, session_id: &str, user_id: &str) {
        self.sessions.remove(session_id);
        self.stopped.insert(session_id.to_string(), (now_ms() + STOPPED_TTL, user_id.to_string()));
    }

    /// Does nothing for a session that is not `user_id`'s.
    pub fn resume_session_updates(&self, session_id: &str, user_id: &str) {
        self.stopped.remove_if(session_id, |_, v| v.1 == user_id);
    }

    pub async fn flush(&self) {
        // `if (entry.pendingUpdate)`: a 0 timestamp counts as nothing pending.
        let mut sessions = Vec::new();
        for mut e in self.sessions.iter_mut() {
            if let Some(ts) = e.pending_update.take().filter(|t| *t != 0) {
                e.last_update_sent = ts;
                sessions.push((e.key().clone(), ts));
            }
        }
        let mut machines = Vec::new();
        for mut e in self.machines.iter_mut() {
            if let Some(ts) = e.pending_update.take().filter(|t| *t != 0) {
                e.last_update_sent = ts;
                e.active = true;
                machines.push((e.key().clone(), ts, e.user_id.clone()));
            }
        }
        // One statement per table (not one per row): a burst of heartbeats must not
        // take the whole pool. Rows that are gone leave the count short, which the
        // TS server's `Promise.all` of Prisma `update`s reports as P2025.
        if !sessions.is_empty() {
            let (ids, ts): (Vec<String>, Vec<_>) = sessions.iter().map(|(id, t)| (id.clone(), ms_to_naive(*t))).unzip();
            let r = sqlx::query(
                r#"UPDATE "Session" s SET "lastActiveAt" = u.ts, "active" = true, "updatedAt" = $3
                   FROM UNNEST($1::text[], $2::timestamp[]) AS u(id, ts) WHERE s."id" = u.id"#,
            )
            .bind(&ids)
            .bind(&ts)
            .bind(crate::db::now())
            .execute(&self.pool)
            .await;
            match flush_result(r, ids.len()) {
                None => tracing::info!(module = "session-cache", "Flushed {} session updates", sessions.len()),
                Some(e) => tracing::error!(module = "session-cache", "Error updating sessions: {}", e),
            }
        }
        if !machines.is_empty() {
            let mut ids = Vec::with_capacity(machines.len());
            let mut ts = Vec::with_capacity(machines.len());
            let mut uids = Vec::with_capacity(machines.len());
            for (id, t, uid) in &machines {
                ids.push(id.clone());
                ts.push(ms_to_naive(*t));
                uids.push(uid.clone());
            }
            let r = sqlx::query(
                r#"UPDATE "Machine" m SET "lastActiveAt" = u.ts, "active" = true, "updatedAt" = $4
                   FROM UNNEST($1::text[], $2::timestamp[], $3::text[]) AS u(id, ts, uid) WHERE m."accountId" = u.uid AND m."id" = u.id"#,
            )
            .bind(&ids)
            .bind(&ts)
            .bind(&uids)
            .bind(crate::db::now())
            .execute(&self.pool)
            .await;
            match flush_result(r, ids.len()) {
                None => tracing::info!(module = "session-cache", "Flushed {} machine updates", machines.len()),
                Some(e) => tracing::error!(module = "session-cache", "Error updating machines: {}", e),
            }
        }
    }

    pub fn cleanup(&self) {
        let now = now_ms();
        self.sessions.retain(|_, e| e.valid_until >= now);
        self.machines.retain(|_, e| e.valid_until >= now);
        self.stopped.retain(|_, v| v.0 > now);
    }
}

/// Prisma `update` throws when the row is gone (P2025), failing the `Promise.all`;
/// the other rows are still written.
fn flush_result(r: Result<sqlx::postgres::PgQueryResult, sqlx::Error>, expected: usize) -> Option<String> {
    match r {
        Err(e) => Some(e.to_string()),
        Ok(r) if (r.rows_affected() as usize) < expected => Some(crate::db::RecordNotFound.to_string()),
        Ok(_) => None,
    }
}
