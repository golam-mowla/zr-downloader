export interface ChunkProgress {
  id: number;
  start: number;
  end: number;
  downloaded: number;
  total: number;
  percent: number;
}

export type TaskStatus =
  | "queued"
  | "connecting"
  | "downloading"
  | "assembling"
  | "seeding"
  | "paused"
  | "interrupted"
  | "completed"
  | "completed_with_warning"
  | "error"
  | "cancelled";

export interface DownloadTask {
  id: string;
  url: string;
  filename: string;
  title?: string;
  customFilename?: string;
  save_path?: string;
  savePath?: string;
  saveFolder?: string;
  total_bytes?: number;
  totalBytes?: number;
  downloaded_bytes?: number;
  downloadedBytes?: number;
  percent: number;
  speed_bytes_per_sec?: number;
  speed_bps?: number;
  speedBps?: number;
  speed_formatted?: string;
  speedFormatted?: string;
  speed?: string;
  eta_seconds?: number;
  eta_formatted?: string;
  etaFormatted?: string;
  eta?: string;
  progressText?: string;
  status: TaskStatus;
  category: "all" | "video" | "audio" | "docs" | "compressed" | "programs" | "torrents" | string;
  chunk_count?: number;
  chunkCount?: number;
  connections?: number;
  is_resumable?: boolean;
  isResumable?: boolean;
  supports_ranges?: boolean;
  supportsRanges?: boolean;
  low_disk_space?: boolean;
  lowDiskSpace?: boolean;
  error?: string | null;
  errorMessage?: string | null;
  errorLog?: string[];
  error_log?: string[];
  created_at?: string | number;
  createdAt?: string | number;
  completed_at?: number | null;
  chunks?: ChunkProgress[];
  speedHistory?: { time: string; speedKb: number }[];
  thumbnail?: string;
  container?: string;
  qualityLabel?: string;
  options?: any;
  peers?: number;
  seeders?: number;
  total_peers?: number;
  totalPeers?: number;
  up_speed?: string;
  up_speed_formatted?: string;

  // Queue priority & ordering
  priority?: "high" | "normal" | "low" | string;
  queueOrder?: number;
  queue_order?: number;

  // Connections, speed limit, checksum, post-download & auth
  autoConnections?: boolean;
  auto_connections?: boolean;
  speedLimitKb?: number;
  speed_limit_kb?: number;
  expectedChecksum?: string;
  expected_checksum?: string;
  checksumStatus?: "verified" | "mismatch" | "error" | "" | string;
  checksum_status?: string;
  checksumActual?: string;
  checksum_actual?: string;
  originPageUrl?: string;
  origin_page_url?: string;
  postDownloadAction?: string;
  post_download_action?: string;
  postDownloadProgram?: string;
  post_download_program?: string;
  scanStatus?: string;
  scan_status?: string;
  authUsername?: string;
  auth_username?: string;
  authPassword?: string;
  auth_password?: string;
}

export interface SiteCredential {
  id: string;
  domain: string;
  username: string;
  password: string;
}

export interface AppSettings {
  defaultDownloadDir: string;
  maxActiveDownloads: number;
  connectionMode: "fixed" | "auto" | string;
  defaultConnections: number;
  lowDiskSpace: boolean;

  speedLimitEnabled: boolean;
  speedLimitValue: number;
  speedLimitUnit: "KB" | "MB" | string;

  autoCategorize: boolean;
  autoCategoryRoot: string;
  postDownloadAction: "none" | "open_file" | "open_folder" | "run_program" | "defender_scan" | string;
  postDownloadProgram: string;

  proxyEnabled: boolean;
  proxyType: "http" | "https" | "socks5" | string;
  proxyHost: string;
  proxyPort: number;
  proxyUsername: string;
  proxyPassword: string;
  cookiesBrowser: string;
  cookiesFile: string;
  siteCredentials: SiteCredential[];

