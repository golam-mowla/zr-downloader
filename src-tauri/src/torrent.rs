// ZR Downloader - BitTorrent Engine
// High-performance asynchronous BitTorrent client powered by librqbit Api facade
// 100% clean-room Apache-2.0 implementation with qBittorrent-level features

use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::RwLock;

use librqbit::api::{Api, TorrentDetailsResponse, TorrentIdOrHash};
use librqbit::http_api_types::{PeerStatsFilter, PeerStatsSnapshot};
use librqbit::{
    AddTorrent, AddTorrentOptions, ConnectionOptions, DhtSessionConfig, ListenerMode,
    ListenerOptions, PeerConnectionOptions, Session, SessionOptions, TorrentStatsState,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::downloader::{DownloadTask, EngineState};
use crate::settings::SettingsState;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddTorrentRequest {
    pub source: String, // Magnet URI, HTTP URL, or local file path to .torrent
    #[serde(alias = "save_folder")]
    pub save_folder: Option<String>,
    #[serde(alias = "selected_files")]
    pub selected_files: Option<Vec<usize>>,
    pub paused: Option<bool>,
    #[serde(default)]
    pub sequential: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TorrentPiecesInfo {
    pub total_pieces: u32,
    pub pieces_bitfield: String, // hex of have pieces
    pub have_pieces: u32,
}

pub struct TorrentState {
    pub api: Arc<RwLock<Option<Api>>>,
}

impl Default for TorrentState {
    fn default() -> Self {
        Self {
            api: Arc::new(RwLock::new(None)),
        }
    }
}

pub const TOP_TRACKER_URLS: &[&str] = &[
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://explodie.org:6969/announce",
    "udp://tracker.openbittorrent.com:6969/announce",
    "udp://tracker.cyberia.is:6969/announce",
    "udp://p4p.arenabg.com:1337/announce",
    "http://tracker.openbittorrent.com:80/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://tracker.dler.org:6969/announce",
    "udp://tracker.moeking.me:6969/announce",
    "udp://tracker.coppersurfer.tk:6969/announce",
    "udp://9.rarbg.to:2920/announce",
    "udp://tracker.pirateparty.gr:6969/announce",
    "udp://tracker.leechers-paradise.org:6969/announce",
    "udp://ipv4.tracker.harry.lu:80/announce",
    "udp://valakas.rollo.cc:6969/announce",
    "udp://tracker.zerobytes.xyz:1337/announce",
    "udp://tracker.fnix.net:6969/announce",
];

pub async fn get_or_init_torrent_api(
    state: &TorrentState,
    default_dir: Option<String>,
    proxy_url: Option<String>,
) -> Result<Api, String> {
    let mut guard = state.api.write().await;
    if let Some(ref api) = *guard {
        return Ok(api.clone());
    }

    let download_dir = if let Some(d) = default_dir.filter(|s| !s.trim().is_empty()) {
        PathBuf::from(d)
    } else if let Ok(user_profile) = std::env::var("USERPROFILE") {
        PathBuf::from(user_profile).join("Downloads")
    } else if let Ok(home) = std::env::var("HOME") {
        PathBuf::from(home).join("Downloads")
    } else {
        std::env::temp_dir()
    };

    let listen_opts = ListenerOptions {
        mode: ListenerMode::TcpAndUtp,
        listen_addr: (std::net::Ipv4Addr::UNSPECIFIED, 0).into(),
        enable_upnp_port_forwarding: true,
        ..Default::default()
    };

    let mut default_trackers = std::collections::HashSet::new();
    for &t in TOP_TRACKER_URLS {
        if let Ok(u) = reqwest::Url::parse(t) {
            default_trackers.insert(u);
        }
    }

    let dht_config = DhtSessionConfig {
        bootstrap_addrs: Some(vec![
            "router.bittorrent.com:6881".to_string(),
            "router.utorrent.com:6881".to_string(),
            "dht.transmissionbt.com:6881".to_string(),
            "dht.libtorrent.org:25401".to_string(),
            "dht.aelitis.com:6881".to_string(),
        ]),
        port: None,
        persistence: None,
    };

    let peer_opts = PeerConnectionOptions {
        connect_timeout: Some(std::time::Duration::from_secs(4)),
        read_write_timeout: Some(std::time::Duration::from_secs(10)),
        keep_alive_interval: Some(std::time::Duration::from_secs(30)),
        max_request_window: Some(256),
    };

    let conn_opts = ConnectionOptions {
        enable_tcp: true,
        proxy_url,
        peer_opts: Some(peer_opts.clone()),
    };

    let session_opts = SessionOptions {
        fastresume: true,
        listen: Some(listen_opts),
        connect: Some(conn_opts),
        dht: Some(dht_config),
        trackers: default_trackers,
        peer_limit: Some(300),
        client_name_and_version: Some(format!("ZR Downloader {}", env!("CARGO_PKG_VERSION"))),
        ..Default::default()
    };

    let session = Session::new_with_opts(download_dir, session_opts)
        .await
        .map_err(|e| format!("Failed to create BitTorrent session: {}", e))?;

    let api = Api::new(session, None);
    *guard = Some(api.clone());
    Ok(api)
}

fn spawn_torrent_poller(
    app_clone: AppHandle,
    api_clone: Api,
    engine_state: EngineState,
    id_or_hash: TorrentIdOrHash,
    info_hash: String,
) {
    tokio::spawn(async move {
        let mut last_paused_emitted = false;
        loop {
            tokio::time::sleep(tokio::time::Duration::from_millis(800)).await;

            {
                let tasks = engine_state.tasks.read().await;
                if !tasks.contains_key(&info_hash) {
                    break;
                }
            }

            let current_details = match api_clone.api_torrent_details(id_or_hash) {
                Ok(d) => d,
                Err(_) => break,
            };

            let stats_opt = api_clone.api_stats_v1(id_or_hash).ok();
            let stats = stats_opt.as_ref();
            let live = stats.and_then(|s| s.live.as_ref());

            let downloaded = stats.map(|s| s.progress_bytes).unwrap_or(0);
            let mut total = stats.map(|s| s.total_bytes).unwrap_or(0);
            if total == 0 {
                total = current_details
                    .files
                    .as_ref()
                    .map(|files| files.iter().map(|f| f.length).sum())
                    .unwrap_or(0);
            }

            let down_speed = live
                .map(|l| l.download_speed.mbps * 1024.0 * 1024.0 / 8.0)
                .unwrap_or(0.0) as u64;
            let up_speed = live
                .map(|l| l.upload_speed.mbps * 1024.0 * 1024.0 / 8.0)
                .unwrap_or(0.0) as u64;

            let live_peers = live.map(|l| l.snapshot.peer_stats.live).unwrap_or(0);
            let live_seeders = live.map(|l| l.snapshot.peer_stats.live_seeders).unwrap_or(0);
            let total_seen = live.map(|l| l.snapshot.peer_stats.seen).unwrap_or(0);

            let pct = if total > 0 {
                ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            };

            let is_paused = matches!(
                stats.map(|s| &s.state),
                Some(TorrentStatsState::Paused | TorrentStatsState::Initializing { paused: true })
            );
            let status = if is_paused {
                "paused"
            } else if pct >= 100.0 {
                "seeding"
            } else if down_speed > 0 || live_peers > 0 {
                "downloading"
            } else {
                "connecting"
            };

            if is_paused && last_paused_emitted {
                tokio::time::sleep(tokio::time::Duration::from_millis(1200)).await;
                continue;
            }
            last_paused_emitted = is_paused;

            let eta_str = if down_speed > 0 && total > downloaded {
                format_eta((total - downloaded) / down_speed)
            } else {
                "--".to_string()
            };

            let resolved_name = current_details
                .name
                .clone()
                .filter(|n| !n.trim().is_empty());

            {
                let mut tasks = engine_state.tasks.write().await;
                if let Some(t) = tasks.get_mut(&info_hash) {
                    if let Some(ref rn) = resolved_name {
                        t.filename = rn.clone();
                    }
                    t.downloaded_bytes = downloaded;
                    if total > 0 {
                        t.total_bytes = total;
                    }
                    t.percent = pct;
                    t.speed_bps = down_speed;
                    t.speed_formatted = format!("{}/s", format_bytes(down_speed));
                    t.eta_formatted = eta_str.clone();
                    t.status = status.to_string();
                }
            }

            let _ = app_clone.emit(
                "download-progress",
                serde_json::json!({
                    "id": info_hash.clone(),
                    "filename": resolved_name,
                    "percent": pct,
                    "text": format!("{:.1}% of {}", pct, format_bytes(total)),
                    "speed": format!("{}/s", format_bytes(down_speed)),
                    "speed_formatted": format!("{}/s", format_bytes(down_speed)),
                    "up_speed": format!("{}/s", format_bytes(up_speed)),
                    "up_speed_formatted": format!("{}/s", format_bytes(up_speed)),
                    "eta": eta_str.clone(),
                    "eta_formatted": eta_str,
                    "total_bytes": total,
                    "downloaded_bytes": downloaded,
                    "status": status,
                    "category": "torrents",
                    "peers": live_peers,
                    "seeders": live_seeders,
                    "total_peers": total_seen,
                }),
            );
        }
    });
}

fn clean_torrent_source(raw: &str) -> String {
    let mut clean_source = raw.trim().to_string();
    if clean_source.starts_with("@[") && clean_source.ends_with(']') {
        clean_source = clean_source[2..clean_source.len() - 1].trim().to_string();
    }
    clean_source
        .trim_matches(|c| c == '"' || c == '\'' || c == '`' || c == '[' || c == ']')
        .trim()
        .to_string()
}

async fn build_add_torrent(clean_source: &str) -> Result<AddTorrent<'static>, String> {
    if clean_source.starts_with("magnet:") {
        Ok(AddTorrent::from_url(clean_source.to_string()))
    } else if clean_source.starts_with("http://") || clean_source.starts_with("https://") {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .map_err(|e| e.to_string())?;
        let bytes = client
            .get(clean_source)
            .header(
                reqwest::header::USER_AGENT,
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            )
            .send()
            .await
            .map_err(|e| format!("Failed to fetch remote torrent file: {}", e))?
            .bytes()
            .await
            .map_err(|e| format!("Failed to read remote torrent file bytes: {}", e))?;
        Ok(AddTorrent::from_bytes(bytes.to_vec()))
    } else {
        let p = PathBuf::from(clean_source);
        if !p.exists() {
            return Err(format!("Torrent file does not exist: {}", clean_source));
        }
        let bytes =
            std::fs::read(&p).map_err(|e| format!("Failed to read torrent file: {}", e))?;
        Ok(AddTorrent::from_bytes(bytes))
    }
}

pub async fn restore_persisted_torrents(app: AppHandle) {
    let engine_state = app.state::<EngineState>().inner().clone();
    let torrent_tasks: Vec<DownloadTask> = {
        let tasks = engine_state.tasks.read().await;
        tasks
            .values()
            .filter(|t| t.category == "torrents" && !t.url.trim().is_empty())
            .cloned()
            .collect()
    };

    if torrent_tasks.is_empty() {
        return;
    }

    let settings_state = app.state::<SettingsState>();
    let app_settings = settings_state.get().await;
    let proxy_url = app_settings.effective_proxy_url();
    let default_dir = if !app_settings.default_download_dir.trim().is_empty() {
        Some(app_settings.default_download_dir.clone())
    } else {
        None
    };

    let torrent_state = app.state::<TorrentState>();
    let Ok(api) = get_or_init_torrent_api(&torrent_state, default_dir, proxy_url).await else {
        return;
    };

    for t in torrent_tasks {
        let clean_source = clean_torrent_source(&t.url);
        let Ok(add_torrent) = build_add_torrent(&clean_source).await else {
            continue;
        };
        let all_trackers: Vec<String> = TOP_TRACKER_URLS.iter().map(|&s| s.to_string()).collect();
        let add_opts = AddTorrentOptions {
            paused: true,
            output_folder: if !t.save_path.trim().is_empty() {
                Some(t.save_path.clone())
            } else {
                None
            },
            overwrite: true,
            peer_limit: Some(250),
            trackers: Some(all_trackers),
            ..Default::default()
        };
        if let Ok(resp) = api.api_add_torrent(add_torrent, Some(add_opts)).await {
            let id = resp.id.unwrap_or(0);
            let id_or_hash = TorrentIdOrHash::Id(id);
            spawn_torrent_poller(
                app.clone(),
                api.clone(),
                engine_state.clone(),
                id_or_hash,
                t.id.clone(),
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Command 1: Add Torrent (via Magnet link or .torrent file bytes)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn add_torrent(
    app: AppHandle,
    state: State<'_, TorrentState>,
    engine_state: State<'_, EngineState>,
    settings_state: State<'_, SettingsState>,
    request: AddTorrentRequest,
) -> Result<TorrentDetailsResponse, String> {
    let app_settings = settings_state.get().await;
    let proxy_url = app_settings.effective_proxy_url();
    let default_dir = request
        .save_folder
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            let d = app_settings.default_download_dir.trim();
            if d.is_empty() {
                None
            } else {
                Some(d.to_string())
            }
        });
    let api = get_or_init_torrent_api(&state, default_dir.clone(), proxy_url).await?;

    let clean_source = clean_torrent_source(&request.source);
    let add_torrent = build_add_torrent(&clean_source).await?;

    let all_trackers: Vec<String> = TOP_TRACKER_URLS.iter().map(|&s| s.to_string()).collect();
    let _sequential = request.sequential.unwrap_or(false);
    let add_opts = AddTorrentOptions {
        paused: request.paused.unwrap_or(false),
        output_folder: default_dir.clone(),
        only_files: request.selected_files.clone(),
        overwrite: true,
        peer_limit: Some(250),
        trackers: Some(all_trackers),
        peer_opts: Some(PeerConnectionOptions {
            connect_timeout: Some(std::time::Duration::from_secs(4)),
            read_write_timeout: Some(std::time::Duration::from_secs(10)),
            keep_alive_interval: Some(std::time::Duration::from_secs(30)),
            max_request_window: Some(256),
        }),
        ..Default::default()
    };

    let response = api
        .api_add_torrent(add_torrent, Some(add_opts))
        .await
        .map_err(|e| format!("Failed to add torrent: {}", e))?;

    let id = response.id.unwrap_or(0);
    let id_or_hash = TorrentIdOrHash::Id(id);
    let mut details = api
        .api_torrent_details(id_or_hash)
        .map_err(|e| format!("Failed to fetch torrent details: {}", e))?;
    if let Ok(st) = api.api_stats_v1(id_or_hash) {
        details.stats = Some(st);
    }

    let info_hash = details.info_hash.clone();
    let total_bytes: u64 = details
        .files
        .as_ref()
        .map(|files| files.iter().map(|f| f.length).sum())
        .unwrap_or(0);
    let display_name = details
        .name
        .clone()
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| "Torrent Download".to_string());
    let save_dir_str = default_dir.unwrap_or_else(crate::media::dirs_or_default_downloads);

    let persisted_task = DownloadTask {
        id: info_hash.clone(),
        url: clean_source,
        filename: display_name,
        save_path: save_dir_str,
        total_bytes,
        downloaded_bytes: 0,
        percent: 0.0,
        speed_bps: 0,
        speed_formatted: "Connecting to swarm...".to_string(),
        eta_formatted: "--".to_string(),
        status: if request.paused.unwrap_or(false) {
            "paused".to_string()
        } else {
            "downloading".to_string()
        },
        category: "torrents".to_string(),
        chunk_count: 1,
        is_resumable: true,
        created_at: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        queue_order: chrono::Utc::now().timestamp_millis(),
        ..Default::default()
    };

    {
        let mut tasks = engine_state.tasks.write().await;
        tasks.insert(info_hash.clone(), persisted_task);
    }
    crate::spawn_save_all_tasks(&app);

    spawn_torrent_poller(
        app,
        api,
        engine_state.inner().clone(),
        id_or_hash,
        info_hash,
    );

    Ok(details)
}

// ---------------------------------------------------------------------------
// Command 2: Get Torrent Details (General, Files, Piece stats)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_torrent_details(
    state: State<'_, TorrentState>,
    settings_state: State<'_, SettingsState>,
    id_or_hash: String,
) -> Result<TorrentDetailsResponse, String> {
    let proxy_url = settings_state.get().await.effective_proxy_url();
    let api = get_or_init_torrent_api(&state, None, proxy_url).await?;
    let target = TorrentIdOrHash::parse(&id_or_hash)
        .map_err(|e| format!("Invalid torrent ID/hash: {}", e))?;
    let mut details = api
        .api_torrent_details(target)
        .map_err(|e| format!("Failed to get details: {}", e))?;
    if let Ok(st) = api.api_stats_v1(target) {
        details.stats = Some(st);
    }
    Ok(details)
}

// ---------------------------------------------------------------------------
// Command 3: Pause Torrent
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn pause_torrent(
    app: AppHandle,
    state: State<'_, TorrentState>,
    engine_state: State<'_, EngineState>,
    settings_state: State<'_, SettingsState>,
    id_or_hash: String,
) -> Result<(), String> {
    let proxy_url = settings_state.get().await.effective_proxy_url();
    let api = get_or_init_torrent_api(&state, None, proxy_url).await?;
    let target = TorrentIdOrHash::parse(&id_or_hash)
        .map_err(|e| format!("Invalid torrent ID/hash: {}", e))?;
    let resolved_hash = api
        .api_torrent_details(target)
        .map(|d| d.info_hash)
        .unwrap_or_else(|_| id_or_hash.clone());
    api.api_torrent_action_pause(target)
        .await
        .map(|_| ())
        .map_err(|e| format!("Failed to pause torrent: {}", e))?;
    {
        let mut tasks = engine_state.tasks.write().await;
        if let Some(t) = tasks.get_mut(&resolved_hash) {
            t.status = "paused".to_string();
            t.speed_bps = 0;
            t.speed_formatted = "0 B/s".to_string();
            t.eta_formatted = "--".to_string();
            let _ = app.emit("download-progress", t.clone());
        }
    }
    crate::spawn_save_all_tasks(&app);
    Ok(())
}

// ---------------------------------------------------------------------------
// Command 4: Resume Torrent
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn resume_torrent(
    app: AppHandle,
    state: State<'_, TorrentState>,
    engine_state: State<'_, EngineState>,
    settings_state: State<'_, SettingsState>,
    id_or_hash: String,
) -> Result<(), String> {
    let proxy_url = settings_state.get().await.effective_proxy_url();
    let api = get_or_init_torrent_api(&state, None, proxy_url).await?;
    let target = TorrentIdOrHash::parse(&id_or_hash)
        .map_err(|e| format!("Invalid torrent ID/hash: {}", e))?;
    let resolved_hash = api
        .api_torrent_details(target)
        .map(|d| d.info_hash)
        .unwrap_or_else(|_| id_or_hash.clone());
    api.api_torrent_action_start(target)
        .await
        .map(|_| ())
        .map_err(|e| format!("Failed to resume torrent: {}", e))?;
    {
        let mut tasks = engine_state.tasks.write().await;
        if let Some(t) = tasks.get_mut(&resolved_hash) {
            t.status = "downloading".to_string();
            t.speed_formatted = "Connecting to swarm...".to_string();
            let _ = app.emit("download-progress", t.clone());
        }
    }
    crate::spawn_save_all_tasks(&app);
    Ok(())
}

// ---------------------------------------------------------------------------
// Command 5: Remove Torrent (Optionally delete files)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn remove_torrent(
    app: AppHandle,
    state: State<'_, TorrentState>,
    engine_state: State<'_, EngineState>,
    download_state: State<'_, crate::media::DownloadState>,
    settings_state: State<'_, SettingsState>,
    id_or_hash: String,
    delete_files: bool,
) -> Result<(), String> {
    let proxy_url = settings_state.get().await.effective_proxy_url();
    let api = get_or_init_torrent_api(&state, None, proxy_url).await?;
    let target = TorrentIdOrHash::parse(&id_or_hash)
        .map_err(|e| format!("Invalid torrent ID/hash: {}", e))?;
    let resolved_hash = api
        .api_torrent_details(target)
        .map(|d| d.info_hash)
        .unwrap_or_else(|_| id_or_hash.clone());
    if delete_files {
        api.api_torrent_action_delete(target)
            .await
            .map(|_| ())
            .map_err(|e| format!("Failed to delete torrent: {}", e))?;
    } else {
        api.api_torrent_action_forget(target)
            .await
            .map(|_| ())
            .map_err(|e| format!("Failed to forget torrent: {}", e))?;
    }
    {
        let mut tasks = engine_state.tasks.write().await;
        tasks.remove(&resolved_hash);
        tasks.remove(&id_or_hash);
    }
    crate::media::forget_task(&download_state, &resolved_hash);
    crate::save_all_tasks(&app).await;
    Ok(())
}

