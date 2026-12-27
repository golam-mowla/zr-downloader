# Fixes in this build (resume / "restart from 0%" / low-disk mode)

## media.rs (yt-dlp / Kick / HLS path)
1. **Post-process failure no longer deletes the download.** When the merge / fix-up step fails,
   only the half-written ffmpeg `*.temp.*` output is removed. `.part`, `.ytdl`, `.part-Frag*` and
   `.f<id>.*` files are kept and the retry uses `--continue` + `--fixup warn` (no `--no-continue`,
   no `--force-overwrites`). Progress is no longer reset to 0%.
2. **Removed the stage 1 -> 2 escalation** (second delete-everything + full ffmpeg re-download).
   If the retry fails again, the files are kept (existing "completed with warning" path) or the
   task errors with data intact so Resume continues.
3. **HLS ffmpeg fallback only when nothing was downloaded yet.** Previously ANY failed HLS run
   (network blip, 403, ...) with no *finished* output file jumped to `--no-continue
   --force-overwrites` = restart at 0%, even at 99%.
4. **`postprocess_failed` requires a non-zero yt-dlp exit.** A harmless "Invalid data found"
   warning with exit code 0 used to trigger a restart.
5. **Stricter stem matching** (`name_matches_stem`): the next char after the stem must be a real
   boundary (`.`, end, or ` [id]`), so cleaning "Highlights" can't delete another task's
   "Highlights Day 2 [abc].mp4.part". `clean_partial_files` with an empty/short stem now deletes
   nothing (it used to wipe every partial file in the folder).
6. **Disk-space handling.** Detects "No space left on device" / low free space (Windows
   `GetDiskFreeSpaceExW`, Unix `df`), stops with a clear message, keeps all data, frees the ffmpeg
   temp file. Free space, press Resume.
7. **Removed `--skip-unavailable-fragments`** so missing fragments surface as an error / resume
   instead of silently producing a video with gaps.

## downloader.rs (direct HTTP, Low Disk Space mode)
8. Resume meta is written **atomically** (tmp file + rename).
9. Meta has a `clean` flag. After a crash / non-clean stop in low-disk mode, resume re-downloads the
   last 8 MB per segment, because progress counters run ahead of the 512 KB write buffer and
   could leave zero-filled gaps.

## Other
10. Android signing passwords can come from `ZR_KEYSTORE_PASSWORD` / `ZR_KEY_PASSWORD`
    (env or gradle property). The old default is kept as fallback so CI still builds.
    **Rotate the key and remove `release.keystore` from git history.**

## UI: Low Disk toggle greyed out where it can't work
11. In the Add Download dialog the Low Disk Space switch is now disabled (greyed, with an
    explanation) when the URL is HLS / m3u8 / DASH / Kick / Twitch / IVS, and the flag is never sent
    for them. Your saved preference is not changed. Backend (`is_hls_like_url` in media.rs) also never
    marks such tasks as low-disk. Preferences and the browser-extension popup now say it is for direct
    files only.

## Not changed (known limits)
* Low Disk Space mode still has no effect on HLS/Kick (yt-dlp always needs fragments + merge space).
* In low-disk mode the pre-allocated file still lives under the final name while downloading.
* Added unit tests: `cargo test resume_safety_tests` (in media.rs).

## Browser Extension → Desktop App Download Hand-off & Bridge Security (v3.7.0 / v1.2.44)

### A. Rust Backend (`src-tauri/src`)
1. **Settings Token Persistence (`settings.rs`)**:
   - `SettingsState::load_or_default()` now immediately writes the configuration to disk (atomic tmp + rename) whenever `settings.json` was missing, unparsable, or contained an empty `bridgePairToken`. This keeps the pairing token stable across app restarts.
2. **Single-Instance Forwarder Guard (`lib.rs`)**:
   - `run()` single-instance forwarders (for command-line arguments and `/focus`) now read the HTTP response with a 1.5s timeout and ONLY exit the process on HTTP 200. On HTTP 401 or network failure, the process does not exit, continuing normally to handle the link in-process.
