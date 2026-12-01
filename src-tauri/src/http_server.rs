use crate::collectors::{collect_all_usage, get_cached_report};
use crate::discovery::{discover_agents, sync_discovered_config};
use crate::paths::{read_config, write_config};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream::Stream;
use rust_embed::RustEmbed;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

pub const DEFAULT_PORT: u16 = 48199;
const MAX_BODY_BYTES: usize = 1024 * 1024;

#[derive(RustEmbed)]
#[folder = "../ui"]
struct UiAssets;

static BOUND_PORT: AtomicU16 = AtomicU16::new(DEFAULT_PORT);

pub fn get_server_port() -> u16 {
    BOUND_PORT.load(Ordering::SeqCst)
}

fn sse_broadcaster() -> &'static broadcast::Sender<String> {
    static TX: OnceLock<broadcast::Sender<String>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, _) = broadcast::channel(64);
        tx
    })
}

pub fn broadcast_report(report: &Value) {
    if let Ok(json_str) = serde_json::to_string(report) {
        let _ = sse_broadcaster().send(json_str);
    }
}

#[derive(Clone)]
pub struct ServerCallbacks {
    pub on_report: Option<Arc<dyn Fn(Value) + Send + Sync>>,
    pub on_config_updated: Option<Arc<dyn Fn(Value) + Send + Sync>>,
    pub port: u16,
}

fn is_allowed_request(headers: &HeaderMap, port: u16) -> bool {
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_lowercase();

    if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") {
        return false;
    }

    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let low = origin.to_lowercase();
        if low != format!("http://127.0.0.1:{port}") && low != format!("http://localhost:{port}") {
            return false;
        }
    }

    if let Some(fetch_site) = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
    {
        if fetch_site.eq_ignore_ascii_case("cross-site") {
            return false;
        }
    }

    true
}

fn forbidden() -> Response {
    (
        StatusCode::FORBIDDEN,
        [(header::CONTENT_TYPE, "application/json")],
        r#"{"error":"Forbidden"}"#,
    )
        .into_response()
}

async fn handle_events(
    State(state): State<ServerCallbacks>,
    headers: HeaderMap,
) -> Response {
    if !is_allowed_request(&headers, state.port) {
        return forbidden();
    }

    let rx = sse_broadcaster().subscribe();
    let initial = get_cached_report().and_then(|r| serde_json::to_string(&r).ok());

    let initial_stream = tokio_stream::iter(initial.into_iter().map(|s| {
        Ok::<Event, Infallible>(Event::default().data(s))
    }));

    let live_stream = BroadcastStream::new(rx).filter_map(|res| match res {
        Ok(s) => Some(Ok::<Event, Infallible>(Event::default().data(s))),
        Err(_) => None,
    });

    let combined: std::pin::Pin<Box<dyn Stream<Item = Result<Event, Infallible>> + Send>> =
        Box::pin(initial_stream.chain(live_stream));

    Sse::new(combined)
        .keep_alive(KeepAlive::default())
        .into_response()
}

async fn handle_config_get(
    State(state): State<ServerCallbacks>,
    headers: HeaderMap,
) -> Response {
    if !is_allowed_request(&headers, state.port) {
        return forbidden();
    }
    let cfg = read_config(json!({ "displayMode": "remaining", "order": [] }), None);
    (StatusCode::OK, Json(cfg)).into_response()
}

async fn handle_config_post(
    State(state): State<ServerCallbacks>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_allowed_request(&headers, state.port) {
        return forbidden();
    }
    if body.len() > MAX_BODY_BYTES {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "error": "Payload Too Large" })),
        )
            .into_response();
    }

    let parsed: Value = match serde_json::from_slice::<Value>(&body) {
        Ok(v) if v.is_object() => v,
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid config payload" })),
            )
                .into_response()
        }
    };

    let prev = read_config(json!({}), None);
    if let Err(e) = write_config(&parsed, None) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": e })),
        )
            .into_response();
    }

    if let Some(cb) = &state.on_config_updated {
        cb(parsed.clone());
    }

    let accounts_changed = prev.get("accounts") != parsed.get("accounts");
    let visibility_changed = prev.get("visibility") != parsed.get("visibility");
    if accounts_changed || visibility_changed {
        let on_rep = state.on_report.clone();
        tokio::spawn(async move {
            let report = collect_all_usage(false).await;
            broadcast_report(&report);
            if let Some(cb) = on_rep {
                cb(report);
            }
        });
    }

    (StatusCode::OK, Json(json!({ "ok": true, "config": parsed }))).into_response()
}

async fn handle_discover_get(
    State(state): State<ServerCallbacks>,
    headers: HeaderMap,
) -> Response {
    if !is_allowed_request(&headers, state.port) {
        return forbidden();
    }
    let discovered = discover_agents();
    (StatusCode::OK, Json(json!({ "ok": true, "discovered": discovered }))).into_response()
}

async fn handle_discover_post(
    State(state): State<ServerCallbacks>,
    headers: HeaderMap,
) -> Response {
    if !is_allowed_request(&headers, state.port) {
        return forbidden();
    }
    let (discovered, config) = sync_discovered_config(None);
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "discovered": discovered, "config": config })),
    )
        .into_response()
}