// ---------------------------------------------------------------------------
// Command 6: Get Connected Peers
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_torrent_peers(
    state: State<'_, TorrentState>,
    settings_state: State<'_, SettingsState>,
    id_or_hash: String,
) -> Result<PeerStatsSnapshot, String> {
    let proxy_url = settings_state.get().await.effective_proxy_url();
    let api = get_or_init_torrent_api(&state, None, proxy_url).await?;
    let target = TorrentIdOrHash::parse(&id_or_hash)
        .map_err(|e| format!("Invalid torrent ID/hash: {}", e))?;
    api.api_peer_stats(target, PeerStatsFilter::default())
        .map_err(|e| format!("Failed to get peer stats: {}", e))
}

// ---------------------------------------------------------------------------
// Command 7: Get Pieces Info for Visual Bar
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_torrent_pieces(
    state: State<'_, TorrentState>,
    settings_state: State<'_, SettingsState>,
    id_or_hash: String,
) -> Result<TorrentPiecesInfo, String> {
    let proxy_url = settings_state.get().await.effective_proxy_url();
    let api = get_or_init_torrent_api(&state, None, proxy_url).await?;
    let target = TorrentIdOrHash::parse(&id_or_hash)
        .map_err(|e| format!("Invalid torrent ID/hash: {}", e))?;
    let (bf, total) = api
        .api_dump_haves(target)
        .map_err(|e| format!("Failed to dump pieces: {}", e))?;

    let have_count = bf.count_ones() as u32;
    let hex_bitfield: String = bf
        .as_raw_slice()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect();

    Ok(TorrentPiecesInfo {
        total_pieces: total,
        pieces_bitfield: hex_bitfield,
        have_pieces: have_count,
    })
}

// ---------------------------------------------------------------------------
// Helper: Format bytes
// ---------------------------------------------------------------------------
fn format_bytes(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = KB * 1024;
    const GB: u64 = MB * 1024;
    if bytes >= GB {
        format!("{:.2} GB", bytes as f64 / GB as f64)
    } else if bytes >= MB {
        format!("{:.1} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.1} KB", bytes as f64 / KB as f64)
    } else {
        format!("{} B", bytes)
    }
}

fn format_eta(seconds: u64) -> String {
    if seconds >= 3600 {
        format!("{}h {}m", seconds / 3600, (seconds % 3600) / 60)
    } else if seconds >= 60 {
        format!("{}m {}s", seconds / 60, seconds % 60)
    } else {
        format!("{}s", seconds)
    }
}
