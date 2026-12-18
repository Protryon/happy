//! `sessionAvatarRoutes.ts` (opaque encrypted session artwork, download only) and
//! `attachmentRoutes.ts` (encrypted chat attachments, no database records).

use super::projects::is_uuid_enc;
use super::uploads::{base_url, buffer_body, MAX_FILE_SIZE, PRESIGNED_TTL_SECONDS};
use crate::app::App;
use crate::h;
use crate::http::{HResult, Reply, Req, Router};
use crate::util::{now_ms, uuid_v4};
use crate::zod::{enumeration, number, object, record, string, S};
use dashmap::DashMap;
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::sync::Arc;

fn avatar_params() -> S {
    object(vec![("sessionId", string().regex("/^[a-zA-Z0-9_-]+$/").max(256.0))])
}

fn avatar_file_params() -> S {
    object(vec![
        ("sessionId", string().regex("/^[a-zA-Z0-9_-]+$/").max(256.0)),
        ("avatarFile", string().regex("/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\\.enc$/i")),
    ])
}

fn err_schema() -> S {
    object(vec![("error", string())])
}

pub fn register(r: &mut Router) {
    // sessionAvatarRoutes.ts
    r.post("/v1/sessions/:sessionId/avatar/request-download").auth().params(avatar_params()).handle(h!(avatar_request_download));
    r.get("/v1/sessions/:sessionId/avatar/:avatarFile").auth().params(avatar_file_params()).handle(h!(avatar_download));

    // attachmentRoutes.ts
    r.post("/v1/sessions/:sessionId/attachments/request-upload")
        .params(object(vec![("sessionId", string())]))
        .body(object(vec![("filename", string()), ("size", number().max(MAX_FILE_SIZE as f64))]))
        .response(
            200,
            object(vec![
                ("ref", string()),
                ("uploadUrl", string()),
                ("method", enumeration(&["PUT", "POST"])),
                ("formFields", record().optional()),
            ]),
        )
        .response(404, err_schema())
        .response(413, err_schema())
        .response(429, err_schema())
        .auth()
        .handle(h!(attachment_request_upload));
    r.put("/v1/sessions/:sessionId/attachments/:attachmentFile")
        .params(object(vec![("sessionId", string()), ("attachmentFile", string())]))
        .response(200, object(vec![("ok", crate::zod::boolean())]))
        .response(404, err_schema())
        .response(413, err_schema())
        .auth()
        .handle(h!(attachment_upload));
    r.post("/v1/sessions/:sessionId/attachments/request-download")
        .params(object(vec![("sessionId", string())]))
        .body(object(vec![("ref", string())]))
        .response(200, object(vec![("downloadUrl", string())]))
        .response(400, err_schema())
        .response(404, err_schema())
        .auth()
        .handle(h!(attachment_request_download));
    r.get("/v1/sessions/:sessionId/attachments/:attachmentFile")
        .params(object(vec![("sessionId", string()), ("attachmentFile", string())]))
        .auth()
        .handle(h!(attachment_download));
}

struct Owned {
    avatar_ref: Option<String>,
    avatar_preview: Option<String>,
    avatar_version: i32,
}

