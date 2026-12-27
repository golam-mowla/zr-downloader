import React, { useState, useEffect, useMemo, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, emit } from "@tauri-apps/api/event";
import { getCurrentWindow, ProgressBarStatus } from "@tauri-apps/api/window";
import {
  Download,
  Plus,
  Zap,
  Sparkles,
  LayoutGrid,
  List,
} from "lucide-react";
import { Sidebar, CategoryType, StatusFilterType } from "./components/Sidebar";
import { Toolbar } from "./components/Toolbar";
import { TopBar } from "./components/TopBar";
import { DownloadTableView } from "./components/DownloadTableView";
import { DownloadItemCard } from "./components/DownloadItemCard";
import { AddDownloadModal, DirectDownloadExtras } from "./components/AddDownloadModal";
import { PreferencesModal } from "./components/PreferencesModal";
import { AppUpdateBanner, useAppUpdate } from "./components/AppUpdatePanel";
import { HelpModal } from "./components/HelpModal";
import { DownloadStatusDialog } from "./components/DownloadStatusDialog";
import { TorrentDetailsDrawer } from "./components/TorrentDetailsDrawer";
import { ContextMenu } from "./components/ContextMenu";
import { RelinkModal } from "./components/RelinkModal";
import { HistoryView } from "./components/HistoryView";
import { DownloadTask, AppSettings, HistoryEntry, getIsResumable } from "./types";
import { extractUrlsFromText } from "./lib/batchUrls";

function cleanDownloadUrl(url: string): string {
  if (!url) return url;
  try {
    const u = new URL(url);
    let changed = false;
    if (u.searchParams.has("bytestart") || u.searchParams.has("byteend")) {
      u.searchParams.delete("bytestart");
      u.searchParams.delete("byteend");
      changed = true;
    }
    if (u.searchParams.has("range")) {
      u.searchParams.delete("range");
      changed = true;
    }
    return changed ? u.toString() : url;
  } catch {
    return url;
  }
}