3. **Bridge Security & Endpoints (`lib.rs`)**:
   - Path matching for `/ping` is now exact (`path == "/ping"` or `path.starts_with("/ping?")`). Non-ping endpoints cannot bypass token authentication.
   - Socket read loop reads until `\r\n\r\n` (capped at 64 KB, 3s timeout) to reliably parse complete headers and POST bodies.
   - Added CORS support for Tauri webview origins (`http://tauri.localhost`, `https://tauri.localhost`, `tauri://localhost`).
   - Added authenticated `GET /auth-check` endpoint returning `{"ok":true}`.
   - `parse_open_query` parses `cookies` and `userAgent` query params. Added POST `/open` JSON body parsing.
4. **Bridge Status Command (`lib.rs`)**:
   - Added `get_bridge_status` Tauri command returning `{port, listening: bool}`.
5. **Cookie & User-Agent Forwarding (`downloader.rs`, `media.rs`)**:
   - Direct HTTP downloads apply `Cookie` and `User-Agent` headers in worker requests.
   - yt-dlp media downloads forward cookies via `--add-header "Cookie:..."` and custom `--user-agent`.

### B. Frontend (`src`)
6. **Bridge Status Hook (`App.tsx`)**:
   - Replaced localhost fetch polling with `invoke("get_bridge_status")`, syncing `bridgeOnline` and `bridgePort` without CORS or webview fetch restrictions.
7. **Handoff Propagation (`App.tsx`, `AddDownloadModal.tsx`)**:
   - `handleOpenUrl` forwards `referrer`, `cookies`, and `userAgent` through both direct downloads and the Add Download modal.

### C. Browser Extension (`browser-extension`)
8. **Manifest Version**: Bumped to `3.7.0`.
9. **Startup Guard Removal (`background.js`)**: Removed arbitrary 4s startup timer while maintaining in-progress state and age checks.
10. **Non-Destructive Interception Order (`background.js`)**:
    - Browser download is NOT cancelled or erased until the desktop bridge responds successfully.
    - If desktop bridge is offline, attempts `zr://` deep link and retries bridge.
    - If handoff fails or is unauthorized, leaves browser download intact and displays a desktop notification explaining why.
11. **Cookie & Header Forwarding (`background.js`, `content.js`)**:
    - Collects cookies via `chrome.cookies.getAll` and `navigator.userAgent`.
    - Switches from GET to POST JSON when payload exceeds 7000 characters.
    - Best Quality grabber passes `referrer` and `isDirectFile`.
12. **Pairing Status & Badge (`popup.js`)**:
    - Verifies connectivity via `/ping` and authentication via `/auth-check`.
    - Distinct states: Offline, Online (Token Required / Token Invalid), Online (Paired ✓).
    - Sets extension badge (`KEY` with warning color) when token is invalid or unauthenticated.
13. **Expanded Interception Rules (`background.js`)**:
    - Intercepts documents, compressed archives (including 7z variants), packages (apk, aab, ipa), audio/video formats, and any file > 5 MB (excluding `text/html`).


## Universal Interception, Images Support & Android Release (v3.7.2 / v1.2.46)

### A. Universal Interception & Image Downloads (`browser-extension/`)
1. **Comprehensive File Type Coverage (`background.js`)**:
   - Expanded `INTERCEPT_EXTENSIONS` to include all image formats: `jpg`, `jpeg`, `png`, `webp`, `gif`, `bmp`, `svg`, `ico`, `tiff`, `tif`, `avif`, `heic`, `heif`, `psd`, `ai`, `raw`, `cr2`, `nef`.
   - Added missing archives (`lzma`, `cpio`, `arj`), packages (`xapk`, `apkm`), office documents, and 3D/AI models (`safetensors`, `ckpt`, `gguf`, `onnx`).
2. **MIME & Image Interception (`background.js`)**:
   - `handleDownloadInterception` detects `image/*` MIME types, document MIME types, and all image extensions.
   - Images and small direct downloads are no longer skipped.
3. **Context Menu Image Downloads (`background.js`, `content.js`)**:
   - When right-clicking on an image (`<img>` or `<picture>`), `info.srcUrl` is preserved and passed with `isDirectFile: true` and clean filename.
   - Bypasses yt-dlp to start high-speed accelerated HTTP downloads immediately in ZR Downloader.
