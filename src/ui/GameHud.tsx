import React from 'react';
import { LAND_USE_ZONES } from '../config/WorldConfig';
import { ValidationReportData } from '../core/EventBus';
import { HudSnapshot } from '../core/GameEngine';
import { RoadGraph } from '../roads/RoadGraph';
import { OverviewMapImage } from '../world/OverviewMapData';
import { RegionPlan } from '../world/RegionPlan';
import {
  CarFront,
  CheckCircle2,
  LogOut,
  Map as MapIcon,
  Moon,
  Pause,
  Plane,
  Settings,
  Sun,
  Terminal,
  Volume2,
} from 'lucide-react';
import { Minimap } from './Minimap';

interface GameHudProps {
  hud: HudSnapshot;
  plan: RegionPlan;
  roadGraph: RoadGraph;
  overviewImage: OverviewMapImage;
  validation: ValidationReportData | null;
  touchActive?: boolean;
  onOpenMap: () => void;
  onOpenPause: () => void;
  onOpenSettings: () => void;
  onToggleDebug: () => void;
  onOpenValidation: () => void;
  onToggleFly: () => void;
  onToggleDusk: () => void;
  onEnterExitVehicle: () => void;
  onHorn: () => void;
}

export const GameHud: React.FC<GameHudProps> = ({
  hud,
  plan,
  roadGraph,
  overviewImage,
  validation,
  touchActive = false,
  onOpenMap,
  onOpenPause,
  onOpenSettings,
  onToggleDebug,
  onOpenValidation,
  onToggleFly,
  onToggleDusk,
  onEnterExitVehicle,
  onHorn,
}) => {
  const modeLabel = hud.drivingVehicle
    ? `${hud.drivingVehicle.label.toUpperCase()}${hud.drivingVehicle.airborne ? ' • AIR' : ''}`
    : hud.mode === 'survey_fly'
      ? 'SURVEY FLY'
      : hud.mode === 'swim'
        ? 'SWIM'
        : 'EXPLORE';

  const passCount = validation ? validation.checks.filter((c) => c.passed).length : 0;
  const totalChecks = validation ? validation.checks.length : 0;
  const speedKmh = Math.round(Math.abs(hud.speedMps) * 3.6);

  return (
    <div className="pointer-events-none fixed inset-0 z-20">
      {/* Responsive Top Header Row — zero overlap at 390px and desktop */}
      <div
        className="fixed inset-x-3 top-3 flex items-start justify-between gap-2"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        {/* Top-left compact region & zone status */}
        <div className="pointer-events-auto min-w-0 max-w-[195px] sm:max-w-xs rounded-lg border border-slate-700/85 bg-slate-950/88 px-2.5 py-2 shadow-lg sm:px-3">
          <div className="truncate font-display text-xs font-bold tracking-wider text-white sm:text-sm">
            {hud.regionName}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-num text-[10px] text-slate-300 sm:text-[11px]">
            <span className="truncate text-sky-400">{LAND_USE_ZONES[hud.zone].label}</span>
            <span>•</span>
            <span>{Math.round(hud.elevationMeters)}m</span>
            <span className="hidden sm:inline">•</span>
            <span className="hidden sm:inline">{speedKmh} km/h</span>
            <span className="hidden sm:inline">•</span>
            <span className="hidden text-emerald-400 sm:inline">{modeLabel}</span>
          </div>
        </div>

        {/* Top-right compact action toolbar + mobile minimap */}
        <div className="pointer-events-auto flex shrink-0 flex-col items-end gap-2">
          <div className="flex items-center gap-1.5">
            {validation && (
              <button
                type="button"
                onClick={onOpenValidation}
                data-testid="validation-badge"
                className={`flex h-9 items-center gap-1 rounded-lg border px-2 font-mono-num text-[11px] font-bold shadow-lg sm:h-10 sm:px-2.5 ${
                  validation.passed
                    ? 'border-emerald-500/50 bg-slate-950/90 text-emerald-300'
                    : 'border-amber-500/60 bg-slate-950/90 text-amber-300'
                }`}
                title="Open Validation Report (Shift+V)"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>
                  {passCount}/{totalChecks}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={onToggleDusk}
              data-testid="dusk-toggle-button"
              className={`flex h-9 items-center gap-1 rounded-lg border px-2 text-xs font-semibold shadow-lg sm:h-10 sm:px-2.5 ${
                hud.isDusk
                  ? 'border-amber-400 bg-amber-500/20 text-amber-200'
                  : 'border-slate-700 bg-slate-950/88 text-slate-200 hover:border-sky-400'
              }`}
              title="Toggle Dusk & Street Lights (N)"
              aria-label="Toggle Dusk Lighting"
            >
              {hud.isDusk ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">[N]</span>
            </button>

            {!hud.drivingVehicle && (
              <button
                type="button"
                onClick={onToggleFly}
                className={`hidden h-10 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-semibold shadow-lg sm:flex ${
                  hud.mode === 'survey_fly'
                    ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200'
                    : 'border-slate-700 bg-slate-950/88 text-slate-200 hover:border-sky-400'
                }`}
                title="Toggle Survey Flight (G)"
              >
                <Plane className="h-4 w-4" />
                <span>[G]</span>
              </button>
            )}

            <button
              type="button"
              onClick={onOpenMap}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-950/88 text-slate-100 shadow-lg hover:border-sky-400 sm:hidden"
              aria-label="Open Map"
            >
              <MapIcon className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={onOpenSettings}
              data-testid="settings-button"
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-950/88 text-slate-100 shadow-lg hover:border-sky-400 sm:h-10 sm:w-10"
              title="Controls & Settings"
              aria-label="Open Settings"
            >
              <Settings className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={onToggleDebug}
              data-testid="debug-toggle-button"
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-950/88 text-slate-100 shadow-lg hover:border-sky-400 sm:h-10 sm:w-10"
              title="Debug & Audit Layers (`)"
              aria-label="Toggle Debug Panel"
            >
              <Terminal className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={onOpenPause}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-950/88 text-slate-100 shadow-lg hover:border-sky-400 sm:h-10 sm:w-10"
              title="Pause Menu (Esc)"
              aria-label="Open Pause Menu"
            >
              <Pause className="h-4 w-4" />
            </button>
          </div>

          <div className={touchActive ? 'block' : 'sm:hidden'}>
            <Minimap
              overviewImage={overviewImage}
              plan={plan}
              roadGraph={roadGraph}
              playerX={hud.worldX}
              playerZ={hud.worldZ}
              playerYaw={hud.yawRad}
              onOpenFullMap={onOpenMap}
            />
          </div>
        </div>
      </div>

      {/* Bottom-center interactive Vehicle Enter / Exit / Horn Bar */}
      {(hud.nearbyVehicle || hud.drivingVehicle) && (
        <div
          className="pointer-events-auto fixed bottom-24 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 sm:bottom-5"
          style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
        >
          {hud.nearbyVehicle && !hud.drivingVehicle && (
            <button
              type="button"
              onClick={onEnterExitVehicle}
              data-testid="enter-vehicle-button"
              className="flex min-h-[48px] items-center gap-2 rounded-xl border border-emerald-400/75 bg-slate-950/92 px-4 text-xs font-bold tracking-wider text-emerald-300 shadow-2xl hover:bg-emerald-500/20"
            >
              <CarFront className="h-4 w-4" />
              <span>
                ENTER {hud.nearbyVehicle.label.toUpperCase()} ({hud.nearbyVehicle.dist.toFixed(1)}m) [Q]
              </span>
            </button>
          )}

          {hud.drivingVehicle && (
            <div className="flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-950/92 px-3 py-1.5 shadow-2xl">
              <div className="px-1.5 font-mono-num">
                <div className="text-[10px] font-bold tracking-wider text-sky-300">
                  {hud.drivingVehicle.label.toUpperCase()}
                </div>
                <div className="text-sm font-bold text-white">{speedKmh} km/h</div>
                {hud.drivingVehicle.domain === 'air' && (
                  <div className="text-[9px] text-amber-300">Space/C: Climb/Dive (&gt;65 km/h)</div>
                )}
              </div>

              <button
                type="button"
                onClick={onHorn}
                data-testid="horn-button"
                className="flex min-h-[46px] items-center gap-1.5 rounded-lg border border-amber-400/60 bg-slate-900 px-3 text-xs font-bold text-amber-300 hover:bg-amber-500/20"
                title="Horn (X)"
              >
                <Volume2 className="h-4 w-4" />
                <span className="hidden sm:inline">[X]</span>
              </button>

              <button
                type="button"
                onClick={onEnterExitVehicle}
                data-testid="exit-vehicle-button"
                className="flex min-h-[46px] items-center gap-1.5 rounded-lg border border-red-400/60 bg-slate-900 px-3 text-xs font-bold text-red-300 hover:bg-red-500/20"
                title="Exit Vehicle (Q)"
              >
                <LogOut className="h-4 w-4" />
                <span>EXIT [Q]</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Desktop bottom-right Minimap (hidden when touch controls occupy bottom-right corner) */}
      {!touchActive && (
        <div className="pointer-events-auto absolute right-4 bottom-4 hidden sm:block">
          <Minimap
            overviewImage={overviewImage}
            plan={plan}
            roadGraph={roadGraph}
            playerX={hud.worldX}
            playerZ={hud.worldZ}
            playerYaw={hud.yawRad}
            onOpenFullMap={onOpenMap}
          />
        </div>
      )}
    </div>
  );
};
