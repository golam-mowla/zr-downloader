use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::downloader::EngineState;
use crate::media::DownloadState;
use crate::settings::SettingsState;

pub static ARIA2_RPC_RUNNING: AtomicBool = AtomicBool::new(false);
pub static ACTIVE_ARIA2_RPC_PORT: AtomicU16 = AtomicU16::new(16800);

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Vec<Value>,
}

fn is_allowed_rpc_origin(origin: Option<&str>) -> bool {
    match origin {
        None => false,
        Some(o) => {
            let ol = o.to_ascii_lowercase();
            ol.starts_with("chrome-extension://")
                || ol.starts_with("moz-extension://")
                || ol == "http://tauri.localhost"
                || ol == "https://tauri.localhost"
                || ol == "tauri://localhost"
        }
    }
}

fn extract_header<'a>(head: &'a str, header_name: &str) -> Option<&'a str> {
    for line in head.lines() {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case(header_name) {
                return Some(v.trim());
            }
        }
    }
    None
}

pub async fn start_aria2_rpc_server(app_handle: AppHandle) {
    if ARIA2_RPC_RUNNING.load(Ordering::Relaxed) {
        return;
    }

    let (enabled, port) = {
        let settings = app_handle.state::<SettingsState>().get_blocking();
        (settings.aria2_rpc_enabled, settings.aria2_rpc_port)
    };

    if !enabled {
        ARIA2_RPC_RUNNING.store(false, Ordering::Relaxed);
        return;
    }

    let bind_port = if port == 0 { 16800 } else { port };
    let listener = match TcpListener::bind(format!("127.0.0.1:{}", bind_port)).await {
        Ok(l) => {
            ACTIVE_ARIA2_RPC_PORT.store(bind_port, Ordering::Relaxed);
            ARIA2_RPC_RUNNING.store(true, Ordering::Relaxed);
            eprintln!("ZR Downloader: aria2 JSON-RPC server listening on 127.0.0.1:{}/jsonrpc", bind_port);
            l
        }
        Err(e) => {
            eprintln!("ZR Downloader: Could not bind aria2 JSON-RPC port {}: {}", bind_port, e);
            ARIA2_RPC_RUNNING.store(false, Ordering::Relaxed);
            return;
        }
    };

    loop {
        if let Ok((mut stream, _)) = listener.accept().await {
            let handle = app_handle.clone();

            tokio::spawn(async move {
                let read_result = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    let mut data = Vec::with_capacity(4096);
                    let mut chunk = [0u8; 4096];
                    let mut body_needed: Option<usize> = None;

                    loop {
                        let n = stream.read(&mut chunk).await.ok()?;
                        if n == 0 {
                            break;
                        }
                        data.extend_from_slice(&chunk[..n]);
                        if data.len() > 1024 * 1024 {
                            return None;
                        }
                        if body_needed.is_none() {
                            if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                                let head_str = String::from_utf8_lossy(&data[..pos]);
                                let content_len = extract_header(&head_str, "content-length")
                                    .and_then(|v| v.parse::<usize>().ok())
                                    .unwrap_or(0);
                                if content_len > 1024 * 1024 {
                                    return None;
                                }
                                let body_so_far = data.len() - (pos + 4);
                                if body_so_far >= content_len {
                                    break;
                                }
                                body_needed = Some(pos + 4 + content_len);
                            }
                        } else if let Some(target_len) = body_needed {
                            if data.len() >= target_len {
                                break;
                            }
                        }
                    }
                    Some(data)
                })
                .await;

                let data = match read_result {
                    Ok(Some(d)) if !d.is_empty() => d,
                    _ => return,
                };

                let (head_bytes, body_bytes) =
                    match data.windows(4).position(|w| w == b"\r\n\r\n") {
                        Some(pos) => (&data[..pos], &data[pos + 4..]),
                        None => (data.as_slice(), &[][..]),
                    };

                let head_str = String::from_utf8_lossy(head_bytes);
                let first_line = head_str.lines().next().unwrap_or("");
                let method = first_line.split_whitespace().next().unwrap_or("GET");
                let origin = extract_header(&head_str, "origin");
                let allowed_origin = is_allowed_rpc_origin(origin);

                if method.eq_ignore_ascii_case("OPTIONS") {
                    if allowed_origin {
                        let resp = format!(
                            "HTTP/1.1 204 No Content\r\n\
Access-Control-Allow-Origin: {}\r\n\
Access-Control-Allow-Methods: POST, GET, OPTIONS\r\n\
Access-Control-Allow-Headers: Content-Type, Authorization, X-Requested-With\r\n\
Vary: Origin\r\n\
Content-Length: 0\r\n\
Connection: close\r\n\r\n",
                            origin.unwrap_or("")
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else {
                        let _ = stream
                            .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                            .await;
                    }
                    return;
                }

                let current_settings = handle.state::<SettingsState>().get_blocking();
                if !current_settings.aria2_rpc_enabled {
                    let body = r#"{"jsonrpc":"2.0","id":null,"error":{"code":1,"message":"aria2 RPC disabled"}}"#;
                    let resp = format!(
                        "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    return;
                }

                let full_body = String::from_utf8_lossy(body_bytes);
                let resp_val =
                    handle_rpc_body(&handle, &full_body, &current_settings.aria2_rpc_token).await;
                let resp_str = serde_json::to_string(&resp_val).unwrap_or_else(|_| "{}".to_string());

                let cors_header = if allowed_origin {
                    format!(
                        "Access-Control-Allow-Origin: {}\r\nVary: Origin\r\n",
                        origin.unwrap_or("")
                    )
                } else {
                    String::new()
                };

                let resp_headers = format!(
                    "HTTP/1.1 200 OK\r\n\
Content-Type: application/json\r\n\
{}Content-Length: {}\r\n\
Connection: close\r\n\r\n",
                    cors_header,
                    resp_str.len()
                );

                let _ = stream.write_all(resp_headers.as_bytes()).await;
                let _ = stream.write_all(resp_str.as_bytes()).await;
                let _ = stream.flush().await;
            });
        }
    }
}

