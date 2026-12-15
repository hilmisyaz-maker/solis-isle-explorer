import React from 'react';
import { Compass, Play, SlidersHorizontal } from 'lucide-react';
import { QUALITY_PRESETS, QualityPresetId, WORLD_CONFIG } from '../config/WorldConfig';

interface TitleScreenProps {
  seed: number;
  quality: QualityPresetId;
  onChangeSeed: (seed: number) => void;
  onChangeQuality: (quality: QualityPresetId) => void;
  onStart: () => void;
}

export const TitleScreen: React.FC<TitleScreenProps> = ({
  seed,
  quality,
  onChangeSeed,
  onChangeQuality,
  onStart,
}) => {
  return (
    <div
      data-testid="title-screen"
      className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/62 p-4"
    >
      <div className="w-full max-w-md rounded-2xl border border-slate-700/90 bg-slate-950/92 p-6 text-slate-100 shadow-2xl">
        <div className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.2em] text-sky-400">
          <Compass className="h-4 w-4" />
          <span>24 km Procedural Archipelago</span>
        </div>
        <h1 className="font-display text-4xl font-bold tracking-tight text-white">
          {WORLD_CONFIG.GAME_TITLE}
        </h1>
        <p className="mt-1.5 text-sm text-slate-300">
          Explore a 24 km × 24 km coastal island with Metropolis CBD, Northport &amp; Westcrest
          Cities, mountain tunnels &amp; viaducts, partial cloverleaf interchanges, and 14 suburban
          street patterns across 32 residential styles.
        </p>

        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              World Seed
            </span>
            <input
              type="number"
              value={seed}
              onChange={(e) => {
                const parsed = parseInt(e.target.value, 10);
                if (!Number.isNaN(parsed)) onChangeSeed(parsed);
              }}
              className="font-mono-num h-11 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 text-sm text-white focus:border-sky-400 focus:outline-none"
            />
          </label>

          <div>
            <span className="mb-1 flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              <SlidersHorizontal className="h-3 w-3" />
              Quality Preset
            </span>
            <select
              value={quality}
              onChange={(e) => onChangeQuality(e.target.value as QualityPresetId)}
              className="h-11 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 text-sm text-white focus:border-sky-400 focus:outline-none"
            >
              {(['low', 'medium', 'high'] as QualityPresetId[]).map((q) => (
                <option key={q} value={q}>
                  {QUALITY_PRESETS[q].label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <button
          type="button"
          data-start="true"
          onClick={onStart}
          className="mt-5 flex h-13 w-full items-center justify-center gap-2.5 rounded-xl bg-sky-500 text-base font-bold tracking-wide text-slate-950 shadow-lg transition hover:bg-sky-400 active:scale-[0.99]"
        >
          <Play className="h-5 w-5 fill-current" />
          <span>ENTER WORLD</span>
        </button>

        <div className="mt-4 grid grid-cols-2 gap-2 border-t border-slate-800 pt-3 text-[11px] text-slate-400">
          <div>WASD / Stick: Move • Drag: Orbit</div>
          <div>G: Survey Flight • L: Interchange Lab</div>
          <div>M: Map • `: Debug Panel • V: Audit</div>
          <div>H/P/S/F/I/E: Highway Debug Overlays</div>
        </div>
      </div>
    </div>
  );
};