4. **Resilient Video Grabber Overlay (`content.js`)**:
   - Fixed potential lockup where "fetching available qualities..." could stay on screen if player API parsing failed.
   - Wrapped format extraction in try/catch with immediate fallback to standard formats.
   - Added image element detection in `extractMediaTarget`.

### B. Desktop App Backend (`src-tauri/`)
5. **Image MIME Detection (`downloader.rs`)**:
   - Added mapping for all image MIME types in `extension_from_mime`.
   - Files without extensions in the URL now receive their proper image extension from the server's `Content-Type`.
6. **Images Categorization (`settings.rs`, `downloader.rs`)**:
   - Added `"Images"` category in `auto_category_subfolder` and `"images"` in `detect_category_with_mime`.
   - Automatically sorts downloaded images into the `Images` subfolder.

### C. Desktop UI (`src/`)
7. **Images Category & Sidebar (`Sidebar.tsx`, `App.tsx`)**:
   - Added `"images"` filter category with Lucide `Image` icon.
   - Added category counters for images.
8. **Settings Dialog Layout (`PreferencesModal.tsx`)**:
   - Optimized tab bar spacing and responsiveness so "Core Engines" and all 7 tabs fit on screen without being clipped.

### D. Android Native App (`android/`)
9. **Images Category Parity (`DownloadItem.kt`, `DownloadEngine.kt`)**:
   - Added `IMAGES("Images")` to `DownloadCategory`.
   - Added `extensionFromMime` in `DownloadEngine.kt` to infer extensions for images and documents.
10. **Version Bump**:
    - Bumped `versionCode = 19`, `versionName = "1.2.46"`.


## Android YouTube Quality Selection Fix (v1.2.47)
- **Root Cause (`MediaGrabberDialog.kt`, `DownloadWorker.kt`)**: Inspected yt-dlp format IDs (such as `137` for 1080p or `136` for 720p) were tagged as `[137]` in the filename and matched by `\[(\d+p?)\]` in `DownloadWorker.kt`, which treated `137` as `height<=137` and caused yt-dlp to fall back to `/best` (360p format `18`). Additionally, inspected formats were not sorted descending by resolution and included storyboard `mhtml` entries.
- **Fix**:
  - `MediaGrabberDialog.kt`: Filtered out storyboard (`mhtml`/`sb*`) formats, sorted video formats by resolution descending (preferring MP4), and emitted explicit `[<height>p_id_<formatId>]` / `[<height>p]` / `[fmt_<formatId>]` tags with `.mp4` output extension for merged video.
  - `DownloadWorker.kt`: Parsed explicit resolution + format ID tags so yt-dlp downloads `<formatId>+bestaudio[ext=m4a]/<formatId>+bestaudio/bestvideo[height<=<height>]+bestaudio/...` and merges to MP4 via FFmpeg.


## Android yt-dlp Self-Update & YouTube 403/SABR Fix (v1.2.48)
- **Root Cause**: `DownloadViewModel.updateYtdlpEngine()` only queried the GitHub release tag string and saved it to DataStore without calling `YoutubeDL.getInstance().updateYoutubeDL(...)`, leaving the embedded `yt-dlp` binary stuck on `2025.11.12` and hitting YouTube's `web` client SABR / `HTTP Error 403: Forbidden` error.
- **Fix**:
  - `ZrApplication.kt`: Runs background `YoutubeDL.getInstance().updateYoutubeDL(..., UpdateChannel.STABLE)` on startup.
  - `DownloadViewModel.kt`: Reads real binary version via `YoutubeDL.getInstance().version(appContext)` on init, and performs real binary update via `YoutubeDL.getInstance().updateYoutubeDL(...)` (Nightly/Stable) when tapping Update.
  - `DownloadWorker.kt` & `MediaGrabberDialog.kt`: Uses `--extractor-args "youtube:player_client=android_vr,android,tv"` for YouTube URLs along with `--no-update --no-check-certificates --retries 5 --fragment-retries 5` to bypass web-client SABR / 403 Forbidden errors on Android.