async fn owned(app: &App, id: &str, uid: &str) -> anyhow::Result<Option<Owned>> {
    let r: Option<(Option<String>, Option<String>, i32)> =
        sqlx::query_as(r#"SELECT "avatarRef","avatarPreview","avatarVersion" FROM "Session" WHERE "id" = $1 AND "accountId" = $2 LIMIT 1"#)
            .bind(id)
            .bind(uid)
            .fetch_optional(&app.pool)
            .await?;
    Ok(r.map(|(a, p, v)| Owned { avatar_ref: a, avatar_preview: p, avatar_version: v }))
}

fn session_not_found() -> HResult {
    Reply::error(404, "Session not found")
}

// ---------------------------------------------------------------------------
// Session avatars
// ---------------------------------------------------------------------------

fn valid_avatar_ref(id: &str, r: &str) -> bool {
    r.strip_prefix(&format!("sessions/{}/avatar/", id)).is_some_and(is_uuid_enc)
}

async fn avatar_request_download(app: Arc<App>, req: Req) -> HResult {
    let id = req.param("sessionId");
    let session = owned(&app, &id, &req.user_id).await?;
    let r = match session.and_then(|s| s.avatar_ref) {
        Some(r) if !r.is_empty() && valid_avatar_ref(&id, &r) => r,
        _ => return Reply::error(404, "Session avatar not found"),
    };
    let url = match &app.files.s3 {
        None => format!("{}/v1/sessions/{}/avatar/{}", base_url(&app, &req), id, &r[r.rfind('/').map(|i| i + 1).unwrap_or(0)..]),
        Some(s3) => s3.presigned_get(&app.files.bucket, &r, PRESIGNED_TTL_SECONDS),
    };
    Reply::json(json!({ "ref": r, "downloadUrl": url }))
}

async fn avatar_download(app: Arc<App>, req: Req) -> HResult {
    if !app.files.is_local() {
        return Reply::error(404, "Direct download is unavailable");
    }
    let id = req.param("sessionId");
    let r = format!("sessions/{}/avatar/{}", id, req.param("avatarFile"));
    let session = owned(&app, &id, &req.user_id).await?;
    if session.and_then(|s| s.avatar_ref).as_deref() != Some(r.as_str()) {
        return Reply::error(404, "Session avatar not found");
    }
    match tokio::fs::read(app.files.local_path(&r)).await {
        Ok(b) => Ok(Reply::bytes(b)?.with_header("cache-control", "private, no-store")),
        // The TS handler sets the headers and the octet-stream type before reading;
        // its `catch` then sends an object with that type, which Fastify cannot
        // serialize: a generic 500 that keeps `cache-control` (QUIRKS 48).
        Err(_) => Ok(crate::http::error_reply(500, "Error", "").with_header("cache-control", "private, no-store")),
    }
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

/// Per-user fixed one-minute window, 60 requests; a separate map from projects'.
static ATTACHMENT_RATE: LazyLock<DashMap<String, (u32, i64)>> = LazyLock::new(DashMap::new);

fn attachment_rate_ok(uid: &str) -> bool {
    let now = now_ms();
    {
        let mut e = ATTACHMENT_RATE.entry(uid.to_string()).or_insert((0, now));
        if !(e.0 == 0 || now - e.1 >= 60_000) {
            if e.0 >= 60 {
                return false;
            }
            e.0 += 1;
            return true;
        }
        *e = (1, now);
    }
    if ATTACHMENT_RATE.len() > 10_000 {
        ATTACHMENT_RATE.retain(|_, (_, at)| now - *at < 60_000);
    }
    true
}

async fn attachment_request_upload(app: Arc<App>, req: Req) -> HResult {
    let id = req.param("sessionId");
    if !attachment_rate_ok(&req.user_id) {
        return Reply::error(429, "Too many upload requests. Try again in a minute.");
    }
    if owned(&app, &id, &req.user_id).await?.is_none() {
        return session_not_found();
    }
    let file = format!("{}.enc", uuid_v4());
    let r = format!("sessions/{}/attachments/{}", id, file);
    match &app.files.s3 {
        None => Reply::json(json!({ "ref": r, "uploadUrl": format!("{}/v1/sessions/{}/attachments/{}", base_url(&app, &req), id, file), "method": "PUT" })),
        Some(s3) => {
            let expires = now_ms() + PRESIGNED_TTL_SECONDS as i64 * 1000;
            let (url, fields) = s3.presigned_post(&app.files.bucket, &r, expires, 0, MAX_FILE_SIZE as u64);
            Reply::json(json!({ "ref": r, "uploadUrl": url, "method": "POST", "formFields": fields }))
        }
    }
}

fn bad_file(f: &str) -> bool {
    f.contains("..") || f.contains('/')
}

async fn attachment_upload(app: Arc<App>, req: Req) -> HResult {
    if !app.files.is_local() {
        return Reply::error(404, "Direct upload not available in S3 mode");
    }
    let (id, file) = (req.param("sessionId"), req.param("attachmentFile"));
    if owned(&app, &id, &req.user_id).await?.is_none() {
        return session_not_found();
    }
    if bad_file(&file) {
        return Reply::error(404, "Invalid attachment file");
    }
    // `request.body as Buffer`: a Buffer or a string is written; anything else makes
    // `.length` or `writeFileSync` throw (uncaught 500).
    let data: Vec<u8> = match (buffer_body(&req), &req.body) {
        (Some(b), _) => {
            if b.len() > MAX_FILE_SIZE {
                return Reply::error(413, "File too large (max 10MB)");
            }
            b.to_vec()
        }
        (None, Some(Value::String(s))) => {
            if s.encode_utf16().count() > MAX_FILE_SIZE {
                return Reply::error(413, "File too large (max 10MB)");
            }
            s.as_bytes().to_vec()
        }
        _ => anyhow::bail!("TypeError: The \"data\" argument must be of type string or an instance of Buffer"),
    };
    app.files.put_local(&format!("sessions/{}/attachments/{}", id, file), &data).await?;
    Reply::json(json!({"ok": true}))
}

async fn attachment_request_download(app: Arc<App>, req: Req) -> HResult {
    let id = req.param("sessionId");
    let r = req.body_str("ref").unwrap_or_default();
    if owned(&app, &id, &req.user_id).await?.is_none() {
        return session_not_found();
    }
    let prefix = format!("sessions/{}/attachments/", id);
    let Some(file) = r.strip_prefix(&prefix) else {
        return Reply::error(400, "Ref does not belong to this session");
    };
    if file.is_empty() || bad_file(file) {
        return Reply::error(400, "Invalid attachment ref");
    }
    let url = match &app.files.s3 {
        None => format!("{}/v1/sessions/{}/attachments/{}", base_url(&app, &req), id, file),
        Some(s3) => s3.presigned_get(&app.files.bucket, &r, PRESIGNED_TTL_SECONDS),
    };
    Reply::json(json!({ "downloadUrl": url }))
}

async fn attachment_download(app: Arc<App>, req: Req) -> HResult {
    let (id, file) = (req.param("sessionId"), req.param("attachmentFile"));
    if owned(&app, &id, &req.user_id).await?.is_none() {
        return session_not_found();
    }
    if bad_file(&file) {
        return Reply::error(404, "Invalid attachment file");
    }
    let r = format!("sessions/{}/attachments/{}", id, file);
    match &app.files.s3 {
        None => {
            let full = app.files.local_path(&r);
            if tokio::fs::metadata(&full).await.is_err() {
                return Reply::error(404, "Attachment not found");
            }
            // `fs.readFileSync` on a directory throws: an uncaught 500.
            Reply::bytes(tokio::fs::read(&full).await?)
        }
        Some(s3) => Reply::redirect(&s3.presigned_get(&app.files.bucket, &r, PRESIGNED_TTL_SECONDS)),
    }
}
