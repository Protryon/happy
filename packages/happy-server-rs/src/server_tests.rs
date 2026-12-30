//! Limits and access rules over a real listener. Tests marked `ignore` need an
//! empty Postgres database:
//! `HAPPY_TEST_DATABASE_URL=postgres://... cargo test -- --include-ignored`

use crate::app::App;
use crate::config::Config;
use crate::http;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio_tungstenite::tungstenite::Message;

fn config(database_url: &str) -> Config {
    Config {
        database_url: database_url.into(),
        master_secret: "server-tests".into(),
        port: 0,
        port_raw: None,
        workers: 2,
        db_pool_size: 2,
        host: "127.0.0.1".into(),
        metrics_enabled: false,
        metrics_port: 0,
        is_production: false,
        data_dir: std::env::temp_dir().join("happy-server-tests"),
        public_url: None,
        s3: None,
        github_client_id: None,
        github_client_secret: None,
        github_redirect_url: None,
        registration_closed: false,
        dev_logging: false,
        expo_push_url: "http://127.0.0.1:9/".into(),
        github_oauth_base: "http://127.0.0.1:9".into(),
        github_api_base: "http://127.0.0.1:9".into(),
        history: crate::history::HistoryConfig::from_env().unwrap(),
    }
}

async fn listen(app: App) -> (Arc<App>, SocketAddr) {
    let app = Arc::new(app);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let app = served.clone();
            tokio::spawn(async move {
                let svc = hyper::service::service_fn(move |req| http::serve(app.clone(), req));
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(hyper_util::rt::TokioIo::new(stream), svc).with_upgrades().await;
            });
        }
    });
    (app, addr)
}

/// A server whose database is never reached.
async fn without_db() -> (Arc<App>, SocketAddr) {
    let url = "postgres://nobody@127.0.0.1:9/none";
    let pool = sqlx::postgres::PgPoolOptions::new().connect_lazy(url).unwrap();
    listen(App::new(config(url), pool)).await
}

async fn with_db() -> (Arc<App>, SocketAddr) {
    let url = std::env::var("HAPPY_TEST_DATABASE_URL").expect("HAPPY_TEST_DATABASE_URL");
    let pool = crate::db::connect(&url, 2).await.unwrap();
    // The tests share the database and run at once.
    static MIGRATED: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
    MIGRATED
        .get_or_init(|| async {
            crate::db::migrate_prisma(&pool).await.unwrap();
        })
        .await;
    listen(App::new(config(&url), pool)).await
}

async fn post(addr: SocketAddr, path: &str, token: Option<&str>, body: String) -> (u16, Value) {
    let mut r = reqwest::Client::new().post(format!("http://{}{}", addr, path)).header("content-type", "application/json").body(body);
    if let Some(t) = token {
        r = r.bearer_auth(t);
    }
    let r = r.send().await.unwrap();
    (r.status().as_u16(), r.json().await.unwrap_or(Value::Null))
}

#[tokio::test]
async fn deeply_nested_json_is_refused() {
    let (_, addr) = without_db().await;
    let (status, body) = post(addr, "/v1/auth", None, "[".repeat(500_000)).await;
    assert_eq!((status, body["message"].as_str().unwrap().starts_with("Too deeply nested JSON")), (400, true));
}