async fn handle_rpc_body(app: &AppHandle, body_str: &str, expected_token: &str) -> Value {
    // Support batch requests
    if let Ok(batch) = serde_json::from_str::<Vec<JsonRpcRequest>>(body_str) {
        let mut responses = Vec::new();
        for req in batch {
            responses.push(process_single_rpc(app, req, expected_token).await);
        }
        return Value::Array(responses);
    }

    if let Ok(req) = serde_json::from_str::<JsonRpcRequest>(body_str) {
        return process_single_rpc(app, req, expected_token).await;
    }

    json!({
        "jsonrpc": "2.0",
        "id": null,
        "error": {
            "code": -32700,
            "message": "Parse error"
        }
    })
}

async fn collect_all_tasks(app: &AppHandle) -> Vec<crate::downloader::DownloadTask> {
    let mut map: HashMap<String, crate::downloader::DownloadTask> = HashMap::new();
    let engine = app.state::<EngineState>();
    {
        let http_tasks = engine.tasks.read().await;
        for (id, t) in http_tasks.iter() {
            map.insert(id.clone(), t.clone());
        }
    }
    let dl_state = app.state::<DownloadState>();
    {
        let media_tasks = dl_state.tasks.lock().unwrap();
        for (id, t) in media_tasks.iter() {
            map.insert(id.clone(), t.clone());
        }
    }
    map.into_values().collect()
}

