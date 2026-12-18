//! `projectRoutes.ts`: encrypted project catalog and avatar transport.

use super::uploads::{base_url, PRESIGNED_TTL_SECONDS};
use crate::app::App;
use crate::h;
use crate::http::{HResult, Reply, Req, Router};
use crate::models::{Project, PROJECT_COLS};
use crate::zod::{coerce_number, object, string, S};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

fn project_params() -> S {
    object(vec![("projectId", string().min(1.0))])
}

fn file_params() -> S {
    object(vec![("projectId", string().min(1.0)), ("avatarFile", string())])
}

pub fn register(r: &mut Router) {
    r.get("/v1/projects")
        .auth()
        .query(
            object(vec![("changedSince", coerce_number().int().positive().optional()), ("ids", string().min(1.0).max(32_768.0).optional())])
                .optional(),
        )
        .handle(h!(list));

    r.post("/v1/projects/:projectId/avatar/request-download").auth().params(project_params()).handle(h!(request_download));

    r.get("/v1/projects/:projectId/avatar/:avatarFile").auth().params(file_params()).handle(h!(download));
}

async fn find(app: &App, id: &str, uid: &str) -> anyhow::Result<Option<Project>> {
    let row = sqlx::query(&format!(r#"SELECT {} FROM "Project" WHERE "id" = $1 AND "accountId" = $2 LIMIT 1"#, PROJECT_COLS))
        .bind(id)
        .bind(uid)
        .fetch_optional(&app.pool)
        .await?;
    Ok(row.as_ref().map(Project::from_row))
}

fn not_found() -> HResult {
    Reply::error(404, "Project not found")
}

/// `projectAvatarRef`: `projects/<id>/avatar/<uuid v4>.enc` (case-insensitive hex).
fn valid_ref(project_id: &str, r: &str) -> bool {
    let prefix = format!("projects/{}/avatar/", project_id);
    match r.strip_prefix(&prefix) {
        Some(file) => is_uuid_enc(file),
        None => false,
    }
}

pub fn is_uuid_enc(file: &str) -> bool {
    static RE: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.enc$").unwrap());
    RE.is_match(file)
}

/// `localProjectAvatarPath`: `path.resolve(baseDir, ref)` must stay inside the files dir.
fn local_avatar_path(app: &App, project_id: &str, r: &str) -> Option<PathBuf> {
    if !valid_ref(project_id, r) {
        return None;
    }
    let base = absolute(app.files.local_dir());
    let full = crate::storage::files::normalize_join(&base, r);
    (full.starts_with(&base) && full != base).then_some(full)
}

fn absolute(p: &Path) -> PathBuf {
    if p.is_absolute() {
        crate::storage::files::normalize_join(Path::new("/"), &p.to_string_lossy())
    } else {
        crate::storage::files::normalize_join(&std::env::current_dir().unwrap_or_default(), &p.to_string_lossy())
    }
}

async fn list(app: Arc<App>, req: Req) -> HResult {
    // `query.ids ? [...new Set(ids.split(','))] : undefined`
    let ids: Option<Vec<String>> = req.query_field("ids").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(|s| {
        let mut out: Vec<String> = Vec::new();
        for id in s.split(',') {
            if !out.iter().any(|x| x == id) {
                out.push(id.to_string());
            }
        }
        out
    });
    if let Some(ids) = &ids {
        if ids.len() > 100 || ids.iter().any(|id| id.is_empty() || id.encode_utf16().count() > 256) {
            return Reply::error(400, "Invalid project ids");
        }
    }
    let changed = req.query_field("changedSince").and_then(|v| v.as_f64()).filter(|n| *n != 0.0).map(super::js_date_ms).transpose()?;
    let rows = sqlx::query(&format!(
        r#"SELECT {} FROM "Project" WHERE "accountId" = $1 AND ($2::text[] IS NULL OR "id" = ANY($2)) AND ($3::timestamp IS NULL OR "updatedAt" > $3)
           ORDER BY "updatedAt" DESC"#,
        PROJECT_COLS
    ))
    .bind(&req.user_id)
    .bind(&ids)
    .bind(changed)
    .fetch_all(&app.pool)
    .await?;
    Reply::json(json!({ "projects": rows.iter().map(|r| Project::from_row(r).json()).collect::<Vec<_>>() }))
}

async fn request_download(app: Arc<App>, req: Req) -> HResult {
    let Some(project) = find(&app, &req.param("projectId"), &req.user_id).await? else { return not_found() };
    let r = match &project.avatar_ref {
        Some(r) if !r.is_empty() && valid_ref(&project.id, r) => r.clone(),
        _ => return Reply::error(404, "Project avatar not found"),
    };
    match &app.files.s3 {
        None => {
            let file = &r[r.rfind('/').map(|i| i + 1).unwrap_or(0)..];
            Reply::json(json!({ "ref": r, "downloadUrl": format!("{}/v1/projects/{}/avatar/{}", base_url(&app, &req), project.id, file) }))
        }
        Some(s3) => Reply::json(json!({ "ref": r, "downloadUrl": s3.presigned_get(&app.files.bucket, &r, PRESIGNED_TTL_SECONDS) })),
    }
}

async fn download(app: Arc<App>, req: Req) -> HResult {
    if !app.files.is_local() {
        return Reply::error(404, "Direct download not available in S3 mode");
    }
    let (id, file) = (req.param("projectId"), req.param("avatarFile"));
    let Some(project) = find(&app, &id, &req.user_id).await? else { return not_found() };
    let r = format!("projects/{}/avatar/{}", id, file);
    if !valid_ref(&id, &r) {
        return Reply::error(404, "Invalid project avatar file");
    }
    if project.avatar_ref.as_deref() != Some(r.as_str()) {
        return Reply::error(404, "Project avatar not found");
    }
    let Some(full) = local_avatar_path(&app, &id, &r) else {
        return Reply::error(404, "Invalid project avatar file");
    };
    if tokio::fs::metadata(&full).await.is_err() {
        return Reply::error(404, "Project avatar not found");
    }
    // `fs.readFileSync` throws on a directory: an uncaught 500.
    Reply::bytes(tokio::fs::read(&full).await?)
}