  clipboardMonitor: boolean;
  startWithWindows: boolean;
  minimizeToTray: boolean;
  closeToTray: boolean;

  // Browser Bridge Integration
  bridgePort?: number;
  bridgeAutoPort?: boolean;
  bridgePairToken?: string;

  // File Handling & Security Settings
  nameConflict?: "keep_both" | "overwrite" | "ask" | string;
  preserveLastModified?: boolean;
  verifySsl?: boolean;
  useSystemDns?: boolean;
  deleteFilesOnRemove?: boolean;
  removeMissingTasks?: boolean;

  // Header Presets
  headerPresets?: HeaderPreset[];
  activeHeaderPreset?: string;

  // aria2 RPC
  aria2RpcEnabled?: boolean;
  aria2RpcPort?: number;
  aria2RpcToken?: string;

  // Mirrors
  githubMirrorEnabled?: boolean;
  githubMirrorUrl?: string;
  huggingfaceMirrorEnabled?: boolean;
  huggingfaceMirrorUrl?: string;
}

export interface HeaderPreset {
  name: string;
  userAgent: string;
  headers: Record<string, string>;
}

export interface SchedulerConfig {
  enabled: boolean;
  startTime: string;
  stopTime: string;
  days: string[];
  whenFinished: "none" | "close_app" | "sleep" | "shutdown" | string;
}

export interface DuplicateCheckResult {
  isDuplicate: boolean;
  reason: string;
  existingTaskId?: string | null;
  existingPath?: string | null;
  suggestedFilename: string;
}

export const getDownloadedBytes = (t: DownloadTask | any): number => {
  if (!t) return 0;
  const val = t.downloaded_bytes ?? t.downloadedBytes ?? t.downloaded ?? 0;
  return typeof val === "number" && !isNaN(val) ? val : 0;
};

export const getTotalBytes = (t: DownloadTask | any): number => {
  if (!t) return 0;
  const val = t.total_bytes ?? t.totalBytes ?? t.total ?? 0;
  return typeof val === "number" && !isNaN(val) ? val : 0;
};

export const getChunkCount = (t: DownloadTask | any): number => {
  if (!t) return 1;
  return t.chunk_count ?? t.chunkCount ?? t.connections ?? (t.chunks?.length || 1);
};

export const getIsResumable = (t: DownloadTask | any): boolean => {
  if (!t) return false;
  return Boolean(t.is_resumable ?? t.isResumable ?? t.supports_ranges ?? t.supportsRanges ?? false);
};

export const getSpeedFormatted = (t: DownloadTask | any): string => {
  if (!t) return "0 B/s";
  const bps = t.speed_bps ?? t.speedBps ?? t.speed_bytes_per_sec ?? 0;
  if (typeof bps === "number" && bps > 0) {
    return `${formatBytes(bps)}/s`;
  }
  const sf = t.speed_formatted || t.speedFormatted || t.speed;
  if (sf && sf !== "0 B/s" && sf !== "--" && sf !== "Connecting...") {
    return sf;
  }
  if (t.status === "downloading" && bps === 0 && sf === "Connecting...") {
    return "Connecting...";
  }
  return "0 B/s";
};

export const getEtaFormatted = (t: DownloadTask | any): string => {
  if (!t) return "--";
  if (t.eta_formatted && t.eta_formatted !== "--") return t.eta_formatted;
  if (t.etaFormatted && t.etaFormatted !== "--") return t.etaFormatted;
  if (t.eta && t.eta !== "--") return t.eta;
  return "--";
};

export const formatBytes = (bytes: number | null | undefined): string => {
  if (bytes === undefined || bytes === null || isNaN(bytes) || bytes <= 0) {
    return "0 B";
  }
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  if (i < 0 || i >= sizes.length || isNaN(i)) return "0 B";
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
};

export interface DownloadProgress {
  percent: number;
  text?: string;
  speed?: string;
  eta?: string;
  status?: string;
}

