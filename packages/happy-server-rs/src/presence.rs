//! `presence/timeout.ts`: every minute, sessions and machines without a
//! heartbeat for 10 minutes are marked inactive and user-scoped clients told.

use crate::app::App;
use crate::events::{self, Filter};
use crate::util::naive_to_ms;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

const TIMEOUT_MS: i64 = 10 * 60 * 1000;

pub async fn run(app: Arc<App>) {
    loop {
        if let Err(e) = sweep(&app).await {
            tracing::error!(module = "session-timeout", "Error: {}", e);
        }
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
}

/// One `UPDATE … RETURNING` per table (partial indexes on `"lastActiveAt" WHERE
/// "active"`, migration `20261218000001_presence_sweep_indexes`): a row that got a
/// heartbeat since the cutoff is no longer matched, so it is not timed out.
async fn sweep(app: &App) -> anyhow::Result<()> {
    let cutoff = crate::util::ms_to_naive(crate::util::now_ms() - TIMEOUT_MS);
    let sessions: Vec<(String, String, chrono::NaiveDateTime)> = sqlx::query_as(
        r#"UPDATE "Session" SET "active" = false, "updatedAt" = $2 WHERE "active" = true AND "lastActiveAt" <= $1 RETURNING "id","accountId","lastActiveAt""#,
    )
    .bind(cutoff)
    .bind(crate::db::now())
    .fetch_all(&app.pool)
    .await?;
    for (id, account, last) in sessions {
        app.hub.emit_ephemeral(&account, events::session_activity(&id, false, naive_to_ms(last) as f64, false), Filter::UserScopedOnly);
    }
    let machines: Vec<(String, String, chrono::NaiveDateTime)> = sqlx::query_as(
        r#"UPDATE "Machine" SET "active" = false, "updatedAt" = $2 WHERE "active" = true AND "lastActiveAt" <= $1 RETURNING "id","accountId","lastActiveAt""#,
    )
    .bind(cutoff)
    .bind(crate::db::now())
    .fetch_all(&app.pool)
    .await?;
    for (id, account, last) in machines {
        app.hub.emit_ephemeral(&account, events::machine_activity(&json!(id), false, naive_to_ms(last) as f64), Filter::UserScopedOnly);
    }
    Ok(())
}