async fn process_single_rpc(app: &AppHandle, req: JsonRpcRequest, expected_token: &str) -> Value {
    let req_id = req.id.clone().unwrap_or(Value::Null);

    let mut params = req.params;
    let mut has_token = false;
    if !params.is_empty() {
        if let Some(first_str) = params[0].as_str() {
            if let Some(tok) = first_str.strip_prefix("token:") {
                has_token = true;
                if expected_token.is_empty() || tok != expected_token {
                    return json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": { "code": 1, "message": "Unauthorized" }
                    });
                }
                params.remove(0);
            }
        }
    }

    if !has_token {
        return json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": { "code": 1, "message": "Unauthorized" }
        });
    }

    match req.method.as_str() {
        "system.listMethods" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": [
                "aria2.addUri",
                "aria2.pause",
                "aria2.unpause",
                "aria2.remove",
                "aria2.tellStatus",
                "aria2.tellActive",
                "aria2.tellWaiting",
                "aria2.tellStopped",
                "aria2.getGlobalStat",
                "aria2.getVersion",
                "system.listMethods"
            ]
        }),

        "aria2.getVersion" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "version": "1.36.0-zr",
                "enabledFeatures": ["BitTorrent", "GZip", "HTTPS", "MessageDigest", "Async DNS"]
            }
        }),

        "aria2.getGlobalStat" => {
            let tasks = collect_all_tasks(app).await;
            let mut active_count = 0;
            let mut waiting_count = 0;
            let mut stopped_count = 0;
            let mut total_speed = 0u64;

            for t in &tasks {
                match t.status.as_str() {
                    "downloading" | "assembling" | "connecting" => {
                        active_count += 1;
                        total_speed += t.speed_bps;
                    }
                    "paused" | "queued" | "interrupted" => waiting_count += 1,
                    _ => stopped_count += 1,
                }
            }

            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "downloadSpeed": total_speed.to_string(),
                    "uploadSpeed": "0",
                    "numActive": active_count.to_string(),
                    "numWaiting": waiting_count.to_string(),
                    "numStopped": stopped_count.to_string()
                }
            })
        }

        "aria2.addUri" => {
            // params: [ [uris], options? ]
            if params.is_empty() {
                return json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32602, "message": "Invalid params" }
                });
            }

            let uris: Vec<String> = params[0]
                .as_array()
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();

            if uris.is_empty() {
                return json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32602, "message": "No URI supplied" }
                });
            }

            let first_url = &uris[0];
            let unwrapped_url = crate::url_utils::unwrap_custom_url_scheme(first_url);

            let options = params.get(1).and_then(|v| v.as_object());
            let out_name = options
                .and_then(|o| o.get("out"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let dir = options
                .and_then(|o| o.get("dir"))
                .and_then(|v| v.as_str())
                .map(String::from);

            let mut headers_map: HashMap<String, String> = options
                .and_then(|o| o.get("header"))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    let mut hm = HashMap::new();
                    for h in arr.iter().filter_map(|v| v.as_str()) {
                        if let Some((k, v)) = h.split_once(':') {
                            hm.insert(k.trim().to_string(), v.trim().to_string());
                        }
                    }
                    hm
                })
                .unwrap_or_default();

            if let Some(ref_val) = options.and_then(|o| o.get("referer")).and_then(|v| v.as_str()) {
                if !ref_val.trim().is_empty() {
                    headers_map
                        .entry("Referer".to_string())
                        .or_insert_with(|| ref_val.trim().to_string());
                }
            }
            if let Some(ua_val) = options
                .and_then(|o| o.get("user-agent"))
                .and_then(|v| v.as_str())
            {
                if !ua_val.trim().is_empty() {
                    headers_map
                        .entry("User-Agent".to_string())
                        .or_insert_with(|| ua_val.trim().to_string());
                }
            }
            let custom_headers = if headers_map.is_empty() {
                None
            } else {
                Some(headers_map)
            };

            // Start HTTP download
            let engine = app.state::<EngineState>();
            let settings = app.state::<SettingsState>();
            let start_res = crate::start_http_download_inner(
                app,
                &engine,
                &settings,
                unwrapped_url,
                out_name.to_string(),
                dir,
                custom_headers,
            )
            .await;

            match start_res {
                Ok(task) => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": task.id
                }),
                Err(e) => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": 1, "message": e }
                }),
            }
        }

        "aria2.pause" => {
            let gid = params.first().and_then(|v| v.as_str()).unwrap_or("");
            let _ = crate::rpc_pause_download(app, gid).await;
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": gid
            })
        }

        "aria2.unpause" => {
            let gid = params.first().and_then(|v| v.as_str()).unwrap_or("");
            let _ = crate::rpc_resume_download(app, gid).await;
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": gid
            })
        }

        "aria2.remove" => {
            let gid = params.first().and_then(|v| v.as_str()).unwrap_or("");
            let _ = crate::rpc_remove_download(app, gid).await;
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": gid
            })
        }

        "aria2.tellStatus" => {
            let gid = params.first().and_then(|v| v.as_str()).unwrap_or("");
            let tasks = collect_all_tasks(app).await;

            if let Some(t) = tasks.iter().find(|t| t.id == gid) {
                let status_val = task_to_aria2_status(t);
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": status_val
                })
            } else {
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": 1, "message": format!("GID {} not found", gid) }
                })
            }
        }

        "aria2.tellActive" => {
            let tasks = collect_all_tasks(app).await;
            let list: Vec<Value> = tasks
                .iter()
                .filter(|t| matches!(t.status.as_str(), "downloading" | "assembling" | "connecting"))
                .map(task_to_aria2_status)
                .collect();

            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": list
            })
        }

        "aria2.tellWaiting" => {
            let tasks = collect_all_tasks(app).await;
            let list: Vec<Value> = tasks
                .iter()
                .filter(|t| matches!(t.status.as_str(), "paused" | "queued" | "interrupted"))
                .map(task_to_aria2_status)
                .collect();

            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": list
            })
        }

        "aria2.tellStopped" => {
            let tasks = collect_all_tasks(app).await;
            let list: Vec<Value> = tasks
                .iter()
                .filter(|t| {
                    matches!(
                        t.status.as_str(),
                        "completed" | "completed_with_warning" | "error" | "cancelled"
                    )
                })
                .map(task_to_aria2_status)
                .collect();

            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": list
            })
        }

        _ => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {
                "code": -32601,
                "message": format!("Method '{}' not found", req.method)
            }
        }),
    }
}

fn task_to_aria2_status(t: &crate::downloader::DownloadTask) -> Value {
    let aria_status = match t.status.as_str() {
        "downloading" | "assembling" | "connecting" => "active",
        "paused" | "interrupted" => "paused",
        "queued" => "waiting",
        "completed" | "completed_with_warning" => "complete",
        _ => "error",
    };

    json!({
        "gid": t.id,
        "status": aria_status,
        "totalLength": t.total_bytes.to_string(),
        "completedLength": t.downloaded_bytes.to_string(),
        "downloadSpeed": if t.status == "downloading" { t.speed_bps.to_string() } else { "0".to_string() },
        "uploadSpeed": "0",
        "dir": t.save_path,
        "files": [
            {
                "index": "1",
                "path": t.save_path,
                "length": t.total_bytes.to_string(),
                "completedLength": t.downloaded_bytes.to_string(),
                "selected": "true",
                "uris": [
                    {
                        "uri": t.url,
                        "status": "used"
                    }
                ]
            }
        ]
    })
}