// Media Engine (yt-dlp) types
export interface MediaStream {
  id: string;
  label: string;
  height?: number;
  fps?: number;
  ext?: string;
  vcodec?: string;
  acodec?: string;
  filesize?: string | number;
  hasAudio?: boolean;
  formatNote?: string;
  isPremium?: boolean;
}

export interface SubtitleTrack {
  code: string;
  name: string;
  isAuto: boolean;
}

export interface MediaInfo {
  id?: string;
  title: string;
  uploader?: string;
  duration?: number;
  thumbnail?: string;
  videoStreams: MediaStream[];
  audioStreams: MediaStream[];
  subtitles: SubtitleTrack[];
  isLive?: boolean;
  liveStatus?: string;
}

export type DownloadMode = "video" | "audio" | "subtitles";

export type ContainerFormat =
  | "Video (Generic)"
  | "MP4 (Video)"
  | "WEBM (Video)"
  | "MKV (Video)"
  | "MOV (Video)"
  | "AVI (Video)"
  | "Audio (Generic)"
  | "MP3 (Audio)"
  | "M4A (Audio)"
  | "OPUS (Audio)"
  | "FLAC (Audio)"
  | "WAV (Audio)"
  | "OGG (Audio)";

export const ALL_CONTAINERS: ContainerFormat[] = [
  "Video (Generic)",
  "MP4 (Video)",
  "WEBM (Video)",
  "MKV (Video)",
  "MOV (Video)",
  "AVI (Video)",
  "Audio (Generic)",
  "MP3 (Audio)",
  "M4A (Audio)",
  "OPUS (Audio)",
  "FLAC (Audio)",
  "WAV (Audio)",
  "OGG (Audio)",
];

export interface MediaDownloadOptions {
  taskId?: string;
  url: string;
  saveFolder: string;
  customFilename?: string;
  downloadMode: DownloadMode;
  container: ContainerFormat;
  videoStreamId: string;
  audioStreamId: string;
  audioBitrate: string;
  enableSubtitles: boolean;
  subtitleLang: string;
  subtitleFormat: "srt" | "vtt" | "ass" | "lrc" | "any";
  subtitleSaveMode: "separate" | "embed" | "both";
  enableClip: boolean;
  startTime: string;
  endTime: string;
  preciseCut: boolean;
  [key: string]: any;
}

export type DownloadOptions = MediaDownloadOptions;

export interface ToolVersionInfo {
  name: string;
  installedVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  isUpdating?: boolean;
  progress?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  speedBps?: number;
  stage?: string;
}

export interface HistoryEntry {
  id: string;
  url: string;
  filename: string;
  savePath: string;
  totalBytes: number;
  category: string;
  status: string;
  completedAt: string;
}

export interface TorrentFileItem {
  index: number;
  path: string;
  filename: string;
  length: number;
  length_formatted: string;
  selected: boolean;
  priority: "skip" | "normal" | "high" | "max";
}

export interface TorrentPeerItem {
  addr: string;
  client: string;
  flags: string;
  down_speed: string;
  up_speed: string;
  progress: number;
}

export interface TorrentTrackerItem {
  url: string;
  status: string;
  peers: number;
  seeds: number;
  interval: number;
}

export interface TorrentDetailsData {
  id: string;
  name: string;
  info_hash: string;
  state: "queued" | "checking" | "downloading" | "seeding" | "paused" | "stalled" | "error";
  total_bytes: number;
  downloaded_bytes: number;
  uploaded_bytes: number;
  progress: number;
  download_speed: string;
  upload_speed: string;
  eta: string;
  ratio: number;
  peers_connected: number;
  seeds_connected: number;
  save_path: string;
  piece_length: number;
  num_pieces: number;
  pieces_downloaded: number;
  files: TorrentFileItem[];
  peers: TorrentPeerItem[];
  trackers: TorrentTrackerItem[];
}
