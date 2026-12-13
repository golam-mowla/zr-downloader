import React, { useState } from "react";
import {
  History,
  FileCheck,
  FolderOpen,
  RotateCcw,
  Copy,
  Check,
  Trash2,
  Video,
  Music,
  Image as ImageIcon,
  FileText,
  Archive,
  Binary,
  Radio,
  AlertTriangle,
} from "lucide-react";
import { HistoryEntry, formatBytes } from "../types";

interface HistoryViewProps {
  entries: HistoryEntry[];
  searchQuery: string;
  onOpenFile: (path: string) => void;
  onOpenFolder: (path: string) => void;
  onRedownload: (url: string, filename: string) => void;
  onCopyUrl: (url: string) => void;
  onRemoveEntry: (id: string) => void;
  onClearHistory: () => void;
}

const getCategoryIcon = (cat?: string) => {
  const c = (cat || "").toLowerCase();
  if (c === "video") return <Video className="w-4 h-4 text-purple-500 shrink-0" />;
  if (c === "audio") return <Music className="w-4 h-4 text-pink-500 shrink-0" />;
  if (c === "images") return <ImageIcon className="w-4 h-4 text-emerald-400 shrink-0" />;
  if (c === "compressed") return <Archive className="w-4 h-4 text-amber-500 shrink-0" />;
  if (c === "programs") return <Binary className="w-4 h-4 text-teal-500 shrink-0" />;
  if (c === "torrents") return <Radio className="w-4 h-4 text-orange-500 shrink-0" />;
  return <FileText className="w-4 h-4 text-emerald-500 shrink-0" />;
};

const formatDateLabel = (iso?: string) => {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
};

export const HistoryView: React.FC<HistoryViewProps> = ({
  entries,
  searchQuery,
  onOpenFile,
  onOpenFolder,
  onRedownload,
  onCopyUrl,
  onRemoveEntry,
  onClearHistory,
}) => {
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const q = searchQuery.trim().toLowerCase();
  const filtered = q
    ? entries.filter(
        (e) =>
          e.filename.toLowerCase().includes(q) ||
          e.url.toLowerCase().includes(q) ||
          (e.category || "").toLowerCase().includes(q)
      )
    : entries;

  const totalBytesAll = filtered.reduce((acc, e) => acc + (e.totalBytes || 0), 0);

  if (filtered.length === 0) {
    return (
      <div className="h-[60vh] flex flex-col items-center justify-center text-center p-8 space-y-3">
        <div className="w-16 h-16 rounded-2xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center">
          <History className="w-8 h-8 text-indigo-500" />
        </div>
        <h2 className="text-lg font-bold text-zr-primary">
          {q ? "No matching history entries" : "Download History is Empty"}
        </h2>
        <p className="text-[13px] text-zr-secondary max-w-md">
          {q
            ? "Try a different search term or clear your filter."
            : "Completed downloads are automatically recorded here for quick access, re-downloading, and file tracking."}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Header Summary Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl border border-zr bg-zr-surface shadow-xs">
        <div className="flex items-center space-x-2.5">
          <History className="w-5 h-5 text-indigo-500" />
          <div>
            <div className="text-[13.5px] font-bold text-zr-primary">
              Download History ({filtered.length} {filtered.length === 1 ? "file" : "files"})
            </div>
            <div className="text-[11.5px] text-zr-secondary">
              Total downloaded: <span className="font-semibold text-zr-primary">{formatBytes(totalBytesAll)}</span>
            </div>
          </div>
        </div>

        <button
          onClick={onClearHistory}
          className="px-3 py-1.5 rounded-lg border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 hover:bg-red-100 dark:hover:bg-red-950/50 text-red-700 dark:text-red-400 text-[12px] font-semibold flex items-center space-x-1.5 transition-colors"
        >
          <Trash2 className="w-3.5 h-3.5" />
          <span>Clear History</span>
        </button>
      </div>

      {/* History Items List */}
      <div className="rounded-xl border border-zr bg-zr-surface overflow-hidden shadow-xs divide-y divide-zr">
        {filtered.map((item) => {
          const isWarning = item.status === "completed_with_warning";
          const isCopied = copiedId === item.id;
          return (
            <div
              key={item.id}
              className="px-4 py-3 hover:bg-zr-tableHead/60 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="flex items-start space-x-3 min-w-0 flex-1">
                <div className="mt-0.5">{getCategoryIcon(item.category)}</div>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center space-x-2">
                    <span
                      className="font-semibold text-[13px] text-zr-primary truncate"
                      title={item.filename}
                    >
                      {item.filename}
                    </span>
                    {isWarning && (
                      <span
                        title="Completed with conversion warning"
                        className="inline-flex items-center space-x-1 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-600 dark:text-amber-400 text-[10.5px] font-semibold shrink-0"
                      >
                        <AlertTriangle className="w-3 h-3" />
                        <span>Warning</span>
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-zr-secondary">
                    <span className="font-mono font-medium text-zr-primary">
                      {item.totalBytes > 0 ? formatBytes(item.totalBytes) : "Size N/A"}
                    </span>
                    <span>•</span>
                    <span className="capitalize">{item.category || "file"}</span>
                    {item.completedAt && (
                      <>
                        <span>•</span>
                        <span>{formatDateLabel(item.completedAt)}</span>
                      </>
                    )}
                  </div>
                  {item.url && (
                    <div
                      className="text-[11px] text-zr-muted truncate max-w-2xl"
                      title={item.url}
                    >
                      {item.url}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center space-x-1.5 shrink-0">
                <button
                  onClick={() => onOpenFile(item.savePath)}
                  title="Open File"
                  className="p-1.5 rounded-lg border border-zr bg-zr-surface hover:bg-slate-100 dark:hover:bg-slate-800 text-emerald-600 dark:text-emerald-400 transition-colors"
                >
                  <FileCheck className="w-4 h-4" />
                </button>
                <button
                  onClick={() => onOpenFolder(item.savePath)}
                  title="Open Folder"
                  className="p-1.5 rounded-lg border border-zr bg-zr-surface hover:bg-slate-100 dark:hover:bg-slate-800 text-blue-600 dark:text-blue-400 transition-colors"
                >
                  <FolderOpen className="w-4 h-4" />
                </button>
                {item.url && (
                  <button
                    onClick={() => onRedownload(item.url, item.filename)}
                    title="Download Again"
                    className="p-1.5 rounded-lg border border-zr bg-zr-surface hover:bg-slate-100 dark:hover:bg-slate-800 text-indigo-600 dark:text-indigo-400 transition-colors"
                  >
                    <RotateCcw className="w-4 h-4" />
                  </button>
                )}
                {item.url && (
                  <button
                    onClick={() => {
                      onCopyUrl(item.url);
                      setCopiedId(item.id);
                      setTimeout(() => setCopiedId((p) => (p === item.id ? null : p)), 1500);
                    }}
                    title="Copy URL"
                    className="p-1.5 rounded-lg border border-zr bg-zr-surface hover:bg-slate-100 dark:hover:bg-slate-800 text-zr-secondary hover:text-zr-primary transition-colors"
                  >
                    {isCopied ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
                  </button>
                )}
                <button
                  onClick={() => onRemoveEntry(item.id)}
                  title="Remove from History"
                  className="p-1.5 rounded-lg border border-zr bg-zr-surface hover:bg-red-50 dark:hover:bg-red-950/30 text-zr-secondary hover:text-red-600 dark:hover:text-red-400 transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