## Browser Extension Social Video Grabber & Firefox Edition (v3.7.3)
- **Twitter/X, Reddit, Facebook & TikTok Video Grabber Fixes (`browser-extension/content.js`, `background.js`)**:
  - Added Shadow DOM traversal helpers (`closestAcrossShadow`, `collectAllVideos`) so Reddit `<shreddit-player>` / `<shreddit-player-2>` shadow-DOM `<video>` elements and `play` events (`e.composedPath()[0]`) are reliably detected.
  - Added `resolveSocialPostTarget()` to extract actual tweet URLs (`/status/<id>`), Reddit post permalinks (`/comments/...`), Facebook post/reel links, and TikTok video links instead of sending feed URLs like `x.com/home` or `reddit.com/`.
  - Fixed `positionGrabber()` fallback to player container bounds (`[data-testid="videoPlayer"]`, `[data-testid="videoComponent"]`, `shreddit-player`) and stopped `sniffedStreams` from marking `.m3u8`/`.mpd` streams as `isDirectFile: true` (so HLS/DASH streams go through yt-dlp/FFmpeg instead of downloading raw playlist text).
  - Canonicalized Twitter/X and Reddit post URLs in `fetchRealFormats` / `canonicalizeFormatUrl` and preserved `isDirectFile`/`isImage` in `GET_LAST_CLICKED_MEDIA`.
- **Firefox Extension Folder & `.xpi` Package (`firefox-extension/`)**:
  - Created dedicated `firefox-extension/` directory with Firefox MV2 `manifest.json` (`browser_specific_settings.gecko`, automatic `<all_urls>` & `127.0.0.1` permissions, `browser_action`, persistent background script, `web_accessible_resources` for `yt-main-world.js`).
  - Added cross-browser `chrome.action || chrome.browserAction` badge handling and `chrome.scripting` guard in `background.js`, plus MV2 main-world script injection in `content.js`.
  - Built packaged `firefox-extension/zr-downloader-firefox.xpi` bundle ready for Firefox installation.


## Windows Long Unicode Filename / `[Errno 22] Invalid argument` Fix (v1.2.49)
- **Root Cause (`media.rs`, `downloader.rs`)**:
  - When `custom_filename` exceeded Windows `MAX_PATH` (260 chars) with long social media captions (e.g. Facebook Reels with non-ASCII Bangla titles + `.jpg`/`.temp.mp4` sidecars), `media.rs` did not truncate `sanitized` stems, causing `yt-dlp.exe` to fail with `OSError: [Errno 22] Invalid argument`.
  - Additionally, `yt-dlp.exe` ran with `PYTHONIOENCODING=utf-8` without `PYTHONUTF8=1`.
- **Fix**:
  - Added `downloader::truncate_stem_for_folder()` and applied it to all `out_tmpl` and clip `target_filename` paths in `media.rs` so total path length stays safely below Windows `MAX_PATH` (<= 235 chars including folder and suffixes).
  - Passed `--trim-filenames 130` to `yt-dlp` and added `PYTHONUTF8=1` in `make_command_from_path()`.
  - Normalized `document.title` in `browser-extension` / `firefox-extension` (`resolveSocialPostTarget`) to strip Facebook view/reaction prefixes and cap length at 100 chars.


## Engine Updater Race Fix, Active Queue Separation & Download History (v1.2.50)
- **yt-dlp / Engine Updater Fix (`media.rs`, `PreferencesModal.tsx`)**:
  - Eliminated race condition where an in-flight `check_tool_updates` call reverted `installedVersion` in `TOOL_UPDATES_CACHE` and UI back to pre-update versions after `update_tool` finished.
  - Added `force: Option<bool>` to `check_tool_updates` so "Check Updates" bypasses the 10-minute cache; tracked `ENGINE_UPDATE_EPOCH`, cleared `EXE_CACHE` on updates, added GitHub redirect tag lookup (`releases/latest`) and normalized version token comparison (`2026.12.05 == 2026.12.5`).
  - `PreferencesModal.tsx` now always reads real local binary versions on open, ignores stale `check_tool_updates` responses via sequence counter, and clears cache properly across unmount/reopen.
  - Added friendly DNS/network offline error message (`getaddrinfo failed` / `Errno 11001`).
