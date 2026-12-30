//! `accountRoutes.ts`.

use crate::app::App;
use crate::events::{update_account_update, Filter};
use crate::h;
use crate::http::{HResult, Reply, Req, Router};
use crate::js;
use crate::zod::{literal, number, object, string, union};
use serde_json::{json, Map, Value};
use sqlx::Row;
use std::sync::Arc;

pub fn register(r: &mut Router) {
    r.get("/v1/account/profile").auth().handle(h!(profile));

    r.get("/v1/account/settings")
        .auth()
        .response(200, object(vec![("settings", string().nullable()), ("settingsVersion", number())]))
        .response(500, object(vec![("error", literal(json!("Failed to get account settings")))]))
        .handle(h!(get_settings));

    r.post("/v1/account/settings")
        .body(object(vec![("settings", string().nullable()), ("expectedVersion", number().int().min(0.0))]))
        .response(
            200,
            union(vec![
                object(vec![("success", literal(json!(true))), ("version", number())]),
                object(vec![
                    ("success", literal(json!(false))),
                    ("error", literal(json!("version-mismatch"))),
                    ("currentVersion", number()),
                    ("currentSettings", string().nullable()),
                ]),
            ]),
        )
        .response(500, object(vec![("success", literal(json!(false))), ("error", literal(json!("Failed to update account settings")))]))
        .auth()
        .handle(h!(post_settings));
}

fn parse_json_col(s: Option<String>) -> Value {
    s.and_then(|s| js::parse_stored(&s).ok()).unwrap_or(Value::Null)
}

async fn profile(app: Arc<App>, req: Req) -> HResult {
    let uid = &req.user_id;
    let row = sqlx::query(
        r#"SELECT a."firstName", a."lastName", a."username", a."avatar"::text AS "avatar", g."id" AS "gid", g."profile"::text AS "gprofile"
           FROM "Account" a LEFT JOIN "GithubUser" g ON g."id" = a."githubUserId"
           WHERE a."id" = $1 LIMIT 1"#,
    )
    .bind(uid)
    .fetch_optional(&app.pool)
    .await?
    .ok_or(crate::db::RecordNotFound)?;
    let vendors: Vec<(String,)> =
        sqlx::query_as(r#"SELECT "vendor" FROM "ServiceAccountToken" WHERE "accountId" = $1"#).bind(uid).fetch_all(&app.pool).await?;
    let mut connected: Vec<String> = Vec::new();
    for (v,) in vendors {
        if !connected.contains(&v) {
            connected.push(v);
        }
    }
    let avatar = account_avatar(&app, parse_json_col(row.get("avatar")));
    let gid: Option<String> = row.get("gid");
    let github = if gid.is_some() { parse_json_col(row.get("gprofile")) } else { Value::Null };
    Reply::json(json!({
        "id": uid,
        "timestamp": crate::util::now_ms(),
        "firstName": row.get::<Option<String>, _>("firstName"),
        "lastName": row.get::<Option<String>, _>("lastName"),
        "username": row.get::<Option<String>, _>("username"),
        "avatar": avatar,
        "github": github,
        "connectedServices": connected,
    }))
}

/// `user.avatar ? { ...user.avatar, url: getPublicUrl(user.avatar.path) } : null`.
pub fn account_avatar(app: &App, avatar: Value) -> Value {
    if !js::truthy(Some(&avatar)) {
        return Value::Null;
    }
    let path = js::get(Some(&avatar), "path").map(js::to_js_string).unwrap_or_else(|| "undefined".into());
    let mut m = match avatar {
        Value::Object(m) => m,
        // Spreading a primitive copies nothing (strings copy their characters).
        Value::String(s) => s.chars().enumerate().map(|(i, c)| (i.to_string(), Value::String(c.to_string()))).collect(),
        _ => Map::new(),
    };
    m.insert("url".into(), Value::String(app.files.public_url(&path)));
    Value::Object(m)
}

async fn get_settings(app: Arc<App>, req: Req) -> HResult {
    let r: Result<Option<(Option<String>, i32)>, _> = sqlx::query_as(r#"SELECT "settings", "settingsVersion" FROM "Account" WHERE "id" = $1 LIMIT 1"#)
        .bind(&req.user_id)
        .fetch_optional(&app.pool)
        .await;
    match r {
        Ok(Some((settings, version))) => Reply::json(json!({"settings": settings, "settingsVersion": version})),
        _ => Reply::code(500, json!({"error": "Failed to get account settings"})),
    }
}

async fn post_settings(app: Arc<App>, req: Req) -> HResult {
    match post_settings_inner(&app, &req).await {
        Ok(r) => Ok(r),
        Err(e) => {
            tracing::error!(module = "api", "Failed to update account settings: {}", e);
            Reply::code(500, json!({"success": false, "error": "Failed to update account settings"}))
        }
    }
}

async fn post_settings_inner(app: &Arc<App>, req: &Req) -> anyhow::Result<Reply> {
    let uid = &req.user_id;
    let settings = req.body_field("settings").and_then(|v| v.as_str()).map(|s| s.to_string());
    let expected = req.body_field("expectedVersion").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64;
    let current: Option<(Option<String>, i32)> = sqlx::query_as(r#"SELECT "settings", "settingsVersion" FROM "Account" WHERE "id" = $1 LIMIT 1"#)
        .bind(uid)
        .fetch_optional(&app.pool)
        .await?;
    let Some((cur_settings, cur_version)) = current else {
        return Ok(Reply { status: 500, headers: vec![], body: crate::http::Body::Json(json!({"success": false, "error": "Failed to update account settings"})) });
    };
    if cur_version as i64 != expected {
        return Reply::json(json!({"success": false, "error": "version-mismatch", "currentVersion": cur_version, "currentSettings": cur_settings}));
    }
    let n = sqlx::query(r#"UPDATE "Account" SET "settings" = $1, "settingsVersion" = $2, "updatedAt" = $3 WHERE "id" = $4 AND "settingsVersion" = $5"#)
        .bind(&settings)
        .bind((expected + 1) as i32)
        .bind(crate::db::now())
        .bind(uid)
        .bind(expected as i32)
        .execute(&app.pool)
        .await?
        .rows_affected();
    if n == 0 {
        let acc: Option<(Option<String>, i32)> = sqlx::query_as(r#"SELECT "settings", "settingsVersion" FROM "Account" WHERE "id" = $1 LIMIT 1"#)
            .bind(uid)
            .fetch_optional(&app.pool)
            .await?;
        // `account?.settingsVersion || 0`, `account?.settings || null`.
        let (s, v) = acc.unwrap_or((None, 0));
        return Reply::json(json!({
            "success": false,
            "error": "version-mismatch",
            "currentVersion": v,
            "currentSettings": s.filter(|s| !s.is_empty()),
        }));
    }
    let seq = crate::db::allocate_user_seq_pool(&app.pool, uid).await?;
    let payload = update_account_update(uid, vec![("settings", json!({"value": settings, "version": expected + 1}))], None, seq);
    app.hub.emit_update(uid, payload, Filter::UserScopedOnly, None);
    Reply::json(json!({"success": true, "version": expected + 1}))
}