async fn handle_usage(
    State(state): State<ServerCallbacks>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    if !is_allowed_request(&headers, state.port) {
        return forbidden();
    }
    let force = params.contains_key("force");
    let report = if force || get_cached_report().is_none() {
        let r = collect_all_usage(force).await;
        broadcast_report(&r);
        r
    } else {
        get_cached_report().unwrap()
    };
    (StatusCode::OK, Json(report)).into_response()
}

async fn handle_refresh(
    State(state): State<ServerCallbacks>,
    headers: HeaderMap,
) -> Response {
    if !is_allowed_request(&headers, state.port) {
        return forbidden();
    }
    let report = collect_all_usage(true).await;
    broadcast_report(&report);
    if let Some(cb) = &state.on_report {
        cb(report.clone());
    }
    (StatusCode::OK, Json(json!({ "ok": true, "report": report }))).into_response()
}

async fn handle_static(
    State(state): State<ServerCallbacks>,
    method: Method,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !is_allowed_request(&headers, state.port) {
        return forbidden();
    }
    if method == Method::OPTIONS {
        return StatusCode::NO_CONTENT.into_response();
    }

    let raw_path = uri.path();
    if raw_path.contains('\0')
        || raw_path.contains("..")
        || raw_path.to_lowercase().contains("%2f")
        || raw_path.to_lowercase().contains("%5c")
    {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }

    let rel = if raw_path == "/" {
        "index.html"
    } else {
        raw_path.trim_start_matches('/')
    };

    let (asset_name, file) = match UiAssets::get(rel) {
        Some(f) => (rel, f),
        None => {
            if !rel.contains('.') {
                match UiAssets::get("index.html") {
                    Some(idx) => ("index.html", idx),
                    None => return (StatusCode::NOT_FOUND, "Not Found").into_response(),
                }
            } else {
                return (StatusCode::NOT_FOUND, "Not Found").into_response();
            }
        }
    };

    let mime = if asset_name.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if asset_name.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if asset_name.ends_with(".js") {
        "application/javascript; charset=utf-8"
    } else if asset_name.ends_with(".png") {
        "image/png"
    } else if asset_name.ends_with(".svg") {
        "image/svg+xml"
    } else if asset_name.ends_with(".json") {
        "application/json"
    } else {
        "application/octet-stream"
    };

    (StatusCode::OK, [(header::CONTENT_TYPE, mime)], file.data.into_owned()).into_response()
}

fn build_router(state: ServerCallbacks) -> Router {
    Router::new()
        .route("/api/events", get(handle_events))
        .route("/api/config", get(handle_config_get).post(handle_config_post))
        .route("/api/discover", get(handle_discover_get).post(handle_discover_post))
        .route("/api/usage", get(handle_usage))
        .route("/api/refresh", post(handle_refresh))
        .fallback(handle_static)
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES + 1024))
        .with_state(state)
}

pub async fn start_server(
    requested_port: Option<u16>,
    on_report: Option<Arc<dyn Fn(Value) + Send + Sync>>,
    on_config_updated: Option<Arc<dyn Fn(Value) + Send + Sync>>,
) -> Result<u16, String> {
    let req_port = requested_port.unwrap_or(DEFAULT_PORT);
    let listener = match TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], req_port))).await {
        Ok(l) => l,
        Err(_) if req_port != 0 => {
            eprintln!("[Server] Port {req_port} in use, falling back to ephemeral localhost port...");
            TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
                .await
                .map_err(|e| format!("Failed to bind localhost server: {e}"))?
        }
        Err(e) => return Err(format!("Failed to bind localhost server: {e}")),
    };

    let bound = listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .port();
    BOUND_PORT.store(bound, Ordering::SeqCst);

    let app = build_router(ServerCallbacks {
        on_report,
        on_config_updated,
        port: bound,
    });

    println!("[Server] Live Agent Monitor Server listening on http://127.0.0.1:{bound}");
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            eprintln!("[Server] HTTP server error: {e}");
        }
    });

    Ok(bound)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_server_security_guards() {
        let port = start_server(Some(0), None, None).await.unwrap();
        let client = reqwest::Client::new();
        let base = format!("http://127.0.0.1:{port}");

        let ok_get = client.get(format!("{base}/api/config")).send().await.unwrap();
        assert_eq!(ok_get.status(), 200);
        assert!(ok_get.headers().get("access-control-allow-origin").is_none());

        let evil_origin = client
            .post(format!("{base}/api/config"))
            .header("Origin", "https://evil.example")
            .header("Content-Type", "application/json")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(evil_origin.status(), 403);

        let evil_host = client
            .get(format!("{base}/api/config"))
            .header("Host", "evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(evil_host.status(), 403);

        let traversal = client
            .get(format!("{base}/..%2fpackage.json"))
            .send()
            .await
            .unwrap();
        assert_eq!(traversal.status(), 403);

        let cross_site = client
            .get(format!("{base}/api/usage"))
            .header("Sec-Fetch-Site", "cross-site")
            .send()
            .await
            .unwrap();
        assert_eq!(cross_site.status(), 403);
    }
}
