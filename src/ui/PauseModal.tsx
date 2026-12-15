import React, { useState } from 'react';
import { QUALITY_PRESETS, QualityPresetId } from '../config/WorldConfig';
import { Play, RotateCcw, ShieldCheck, Sliders, X } from 'lucide-react';

interface PauseModalProps {
  open: boolean;
  seed: number;
  quality: QualityPresetId;
  onResume: () => void;
  onResetSpawn: () => void;
  onRegenerateSeed: (seed: number) => void;
  onChangeQuality: (preset: QualityPresetId) => void;
  onOpenValidation: () => void;
  onOpenSettings: () => void;
}

export const PauseModal: React.FC<PauseModalProps> = ({
  open,
  seed,
  quality,
  onResume,
  onResetSpawn,
  onRegenerateSeed,
  onChangeQuality,
  onOpenValidation,
  onOpenSettings,
}) => {
  const [nextSeed, setNextSeed] = useState(seed);

  if (!open) return null;

  return (
    <div
      data-testid="pause-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/78 p-4"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5 text-slate-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <h2 className="font-display text-lg font-bold tracking-wider text-white">PAUSED</h2>
          <button
            type="button"
            onClick={onResume}
            className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
            aria-label="Resume"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 space-y-3">
          <button
            type="button"
            onClick={onResume}
            className="flex h-12 w-full items-center justify-center gap-2 rounded-lg bg-sky-500 text-sm font-bold text-slate-950 hover:bg-sky-400"
          >
            <Play className="h-4 w-4 fill-current" />
            Resume Exploration
          </button>

          <button
            type="button"
            onClick={() => {
              onResetSpawn();
              onResume();
            }}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-800 text-xs font-semibold text-slate-100 hover:bg-slate-700"
          >
            <RotateCcw className="h-4 w-4" />
            Return to Spawn Overlook
          </button>

          <button
            type="button"
            onClick={onOpenSettings}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-800 text-xs font-semibold text-slate-100 hover:bg-slate-700"
          >
            <Sliders className="h-4 w-4 text-sky-400" />
            Controls, Driving &amp; Graphics Settings
          </button>

          <button
            type="button"
            onClick={() => {
              onResume();
              onOpenValidation();
            }}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-800 text-xs font-semibold text-slate-100 hover:bg-slate-700"
          >
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            View World &amp; Road Validation Report
          </button>

          <div className="border-t border-slate-800 pt-3">
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Quality Preset
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {(['low', 'medium', 'high'] as QualityPresetId[]).map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => onChangeQuality(q)}
                  className={`min-h-[38px] rounded border text-xs font-semibold uppercase ${
                    quality === q
                      ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                      : 'border-slate-700 bg-slate-800 text-slate-300'
                  }`}
                >
                  {q}
                </button>
              ))}
            </div>
            <div className="mt-1 text-[11px] text-slate-400">{QUALITY_PRESETS[quality].label}</div>
          </div>

          <div className="border-t border-slate-800 pt-3">
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Generate New Island Seed
            </div>
            <div className="flex gap-2">
              <input
                type="number"
                value={nextSeed}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  if (!Number.isNaN(v)) setNextSeed(v);
                }}
                className="font-mono-num h-11 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-white"
              />
              <button
                type="button"
                onClick={() => onRegenerateSeed(nextSeed)}
                className="h-11 rounded-lg border border-sky-500/50 bg-sky-500/20 px-4 text-xs font-bold text-sky-200 hover:bg-sky-500/30"
              >
                Rebuild
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
