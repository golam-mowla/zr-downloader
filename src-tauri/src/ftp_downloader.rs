use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use suppaftp::types::FileType;
use suppaftp::AsyncFtpStream;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::broadcast;

use crate::downloader::{
    self, format_eta, format_speed, ActiveDownloadControl, DownloadTask, EngineState, UrlMetadata,
};
use crate::settings::TokenBucketLimiter;

pub struct FtpUrlParts {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub path: String,
    pub filename: String,
}

pub fn parse_ftp_url(raw: &str) -> Result<FtpUrlParts, String> {
    let clean = raw.trim();
    if !clean.to_ascii_lowercase().starts_with("ftp://") {
        return Err("Not an FTP URL".to_string());
    }

    if let Ok(parsed) = reqwest::Url::parse(clean) {
        if let Some(host_str) = parsed.host_str() {
            let username = if parsed.username().is_empty() {
                "anonymous".to_string()
            } else {
                crate::decode_percent_encoded(parsed.username())
            };
            let password = match parsed.password() {
                Some(p) => crate::decode_percent_encoded(p),
                None if parsed.username().is_empty() => "anonymous@".to_string(),
                None => String::new(),
            };
            let port = parsed.port().unwrap_or(21);
            let path_str = if parsed.path().is_empty() {
                "/".to_string()
            } else {
                crate::decode_percent_encoded(parsed.path())
            };
            let filename = path_str
                .split('/')
                .filter(|s| !s.is_empty())
                .last()
                .unwrap_or("download.bin")
                .to_string();
            return Ok(FtpUrlParts {
                host: host_str.to_string(),
                port,
                username,
                password,
                path: path_str,
                filename: downloader::sanitize_filename(&filename),
            });
        }
    }

    Err("Invalid FTP URL".to_string())
}

fn ftp_socket_addr(parts: &FtpUrlParts) -> String {
    if parts.host.contains(':') && !parts.host.starts_with('[') {
        format!("[{}]:{}", parts.host, parts.port)
    } else {
        format!("{}:{}", parts.host, parts.port)
    }
}

const FTP_TIMEOUT: Duration = Duration::from_secs(30);

