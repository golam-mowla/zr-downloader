import React, { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Download, ExternalLink, RefreshCw, Sparkles, X } from "lucide-react";

/** Mirrors `AppUpdateInfo` in src-tauri/src/media.rs (camelCase). */
export interface AppUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseName: string;
  releaseNotes: string;
  releaseUrl: string;
  publishedAt: string;
  assetName: string;
  assetUrl: string;
  assetSize: number;
}

const DISMISS_KEY = "zr-update-dismissed-version";
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // re-check every 6 hours
const FIRST_CHECK_DELAY_MS = 800; // check shortly after app launch (LSD-style)

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  const m = (e as { message?: unknown } | null)?.message;
  return typeof m === "string" ? m : String(e);
}

function fmtSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} KB`;
}

/**
 * Checks GitHub Releases (via the Rust `check_app_update` command).
 * With `autoCheck` it checks shortly after start-up and then every few hours.
 */
export function useAppUpdate(autoCheck: boolean) {
  const [info, setInfo] = useState<AppUpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checkedOnce, setCheckedOnce] = useState(false);
  const [promptDismissed, setPromptDismissed] = useState(false);

  const check = useCallback(async () => {
    setChecking(true);
    setError(null);
    try {
      const res = await invoke<AppUpdateInfo>("check_app_update");
      setInfo(res);
    } catch (e) {
      setError(errText(e));
    } finally {
      setChecking(false);
      setCheckedOnce(true);
    }
  }, []);

  const dismissPrompt = useCallback(() => {
    setPromptDismissed(true);
  }, []);

  const install = useCallback(async () => {
    if (!info?.assetUrl) return;
    setInstalling(true);
    setError(null);
    try {
      // The app closes itself and starts the installer when this succeeds.
      await invoke("install_app_update", { downloadUrl: info.assetUrl });
    } catch (e) {
      setError(errText(e));
      setInstalling(false);
    }
  }, [info]);

  const openReleasePage = useCallback(async () => {
    const url = info?.releaseUrl || "https://github.com/golam-mowla/zr-downloader/releases";
    try {
      await invoke("open_release_page", { url });
    } catch (e) {
      setError(errText(e));
    }
  }, [info]);

  useEffect(() => {
    if (!autoCheck) return;
    const first = window.setTimeout(() => {
      void check();
    }, FIRST_CHECK_DELAY_MS);
    const iv = window.setInterval(() => {
      void check();
    }, CHECK_INTERVAL_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(iv);
    };
  }, [autoCheck, check]);

  return {
    info,
    checking,
    installing,
    error,
    checkedOnce,
    promptDismissed,
    dismissPrompt,
    check,
    install,
    openReleasePage,
  };
}

type UpdateState = ReturnType<typeof useAppUpdate>;

/** Startup "Update Available" dialog modeled after LSD's startup update prompt. */
export const AppUpdatePromptModal: React.FC<{ update: UpdateState }> = ({ update }) => {
  const { info, installing, error, promptDismissed, dismissPrompt, install, openReleasePage } = update;

  const [permanentlyDismissed] = useState<string>(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) || "";
    } catch {
      return "";
    }
  });

  if (!info?.updateAvailable || promptDismissed) return null;
  if (permanentlyDismissed === info.latestVersion) return null;

  const handleLater = () => {
    if (!installing) dismissPrompt();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-[2px] p-4"
      onClick={handleLater}
    >
      <div
        className="w-full max-w-md rounded-xl border border-zr bg-zr-surface shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-zr">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src="/icon.png"
              alt="ZR Downloader"
              className="w-9 h-9 rounded-lg shrink-0 object-cover"
              onError={(e) => {
                (e.currentTarget as HTMLImageElement).style.display = "none";
              }}
            />
            <div className="min-w-0">
              <h2 className="text-[15px] font-bold text-zr-primary leading-tight">
                Update Available
              </h2>
              <div className="text-[12px] text-zr-muted mt-0.5">
                v{info.currentVersion} → v{info.latestVersion}
                {info.assetSize > 0 ? ` • ${fmtSize(info.assetSize)}` : ""}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={handleLater}
            disabled={installing}
            className="px-2.5 py-1 rounded-md text-[12px] font-medium border border-zr text-zr-secondary hover:text-zr-primary hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            Later
          </button>
        </div>

        <div className="p-5 space-y-3.5">
          <p className="text-[13px] text-zr-secondary leading-relaxed">
            New version <b className="text-zr-primary">v{info.latestVersion}</b> is available on GitHub. Do you want to download and install the update now?
          </p>

          {info.releaseNotes && (
            <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap text-[11.5px] leading-snug p-2.5 rounded-lg bg-slate-100 dark:bg-slate-800/70 text-zr-secondary border border-zr">
              {info.releaseNotes}
            </pre>
          )}

          {error && (
            <div className="text-[12px] text-red-600 dark:text-red-400 font-medium bg-red-500/10 border border-red-500/20 rounded-md px-3 py-2">
              Update failed: {error}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5 pt-1">
            {info.assetUrl ? (
              <button
                type="button"
                onClick={() => void install()}
                disabled={installing}
                className="px-3.5 py-2 rounded-lg text-[13px] font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 flex items-center justify-center gap-1.5"
              >
                {installing ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
                <span>{installing ? "Downloading..." : "Update Now"}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void openReleasePage()}
                className="px-3.5 py-2 rounded-lg text-[13px] font-bold text-white bg-blue-600 hover:bg-blue-700 flex items-center justify-center gap-1.5"
              >
                <ExternalLink className="w-4 h-4" />
                <span>Download Page</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleLater}
              disabled={installing}
              className="px-3.5 py-2 rounded-lg text-[13px] font-semibold border border-zr text-zr-secondary hover:text-zr-primary hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              Later
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

/** Slim bar at the top of the window: shown only when a newer GitHub release exists. */
export const AppUpdateBanner: React.FC<{ update: UpdateState }> = ({ update }) => {
  const { info, installing, error, install, openReleasePage } = update;
  const [dismissedVersion, setDismissedVersion] = useState<string>(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) || "";
    } catch {
      return "";
    }
  });

  if (!info?.updateAvailable) return null;
  if (dismissedVersion === info.latestVersion) return null;

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEY, info.latestVersion);
    } catch {
      /* ignore */
    }
    setDismissedVersion(info.latestVersion);
  };

  return (
    <div className="shrink-0 flex flex-wrap items-center gap-2 px-4 py-2 text-[12.5px] font-semibold text-white bg-gradient-to-r from-blue-600 to-cyan-600 border-b border-blue-400">
      <Sparkles className="w-4 h-4 shrink-0" />
      <span className="min-w-0">
        New version <b>v{info.latestVersion}</b> is available (you have v{info.currentVersion})
        {info.assetSize > 0 ? ` - ${fmtSize(info.assetSize)}` : ""}
      </span>
      {error && <span className="text-red-100 font-medium">{error}</span>}
      <div className="ml-auto flex items-center gap-2">
        {info.assetUrl ? (
          <button
            type="button"
            onClick={() => void install()}
            disabled={installing}
            className="px-3 py-1 rounded-md bg-white text-blue-700 hover:bg-blue-50 disabled:opacity-60 flex items-center gap-1.5"
          >
            {installing ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            <span>{installing ? "Downloading..." : "Update now"}</span>
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => void openReleasePage()}
          className="px-3 py-1 rounded-md bg-white/15 hover:bg-white/25 flex items-center gap-1.5"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          <span>What's new</span>
        </button>
        <button
          type="button"
          onClick={dismiss}
          title="Hide until the next release"
          className="p-1 rounded-md hover:bg-white/20"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};

/** Card for Settings: manual check + release notes + 1-click update. */
export const AppUpdatePanel: React.FC<{ update: UpdateState }> = ({ update }) => {
  const { info, checking, installing, error, checkedOnce, check, install, openReleasePage } = update;

  useEffect(() => {
    // open the tab -> check once if nothing was checked yet
    if (!checkedOnce && !checking) void check();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-700 space-y-2.5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-zr-primary">ZR Downloader app updates</div>
          <div className="text-[12px] text-zr-muted">
            {info
              ? info.updateAvailable
                ? `New release v${info.latestVersion} is available (installed: v${info.currentVersion}).`
                : info.latestVersion
                  ? `You are on the latest release (v${info.currentVersion}).`
                  : `Installed: v${info.currentVersion}. No GitHub release published yet.`
              : checking
                ? "Checking GitHub Releases..."
                : "Not checked yet."}
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void check()}
            disabled={checking || installing}
            className="flex items-center space-x-1.5 text-zr-accent hover:underline text-[12px] font-semibold disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checking ? "animate-spin" : ""}`} />
            <span>Check for updates</span>
          </button>
        </div>
      </div>

      {info?.updateAvailable && (
        <div className="space-y-2">
          {info.releaseNotes && (
            <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap text-[11.5px] leading-snug p-2 rounded-md bg-slate-100 dark:bg-slate-800/70 text-zr-secondary">
              {info.releaseNotes}
            </pre>
          )}
          <div className="flex items-center gap-2 flex-wrap">
            {info.assetUrl ? (
              <button
                type="button"
                onClick={() => void install()}
                disabled={installing}
                className="px-3.5 py-1.5 rounded-md text-[12.5px] font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 flex items-center gap-1.5"
              >
                {installing ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                <span>
                  {installing
                    ? "Downloading installer..."
                    : `Update to v${info.latestVersion}${info.assetSize > 0 ? ` (${fmtSize(info.assetSize)})` : ""}`}
                </span>
              </button>
            ) : (
              <span className="text-[12px] text-zr-muted">
                No installer for this OS in the release - open the release page to download it.
              </span>
            )}
            <button
              type="button"
              onClick={() => void openReleasePage()}
              className="px-3 py-1.5 rounded-md text-[12.5px] font-semibold border border-slate-300 dark:border-slate-600 text-zr-secondary hover:text-zr-primary flex items-center gap-1.5"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Release page</span>
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="p-2 rounded-md text-[12px] font-medium bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}
    </div>
  );
};