- **Active Queue vs Downloaded & Persistent History (`lib.rs`, `Sidebar.tsx`, `HistoryView.tsx`, `App.tsx`)**:
  - Added persistent `download_history.json` storage in `app_data_dir` with `get_download_history`, `remove_history_entry`, and `clear_download_history` commands (automatically populated on completion and preserved even when cleaning finished tasks).
  - Updated `All Downloads` on startup/default view to show active/paused/queued/error queue items while keeping finished downloads organized under **Downloaded** and **History** (`Ctrl+H`).
  - Added rich **History** panel with total size stats, live search, Open File, Open Folder, Re-download, Copy URL, Remove Entry, and Clear History.


## FFmpeg Updater HTTP 404 Fallback Fix (v1.2.51)
- **Root Cause (`media.rs`)**:
  - `install_engine` only tried `https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip`. Daily `autobuild-*` tags become the `latest` GitHub release while CI is still uploading zip assets (~5–10 minutes), causing HTTP 404 Not Found during that window.
- **Fix (`install_engine`)**:
  - Added ordered mirror fallback URLs: tries `yt-dlp/FFmpeg-Builds/releases/latest/download/...` first, then falls back automatically to the completed rolling `latest` tag (`yt-dlp/FFmpeg-Builds/releases/download/latest/...`) and upstream (`FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/...`).


## Universal HLS/Video Resume, WiFi-Drop Completeness & Engine Update Lock Fix (v1.3.0)
- **Never Mark Truncated / WiFi-Dropped Videos as Completed (`media.rs`, `downloader.rs`, `App.tsx`)**:
  - Added `--abort-on-unavailable-fragments` and exponential retry backoff (`--retry-sleep fragment:exp=1:10`, `--retry-sleep http:exp=1:10`) so HLS/DASH downloads across all sites (Twitch, Kick, YouTube, X/Twitter, Reddit, Facebook, Vimeo, etc.) abort cleanly when internet disconnects instead of silently skipping fragments and saving a partial 30-minute clip as "100% Completed".
  - Expanded `is_transient_ytdlp_error()` to retry automatically on DNS / WiFi loss (`getaddrinfo failed`, `failed to resolve`, `incomplete read`, `unable to download video data`, fragment failures).
  - Added post-download container duration check via `ffprobe` / `ffmpeg` (`probe_media_duration` + `is_media_truncated`) and skipped-fragment detection (`diags_indicate_skipped_fragments`), preserving `.part`/`.ytdl` files and marking incomplete outputs as `error` instead of `completed`.
  - Forwarded `duration`, `referer`, `cookies`, `userAgent`, `priority`, `expectedChecksum`, `postDownloadAction`, and auth credentials from `App.tsx` (`handleAddMediaDownload`) into `ytdlp_download`.
  - Guarded direct HTTP chunk workers (`downloader.rs`) against premature server EOF (`is_premature_chunk_eof`) and truncated `total_bytes` outputs.
- **Pause/Resume Size & Progress Inflation Fix (`media.rs`)**:
  - Added `--no-simulate --print "before_dl:[ZR_META] ..."` and fragment indices in `--progress-template` (`fragment_index` / `fragment_count`), calibrating HLS/fragmented byte totals from real `.part`/fragment bytes on disk (`measure_partial_bytes`, `compute_hls_fragment_progress`) instead of `yt-dlp`'s inflated `--continue` byte counts and peak bitrate estimates.
  - Self-corrects stale progress percentages on Resume via per-pass monotonic tracking (`pass_max_pct`), and measures already-completed stream 1 sizes on dual-stream resumes (YouTube DASH).
  - Honored `options.use_aria2c` strictly rather than forcing `aria2c` onto non-YouTube video platforms when disabled.
- **Windows `yt-dlp.exe` Update `Access is denied (os error 5)` Fix (`media.rs`)**:
  - Updated `replace_from_part()` to move a locked/running destination binary aside (`*.old.<ts>`) via NTFS rename before placing the newly downloaded binary, cleaning up `*.old*` backups automatically.