export const App: React.FC = () => {
  // State
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [historyEntries, setHistoryEntries] = useState<HistoryEntry[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedTorrentId, setSelectedTorrentId] = useState<string | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<CategoryType>("all");
  const [selectedStatus, setSelectedStatus] = useState<StatusFilterType>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<"table" | "cards">("table");
  const [windowWidth, setWindowWidth] = useState<number>(
    typeof window !== "undefined" ? window.innerWidth : 1200
  );

  useEffect(() => {
    const handleResize = () => {
      const w = window.innerWidth;
      setWindowWidth(w);
      if (w < 700) {
        setViewMode("cards");
      }
    };
    window.addEventListener("resize", handleResize);
    if (typeof window !== "undefined" && window.innerWidth < 700) {
      setViewMode("cards");
    }
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [modalInitialUrl, setModalInitialUrl] = useState("");
  const [modalInitialFilename, setModalInitialFilename] = useState("");
  const [modalBatchText, setModalBatchText] = useState("");
  const [modalInitialReferer, setModalInitialReferer] = useState("");
  const [modalInitialCookies, setModalInitialCookies] = useState("");
  const [modalInitialUserAgent, setModalInitialUserAgent] = useState("");
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const [helpInitialTab, setHelpInitialTab] = useState<"help" | "logs">("help");
  const [helpFocusedTaskId, setHelpFocusedTaskId] = useState<string | null>(null);
  const [defaultDir, setDefaultDir] = useState("");
  const [bridgeOnline, setBridgeOnline] = useState(true);
  const [bridgePort, setBridgePort] = useState<number>(9666);
  const [speedLimitEnabled, setSpeedLimitEnabled] = useState(false);
  const [speedLimitLabel, setSpeedLimitLabel] = useState("5 MB/s");
  const [clipboardNoticeUrl, setClipboardNoticeUrl] = useState<string | null>(null);
  const [shutdownSeconds, setShutdownSeconds] = useState<number | null>(null);
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    return (localStorage.getItem("zr-theme") as "dark" | "light") || "dark";
  });
  const [activePopupTaskIds, setActivePopupTaskIds] = useState<string[]>([]);
  const [deleteConfirmTask, setDeleteConfirmTask] = useState<DownloadTask | null>(null);
  const [isDeletingTask, setIsDeletingTask] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; taskId: string } | null>(null);
  const [relinkTask, setRelinkTask] = useState<DownloadTask | null>(null);
  const tasksRef = useRef<DownloadTask[]>([]);
  tasksRef.current = tasks;
  // IDs the user just deleted: a late progress event must not resurrect them in the list.
  const deletedIdsRef = useRef<Set<string>>(new Set());
  const notifiedRef = useRef<Set<string>>(new Set());
  const recentOpenUrlsRef = useRef<Map<string, number>>(new Map());
  const lastHandledClipRef = useRef<string>("");
  const lastProgressBarRef = useRef<{ status: ProgressBarStatus; progress: number }>({
    status: ProgressBarStatus.None,
    progress: -1,
  });

  const checkClipboardForAutoInspect = async () => {
    try {
      const clipUrl = await invoke<string | null>("read_clipboard_link");
      if (!clipUrl) return;
      const trimmed = clipUrl.trim();
      if (!trimmed) return;

      const storedLast = sessionStorage.getItem("zr_last_handled_clipboard") || "";
      if (trimmed === lastHandledClipRef.current || trimmed === storedLast) return;

      if (tasksRef.current.some((t) => t.url === trimmed)) {
        lastHandledClipRef.current = trimmed;
        sessionStorage.setItem("zr_last_handled_clipboard", trimmed);
        return;
      }

      lastHandledClipRef.current = trimmed;
      sessionStorage.setItem("zr_last_handled_clipboard", trimmed);
      setModalInitialUrl(trimmed);
      setModalInitialFilename("");
      setModalBatchText("");
      setIsAddModalOpen(true);
    } catch {
      // Clipboard read not available or empty
    }
  };

  const applySettingsSummary = (s: AppSettings) => {
    setSpeedLimitEnabled(Boolean(s.speedLimitEnabled));
    setSpeedLimitLabel(`${s.speedLimitValue || 5} ${s.speedLimitUnit === "KB" ? "KB/s" : "MB/s"}`);
    if (s.defaultDownloadDir) setDefaultDir(s.defaultDownloadDir);
    if (s.bridgePort) setBridgePort(s.bridgePort);
  };

  useEffect(() => {
    if ((window as any).GMAndroidBridge) return;
    invoke<number>("get_active_bridge_port")
      .then((p) => {
        if (p) setBridgePort(p);
      })
      .catch(() => {});
    invoke<AppSettings>("get_app_settings")
      .then((res) => {
        if (res) applySettingsSummary(res);
      })
      .catch(() => {});

    let unlistenClip: (() => void) | undefined;
    let unlistenSettings: (() => void) | undefined;
    let unlistenShutdown: (() => void) | undefined;

    listen<{ url?: string }>("clipboard-link-detected", (ev) => {
      const detected = ev.payload?.url?.trim();
      if (detected) {
        setClipboardNoticeUrl(detected);
      }
    }).then((fn) => {
      unlistenClip = fn;
    });

    listen<AppSettings>("app-settings-updated", (ev) => {
      if (ev.payload) applySettingsSummary(ev.payload);
    }).then((fn) => {
      unlistenSettings = fn;
    });

    listen<{ seconds?: number }>("scheduler-shutdown-countdown", (ev) => {
      setShutdownSeconds(ev.payload?.seconds ?? 30);
    }).then((fn) => {
      unlistenShutdown = fn;
    });

    return () => {
      unlistenClip?.();
      unlistenSettings?.();
      unlistenShutdown?.();
    };
  }, []);

  useEffect(() => {
    if (shutdownSeconds === null || shutdownSeconds <= 0) return;
    const timer = window.setTimeout(() => {
      setShutdownSeconds((prev) => (prev !== null && prev > 1 ? prev - 1 : null));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [shutdownSeconds]);

  // Small always-on-top popup (bottom-right) when a desktop download finishes.
  const notifyCompleted = (payload: any) => {
    if ((window as any).GMAndroidBridge) return;
    const id = payload?.id || payload?.taskId;
    if (!id || notifiedRef.current.has(id)) return;
    notifiedRef.current.add(id);
    const t: any = tasksRef.current.find((x) => x.id === id) || {};
    const name = payload.filename || t.filename || "Download";
    const folder = payload.save_path || payload.savePath || t.save_path || t.savePath || defaultDirRef.current || "";
    invoke("show_completion_notice", { name, folder }).catch(() => {});
  };

    const openDownloadPopup = async (task: DownloadTask) => {
    try {
      try {
        localStorage.setItem(`zr_init_${task.id}`, JSON.stringify(task));
        sessionStorage.setItem(`zr_init_${task.id}`, JSON.stringify(task));
      } catch {}
      await invoke("open_download_window", {
        taskId: task.id,
        initialTask: {
          id: task.id,
          url: task.url || "",
          filename: task.filename || "download.mp4",
          save_path: task.save_path || task.savePath || defaultDirRef.current || "",
          savePath: task.save_path || task.savePath || defaultDirRef.current || "",
          total_bytes: task.total_bytes || task.totalBytes || 0,
          totalBytes: task.total_bytes || task.totalBytes || 0,
          downloaded_bytes: task.downloaded_bytes || task.downloadedBytes || 0,
          downloadedBytes: task.downloaded_bytes || task.downloadedBytes || 0,
          percent: task.percent || 1.0,
          speed_bps: task.speed_bps || task.speedBps || 0,
          speedBps: task.speed_bps || task.speedBps || 0,
          speed_formatted: task.speed_formatted || task.speedFormatted || "Connecting...",
          speedFormatted: task.speed_formatted || task.speedFormatted || "Connecting...",
          eta_formatted: task.eta_formatted || task.etaFormatted || "--",
          etaFormatted: task.eta_formatted || task.etaFormatted || "--",
          status: task.status || "downloading",
          category: task.category || "video",
          chunk_count: task.chunk_count || 1,
          is_resumable: getIsResumable(task),
          low_disk_space: Boolean(task.low_disk_space || task.lowDiskSpace),
          errorMessage: task.errorMessage || task.error || null,
          errorLog: task.errorLog || task.error_log || [],
        },
        title: `${task.percent?.toFixed(1) || 0}% of ${task.filename || 'Downloading...'}`,
      });
    } catch (err) {
      console.warn("Native window open error:", err);
      if ((window as any).GMAndroidBridge) {
        setActivePopupTaskIds((prev) => (prev.includes(task.id) ? prev : [...prev, task.id]));
      }
    }
  };

  const defaultDirRef = useRef(defaultDir);
  defaultDirRef.current = defaultDir;
  const handleAddMediaDownloadRef = useRef<(options: any) => Promise<void>>(() => Promise.resolve());
  const handleAddDirectDownloadRef = useRef<(url: string, savePath: string, filename: string, connections: number, lowDiskSpace?: boolean, extras?: DirectDownloadExtras) => Promise<void>>(() => Promise.resolve());
  const handleAddTorrentDownloadRef = useRef<(urlOrPath: string, savePath: string, sequential: boolean) => Promise<void>>(() => Promise.resolve());
  const handleOpenUrlRef = useRef<(payload: any) => void>(() => {});

  useEffect(() => {
    if (theme === "dark") {
      document.documentElement.classList.add("dark");
      document.documentElement.classList.remove("light");
    } else {
      document.documentElement.classList.add("light");
      document.documentElement.classList.remove("dark");
    }
  }, [theme]);

  const handleToggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    localStorage.setItem("zr-theme", next);
  };

  // Load existing tasks and default download folder on mount
  useEffect(() => {
    const loadInitialData = async () => {
      try {
        const initialTasks = await invoke<DownloadTask[]>("get_all_downloads");
        if (Array.isArray(initialTasks)) {
          setTasks(initialTasks);
          const firstActive = initialTasks.find(
            (t) => t.status !== "completed" && t.status !== "completed_with_warning"
          );
          if (firstActive && !selectedTaskId) {
            setSelectedTaskId(firstActive.id);
          }
        }
      } catch (err) {
        console.error("Failed to load downloads:", err);
      }

      try {
        const hist = await invoke<HistoryEntry[]>("get_download_history");
        if (Array.isArray(hist)) {
          setHistoryEntries(hist);
        }
      } catch {}

      try {
        const androidBridge = (window as any).GMAndroidBridge;
        if (androidBridge?.getDownloadPath) {
          const aDir = androidBridge.getDownloadPath();
          if (aDir) setDefaultDir(aDir);
        } else {
          const dir = await invoke<string>("get_default_download_dir");
          if (dir) {
            defaultDirRef.current = dir; // available immediately for a URL passed at app launch
            setDefaultDir(dir);
          }
        }
      } catch {}

      // Check if started with pending URL (e.g. via zr:// protocol or Android Intent)
      try {
        const androidBridge = (window as any).GMAndroidBridge;
        if (androidBridge?.getPendingSharedUrl) {
          const shared = androidBridge.getPendingSharedUrl();
          if (shared && typeof shared === "string" && shared.trim()) {
            setModalInitialUrl(shared.trim());
            setIsAddModalOpen(true);
          }
        }
        const pending = await invoke<any>("get_pending_url");
        if (pending) {
          handleOpenUrlRef.current(pending);
        } else {
          await checkClipboardForAutoInspect();
        }
      } catch {}
    };
    loadInitialData();
  }, []);

  // Listen to Tauri backend events with high-performance requestAnimationFrame batching
  useEffect(() => {
    const pendingUpdates = new Map<string, any>();
    let rafId: number | null = null;

    const flushBatch = () => {
      rafId = null;
      if (pendingUpdates.size === 0) return;
      const updates = Array.from(pendingUpdates.values());
      pendingUpdates.clear();

      setTasks((prev) => {
        let changed = false;
        const next = [...prev];
        const now = new Date();
        const timeStr = `${now.getMinutes()}:${now.getSeconds()}`;

        for (const updated of updates) {
          const index = next.findIndex((t) => t.id === updated.id);
          const speedBps = updated.speed_bps || updated.speedBps || updated.speed_bytes_per_sec || 0;
          const speedKb = Math.round(speedBps / 1024);
          const downloadedBytes = updated.downloaded_bytes ?? updated.downloadedBytes ?? updated.downloaded ?? 0;
          const totalBytes = updated.total_bytes ?? updated.totalBytes ?? updated.total ?? 0;
          const isResumable = Boolean(updated.is_resumable ?? updated.isResumable ?? updated.supports_ranges ?? false);

          if (index >= 0) {
            const current = next[index];
            const prevHistory = current.speedHistory || [];
            const newHistory = speedBps > 0
              ? [...prevHistory, { time: timeStr, speedKb }].slice(-25)
              : prevHistory;

            const effectiveTotal =
              totalBytes === 0 && (current.total_bytes || current.totalBytes || 0) > 0 && downloadedBytes > (current.total_bytes || current.totalBytes || 0)
                ? 0
                : (totalBytes || current.total_bytes || current.totalBytes || 0);

            next[index] = {
              ...current,
              ...updated,
              percent: (updated.percent !== undefined && updated.percent !== null) ? Number(updated.percent) : current.percent,
              downloaded_bytes: downloadedBytes || current.downloaded_bytes || 0,
              downloadedBytes: downloadedBytes || current.downloadedBytes || 0,
              total_bytes: effectiveTotal,
              totalBytes: effectiveTotal,
              is_resumable: isResumable || current.is_resumable || current.isResumable || false,
              isResumable: isResumable || current.isResumable || current.is_resumable || false,
              speed_bytes_per_sec: speedBps,
              speedBps,
              speed_formatted: updated.speed_formatted || updated.speedFormatted || updated.speed || (speedBps > 0 ? (speedBps >= 1048576 ? `${(speedBps / 1048576).toFixed(2)} MB/s` : `${(speedBps / 1024).toFixed(1)} KB/s`) : "0 B/s"),
              speedFormatted: updated.speed_formatted || updated.speedFormatted || updated.speed || (speedBps > 0 ? (speedBps >= 1048576 ? `${(speedBps / 1048576).toFixed(2)} MB/s` : `${(speedBps / 1024).toFixed(1)} KB/s`) : "0 B/s"),
              speed: updated.speed_formatted || updated.speedFormatted || updated.speed || (speedBps > 0 ? (speedBps >= 1048576 ? `${(speedBps / 1048576).toFixed(2)} MB/s` : `${(speedBps / 1024).toFixed(1)} KB/s`) : "0 B/s"),
              eta_formatted: updated.eta_formatted || updated.etaFormatted || updated.eta || "--",
              etaFormatted: updated.eta_formatted || updated.etaFormatted || updated.eta || "--",
              eta: updated.eta_formatted || updated.etaFormatted || updated.eta || "--",
              errorMessage: updated.error_message || updated.errorMessage || current.errorMessage,
              errorLog: updated.errorLog || updated.error_log || current.errorLog || current.error_log,
              speedHistory: newHistory,
            };
            changed = true;
          } else if (!deletedIdsRef.current.has(updated.id)) {
            next.unshift({
              ...updated,
              downloaded_bytes: downloadedBytes,
              downloadedBytes,
              total_bytes: totalBytes,
              totalBytes,
              is_resumable: isResumable,
              isResumable,
              speed_bytes_per_sec: speedBps,
              speedBps,
              speed_formatted: updated.speed_formatted || updated.speedFormatted || updated.speed || (speedBps > 0 ? (speedBps >= 1048576 ? `${(speedBps / 1048576).toFixed(2)} MB/s` : `${(speedBps / 1024).toFixed(1)} KB/s`) : "0 B/s"),
              speedFormatted: updated.speed_formatted || updated.speedFormatted || updated.speed || (speedBps > 0 ? (speedBps >= 1048576 ? `${(speedBps / 1048576).toFixed(2)} MB/s` : `${(speedBps / 1024).toFixed(1)} KB/s`) : "0 B/s"),
              speed: updated.speed_formatted || updated.speedFormatted || updated.speed || (speedBps > 0 ? (speedBps >= 1048576 ? `${(speedBps / 1048576).toFixed(2)} MB/s` : `${(speedBps / 1024).toFixed(1)} KB/s`) : "0 B/s"),
              eta_formatted: updated.eta_formatted || updated.etaFormatted || updated.eta || "--",
              etaFormatted: updated.eta_formatted || updated.etaFormatted || updated.eta || "--",
              eta: updated.eta_formatted || updated.etaFormatted || updated.eta || "--",
              speedHistory: [{ time: timeStr, speedKb }],
            });
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };

    const handleProgress = (event: { payload: any }) => {
      const updated = event.payload;
      const id = updated?.id || updated?.taskId || updated?.task_id;
      if (!updated || !id) return;
      updated.id = id;
      if (updated.status === "completed" || updated.status === "completed_with_warning") {
        notifyCompleted(updated);
      }
      pendingUpdates.set(id, { ...(pendingUpdates.get(id) || {}), ...updated });
      if (!rafId) {
        rafId = window.requestAnimationFrame(flushBatch);
      }
    };

    // 1. Download progress event
    const unlistenProgress = listen<any>("download-progress", handleProgress);

    // 2. Download complete event
    const handleComplete = (event: { payload: any }) => {
      const completed = event.payload;
      const id = completed?.id || completed?.taskId;
      if (!completed || !id) return;
      notifyCompleted(completed);
      setTasks((prev) =>
        prev.map((t) =>
          t.id === id
            ? {
                ...t,
                ...completed,
                status:
                  completed.status === "completed_with_warning"
                    ? "completed_with_warning"
                    : "completed",
                errorMessage:
                  completed.error_message || completed.errorMessage || t.errorMessage,
                total_bytes: completed.total_bytes || t.total_bytes || 0,
                totalBytes: completed.total_bytes || t.totalBytes || 0,
                downloaded_bytes: completed.downloaded_bytes || completed.total_bytes || t.downloaded_bytes || 0,
                downloadedBytes: completed.downloaded_bytes || completed.total_bytes || t.downloadedBytes || 0,
              }
            : t
        )
      );
    };
    const unlistenComplete = listen<any>("download-complete", handleComplete);
    const unlistenZrComplete = listen<any>("zr://completed", handleComplete);

    // 3. Download error event
    const unlistenError = listen<any>("download-error", (event) => {
      const payload = event.payload || {};
      const id = payload.id;
      const error = payload.error || "Download error";
      const errorLog = payload.errorLog || payload.error_log;
      if (id) {
        setTasks((prev) =>
          prev.map((t) =>
            t.id === id
              ? {
                  ...t,
                  status: "error",
                  percent: t.percent >= 100 ? 99 : t.percent,
                  error,
                  errorMessage: error,
                  errorLog: errorLog || t.errorLog || t.error_log,
                }
              : t
          )
        );
      }
    });

    const unlistenLog = listen<any>("download-log", (event) => {
      const payload = event.payload || {};
      const msg = payload.message || "";
      const id = payload.id || payload.taskId;
      if (msg) {
        console.info("[ZR Download]", id || "", msg);
      }
      if (id && msg) {
        setTasks((prev) =>
          prev.map((t) => (t.id === id ? { ...t, progressText: msg } : t))
        );
      }
    });

    // 4. URL received from browser extension (via bridge / protocol)
    const handleOpenUrl = (event: { payload: any }) => {
      const raw = event.payload;
      let targetUrl = "";
      let targetFilename = "";
      let targetQuality = "";
      let autoStart = false;
      let isTorrent = false;
      if (typeof raw === "string") {
        targetUrl = raw;
      } else if (raw && typeof raw === "object" && raw.url) {
        targetUrl = String(raw.url);
        if (raw.filename) {
          targetFilename = String(raw.filename);
        }
        if (raw.quality) {
          targetQuality = String(raw.quality);
        }
        if (raw.autoStart || raw.autostart) {
          autoStart = true;
        }
        if (raw.isTorrent) {
          isTorrent = true;
        }
      }
      if (targetUrl && targetUrl.trim()) {
        lastHandledClipRef.current = targetUrl.trim();
        const now = Date.now();
        const formatIdKey = raw && typeof raw === "object" ? String(raw.formatId || raw.formatid || "") : "";
        const urlKey = `${targetUrl.trim()}_${targetQuality}_${formatIdKey}_${Boolean(raw?.isDirectFile)}`;
        const prevTime = recentOpenUrlsRef.current.get(urlKey);
        if (prevTime !== undefined && now - prevTime < 5000) {
          return; // Ignore duplicate request within 5 seconds
        }
        recentOpenUrlsRef.current.set(urlKey, now);
        for (const [k, ts] of recentOpenUrlsRef.current.entries()) {
          if (now - ts > 10000) recentOpenUrlsRef.current.delete(k);
        }

        let clean = cleanDownloadUrl(targetUrl.trim());
        if (clean.startsWith("@[") && clean.endsWith("]")) {
          clean = clean.slice(2, -1).trim();
        }
        clean = clean.replace(/^["'`[]+|["'`\]]+$/g, "").trim();

        // Check for Instagram direct CDN stream where audio is separate:
        if (
          !raw.isDirectFile && (clean.includes("cdninstagram.com") || clean.includes("fbcdn.net") || (clean.includes("instagram.com") && clean.includes(".mp4"))) && raw.referrer &&
          (raw.referrer.includes("/reel/") || raw.referrer.includes("/p/"))
        ) {
          clean = raw.referrer;
        }

        const lower = clean.toLowerCase();
        if (isTorrent || lower.startsWith("magnet:") || lower.endsWith(".torrent") || lower.includes(".torrent")) {
          if (autoStart) {
            handleAddTorrentDownloadRef.current(clean, defaultDirRef.current, false);
          } else {
            setModalInitialUrl(clean);
            setIsAddModalOpen(true);
          }
          return;
        }

        const effectiveReferer =
          typeof raw.referrer === "string"
            ? raw.referrer
            : typeof raw.referer === "string"
            ? raw.referer
            : "";
        const effectiveCookies = typeof raw.cookies === "string" ? raw.cookies : "";
        const effectiveUserAgent =
          typeof raw.userAgent === "string"
            ? raw.userAgent
            : typeof raw.user_agent === "string"
            ? raw.user_agent
            : "";

        if (autoStart) {
          const hasAudioMuxUrl = Boolean(raw.audioUrl && String(raw.audioUrl).trim());
          const isDirectFile =
            !hasAudioMuxUrl &&
            (raw.isDirectFile ||
            targetQuality?.toLowerCase() === "thumbnail" ||
            targetQuality?.toLowerCase() === "subtitle" ||
            ((lower.endsWith(".zip") ||
              lower.endsWith(".rar") ||
              lower.endsWith(".7z") ||
              lower.endsWith(".tar") ||
              lower.endsWith(".gz") ||
              lower.endsWith(".iso") ||
              lower.endsWith(".exe") ||
              lower.endsWith(".msi") ||
              lower.endsWith(".pdf") ||
              lower.endsWith(".dmg") ||
              lower.endsWith(".jpg") ||
              lower.endsWith(".jpeg") ||
              lower.endsWith(".png") ||
              lower.endsWith(".webp") ||
              lower.endsWith(".vtt") ||
              lower.endsWith(".srt") ||
              lower.includes("timedtext")) &&
              !targetQuality));

          if (isDirectFile) {
            handleAddDirectDownloadRef.current(
              clean,
              defaultDirRef.current,
              targetFilename,
              16,
              Boolean(raw.lowDiskSpace),
              {
                originPageUrl: effectiveReferer || undefined,
                cookies: effectiveCookies || undefined,
                userAgent: effectiveUserAgent || undefined,
              }
            );
          } else {
            const isAudio = targetQuality.toLowerCase().includes("audio");
            const isKick = clean.toLowerCase().includes("kick.com");
            const targetContainer = raw.container
              ? String(raw.container).toUpperCase().includes("TS")
                ? "TS (Video)"
                : isAudio
                ? "MP3 (Audio)"
                : "MP4 (Video)"
              : isAudio
              ? "MP3 (Audio)"
              : "MP4 (Video)";

            let videoStreamId = isKick ? "best" : "bv*";
            if (targetQuality.includes("1080")) {
              videoStreamId = isKick ? "1080p60/1080p/best" : "bv*[height<=1080]";
            } else if (targetQuality.includes("720")) {
              videoStreamId = isKick ? "720p60/720p/best" : "bv*[height<=720]";
            } else if (targetQuality.includes("480")) {
              videoStreamId = isKick ? "480p/best" : "bv*[height<=480]";
            } else if (targetQuality.includes("360")) {
              videoStreamId = isKick ? "360p/best" : "bv*[height<=360]";
            } else if (targetQuality.includes("240")) {
              videoStreamId = isKick ? "240p/best" : "bv*[height<=240]";
            } else if (targetQuality.includes("160")) {
              videoStreamId = isKick ? "160p/best" : "bv*[height<=160]";
            } else if (targetQuality.includes("144")) {
              videoStreamId = isKick ? "144p/best" : "bv*[height<=144]";
            }

            const exactFormatId = raw.formatId ? String(raw.formatId).trim() : "";
            if (exactFormatId && !isAudio && !isKick) {
              videoStreamId = exactFormatId;
            } else if (!isAudio && !isKick && videoStreamId === "bv*") {
              const hm = targetQuality.match(/(\d{3,4})p/);
              if (hm) videoStreamId = `bv*[height<=${hm[1]}]`;
            }

            handleAddMediaDownloadRef.current({
              url: clean,
              saveFolder: defaultDirRef.current,
              customFilename: targetFilename || undefined,
              downloadMode: isAudio ? "audio" : "video",
              container: targetContainer,
              videoStreamId: isAudio ? "" : videoStreamId,
              audioStreamId: isKick ? "" : "ba",
              audioBitrate: "Best",
              enableSubtitles: false,
              subtitleLang: "en",
              subtitleFormat: "srt",
              subtitleSaveMode: "separate",
              enableClip: false,
              startTime: "",
              endTime: "",
              preciseCut: false,
              maxActiveDownloads: 3,
              overwriteFiles: false,
              includeMediaId: false,
              includeAutoSubtitles: false,
              includeSuperRes: false,
              preferredVideoCodec: "default",
              preferredAudioCodec: "default",
              preferredSubtitleFormat: "default",
              preferredFps: "default",
              usePartFiles: !Boolean(raw.lowDiskSpace || raw.low_disk_space || localStorage.getItem("zr_low_disk_space") === "true"),
              lowDiskSpace: Boolean(raw.lowDiskSpace || raw.low_disk_space || localStorage.getItem("zr_low_disk_space") === "true"),
              concurrentConnections: 8,
              referer: effectiveReferer,
              cookies: effectiveCookies || undefined,
              userAgent: effectiveUserAgent || undefined,
              audioStreamUrl: raw.audioUrl ? String(raw.audioUrl).trim() : undefined,
            });
          }
        } else {
          setModalInitialUrl(clean);
          setModalInitialFilename(targetFilename.trim());
          setModalInitialReferer(effectiveReferer);
          setModalInitialCookies(effectiveCookies);
          setModalInitialUserAgent(effectiveUserAgent);
          setIsAddModalOpen(true);
        }
      }
    };
    // Store the handler: a link passed at launch (zr:// protocol) is delivered through this ref.
    handleOpenUrlRef.current = handleOpenUrl;
    const unlistenOpenUrl = listen<any>("open-url", handleOpenUrl);
    // zr open url listener removed

    // Register Android Bridge Dynamic Callbacks
    (window as any).onAndroidSharedUrl = (url: string) => {
      if (url && typeof url === "string" && url.trim()) {
        handleOpenUrl({ payload: url.trim() });
      }
    };

    (window as any).onAndroidFolderSelected = (folder: string) => {
      if (folder && typeof folder === "string" && folder.trim()) {
        setDefaultDir(folder.trim());
      }
    };

    (window as any).onAndroidProgress = (taskId: string, progress: number, eta: string, line: string) => {
      setTasks((prev) => {
        const index = prev.findIndex((t) => t.id === taskId);
        if (index === -1) return prev;
        const current = prev[index];
        const updated = [...prev];
        const percent = typeof progress === "number" ? Math.min(100, Math.max(0, progress)) : current.percent;
        updated[index] = {
          ...current,
          percent,
          eta_formatted: eta || current.eta_formatted,
          status: percent >= 100 ? "completed" : "downloading",
          progressText: line || current.progressText,
        };
        return updated;
      });
    };

    (window as any).onAndroidComplete = (taskId: string, success: boolean, errorMsg?: string) => {
      setTasks((prev) => {
        const index = prev.findIndex((t) => t.id === taskId);
        if (index === -1) return prev;
        const current = prev[index];
        const updated = [...prev];
        updated[index] = {
          ...current,
          percent: success ? 100 : current.percent,
          status: success ? "completed" : "error",
          errorMessage: errorMsg || current.errorMessage,
        };
        return updated;
      });
    };

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      unlistenProgress.then((f) => f()).catch(() => {});
      // unlistenZrProgress removed
      unlistenComplete.then((f) => f()).catch(() => {});
      unlistenZrComplete.then((f) => f()).catch(() => {});
      unlistenError.then((f) => f()).catch(() => {});
      unlistenLog.then((f) => f()).catch(() => {});
      unlistenOpenUrl.then((f) => f()).catch(() => {});
      // unlistenZrOpenUrl removed
      delete (window as any).onAndroidSharedUrl;
      delete (window as any).onAndroidFolderSelected;
      delete (window as any).onAndroidProgress;
      delete (window as any).onAndroidComplete;
    };
  }, []);

  // Check local bridge status periodically via Tauri command
  useEffect(() => {
    const checkBridge = async () => {
      try {
        const status = await invoke<{ port: number; listening: boolean }>("get_bridge_status");
        setBridgeOnline(Boolean(status?.listening));
        if (status?.port && status.port !== bridgePort) {
          setBridgePort(status.port);
        }
      } catch {
        setBridgeOnline(false);
      }
    };
    checkBridge();
    const interval = setInterval(checkBridge, 4000);
    return () => clearInterval(interval);
  }, [bridgePort]);

  // Windows Taskbar Dynamic Progress Bar Sync
  useEffect(() => {
    try {
      const win = getCurrentWindow();
      const activeDownloading = tasks.filter(
        (t) => t.status === "downloading" || t.status === "assembling"
      );
      const activePaused = tasks.filter((t) => t.status === "paused");
      const activeErrors = tasks.filter((t) => t.status === "error");

      const applyProgressBar = (status: ProgressBarStatus, progress: number) => {
        const prev = lastProgressBarRef.current;
        if (prev.status === status && prev.progress === progress) return;
        lastProgressBarRef.current = { status, progress };
        win.setProgressBar(
          status === ProgressBarStatus.None ? { status } : { status, progress }
        ).catch(() => {});
      };

      if (activeDownloading.length > 0) {
        let totalBytes = 0;
        let downloadedBytes = 0;
        let knownBytesCount = 0;
        let totalPercent = 0;

        for (const t of activeDownloading) {
          const total = t.total_bytes || t.totalBytes || 0;
          const down = t.downloaded_bytes || t.downloadedBytes || 0;
          const pct = typeof t.percent === "number" ? t.percent : parseFloat(String(t.percent || 0)) || 0;
          if (total > 0) {
            totalBytes += total;
            downloadedBytes += down;
            knownBytesCount++;
          }
          totalPercent += pct;
        }

        let overallPercent = 0;
        if (knownBytesCount > 0 && totalBytes > 0) {
          overallPercent = Math.min(100, Math.max(0, (downloadedBytes / totalBytes) * 100));
        } else {
          overallPercent = Math.min(100, Math.max(0, totalPercent / activeDownloading.length));
        }

        applyProgressBar(ProgressBarStatus.Normal, Math.round(overallPercent));
      } else if (activePaused.length > 0 && activeDownloading.length === 0) {
        applyProgressBar(ProgressBarStatus.Paused, 50);
      } else if (activeErrors.length > 0 && activeDownloading.length === 0) {
        applyProgressBar(ProgressBarStatus.Error, 100);
      } else {
        applyProgressBar(ProgressBarStatus.None, 0);
      }
    } catch {
      // Non-tauri context fallback
    }
  }, [tasks]);

  // Helper to check if task is a yt-dlp media extraction task
  const isMediaTask = (task?: DownloadTask, id?: string) => {
    const targetId = id || task?.id || "";
    if (targetId.startsWith("media-") || targetId.startsWith("ytdlp-")) return true;
    if (!task) return false;
    const u = (task.url || "").toLowerCase();
    return (
      u.includes("kick.com") ||
      u.includes("youtube.com") ||
      u.includes("youtu.be") ||
      u.includes("instagram.com") ||
      u.includes("twitch.tv") ||
      u.includes("facebook.com") ||
      u.includes("tiktok.com") ||
      u.includes("twitter.com") ||
      u.includes("x.com") ||
      u.includes(".m3u8")
    );
  };

  const isTorrentTask = (task?: DownloadTask, id?: string) => {
    if (task?.category === "torrents") return true;
    const targetId = id || task?.id || "";
    if (targetId.startsWith("torrent-") || targetId.startsWith("bt-") || /^[0-9a-f]{40}$/i.test(targetId)) return true;
    const u = (task?.url || "").toLowerCase();
    return u.startsWith("magnet:") || u.endsWith(".torrent");
  };

  // IDM Action Handlers
  const handlePause = async (id: string) => {
    try {
      const task = tasks.find((t) => t.id === id);
      if (task && isTorrentTask(task, id)) {
        try {
          await invoke("pause_torrent", { idOrHash: task.id });
        } catch (e) {
          console.warn("pause_torrent error:", e);
        }
      } else if (isMediaTask(task, id)) {
        if ((window as any).GMAndroidBridge?.cancelDownload) {
          try { (window as any).GMAndroidBridge.cancelDownload(id); } catch {}
        }
        try {
          await invoke("cancel_download", { taskId: id });
        } catch (e) {
          console.warn("Media cancel_download error:", e);
        }
      } else {
        try {
          await invoke("pause_http_download", { taskId: id });
        } catch (e) {
          console.warn("pause_http_download error:", e);
        }
      }
      setTasks((prev) =>
        prev.map((t) => (t.id === id ? { ...t, status: "paused" } : t))
      );
    } catch (err) {
      console.error("Pause failed:", err);
    }
  };

  const handleResume = async (id: string) => {
    try {
      notifiedRef.current.delete(id);
      const task = tasks.find((t) => t.id === id);
      setTasks((prev) =>
        prev.map((t) =>
          t.id === id
            ? { ...t, status: "downloading", error: undefined, errorMessage: undefined }
            : t
        )
      );

      if (task && isTorrentTask(task, id)) {
        try {
          await invoke("resume_torrent", { idOrHash: task.id });
        } catch (e) {
          console.warn("resume_torrent error:", e);
        }
      } else if (task && isMediaTask(task, id)) {
        // Resume media task using saved options on backend, falling back to start_download
        try {
          await invoke("resume_media_download", { taskId: id });
        } catch (resumeErr) {
          console.warn("resume_media_download fallback to start_download:", resumeErr);
          try {
            const opts = task.options || {
              taskId: task.id,
              url: task.url,
              saveFolder: task.save_path || task.savePath || defaultDirRef.current,
              customFilename: task.filename,
              downloadMode: task.category === "audio" ? "audio" : "video",
              container: task.category === "audio" ? "MP3 (Audio)" : "MP4 (Video)",
              videoStreamId: "best",
              audioStreamId: "ba",
              audioBitrate: "Best",
              enableSubtitles: false,
              subtitleLang: "en",
              subtitleFormat: "srt",
              subtitleSaveMode: "separate",
              enableClip: false,
              startTime: "",
              endTime: "",
              preciseCut: false,
              maxActiveDownloads: 3,
              overwriteFiles: false,
              includeMediaId: false,
              includeAutoSubtitles: false,
              includeSuperRes: false,
              preferredVideoCodec: "default",
              preferredAudioCodec: "default",
              preferredSubtitleFormat: "default",
              preferredFps: "default",
            };
            await invoke("start_download", { options: opts });
          } catch (e) {
            console.error("start_download resume error:", e);
          }
        }
      } else {
        await invoke("resume_http_download", { taskId: id });
      }
    } catch (err) {
      console.error("Resume failed:", err);
    }
  };

  const handleCancel = async (id: string) => {
    try {
      const task = tasks.find((t) => t.id === id);
      if (task && isTorrentTask(task, id)) {
        try {
          await invoke("pause_torrent", { idOrHash: task.id });
        } catch {}
      } else if (isMediaTask(task, id)) {
        if ((window as any).GMAndroidBridge?.cancelDownload) {
          try { (window as any).GMAndroidBridge.cancelDownload(id); } catch {}
        }
        try {
          await invoke("cancel_download", { taskId: id });
        } catch {}
      } else {
        try {
          await invoke("cancel_http_download", { taskId: id });
        } catch {}
      }
      setTasks((prev) =>
        prev.map((t) => (t.id === id ? { ...t, status: "cancelled" } : t))
      );
    } catch (err) {
      console.error("Cancel failed:", err);
    }
  };

  const handleDelete = async (id: string, deleteFile?: boolean) => {
    if (typeof deleteFile !== "boolean") {
      const task = tasks.find((t) => t.id === id) || null;
      if (task) {
        setDeleteConfirmTask(task);
        return;
      }
    }
    const shouldDeleteFile = Boolean(deleteFile);
    deletedIdsRef.current.add(id);
    try {
      const task = tasks.find((t) => t.id === id);
      if (task && isTorrentTask(task, id)) {
        try {
          await invoke("remove_torrent", { idOrHash: task.id, deleteFiles: shouldDeleteFile });
        } catch (e) {
          console.warn("remove_torrent error:", e);
        }
      } else {
        await invoke("remove_http_download", { taskId: id, deleteFile: shouldDeleteFile });
      }
      setTasks((prev) => prev.filter((t) => t.id !== id));
      setActivePopupTaskIds((prev) => prev.filter((pid) => pid !== id));
      if (selectedTaskId === id) setSelectedTaskId(null);
      if (selectedTorrentId === id) setSelectedTorrentId(null);
    } catch (err) {
      deletedIdsRef.current.delete(id);
      console.error("Delete failed:", err);
    }
  };

  const handleStopAll = async () => {
    const current = tasksRef.current;
    // One backend call pauses everything atomically. Pausing tasks one by one lets the queue
    // promote the next waiting download into every slot that frees up, so "Stop All" never
    // actually stopped anything while the queue was non-empty.
    try {
      await invoke("pause_all_downloads_cmd");
    } catch (err) {
      console.warn("pause_all_downloads_cmd failed, pausing one by one:", err);
      current.forEach((t) => {
        if (t.status === "downloading" && !isTorrentTask(t, t.id)) {
          if (isMediaTask(t, t.id)) {
            invoke("cancel_download", { taskId: t.id }).catch(() => {});
          } else {
            invoke("pause_http_download", { taskId: t.id }).catch(() => {});
          }
        }
      });
    }
    // Torrents are managed by their own engine.
    current.forEach((t) => {
      if (t.status === "downloading" && isTorrentTask(t, t.id)) {
        invoke("pause_torrent", { idOrHash: t.id }).catch(() => {});
      }
    });
    setTasks((prev) =>
      prev.map((t) =>
        t.status === "downloading" ||
        t.status === "queued" ||
        t.status === "connecting" ||
        t.status === "assembling"
          ? { ...t, status: "paused" }
          : t
      )
    );
  };

  const handleClearCompleted = async () => {
    const completedTasks = tasks.filter(
      (t) => t.status === "completed" || t.status === "completed_with_warning"
    );
    completedTasks.forEach((t) => deletedIdsRef.current.add(t.id));
    await Promise.all(
      completedTasks.map((t) => {
        if (isTorrentTask(t, t.id)) {
          return invoke("remove_torrent", { idOrHash: t.id, deleteFiles: false }).catch(() => {});
        }
        return invoke("remove_http_download", { taskId: t.id, deleteFile: false }).catch(() => {});
      })
    );
    setTasks((prev) =>
      prev.filter((t) => t.status !== "completed" && t.status !== "completed_with_warning")
    );
    if (selectedTaskId && completedTasks.some((t) => t.id === selectedTaskId)) {
      setSelectedTaskId(null);
    }
  };

  const handleOpenFile = async (path: string) => {
    try {
      await invoke("open_file", { path });
    } catch (err) {
      console.error("Open file error, attempting fallback to open_folder:", err);
      try {
        await invoke("open_folder", { path });
      } catch {}
    }
  };

  const handleOpenFolder = async (path: string) => {
    try {
      await invoke("open_folder", { path });
    } catch (err) {
      console.error("Open folder error:", err);
    }
  };

  const handleOpenDefaultFolder = async () => {
    if (defaultDir) {
      handleOpenFolder(defaultDir);
    }
  };



  const handleAddDirectDownload = async (
    url: string,
    savePath: string,
    filename: string,
    connections: number,
    lowDiskSpace?: boolean,
    extras?: DirectDownloadExtras
  ) => {
    try {
      const isLowSpace = lowDiskSpace !== undefined
        ? lowDiskSpace
        : (localStorage.getItem("zr_low_disk_space") === "true");

      const androidBridge = (window as any).GMAndroidBridge;
      if (androidBridge?.startDownload) {
        const taskId = `direct-${Date.now()}`;
        let finalFilename = filename?.trim() || url.split("/").pop()?.split("?")[0] || "download";
        if (!/\.[a-zA-Z0-9]{2,5}$/.test(finalFilename)) {
          finalFilename = `${finalFilename}.mp4`;
        }
        const newDirectTask: DownloadTask = {
          id: taskId,
          url,
          filename: finalFilename,
          save_path: savePath || defaultDir || "Downloads",
          total_bytes: 0,
          downloaded_bytes: 0,
          percent: 1.0,
          speed_bps: 0,
          speed_formatted: "Connecting...",
          eta_formatted: "--",
          status: "downloading",
          category: "compressed",
          chunk_count: connections || 8,
          is_resumable: true,
          low_disk_space: isLowSpace,
          lowDiskSpace: isLowSpace,
          chunks: [],
          speedHistory: [],
          errorMessage: undefined,
          createdAt: new Date().toLocaleTimeString(),
        };
        setTasks((prev) => [newDirectTask, ...prev.filter((t) => t.id !== newDirectTask.id)]);
        setActivePopupTaskIds((prev) => prev.includes(newDirectTask.id) ? prev : [...prev, newDirectTask.id]);
        androidBridge.startDownload(taskId, url, "best", "", false, "", "", false, "", savePath || "", finalFilename);
        return;
      }
      let cleanDirectUrl = (url || "").trim();
      if (cleanDirectUrl.startsWith("@[") && cleanDirectUrl.endsWith("]")) {
        cleanDirectUrl = cleanDirectUrl.slice(2, -1).trim();
      }
      let cleanDirectFn = (filename || "").trim();
      if (cleanDirectFn.startsWith("@[") && cleanDirectFn.endsWith("]")) {
        cleanDirectFn = cleanDirectFn.slice(2, -1).trim();
      }
      if (cleanDirectFn && !/\.[a-zA-Z0-9]{2,5}$/.test(cleanDirectFn)) {
        if (cleanDirectUrl.includes(".mp4") || cleanDirectUrl.includes("fbcdn.net") || cleanDirectUrl.includes("instagram")) {
          cleanDirectFn = `${cleanDirectFn}.mp4`;
        }
      }
      const taskId = await invoke<string>("start_http_download", {
        url: cleanDirectUrl,
        saveFolder: savePath || null,
        filename: cleanDirectFn || null,
        chunkCount: connections,
        lowDiskSpace: isLowSpace,
        autoConnections: extras?.autoConnections ?? null,
        speedLimitKb: extras?.speedLimitKb ?? null,
        priority: extras?.priority ?? null,
        expectedChecksum: extras?.expectedChecksum ?? null,
        originPageUrl: extras?.originPageUrl ?? null,
        postDownloadAction: extras?.postDownloadAction ?? null,
        postDownloadProgram: extras?.postDownloadProgram ?? null,
        authUsername: extras?.authUsername ?? null,
        authPassword: extras?.authPassword ?? null,
        cookies: extras?.cookies ?? null,
        userAgent: extras?.userAgent ?? null,
      });
      if (cleanDirectUrl) {
        lastHandledClipRef.current = cleanDirectUrl;
        sessionStorage.setItem("zr_last_handled_clipboard", cleanDirectUrl);
        setClipboardNoticeUrl((prev) => (prev === cleanDirectUrl ? null : prev));
      }
      const updated = await invoke<DownloadTask[]>("get_all_downloads");
      setTasks(updated);
      if (taskId) {
        const created = updated.find((t) => t.id === taskId);
        if (created) openDownloadPopup(created);
      }
    } catch (e) {
      console.error("Direct download failed to start:", e);
    }
  };

  const handleToggleGlobalSpeedLimit = async () => {
    try {
      const updated = await invoke<AppSettings>("toggle_global_speed_limit", {
        enabled: !speedLimitEnabled,
      });
      if (updated) applySettingsSummary(updated);
    } catch (e) {
      console.error("Failed to toggle speed limit:", e);
    }
  };

  const handleChangePriority = async (taskId: string, priority: string) => {
    setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, priority } : t)));
    try {
      await invoke("set_task_priority", { taskId, priority });
    } catch (e) {
      console.error("Failed to set priority:", e);
    }
  };

  const handleReorderTasks = async (orderedIds: string[]) => {
    setTasks((prev) => {
      const map = new Map(prev.map((t) => [t.id, t]));
      const reordered: DownloadTask[] = [];
      for (const id of orderedIds) {
        const item = map.get(id);
        if (item) {
          reordered.push(item);
          map.delete(id);
        }
      }
      for (const rest of map.values()) reordered.push(rest);
      return reordered;
    });
    try {
      await invoke("reorder_tasks", { orderedIds });
    } catch (e) {
      console.error("Failed to reorder tasks:", e);
    }
  };

  const handleAddMediaDownload = async (options: any) => {
    try {
      const androidBridge = (window as any).GMAndroidBridge;
      const taskId = options.taskId || `media-${Date.now()}`;

      const isAudio =
        options.downloadMode === "audio" ||
        (options.container && String(options.container).toLowerCase().includes("audio"));

      if (options?.url) {
        const u = String(options.url).trim();
        lastHandledClipRef.current = u;
        sessionStorage.setItem("zr_last_handled_clipboard", u);
        setClipboardNoticeUrl((prev) => (prev === u ? null : prev));
      }

      let finalFilename = options.customFilename?.trim() || options.title?.trim() || "Online Media";
      if (!/\.[a-zA-Z0-9]{2,5}$/.test(finalFilename)) {
        finalFilename = `${finalFilename}${isAudio ? ".mp3" : ".mp4"}`;
      }

      const newMediaTask: DownloadTask = {
        id: taskId,
        url: options.url,
        filename: finalFilename,
        save_path: options.saveFolder || defaultDir || "Downloads",
        total_bytes: 0,
        downloaded_bytes: 0,
        percent: 1.0,
        speed_bps: 0,
        speed_formatted: "Connecting...",
        eta_formatted: "--",
        status: "downloading",
        category: isAudio ? "audio" : "video",
        chunk_count: 1,
        is_resumable: true,
        chunks: [],
        speedHistory: [],
        errorMessage: undefined,
        createdAt: new Date().toLocaleTimeString(),
        options: { ...options, taskId },
      };

      setTasks((prev) => [newMediaTask, ...prev.filter((t) => t.id !== newMediaTask.id)]);
      openDownloadPopup(newMediaTask);

      if (androidBridge?.startDownload) {
        androidBridge.startDownload(
          taskId,
          options.url,
          options.formatId || "best",
          options.container || "MP4",
          options.enableClip || false,
          options.startTime || "",
          options.endTime || "",
          options.enableSubs || false,
          options.subLangs || "",
          options.saveFolder || "",
          finalFilename
        );
      } else {
        const isLowSpace = Boolean(
          options.lowDiskSpace ||
          options.low_disk_space ||
          localStorage.getItem("zr_low_disk_space") === "true"
        );
        let cleanMediaUrl = (options.url || "").trim();
        if (cleanMediaUrl.startsWith("@[") && cleanMediaUrl.endsWith("]")) {
          cleanMediaUrl = cleanMediaUrl.slice(2, -1).trim();
        }
        const invokeOptions = {
          url: cleanMediaUrl,
          saveFolder: options.saveFolder || defaultDirRef.current || "",
          save_folder: options.saveFolder || defaultDirRef.current || "",
          customFilename: finalFilename,
          custom_filename: finalFilename,
          downloadMode: isAudio ? "audio" : "video",
          download_mode: isAudio ? "audio" : "video",
          container: options.container || (isAudio ? "MP3 (Audio)" : "MP4 (Video)"),
          videoStreamId: options.videoStreamId || "best",
          video_stream_id: options.videoStreamId || "best",
          audioStreamId: options.audioStreamId || "best",
          audio_stream_id: options.audioStreamId || "best",
          audioBitrate: options.audioBitrate || "Best",
          audio_bitrate: options.audioBitrate || "Best",
          enableSubtitles: Boolean(options.enableSubtitles),
          enable_subtitles: Boolean(options.enableSubtitles),
          subtitleLang: options.subtitleLang || "en",
          subtitle_lang: options.subtitleLang || "en",
          subtitleFormat: options.subtitleFormat || "srt",
          subtitle_format: options.subtitleFormat || "srt",
          subtitleSaveMode: options.subtitleSaveMode || "separate",
          subtitle_save_mode: options.subtitleSaveMode || "separate",
          enableClip: Boolean(options.enableClip),
          enable_clip: Boolean(options.enableClip),
          startTime: options.startTime || "00:00:00",
          start_time: options.startTime || "00:00:00",
          endTime: options.endTime || "00:00:10",
          end_time: options.endTime || "00:00:10",
          preciseCut: Boolean(options.preciseCut),
          precise_cut: Boolean(options.preciseCut),
          maxActiveDownloads: 3,
          max_active_downloads: 3,
          overwriteFiles: Boolean(options.overwriteFiles),
          overwrite_files: Boolean(options.overwriteFiles),
          includeMediaId: false,
          include_media_id: false,
          includeAutoSubtitles: false,
          include_auto_subtitles: false,
          includeSuperRes: false,
          include_super_res: false,
          preferredVideoCodec: "default",
          preferred_video_codec: "default",
          preferredAudioCodec: "default",
          preferred_audio_codec: "default",
          preferredSubtitleFormat: "default",
          preferred_subtitle_format: "default",
          preferredFps: "default",
          preferred_fps: "default",
          usePartFiles: !isLowSpace,
          use_part_files: !isLowSpace,
          lowDiskSpace: isLowSpace,
          low_disk_space: isLowSpace,
          sponsorBlock: false,
          sponsor_block: false,
          limitSpeed: false,
          limit_speed: false,
          speedLimitKb: 0,
          speed_limit_kb: 0,
          proxy: options.proxy || "",
          cookiesFile: options.cookiesFile || "",
          cookies_file: options.cookiesFile || "",
          cookiesBrowser: options.cookiesBrowser || "",
          cookies_browser: options.cookiesBrowser || "",
          useAria2c: Boolean(options.useAria2c),
          use_aria2c: Boolean(options.useAria2c),
          aria2Connections: options.aria2Connections || 8,
          aria2_connections: options.aria2Connections || 8,
          ytdlpDiscoveryArgs: options.ytdlpDiscoveryArgs || "",
          ytdlp_discovery_args: options.ytdlpDiscoveryArgs || "",
          ytdlpDownloadArgs: options.ytdlpDownloadArgs || "",
          ytdlp_download_args: options.ytdlpDownloadArgs || "",
          translateMetadata: Boolean(options.translateMetadata),
          translate_metadata: Boolean(options.translateMetadata),
          embedMetadata: options.embedMetadata !== false,
          embed_metadata: options.embedMetadata !== false,
          embedThumbnails: options.embedThumbnails !== false,
          embed_thumbnails: options.embedThumbnails !== false,
          cropAudioThumbnails: options.cropAudioThumbnails !== false,
          crop_audio_thumbnails: options.cropAudioThumbnails !== false,
          embedChapters: Boolean(options.embedChapters),
          embed_chapters: Boolean(options.embedChapters),
          splitChapters: Boolean(options.splitChapters),
          split_chapters: Boolean(options.splitChapters),
          embedSubtitlesGlobal: Boolean(options.embedSubtitlesGlobal),
          embed_subtitles_global: Boolean(options.embedSubtitlesGlobal),
          ffmpegThreads: options.ffmpegThreads || 4,
          ffmpeg_threads: options.ffmpegThreads || 4,
          postProcessorArgs: options.postProcessorArgs || "",
          post_processor_args: options.postProcessorArgs || "",
          referer: options.referer || "",
          duration: typeof options.duration === "number" && options.duration > 0 ? options.duration : null,
          priority: options.priority || "normal",
          expectedChecksum: options.expectedChecksum || "",
          postDownloadAction: options.postDownloadAction || "",
          postDownloadProgram: options.postDownloadProgram || "",
          authUsername: options.authUsername || "",
          authPassword: options.authPassword || "",
          cookies: options.cookies || null,
          userAgent: options.userAgent || null,
          audioStreamUrl: options.audioStreamUrl || null,
          taskId,
          task_id: taskId,
        };
        let startErr: string | null = null;
        try {
          // The Rust struct accepts both spellings of a key but rejects a payload that contains BOTH
          // ("duplicate field"), so only the camelCase keys are sent.
          const cleanOptions = Object.fromEntries(
            Object.entries(invokeOptions).filter(([k]) => !k.includes("_"))
          );
          await invoke<string>("ytdlp_download", { options: cleanOptions });
        } catch (err1: any) {
          startErr = err1?.message || err1?.toString() || "Download failed to initialize";
          console.error("ytdlp_download failed:", err1);
        }
        if (startErr) {
          try {
            await emit("download-progress", {
              id: taskId,
              taskId,
              status: "error",
              error_message: startErr,
              errorMessage: startErr,
              speed_formatted: "0 B/s",
              eta_formatted: "--",
            });
          } catch {}
          setTasks((prev) =>
            prev.map((t) =>
              t.id === taskId
                ? {
                    ...t,
                    status: "error",
                    error: startErr,
                    errorMessage: startErr,
                    speed_formatted: "0 B/s",
                    speedFormatted: "0 B/s",
                    eta_formatted: "--",
                  }
                : t
            )
          );
        }
      }
    } catch (e) {
      console.error("Media download failed to start:", e);
    }
  };

  const handleAddTorrentDownload = async (
    urlOrPath: string,
    savePath: string,
    sequential: boolean
  ) => {
    try {
      if (urlOrPath) {
        const u = String(urlOrPath).trim();
        lastHandledClipRef.current = u;
        sessionStorage.setItem("zr_last_handled_clipboard", u);
        setClipboardNoticeUrl((prev) => (prev === u ? null : prev));
      }
      const resp: any = await invoke("add_torrent", {
        request: {
          source: urlOrPath,
          saveFolder: savePath || defaultDir || "Downloads",
          paused: false,
          sequential,
        },
      });

      const infoHash = resp?.info_hash || `torrent-${Date.now()}`;
      const name = resp?.name || (urlOrPath.startsWith("magnet:") ? "Magnet Torrent" : urlOrPath.split(/[/\\]/).pop() || "Torrent");

      const newTorrentTask: DownloadTask = {
        id: infoHash,
        url: urlOrPath,
        filename: name,
        save_path: savePath || defaultDir || "Downloads",
        total_bytes: resp?.total_bytes || 0,
        downloaded_bytes: 0,
        percent: 0.0,
        speed_bps: 0,
        speed_formatted: "Connecting to swarm...",
        eta_formatted: "--",
        status: "downloading",
        category: "torrents",
        chunk_count: 1,
        is_resumable: true,
        chunks: [],
        speedHistory: [],
        errorMessage: undefined,
        createdAt: new Date().toLocaleTimeString(),
      };

      setTasks((prev) => [newTorrentTask, ...prev.filter((t) => t.id !== newTorrentTask.id)]);
      setSelectedTaskId(infoHash);
      setSelectedTorrentId(infoHash);
    } catch (e: any) {
      console.error("Torrent download failed to start:", e);
      throw e;
    }
  };

  useEffect(() => {
    handleAddDirectDownloadRef.current = handleAddDirectDownload;
    handleAddMediaDownloadRef.current = handleAddMediaDownload;
    handleAddTorrentDownloadRef.current = handleAddTorrentDownload;
    defaultDirRef.current = defaultDir;
  });

  // Drag-and-drop listener for .torrent files, .txt link lists, or URL strings
  useEffect(() => {
    const openDroppedLinks = (urls: string[]) => {
      if (urls.length === 1) {
        setModalInitialUrl(urls[0]);
        setModalBatchText("");
        setIsAddModalOpen(true);
      } else if (urls.length > 1) {
        setModalInitialUrl("");
        setModalBatchText(urls.join("\n"));
        setIsAddModalOpen(true);
      }
    };

    const handleDragOver = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
    };

    const handleDrop = async (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const droppedText =
        e.dataTransfer?.getData("text/uri-list") ||
        e.dataTransfer?.getData("text/plain") ||
        "";
      if (droppedText.trim()) {
        const urls = extractUrlsFromText(droppedText);
        if (urls.length > 0) {
          openDroppedLinks(urls);
          return;
        }
      }

      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const path = (file as any).path || file.name;
          if (path && path.toLowerCase().endsWith(".torrent")) {
            setModalInitialUrl(path);
            setIsAddModalOpen(true);
            return;
          }
          if (file.name.toLowerCase().endsWith(".txt")) {
            const content = await file.text().catch(() => "");
            const urls = extractUrlsFromText(content);
            if (urls.length > 0) {
              openDroppedLinks(urls);
              return;
            }
          }
        }
      }
    };

    let unlistenNativeDrop: (() => void) | undefined;
    if (!(window as any).GMAndroidBridge) {
      getCurrentWindow()
        .onDragDropEvent(async (event) => {
          if (event.payload.type !== "drop") return;
          for (const path of event.payload.paths) {
            if (path.toLowerCase().endsWith(".torrent")) {
              setModalInitialUrl(path);
              setIsAddModalOpen(true);
              return;
            }
            if (path.toLowerCase().endsWith(".txt")) {
              try {
                const content = await invoke<string>("read_text_file_content", {
                  filePath: path,
                });
                const urls = extractUrlsFromText(content);
                if (urls.length > 0) {
                  openDroppedLinks(urls);
                  return;
                }
              } catch {}
            }
          }
        })
        .then((fn) => {
          unlistenNativeDrop = fn;
        })
        .catch(() => {});
    }

    window.addEventListener("dragover", handleDragOver);
    window.addEventListener("drop", handleDrop);
    return () => {
      window.removeEventListener("dragover", handleDragOver);
      window.removeEventListener("drop", handleDrop);
      unlistenNativeDrop?.();
    };
  }, []);

  // Category counts
  const handleCopyLink = async (url: string) => {
    if (!url) return;
    lastHandledClipRef.current = url.trim();
    try {
      await navigator.clipboard.writeText(url);
    } catch (err) {
      // Clipboard API can be blocked in some webviews; fall back to a hidden textarea.
      console.warn("Clipboard API failed, using fallback:", err);
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } catch {}
      document.body.removeChild(ta);
    }
  };

  // Retry every failed download one after another (avoids hammering servers all at once).
  const handleRetryFailed = async () => {
    const failed = tasksRef.current.filter((t) => t.status === "error");
    for (const t of failed) {
      await handleResume(t.id);
    }
  };

  // Keyboard shortcuts. The listener is attached once; it reads fresh state/handlers via a ref.
  const shortcutCtxRef = useRef<any>(null);
  shortcutCtxRef.current = {
    blocked: isAddModalOpen || isSettingsOpen || isHelpOpen || Boolean(deleteConfirmTask),
    task: tasks.find((t) => t.id === selectedTaskId) || null,
    onDelete: handleDelete,
    onPause: handlePause,
    onResume: handleResume,
    onOpenFile: handleOpenFile,
  };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const ctx = shortcutCtxRef.current;
      if (!ctx || ctx.blocked || e.isComposing) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return;
      const isInteractive = tag === "BUTTON" || tag === "A";

      // Ctrl/Cmd + N -> add download
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        setModalInitialUrl("");
        setModalInitialFilename("");
        setModalBatchText("");
        setIsAddModalOpen(true);
        return;
      }

      // Ctrl/Cmd + H -> open History
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "h") {
        e.preventDefault();
        setSelectedCategory("all");
        setSelectedStatus("history");
        return;
      }

      const task: DownloadTask | null = ctx.task;
      if (!task || e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === "Delete") {
        e.preventDefault();
        ctx.onDelete(task.id);
      } else if (e.key === " " && !isInteractive) {
        e.preventDefault();
        if (task.status === "downloading") {
          ctx.onPause(task.id);
        } else if (
          task.status === "paused" ||
          task.status === "interrupted" ||
          task.status === "queued" ||
          task.status === "error"
        ) {
          ctx.onResume(task.id);
        }
      } else if (e.key === "Enter" && !isInteractive) {
        if (task.status === "completed" || task.status === "completed_with_warning") {
          e.preventDefault();
          ctx.onOpenFile(task.save_path || task.savePath || "");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Sync history list whenever backend emits history-updated
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen("zr://history-updated", () => {
      invoke<HistoryEntry[]>("get_download_history")
        .then((hist) => {
          if (Array.isArray(hist)) setHistoryEntries(hist);
        })
        .catch(() => {});
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const handleRemoveHistoryEntry = async (id: string) => {
    try {
      const next = await invoke<HistoryEntry[]>("remove_history_entry", { id });
      if (Array.isArray(next)) setHistoryEntries(next);
    } catch {
      setHistoryEntries((prev) => prev.filter((e) => e.id !== id));
    }
  };

  const handleClearHistory = async () => {
    try {
      await invoke("clear_download_history");
      setHistoryEntries([]);
    } catch (e) {
      console.error("Failed to clear history:", e);
    }
  };

  const handleRedownloadFromHistory = (url: string, filename: string) => {
    setModalInitialUrl(url);
    setModalInitialFilename(filename);
    setModalBatchText("");
    setIsAddModalOpen(true);
  };

  const isCompletedStatus = (st?: string) =>
    st === "completed" || st === "completed_with_warning";

  const categoryCounts = useMemo(() => {
    const activeQueueCount = tasks.filter((t) => !isCompletedStatus(t.status)).length;
    const counts: Record<CategoryType, number> = {
      all: activeQueueCount,
      torrents: 0,
      compressed: 0,
      docs: 0,
      images: 0,
      audio: 0,
      programs: 0,
      video: 0,
    };
    tasks.forEach((t) => {
      const cat = (t.category || "docs").toLowerCase() as CategoryType;
      if (cat !== "all" && counts[cat] !== undefined) counts[cat]++;
    });
    return counts;
  }, [tasks]);

  // Status counts
  const statusCounts = useMemo(() => {
    const counts: Record<StatusFilterType, number> = {
      all: tasks.filter((t) => !isCompletedStatus(t.status)).length,
      downloading: 0,
      completed: 0,
      paused: 0,
      error: 0,
      history: historyEntries.length,
    };
    tasks.forEach((t) => {
      const st =
        isCompletedStatus(t.status)
          ? "completed"
          : (t.status as StatusFilterType);
      if (st !== "all" && st !== "history" && counts[st] !== undefined) counts[st]++;
    });
    return counts;
  }, [tasks, historyEntries]);

  // Overall speed and active count
  const { totalSpeedFormatted, activeCount } = useMemo(() => {
    let totalBytesPerSec = 0;
    let count = 0;
    tasks.forEach((t) => {
      if (t.status === "downloading") {
        totalBytesPerSec += t.speed_bytes_per_sec || 0;
        count++;
      }
    });

    let formatted = "0 B/s";
    if (totalBytesPerSec >= 1024 * 1024 * 1024) {
      formatted = `${(totalBytesPerSec / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
    } else if (totalBytesPerSec >= 1024 * 1024) {
      formatted = `${(totalBytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
    } else if (totalBytesPerSec >= 1024) {
      formatted = `${(totalBytesPerSec / 1024).toFixed(0)} KB/s`;
    } else if (totalBytesPerSec > 0) {
      formatted = `${totalBytesPerSec} B/s`;
    }

    return { totalSpeedFormatted: formatted, activeCount: count };
  }, [tasks]);

  // Filtered tasks
  const filteredTasks = useMemo(() => {
    if (selectedStatus === "history") return [];
    return tasks.filter((t) => {
      if (selectedCategory !== "all") {
        const cat = (t.category || "").toLowerCase();
        if (cat !== selectedCategory) return false;
      }
      if (selectedStatus === "all") {
        // Keep All Downloads clean by moving already-downloaded files to Downloaded & History
        if (selectedCategory === "all" && isCompletedStatus(t.status)) {
          return false;
        }
      } else if (selectedStatus === "completed") {
        if (!isCompletedStatus(t.status)) return false;
      } else if (t.status !== selectedStatus) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchName = t.filename.toLowerCase().includes(q);
        const matchUrl = t.url.toLowerCase().includes(q);
        if (!matchName && !matchUrl) return false;
      }
      return true;
    });
  }, [tasks, selectedCategory, selectedStatus, searchQuery]);

  const selectedTask = useMemo(() => {
    return tasks.find((t) => t.id === selectedTaskId) || null;
  }, [tasks, selectedTaskId]);

  const isDark = theme === "dark";

  // Checks GitHub Releases shortly after start and every few hours; shows a banner if newer.
  const appUpdate = useAppUpdate(true);

  return (
    <div className="flex h-screen w-screen overflow-hidden font-sans bg-zr-app text-zr-primary transition-colors duration-150">
      {/* Left Sidebar (IDM Category Tree + Status) */}
      <Sidebar
        selectedCategory={selectedCategory}
        onSelectCategory={setSelectedCategory}
        selectedStatus={selectedStatus}
        onSelectStatus={setSelectedStatus}
        categoryCounts={categoryCounts}
        statusCounts={statusCounts}
        bridgeOnline={bridgeOnline}
        bridgePort={bridgePort}
        onOpenSettings={() => setIsSettingsOpen(true)}
        onOpenHelp={(tab = "help") => {
          setHelpFocusedTaskId(null);
          setHelpInitialTab(tab);
          setIsHelpOpen(true);
        }}
        onOpenMediaModal={() => {
          setModalInitialUrl("");
          setModalInitialFilename("");
          setIsAddModalOpen(true);
        }}
        theme={theme}
      />

      {/* Main Workspace */}
      <div className="flex-1 flex flex-col h-screen min-w-0 overflow-hidden">
        <AppUpdateBanner update={appUpdate} />
        {/* Top IDM Action Ribbon / Toolbar */}
        <Toolbar
          onAddUrl={() => {
            setModalInitialUrl("");
            setModalInitialFilename("");
            setModalBatchText("");
            setIsAddModalOpen(true);
          }}
          onResumeSelected={() => selectedTaskId && handleResume(selectedTaskId)}
          onPauseSelected={() => selectedTaskId && handlePause(selectedTaskId)}
          onStopAll={handleStopAll}
          onDeleteSelected={() => selectedTaskId && handleDelete(selectedTaskId)}
          onClearCompleted={handleClearCompleted}
          onOpenMediaGrabber={() => {
            setModalInitialUrl("");
            setModalInitialFilename("");
            setModalBatchText("");
            setIsAddModalOpen(true);
          }}
          onOpenSettings={() => setIsSettingsOpen(true)}
          onOpenHelp={() => {
            setHelpFocusedTaskId(null);
            setHelpInitialTab("help");
            setIsHelpOpen(true);
          }}
          onOpenDefaultFolder={handleOpenDefaultFolder}
          onRetryFailed={handleRetryFailed}
          failedCount={statusCounts.error}
          hasSelected={Boolean(selectedTaskId)}
          hasActive={activeCount > 0}
          hasCompleted={statusCounts.completed > 0}
          speedLimitEnabled={speedLimitEnabled}
          speedLimitLabel={speedLimitLabel}
          onToggleSpeedLimit={handleToggleGlobalSpeedLimit}
          theme={theme}
        />

        {/* Top Search, Status & View Toggle Bar */}
        <div className="px-5 py-2.5 border-b border-zr bg-zr-surface flex items-center justify-between gap-4 z-10 select-none transition-colors">
          {/* Search Bar */}
          <div className="flex-1 max-w-md">
            <TopBar
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              statusFilter={selectedStatus}
              onStatusFilterChange={(st) => setSelectedStatus(st as StatusFilterType)}
              totalSpeedFormatted={totalSpeedFormatted}
              activeCount={activeCount}
              totalTasksCount={tasks.length}
              onOpenAddModal={() => {
                setModalInitialUrl("");
                setModalInitialFilename("");
                setIsAddModalOpen(true);
              }}
              onClearCompleted={handleClearCompleted}
              theme={theme}
              onToggleTheme={handleToggleTheme}
            />
          </div>

          {/* View Mode Toggle (Table / Card) */}
          <div className="flex items-center space-x-1 p-1 rounded-xl border border-zr bg-zr-surface transition-colors">
            <button
              onClick={() => setViewMode("table")}
              className={`p-1.5 rounded-lg transition-all ${
                viewMode === "table"
                  ? "bg-blue-600 text-white shadow-xs"
                  : "text-zr-secondary hover:text-zr-primary"
              }`}
              title="Table View"
              aria-label="Table View"
            >
              <List className="w-4 h-4" />
            </button>
            <button
              onClick={() => setViewMode("cards")}
              className={`p-1.5 rounded-lg transition-all ${
                viewMode === "cards"
                  ? "bg-blue-600 text-white shadow-xs"
                  : "text-zr-secondary hover:text-zr-primary"
              }`}
              title="Modern Card View"
              aria-label="Card View"
            >
              <LayoutGrid className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Main Content Area */}
        <main className="flex-1 overflow-y-auto p-3 sm:p-5 space-y-4">
          {selectedStatus === "history" ? (
            <HistoryView
              entries={historyEntries}
              searchQuery={searchQuery}
              onOpenFile={handleOpenFile}
              onOpenFolder={handleOpenFolder}
              onRedownload={handleRedownloadFromHistory}
              onCopyUrl={handleCopyLink}
              onRemoveEntry={handleRemoveHistoryEntry}
              onClearHistory={handleClearHistory}
            />
          ) : filteredTasks.length === 0 ? (
            /* Empty State */
            <div className="h-[65vh] flex flex-col items-center justify-center text-center p-8 space-y-4">
              <div className="w-20 h-20 rounded-2xl overflow-hidden flex items-center justify-center shadow-lg border border-white/20 bg-[#D40203]">
                <img
                  src="/icon.png"
                  alt="ZR Downloader"
                  className="w-full h-full object-cover"
                />
              </div>

              <div className="max-w-md space-y-2">
                <h2 className="text-xl font-bold text-zr-primary">
                  {selectedStatus === "all" && selectedCategory === "all" && statusCounts.completed > 0
                    ? "All Downloads Finished!"
                    : "ZR Downloader"}
                </h2>
                <p className="text-[13px] leading-relaxed text-zr-secondary">
                  {selectedStatus === "all" && selectedCategory === "all" && statusCounts.completed > 0
                    ? `No active queue right now. Your ${statusCounts.completed} completed download${statusCounts.completed === 1 ? " is" : "s are"} organized under Downloaded and History.`
                    : "Ultra-fast multi-threaded download acceleration, media stream grabber and BitTorrent client. Paste any download link above or use the browser extension to intercept downloads."}
                </p>
                <div className="pt-2 flex flex-wrap items-center justify-center gap-2.5">
                  <button
                    onClick={() => {
                      setModalInitialUrl("");
                      setModalInitialFilename("");
                      setIsAddModalOpen(true);
                    }}
                    className="px-5 py-2.5 rounded-xl bg-gradient-to-b from-[#3b9bff] to-[#0a6cf0] hover:brightness-105 text-white font-semibold text-[13px] shadow-[0_4px_14px_rgba(10,108,240,0.4)] transition-all inline-flex items-center space-x-2"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Add New Download</span>
                  </button>
                  {statusCounts.completed > 0 && selectedStatus !== "completed" && (
                    <button
                      onClick={() => setSelectedStatus("completed")}
                      className="px-4 py-2.5 rounded-xl border border-zr bg-zr-surface hover:bg-zr-tableHead text-zr-primary font-semibold text-[13px] transition-colors"
                    >
                      Downloaded ({statusCounts.completed})
                    </button>
                  )}
                  {historyEntries.length > 0 && (
                    <button
                      onClick={() => setSelectedStatus("history")}
                      className="px-4 py-2.5 rounded-xl border border-zr bg-zr-surface hover:bg-zr-tableHead text-zr-primary font-semibold text-[13px] transition-colors"
                    >
                      History ({historyEntries.length})
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : viewMode === "table" ? (
            /* IDM High-Density Table View */
            <DownloadTableView
              tasks={filteredTasks}
              selectedTaskId={selectedTaskId}
              onSelectTask={(id) => {
                setSelectedTaskId(id);
                const task = tasks.find((t) => t.id === id);
                if (task) {
                  if (task.category === "torrents") {
                    setSelectedTorrentId(id);
                  } else {
                    openDownloadPopup(task);
                  }
                }
              }}
              onContextMenuTask={(e, id) => {
                setSelectedTaskId(id);
                setContextMenu({ x: e.clientX, y: e.clientY, taskId: id });
              }}
              onPause={handlePause}
              onResume={handleResume}
              onDelete={handleDelete}
              onOpenFile={handleOpenFile}
              onOpenFolder={handleOpenFolder}
              onChangePriority={handleChangePriority}
              onReorderTasks={handleReorderTasks}
              onViewErrorLog={(task) => {
                setHelpFocusedTaskId(task.id);
                setHelpInitialTab("logs");
                setIsHelpOpen(true);
              }}
              theme={theme}
              windowWidth={windowWidth}
            />
          ) : (
            /* Card View */
            <div className="space-y-3">
              {filteredTasks.map((task) => (
                <DownloadItemCard
                  key={task.id}
                  task={task}
                  onPause={handlePause}
                  onResume={handleResume}
                  onCancel={handleCancel}
                  onDelete={handleDelete}
                  onOpenFile={handleOpenFile}
                  onOpenFolder={handleOpenFolder}
                  theme={theme}
                />
              ))}
            </div>
          )}
        </main>

        {/* Torrent Details Drawer (Phase 1) */}
        {selectedTorrentId && (
          <TorrentDetailsDrawer
            torrentId={selectedTorrentId}
            isOpen={Boolean(selectedTorrentId)}
            onClose={() => setSelectedTorrentId(null)}
            theme={theme}
          />
        )}
      </div>

      {/* IDM-Style Independent Download Status Dialogs (Only on Android mobile fallback) */}
      {(window as any).GMAndroidBridge && activePopupTaskIds.map((taskId, index) => {
        const task = tasks.find((t) => t.id === taskId);
        if (!task) return null;
        return (
          <DownloadStatusDialog
            key={task.id}
            task={task}
            isOpen={true}
            dialogIndex={index}
            totalDialogs={activePopupTaskIds.length}
            onClose={() => setActivePopupTaskIds((prev) => prev.filter((id) => id !== task.id))}
            onBringToFront={() => {
              setActivePopupTaskIds((prev) => [...prev.filter((id) => id !== task.id), task.id]);
            }}
            onPause={handlePause}
            onResume={handleResume}
            onCancel={handleCancel}
            onOpenFile={handleOpenFile}
            onOpenFolder={handleOpenFolder}
            theme={theme}
          />
        );
      })}

      {/* Add Download Modal */}
      <AddDownloadModal
        isOpen={isAddModalOpen}
        onClose={() => {
          setIsAddModalOpen(false);
          setModalInitialUrl("");
          setModalInitialFilename("");
          setModalBatchText("");
          setModalInitialReferer("");
          setModalInitialCookies("");
          setModalInitialUserAgent("");
        }}
        defaultUrl={modalInitialUrl}
        defaultFilename={modalInitialFilename}
        defaultBatchText={modalBatchText}
        defaultReferrer={modalInitialReferer}
        defaultCookies={modalInitialCookies}
        defaultUserAgent={modalInitialUserAgent}
        onAddDirectDownload={handleAddDirectDownload}
        onAddMediaDownload={handleAddMediaDownload}
        onAddTorrentDownload={handleAddTorrentDownload}
        theme={theme}
      />

      {/* Preferences / Settings Modal */}
      <PreferencesModal
        appUpdate={appUpdate}
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        defaultDir={defaultDir}
        onChangeDefaultDir={setDefaultDir}
        onSettingsSaved={applySettingsSummary}
        onListImported={() =>
          invoke<DownloadTask[]>("get_all_downloads").then(setTasks).catch(() => {})
        }
        theme={theme}
      />

      {/* Help, GitHub Repository & Failure Logs Modal */}
      <HelpModal
        isOpen={isHelpOpen}
        initialTab={helpInitialTab}
        focusedTaskId={helpFocusedTaskId}
        tasks={tasks}
        onClose={() => {
          setIsHelpOpen(false);
          setHelpFocusedTaskId(null);
        }}
      />

      {/* Delete Task Confirmation Dialog */}
      {deleteConfirmTask && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-[1px] p-4"
          onClick={() => {
            if (!isDeletingTask) setDeleteConfirmTask(null);
          }}
        >
          <div
            className="w-full max-w-md rounded-xl border border-zr bg-zr-surface shadow-2xl p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1.5">
              <h3 className="text-base font-bold text-zr-primary">Delete Download</h3>
              <p className="text-xs text-zr-secondary break-all">
                Choose how to remove{" "}
                <span className="font-semibold text-zr-primary">
                  {deleteConfirmTask.filename || deleteConfirmTask.url}
                </span>
                :
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={isDeletingTask}
                onClick={() => setDeleteConfirmTask(null)}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-zr text-zr-secondary hover:text-zr-primary hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeletingTask}
                onClick={async () => {
                  const id = deleteConfirmTask.id;
                  setIsDeletingTask(true);
                  try {
                    await handleDelete(id, false);
                    setDeleteConfirmTask(null);
                  } finally {
                    setIsDeletingTask(false);
                  }
                }}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-zr bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-zr-primary transition-colors disabled:opacity-50"
              >
                Remove from list
              </button>
              <button
                type="button"
                disabled={isDeletingTask}
                onClick={async () => {
                  const id = deleteConfirmTask.id;
                  setIsDeletingTask(true);
                  try {
                    await handleDelete(id, true);
                    setDeleteConfirmTask(null);
                  } finally {
                    setIsDeletingTask(false);
                  }
                }}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600 hover:bg-red-700 text-white transition-colors disabled:opacity-50"
              >
                Delete file too
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Clipboard Monitor Notice */}
      {clipboardNoticeUrl && (
        <div
          className={`fixed bottom-4 right-4 z-[90] max-w-sm rounded-xl border p-3.5 shadow-2xl ${
            theme === "dark"
              ? "bg-slate-900 border-slate-700 text-slate-100"
              : "bg-white border-slate-200 text-slate-800"
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-xs font-bold text-blue-500 uppercase tracking-wide">
                Download Link Detected
              </div>
              <div className="text-[11px] opacity-80 mt-1 break-all line-clamp-2 font-mono">
                {clipboardNoticeUrl}
              </div>
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 mt-3">
            <button
              type="button"
              onClick={() => setClipboardNoticeUrl(null)}
              className="px-2.5 py-1 rounded text-xs font-medium border border-zr hover:bg-slate-500/10"
            >
              Dismiss
            </button>
            <button
              type="button"
              onClick={() => {
                setModalInitialUrl(clipboardNoticeUrl);
                setModalInitialFilename("");
                setModalBatchText("");
                setIsAddModalOpen(true);
                setClipboardNoticeUrl(null);
              }}
              className="px-3 py-1 rounded text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white"
            >
              Download
            </button>
          </div>
        </div>
      )}

      {/* Right-click context menu for download rows */}
      {contextMenu &&
        (() => {
          const menuTask = tasks.find((t) => t.id === contextMenu.taskId);
          if (!menuTask) return null;
          return (
            <ContextMenu
              x={contextMenu.x}
              y={contextMenu.y}
              task={menuTask}
              onClose={() => setContextMenu(null)}
              onPause={handlePause}
              onResume={handleResume}
              onDelete={(id) => handleDelete(id)}
              onOpenFile={handleOpenFile}
              onOpenFolder={handleOpenFolder}
              onCopyLink={handleCopyLink}
              onRelink={(t) => setRelinkTask(t)}
            />
          );
        })()}

      {/* Relink / Refresh Link Modal */}
      <RelinkModal
        isOpen={Boolean(relinkTask)}
        task={relinkTask}
        onClose={() => setRelinkTask(null)}
        onSuccess={() => {
          invoke<DownloadTask[]>("get_all_downloads").then(setTasks).catch(() => {});
        }}
      />

      {/* 30-second Scheduled Shutdown Cancel Dialog */}
      {shutdownSeconds !== null && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div
            className={`w-full max-w-md rounded-xl border p-5 shadow-2xl ${
              theme === "dark"
                ? "bg-slate-900 border-red-800/60 text-slate-100"
                : "bg-white border-red-200 text-slate-900"
            }`}
          >
            <h3 className="text-base font-bold text-red-500">
              Scheduled System Shutdown
            </h3>
            <p className="text-xs opacity-80 mt-2">
              All scheduled downloads finished. Windows will shut down in{" "}
              <span className="font-bold text-sm">{shutdownSeconds}</span> seconds.
            </p>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={async () => {
                  await invoke("cancel_scheduled_shutdown").catch(() => {});
                  setShutdownSeconds(null);
                }}
                className="px-4 py-2 rounded-lg text-xs font-bold bg-red-600 hover:bg-red-700 text-white transition-colors"
              >
                Cancel Shutdown
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default App;