async fn timed<T, E: std::fmt::Display>(
    what: &str,
    fut: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, String> {
    tokio::time::timeout(FTP_TIMEOUT, fut)
        .await
        .map_err(|_| format!("FTP {} timed out", what))?
        .map_err(|e| format!("FTP {} failed: {}", what, e))
}

pub async fn probe_ftp_url(url: &str) -> Result<UrlMetadata, String> {
    let parts = parse_ftp_url(url)?;
    let addr = ftp_socket_addr(&parts);

    let mut stream = timed("connection", AsyncFtpStream::connect(&addr)).await?;
    timed("login", stream.login(&parts.username, &parts.password)).await?;

    let size = stream.size(&parts.path).await.ok().map(|s| s as u64);
    let _ = stream.quit().await;

    let category = downloader::detect_category(&parts.filename);

    Ok(UrlMetadata {
        url: url.to_string(),
        filename: parts.filename,
        total_size: size,
        supports_ranges: size.is_some(),
        content_type: None,
        category,
        last_modified: None,
    })
}

/// Downloads into `<dest>.zrpart`, resuming from its current length with REST when possible,
/// and renames to `dest` only after server transfer confirmation and size verification.
async fn ftp_transfer(
    parts: &FtpUrlParts,
    dest: &Path,
    limiters: &[TokenBucketLimiter],
    mut cancel_rx: Option<&mut broadcast::Receiver<()>>,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<u64, String> {
    let addr = ftp_socket_addr(parts);
    let mut stream = timed("connection", AsyncFtpStream::connect(&addr)).await?;
    timed("login", stream.login(&parts.username, &parts.password)).await?;
    timed("binary mode", stream.transfer_type(FileType::Binary)).await?;
    let total = stream.size(&parts.path).await.map(|s| s as u64).unwrap_or(0);

    let part_path = PathBuf::from(format!("{}.zrpart", dest.display()));
    let mut offset = tokio::fs::metadata(&part_path).await.map(|m| m.len()).unwrap_or(0);
    if total == 0 || offset > total {
        offset = 0;
    }
    if offset > 0
        && offset < total
        && timed("resume", stream.resume_transfer(offset as usize)).await.is_err()
    {
        offset = 0;
    }

    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(&part_path)
        .await
        .map_err(|e| format!("Failed to create destination file: {}", e))?;
    file.set_len(offset).await.map_err(|e| e.to_string())?;
    file.seek(std::io::SeekFrom::Start(offset))
        .await
        .map_err(|e| e.to_string())?;
    let mut downloaded = offset;

    if total == 0 || offset < total {
        let mut data = timed("download request", stream.retr_as_stream(&parts.path)).await?;
        let mut chunk = [0u8; 32768];
        loop {
            let read_fut = timed("transfer", futures_util::AsyncReadExt::read(&mut data, &mut chunk));
            let n = if let Some(ref mut rx) = cancel_rx {
                tokio::select! {
                    _ = rx.recv() => {
                        let _ = file.flush().await;
                        let _ = stream.quit().await;
                        return Err("Cancelled".to_string());
                    }
                    r = read_fut => r?,
                }
            } else {
                read_fut.await?
            };
            if n == 0 {
                break;
            }
            file.write_all(&chunk[..n])
                .await
                .map_err(|e| format!("Write failed: {}", e))?;
            downloaded += n as u64;
            for l in limiters {
                if let Some(ref mut rx) = cancel_rx {
                    tokio::select! {
                        _ = rx.recv() => {
                            let _ = file.flush().await;
                            let _ = stream.quit().await;
                            return Err("Cancelled".to_string());
                        }
                        _ = l.consume(n as u64) => {}
                    }
                } else {
                    l.consume(n as u64).await;
                }
            }
            on_progress(downloaded, total);
        }
        file.flush().await.map_err(|e| format!("Write failed: {}", e))?;
        timed("transfer confirmation", stream.finalize_retr_stream(data)).await?;
    }
    drop(file);
    let _ = stream.quit().await;

    if total > 0 && downloaded != total {
        return Err(format!(
            "Incomplete download: received {} of {} bytes. Press Resume.",
            downloaded, total
        ));
    }
    tokio::fs::rename(&part_path, dest)
        .await
        .map_err(|e| format!("Could not save the file: {}", e))?;
    Ok(downloaded)
}

/// Runs an FTP task under `EngineState` so pause, cancel, queue, and error states behave like HTTP.
pub async fn execute_ftp_download(
    app: AppHandle,
    state: EngineState,
    task_id: String,
) -> Result<(), String> {
    let task_snapshot = {
        let tasks = state.tasks.read().await;
        tasks.get(&task_id).cloned().ok_or("Task not found")?
    };

    let (cancel_tx, mut cancel_rx) = broadcast::channel::<()>(8);
    let is_paused = Arc::new(AtomicBool::new(false));
    state.controls.write().await.insert(
        task_id.clone(),
        ActiveDownloadControl {
            cancel_sender: cancel_tx,
            is_paused: is_paused.clone(),
        },
    );

    let limiters = [
        state.global_limiter.clone(),
        state.get_task_limiter(&task_id, task_snapshot.speed_limit_kb).await,
    ];
    let parts = match parse_ftp_url(&task_snapshot.url) {
        Ok(p) => p,
        Err(e) => {
            state.controls.write().await.remove(&task_id);
            return Err(e);
        }
    };
    let dest = PathBuf::from(&task_snapshot.save_path);
    if let Some(parent) = dest.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }

    let (tx, mut rx) = tokio::sync::watch::channel((0u64, task_snapshot.total_bytes));
    let transfer = ftp_transfer(&parts, &dest, &limiters, Some(&mut cancel_rx), move |done, total| {
        let _ = tx.send((done, total));
    });
    tokio::pin!(transfer);

    let mut tick = tokio::time::interval(Duration::from_millis(500));
    let mut last_bytes: Option<u64> = None;
    let result = loop {
        tokio::select! {
            r = &mut transfer => break r,
            _ = tick.tick() => {
                let (done, total) = *rx.borrow_and_update();
                if done == 0 { continue; }
                let speed = last_bytes.map_or(0, |l| done.saturating_sub(l) * 2);
                last_bytes = Some(done);
                let mut tasks = state.tasks.write().await;
                if let Some(t) = tasks.get_mut(&task_id) {
                    if t.status != "downloading" { continue; }
                    t.downloaded_bytes = done;
                    if total > 0 {
                        t.total_bytes = total;
                    }
                    t.percent = if total > 0 {
                        ((done as f64 / total as f64) * 100.0).min(99.0)
                    } else {
                        0.0
                    };
                    t.speed_bps = speed;
                    t.speed_formatted = format_speed(speed);
                    t.eta_formatted = if speed > 0 && total > done {
                        format_eta((total - done) / speed)
                    } else {
                        "--".to_string()
                    };
                    let _ = app.emit("download-progress", t.clone());
                }
            }
        }
    };

    state.controls.write().await.remove(&task_id);

    match result {
        Ok(size) => {
            let mut tasks = state.tasks.write().await;
            if let Some(t) = tasks.get_mut(&task_id) {
                t.downloaded_bytes = size;
                t.total_bytes = size;
                t.percent = 100.0;
                t.speed_bps = 0;
                t.speed_formatted = "Done".to_string();
                t.eta_formatted = "0s".to_string();
                t.status = "completed".to_string();
                let _ = app.emit("download-complete", t.clone());
                let _ = app.emit("download-progress", t.clone());
            }
            drop(tasks);
            crate::spawn_save_all_tasks(&app);
            crate::queue::kick_queue(app);
            Ok(())
        }
        Err(err) => {
            let paused = is_paused.load(Ordering::Relaxed);
            if paused || err == "Cancelled" {
                let mut tasks = state.tasks.write().await;
                if let Some(t) = tasks.get_mut(&task_id) {
                    if t.status != "cancelled" {
                        t.status = "paused".to_string();
                    }
                    t.speed_bps = 0;
                    t.speed_formatted = "0 B/s".to_string();
                    t.eta_formatted = "--".to_string();
                    let _ = app.emit("download-progress", t.clone());
                }
                drop(tasks);
                crate::spawn_save_all_tasks(&app);
                crate::queue::kick_queue(app);
                return Ok(());
            }
            let mut tasks = state.tasks.write().await;
            if let Some(t) = tasks.get_mut(&task_id) {
                t.status = "error".to_string();
                t.speed_bps = 0;
                t.speed_formatted = "0 B/s".to_string();
                t.eta_formatted = "--".to_string();
                t.error_message = Some(err.clone());
                t.error_log = vec![err.clone()];
                crate::append_failure_log(&app, &task_id, &t.filename, &t.url, &err, &t.error_log);
                let _ = app.emit(
                    "download-error",
                    serde_json::json!({ "id": task_id, "error": err, "errorLog": t.error_log }),
                );
                let _ = app.emit("download-progress", t.clone());
            }
            drop(tasks);
            crate::spawn_save_all_tasks(&app);
            crate::queue::kick_queue(app);
            Err(err)
        }
    }
}

pub async fn download_ftp_task(
    app: AppHandle,
    task: DownloadTask,
    _cancel_flag: Arc<AtomicBool>,
) -> Result<(), String> {
    let state = app.state::<EngineState>().inner().clone();
    execute_ftp_download(app, state, task.id).await
}

#[cfg(test)]
mod transfer_tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::net::TcpListener;

    /// Minimal FTP server. `cut` closes the data connection early to simulate a network drop.
    async fn server(body: &'static [u8], cut: Option<usize>) -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            let (r, mut w) = s.into_split();
            let mut lines = BufReader::new(r).lines();
            w.write_all(b"220 hi\r\n").await.unwrap();
            let (mut data, mut rest) = (None, 0usize);
            while let Ok(Some(line)) = lines.next_line().await {
                let cmd = line.split(' ').next().unwrap_or("").to_string();
                let reply = match cmd.as_str() {
                    "USER" => "331 ok".to_string(),
                    "PASS" => "230 ok".to_string(),
                    "TYPE" => "200 ok".to_string(),
                    "SIZE" => format!("213 {}", body.len()),
                    "REST" => {
                        rest = line[5..].trim().parse().unwrap();
                        "350 ok".to_string()
                    }
                    "PASV" => {
                        let d = TcpListener::bind("127.0.0.1:0").await.unwrap();
                        let p = d.local_addr().unwrap().port();
                        data = Some(d);
                        format!("227 (127,0,0,1,{},{})", p / 256, p % 256)
                    }
                    "RETR" => {
                        w.write_all(b"150 ok\r\n").await.unwrap();
                        let (mut c, _) = data.take().unwrap().accept().await.unwrap();
                        c.write_all(&body[rest..cut.unwrap_or(body.len())]).await.unwrap();
                        c.shutdown().await.unwrap();
                        "226 done".to_string()
                    }
                    _ => "221 bye".to_string(),
                };
                w.write_all(format!("{}\r\n", reply).as_bytes()).await.unwrap();
            }
        });
        port
    }

    #[tokio::test]
    async fn interrupted_download_is_not_completed_and_then_resumes() {
        const BODY: &[u8] = b"0123456789abcdefghij";
        let dir = std::env::temp_dir().join(format!("zr_ftp_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("f.bin");

        let url = format!("ftp://127.0.0.1:{}/f.bin", server(BODY, Some(7)).await);
        let first = ftp_transfer(&parse_ftp_url(&url).unwrap(), &dest, &[], None, |_, _| {}).await;
        assert!(first.is_err());
        assert!(!dest.exists());

        let url = format!("ftp://127.0.0.1:{}/f.bin", server(BODY, None).await);
        let size = ftp_transfer(&parse_ftp_url(&url).unwrap(), &dest, &[], None, |_, _| {}).await.unwrap();
        assert_eq!(size, BODY.len() as u64);
        assert_eq!(std::fs::read(&dest).unwrap(), BODY);
        let _ = std::fs::remove_dir_all(dir);
    }
}