## HTTP Probe Auth / Interstitial Size & Instant 99% Bug Fix (v1.3.1)
- **Root Cause (`downloader.rs`, `lib.rs`, `App.tsx`)**:
  - `start_http_download` called `probe_url_with_auth` without forwarding browser `cookies`, `userAgent`, `referer`, or `Accept-Encoding: identity`. Authenticated file hosts (such as Gofile) returned a tiny ~3.3 KB unauthenticated HTML/interstitial response (`supports_ranges = false`), setting `total_bytes = 3.33 KB`.
  - Meanwhile `run_chunk_worker` downloaded the real multi-GB file (sending cookies/referer) but only updated `t.total_bytes` when `t.total_bytes == 0`, leaving `total_bytes` stuck at `3.33 KB` so `downloaded_bytes / total_bytes` immediately hit `99.0%`.
- **Fix**:
  - Added `probe_url_with_options` carrying `cookies`, `user_agent`, `referer`, and `Accept-Encoding: identity`, plus `is_likely_interstitial_html_for_binary` to ignore small `text/html` probe responses on binary/video/archive files.
  - Updated `run_chunk_worker` to replace any stale probe `total_bytes` with the authoritative `GET` `Content-Length` (or clear it to `0`/Unknown if chunked) and calibrate `is_resumable`.
  - Guarded the monitor loop and frontend progress views (`App.tsx`, `DownloadTableView.tsx`, `DownloadItemCard.tsx`, `DownloadStatusDialog.tsx`) so downloaded bytes exceeding an underestimated total never lock the bar at `99.0%`.


## Combined v2.0.0 Fixes & Hardening (ChatGPT + Gemini + Claude + v1.3.x)
- **HTTP Chunked Resume, Assembly & Disk Safety (`downloader.rs`)**:
  - Verified remote `ETag` and `Last-Modified` validators before HTTP `206 Partial Content` chunk resume (`remote_file_changed`), resetting stale partial chunks automatically if the server file changed.
  - Upgraded multi-chunk assembly (`assemble_parts`) to stream through a staged `.zrjoin` temp file before atomic final placement, keeping chunk files intact if assembly fails or runs out of disk space, and enforcing strict `.flush().await` and `set_len()` error propagation.
  - Added `ftp://` scheme dispatch in `execute_multithreaded_download` and pre-assembly free disk space checks.
- **Resilient FTP Transfers (`ftp_downloader.rs`, `queue.rs`, `lib.rs`)**:
  - Replaced manual FTP URL splitting with RFC-compliant `reqwest::Url::parse` (`parse_ftp_url` supporting IPv6, percent-decoded credentials/paths, filename sanitization, and category detection).
  - Enforced 30s network timeouts (`FTP_TIMEOUT`), atomic `<dest>.zrpart` partial staging with `REST` resume, per-task token-bucket speed limiting, incomplete transfer size validation, and unified `EngineState` / queue integration.
- **Scheduler, Queue & Post-Download Security (`scheduler.rs`, `queue.rs`, `settings.rs`)**:
  - Fixed overnight schedule rollover evaluation in `is_within_schedule` (e.g., `23:00 -> 06:00` correctly matches early morning on the next day) and reset one-shot `when_finished` actions cleanly after triggering.
  - Hydrated queued HTTP tasks on scheduled queue resume while skipping BitTorrent tasks, included `"assembling"`/`"connecting"` tasks in Pause All, and eliminated shell command injection in `run_program` post-download actions by spawning executables directly with parsed arguments instead of `cmd /C` / `sh -c`.
- **aria2 JSON-RPC & Bridge Hardening (`aria2_rpc.rs`, `lib.rs`, `settings.rs`)**:
  - Restricted aria2 RPC CORS origins to browser extension and Tauri webview origins (`is_allowed_rpc_origin`), added a double-start atomic guard (`ARIA2_RPC_RUNNING`), bounded incremental HTTP header/body reading (1 MB max, 3s timeout), live `SettingsState` token validation, and `referer`/`user-agent` option forwarding.
  - Restricted local bridge `/pair` to `POST` requests from allowed extension origins, automatically started aria2 RPC when enabled in Preferences, added `build_unique_filename` collision avoidance in `lib.rs`, and respected `close_to_tray` on main window close.
