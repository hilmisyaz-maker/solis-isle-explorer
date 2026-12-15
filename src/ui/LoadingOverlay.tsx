import React from 'react';
import { LoadingProgressPayload } from '../core/EventBus';

export interface BootLogEntry {
  time: string;
  stageMs?: number;
  message: string;
}

interface LoadingOverlayProps {
  progress: LoadingProgressPayload | null;
  bootLogs?: BootLogEntry[];
}

export const LoadingOverlay: React.FC<LoadingOverlayProps> = ({ progress, bootLogs = [] }) => {
  if (!progress || progress.ready) return null;
  const pct = progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : 0;
  const elapsedSec = typeof progress.elapsedMs === 'number' ? (progress.elapsedMs / 1000).toFixed(1) : null;

  return (
    <div
      data-testid="loading-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/92 p-6"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5 text-slate-100 shadow-2xl">
        <div className="flex items-center justify-between gap-2">
          <span className="font-display text-sm font-bold tracking-wider text-sky-400">
            FAST BOOT • STREAMING SPAWN
          </span>
          <span className="font-mono-num text-sm font-bold text-white">
            {pct}%{elapsedSec ? ` • ${elapsedSec}s` : ''}
          </span>
        </div>
        <div className="mt-3 h-3 w-full overflow-hidden rounded-full bg-slate-800">
          <div
            className="h-full bg-sky-500 transition-all duration-150"
            style={{ width: `${pct}%` }}
          />
        </div>
        <p className="mt-2.5 text-xs text-slate-200">
          {progress.stageId ? <span className="mr-1.5 font-mono-num text-sky-400">[{progress.stageId}]</span> : null}
          {progress.phaseLabel}
        </p>

        {bootLogs.length > 0 && (
          <div
            data-testid="boot-log"
            className="mt-3 max-h-36 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-2 font-mono-num text-[10px] leading-relaxed text-slate-400"
          >
            {bootLogs.slice(-10).map((entry, i) => (
              <div key={`${entry.time}-${i}`} className="flex items-center justify-between gap-2 truncate">
                <span className="truncate">
                  <span className="text-sky-400">[{entry.time}]</span> {entry.message}
                </span>
                {typeof entry.stageMs === 'number' && (
                  <span className="shrink-0 text-emerald-400">{entry.stageMs} ms</span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