#[tokio::test]
async fn large_bodies_need_a_token() {
    let (app, addr) = without_db().await;
    let large = json!({"tag": 1, "pad": "x".repeat(http::ANONYMOUS_BODY_LIMIT)}).to_string();
    let token = app.auth.create_token("someone", None);
    assert_eq!(post(addr, "/v1/auth", None, large.clone()).await.0, 413);
    assert_eq!(post(addr, "/v1/sessions", None, large.clone()).await.0, 413);
    assert_eq!(post(addr, "/v1/sessions", Some("not-a-token"), large.clone()).await.0, 413);
    // With one it is read and validated.
    assert_eq!(post(addr, "/v1/sessions", Some(&token), large).await.0, 400);
    // Small ones are still validated before the token is.
    assert_eq!(post(addr, "/v1/sessions", None, "{}".into()).await.0, 400);
    assert_eq!(post(addr, "/v1/sessions", None, r#"{"tag":"a","metadata":"b"}"#.into()).await.0, 401);
}

/// Sends `packets` on a new socket (after connecting with `token`, if any) and
/// says whether the server still answers an unknown-to-it ack afterwards.
async fn stays_open(addr: SocketAddr, token: Option<&str>, packets: &[&str]) -> bool {
    let url = format!("ws://{}/v1/updates/?EIO=4&transport=websocket", addr);
    let stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let (mut ws, _) = tokio_tungstenite::client_async(url, stream).await.unwrap();
    assert!(ws.next().await.unwrap().unwrap().to_text().unwrap().starts_with('0'));
    if let Some(t) = token {
        ws.send(Message::text(format!("40{}", json!({ "token": t })))).await.unwrap();
        assert!(ws.next().await.unwrap().unwrap().to_text().unwrap().starts_with("40"));
    }
    for p in packets {
        let _ = ws.send(Message::text(*p)).await;
    }
    // A heartbeat of the server's comes only after 15 s; a closed socket ends at once.
    match tokio::time::timeout(std::time::Duration::from_secs(1), ws.next()).await {
        Err(_) => true,
        Ok(Some(Ok(m))) => !m.is_close(),
        Ok(_) => false,
    }
}

#[tokio::test]
async fn binary_attachments_are_bounded() {
    let (app, addr) = without_db().await;
    let token = app.auth.create_token("someone", None);
    let binary = |n: &str| format!(r#"45{}-["x",{{"_placeholder":true,"num":0}}]"#, n);
    assert!(stays_open(addr, None, &[]).await);
    assert!(!stays_open(addr, None, &[&binary("1")]).await);
    assert!(stays_open(addr, Some(&token), &[&binary("10")]).await);
    for n in ["11", "1e9", "1.5", "-1", "Infinity"] {
        assert!(!stays_open(addr, Some(&token), &[&binary(n)]).await, "{}", n);
    }
    // Complete as it is, so the next packet is an ordinary one.
    assert!(stays_open(addr, Some(&token), &[r#"450-["x"]"#, r#"42["x"]"#]).await);
}

async fn add_account(app: &App) -> String {
    let id = crate::util::cuid();
    sqlx::query(r#"INSERT INTO "Account" ("id","publicKey","updatedAt") VALUES ($1,$1,now())"#).bind(&id).execute(&app.pool).await.unwrap();
    id
}

#[tokio::test]
#[ignore = "needs HAPPY_TEST_DATABASE_URL"]
async fn an_approved_sign_in_expires() {
    let (app, addr) = with_db().await;
    let account = add_account(&app).await;
    let token = app.auth.create_token(&account, None);
    for (ask, answer, table) in [
        ("/v1/auth/request", "/v1/auth/response", "TerminalAuthRequest"),
        ("/v1/auth/account/request", "/v1/auth/account/response", "AccountAuthRequest"),
    ] {
        let key = crate::util::b64_encode(&rand::random::<[u8; 32]>());
        let body = json!({ "publicKey": key }).to_string();
        assert_eq!(post(addr, ask, None, body.clone()).await.1["state"], "requested");
        let approval = json!({"publicKey": key, "response": "sealed"}).to_string();
        assert_eq!(post(addr, answer, Some(&token), approval).await.0, 200);
        let (_, approved) = post(addr, ask, None, body.clone()).await;
        assert_eq!((approved["state"].as_str(), approved["token"].is_string()), (Some("authorized"), true));

        let age = |interval: &str| format!(r#"UPDATE "{}" SET "updatedAt" = "updatedAt" - interval '{}'"#, table, interval);
        sqlx::query(&age("16 minutes")).execute(&app.pool).await.unwrap();
        assert_eq!(post(addr, ask, None, body.clone()).await.1, json!({"state": "requested"}));

        // Asked again just now: kept, until nobody has approved it for a day.
        crate::routes::auth::purge_requests(&app.pool).await.unwrap();
        let count = format!(r#"SELECT count(*) FROM "{}""#, table);
        assert_eq!(sqlx::query_scalar::<_, i64>(&count).fetch_one(&app.pool).await.unwrap(), 1);
        sqlx::query(&age("25 hours")).execute(&app.pool).await.unwrap();
        crate::routes::auth::purge_requests(&app.pool).await.unwrap();
        assert_eq!(sqlx::query_scalar::<_, i64>(&count).fetch_one(&app.pool).await.unwrap(), 0);
    }
}

#[tokio::test]
#[ignore = "needs HAPPY_TEST_DATABASE_URL"]
async fn only_the_owner_stops_a_session() {
    let (app, addr) = with_db().await;
    let (owner, other) = (add_account(&app).await, add_account(&app).await);
    let (owner_token, other_token) = (app.auth.create_token(&owner, None), app.auth.create_token(&other, None));
    let (status, created) = post(addr, "/v1/sessions", Some(&owner_token), r#"{"tag":"t","metadata":"m"}"#.into()).await;
    assert_eq!(status, 200);
    let sid = created["session"]["id"].as_str().unwrap().to_string();
    let archive = format!("/v1/sessions/{}/archive", sid);
    let delete = |token: String| reqwest::Client::new().delete(format!("http://{}/v1/sessions/{}", addr, sid)).bearer_auth(token).send();

    assert_eq!(post(addr, &archive, Some(&other_token), "{}".into()).await.0, 404);
    assert_eq!(delete(other_token).await.unwrap().status(), 404);
    assert!(app.activity.is_session_valid(&sid, &owner).await, "heartbeats go on");

    assert_eq!(post(addr, &archive, Some(&owner_token), "{}".into()).await.0, 200);
    app.activity.resume_session_updates(&sid, &other);
    assert!(!app.activity.is_session_valid(&sid, &owner).await, "stopped, whoever else connects");
    app.activity.resume_session_updates(&sid, &owner);
    assert!(app.activity.is_session_valid(&sid, &owner).await);
    assert_eq!(delete(owner_token).await.unwrap().status(), 200);
}