- **Media, Self-Updater & BitTorrent Persistence (`media.rs`, `torrent.rs`, `TorrentDetailsDrawer.tsx`, `lib.rs`, `App.tsx`)**:
  - Removed hardcoded developer paths from `compute_augmented_path()` and standardized updater binary filenames (`ZR-Downloader-Setup.exe`, macOS/Linux) with safe PowerShell quote escaping.
  - Remuxed live recordings cleanly via FFmpeg `-c copy -movflags +faststart` on stop, notified listeners, kicked the queue, and matched exact file stems on open.
  - Restored persisted torrents at startup (`restore_persisted_torrents`), wired `SettingsState` proxy into all torrent commands, synced live torrent progress into `EngineState`, and updated `TorrentDetailsDrawer.tsx` peer columns and bitfield piece visualization.
- **Browser Extension & Security Config (`browser-extension/`, `firefox-extension/`, `tauri.conf.json`, `LICENSE`)**:
  - Fixed `sendBridgeOpen` 401 token-refresh retry for both GET and >7 KB POST payloads, capped passive media sniffer stream caches at 60 items per tab, ignored tiny `< 32 KB` non-binary thumbnails/documents during auto-interception, configured an explicit Tauri 2 CSP in `tauri.conf.json`, and added MIT `LICENSE`.


## v2.0.1 Security, Android Engine Hardening, Extension Icons & Cleanup
- **Android HTTP Range / Resume / Filename / Retry Hardening (`DownloadEngine.kt`, `DownloadWorker.kt`, `DownloadRepositoryImpl.kt`, `DownloadEntity.kt`, `ZrDatabase.kt`)**:
  - Enforced strict HTTP `206 Partial Content` and `Content-Range` validation for segmented downloads; HTTP `200` responses ignoring `Range` never corrupt segments and cleanly restart from byte `0` on single-stream resume.
  - Added `ETag` and `Last-Modified` validator persistence (Room v2 migration) and change detection (`ResourceChangedException`) across paused resumes.
  - Tracked exact expected bytes per segment and full stream, rejecting premature EOF and mismatched lengths instead of marking partial files as `100% Completed`.
  - Added `sanitizeFilename`, `resolveSafeTargetFile`, and `verifyInsideDirectory` to strip path separators, `..`, control characters, and OS-forbidden characters and reject escapes outside the selected download directory.
  - Added exponential-backoff retry (up to 3 attempts) only on transient network/HTTP `408`/`429`/`5xx` failures, failing immediately on permanent `4xx`/TLS errors.
  - Serialized pause/resume/cancel/delete per `taskId` with worker cancellation awaits and engine `Mutex` locks (`ExistingWorkPolicy.KEEP`) to eliminate pause/resume race conditions.
  - Consolidated `DownloadRepositoryImpl.startDownload` to probe non-media URLs once, handled `magnet:` / `.torrent` links cleanly as Desktop-only errors instead of crashing OkHttp, removed `--no-check-certificates` from `DownloadWorker.kt` and `MediaGrabberDialog.kt`, capped `YoutubeDL` callback progress at `99%` until `execute()` returns, made `DownloadViewModel.kt` engine-update flows reactive, and reported bundled FFmpeg v7.1 status honestly.
  - Added `DownloadEngineTest.kt` JVM regression tests covering valid `206`, ignored `Range` (`200`), invalid `Content-Range`, premature EOF, changed resource validators on resume, unsafe filename/path traversal, retry limits, and deleted-file segment recalculation.
  - Added PC-parity media inspection in Android (`AddDownloadDialog.kt` "Inspect Available Video / Audio Formats" shortcut, full codec/FPS/format-ID stream listing with `All / Video / Audio` filter pills in `MediaGrabberDialog.kt`, exact `[audio_id_...]` handling and expanded media hosts in `DownloadWorker.kt` & `DownloadRepositoryImpl.kt`).
- **Android Signing Security & CI Mandatory Checks (`android/app/build.gradle.kts`, `AndroidManifest.xml`, `.github/workflows/main.yml`)**:
  - Removed committed `android/app/release.keystore` and hardcoded `"zrdownloader123"` password fallbacks; release signing now requires explicit environment/Gradle properties (`ZR_KEYSTORE_PATH`, `ZR_KEYSTORE_PASSWORD`, `ZR_KEY_PASSWORD`, `ZR_KEY_ALIAS`), and GitHub Actions only publishes release APK/AAB assets when signing secrets are configured.
  - Ran `cargo test --no-fail-fast` in `build-tauri` and `./gradlew testDebugUnitTest --no-daemon` + `assembleDebug` in `build-android`; removed duplicate `zr` URI scheme in `AndroidManifest.xml`; bumped Android `versionCode` to `23` (`2.0.1`).
- **Browser & Firefox Extensions (`browser-extension/`, `firefox-extension/`)**:
  - Added `web_accessible_resources` for `icons/*.png`, displayed ZR icon inside `#zr-floating-grabber` (`content.js`), and switched desktop notification `iconUrl` in `background.js` to `chrome.runtime.getURL("icons/icon128.png")`.
  - Removed web config/data/font/vector extensions (`json`, `xml`, `yaml`, `yml`, `log`, `md`, `csv`, `txt`, `woff`, `woff2`, `ttf`, `otf`, `eot`, `svg`, `ico`) from auto-intercept `INTERCEPT_EXTENSIONS` while keeping right-click context menu support.
- **Dead Code & Settings Cleanup**:
  - Deleted unused React components (`BatchTab.tsx`, `DownloadTab.tsx`, `Header.tsx`, `HistoryTab.tsx`, `IdmDownloadDialog.tsx`, `LogsTab.tsx`, `SettingsTab.tsx`, `UpdatesTab.tsx`), unused Capacitor leftovers (`capacitor.config.ts`, `android/app/capacitor.build.gradle`, `com/getcapacitor` test stubs, `@capacitor/*` dependencies), unused logo/PWA assets, stale `ci/` folder, and checked-in binary `zr-downloader-firefox.xpi`.
  - Removed unimplemented `minimize_to_tray` and `use_system_dns` toggles from `settings.rs`, `types.ts`, and `PreferencesModal.tsx`.


## v2.0.2 Android APK Signing & Package Verification
- **Keystore Validity & CI Verification (`.github/workflows/main.yml`, `android/app/build.gradle.kts`)**:
  - Backdated signing certificate start date (`2020-01-01`) to eliminate `notBefore` clock/timezone rejection on Android devices.
  - Added mandatory `apksigner verify --verbose --print-certs` and `aapt2 dump badging` verification in `build-android` before uploading or publishing release APKs.

## v2.0.3 Social Video (Facebook/Instagram) & Extension Grabber Fixes
- **Browser & Firefox Extensions (`browser-extension/`, `firefox-extension/`, v3.8.2)**:
  - Added `social-main-world.js` (MAIN-world React fiber/props extractor for Facebook & Instagram `videoFBID`/`videoID`/`videoId`/`hdUrl`/`sdUrl`/`video_versions`) and `media-target-utils.js` (`ZRMediaTargetUtils.resolveVideoPageUrl` canonical URL resolver rejecting homepage `/` and `/?_fb_noscript=1` and stripping tracking parameters).
  - Updated `background.js` with URL-safe base64 `efg` decoding (`videoId`, `isAudio`, `2160p`/`1440p`/`540p`/`240p`), `audioUrl` dual-stream forwarding, `POST /formats` with cookies/UA/referer (45s timeout for non-YouTube URLs), referrer cookie fallback, and preserved `v2.0.1` clean `INTERCEPT_EXTENSIONS` and `icon128.png` notifications.
  - Updated `content.js` with `filterMatchedSniffedStreams`, vertical/portrait `parseHeightFromStream` handling, DASH `pairedAudioUrl` muxing, React props stream discovery, truthful format status row, Unicode-safe title truncation (`90` chars), generic platform title filtering, and preserved `#zr-brand-icon`.
  - Added `browser-extension/tests/media-target-utils.test.js` unit & manifest load-order tests.
- **Desktop Backend & Frontend (`src-tauri/src/lib.rs`, `src-tauri/src/media.rs`, `src/App.tsx`)**:
  - Extended `/formats` to support `POST /formats` with JSON `{url, cookies, userAgent, referer}` and authenticated `#auth` inspection cache keys; extended `/open` and `App.tsx` with `audioUrl` / `audioStreamUrl`.
  - Added fast FFmpeg dual-stream `audio_stream_url` muxing with `Cookie`/`User-Agent`/`Referer` headers and Instagram `vid_sel+aud_sel` fallback formatting in `media.rs`.
