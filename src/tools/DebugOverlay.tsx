import React, { useState } from 'react';
import { CheckCircle2, AlertTriangle, RefreshCw, X, MapPin, Play } from 'lucide-react';
import { LAND_USE_ZONES, QUALITY_PRESETS, QualityPresetId } from '../config/WorldConfig';
import { DebugOverlayState, ValidationReportData } from '../core/EventBus';
import { HudSnapshot } from '../core/GameEngine';
import { OnDemandTestRunSummary, runAllTestSuitesOnDemand } from '../testing/OnDemandTestRunner';
import type { WorldCheckStatus } from '../testing/WorldCheckController';

interface DebugOverlayProps {
  open: boolean;
  profilerOpen: boolean;
  showValidationModal: boolean;
  hud: HudSnapshot;
  debugState: DebugOverlayState;
  validation: ValidationReportData | null;
  checkStatus: WorldCheckStatus;
  onCloseDebug: () => void;
  onToggleProfiler: () => void;
  onOpenValidation: () => void;
  onCloseValidation: () => void;
  onToggleDebugKey: (key: keyof DebugOverlayState) => void;
  onChangeQuality: (preset: QualityPresetId) => void;
  onRevalidate: () => void;
  onRunWorldCheck: () => void;
  onCancelWorldCheck: () => void;
  onToggleFly: () => void;
  onTeleport: (wx: number, wz: number) => void;
  onTeleportLab: () => void;
}

const DEBUG_BUTTONS: Array<{
  key: keyof DebugOverlayState;
  hotkey: string;
  label: string;
}> = [
  { key: 'zoning', hotkey: 'Z', label: 'Zoning Overlay' },
  { key: 'roads', hotkey: 'R', label: 'Road Graph Tiers' },
  { key: 'envelope', hotkey: 'E', label: 'Highway Envelope' },
  { key: 'interchanges', hotkey: 'I', label: 'Interchanges' },
  { key: 'terrainClearance', hotkey: 'T', label: 'Terrain Clearance' },
  { key: 'junctions', hotkey: 'J', label: 'Junctions (Ok/Err)' },
  { key: 'buildings', hotkey: 'B', label: 'Zone Footprints' },
  { key: 'highwayLevels', hotkey: 'H', label: 'Highway Levels' },
  { key: 'rampTopology', hotkey: 'P', label: 'Ramp Topology' },
  { key: 'chunkSeams', hotkey: 'U', label: '128m Chunk Seams' },
  { key: 'errors', hotkey: 'F', label: 'Error Beacons' },
  { key: 'geometryViolations', hotkey: 'V', label: 'Violation Highlights' },
];

export const DebugOverlay: React.FC<DebugOverlayProps> = ({
  open,
  profilerOpen,
  showValidationModal,
  hud,
  debugState,
  validation,
  checkStatus,
  onCloseDebug,
  onToggleProfiler,
  onOpenValidation,
  onCloseValidation,
  onToggleDebugKey,
  onChangeQuality,
  onRevalidate,
  onRunWorldCheck,
  onCancelWorldCheck,
  onToggleFly,
  onTeleport,
  onTeleportLab,
}) => {
  const audit = validation?.roadAudit;
  const problems = validation?.problems ?? [];
  const [testsRunning, setTestsRunning] = useState(false);
  const [testLogs, setTestLogs] = useState<string[]>([]);
  const [testSummary, setTestSummary] = useState<OnDemandTestRunSummary | null>(null);

  const handleRunTests = async () => {
    if (testsRunning) return;
    setTestsRunning(true);
    setTestLogs(['Starting 6-suite compact 4 km test run...']);
    setTestSummary(null);
    try {
      const summary = await runAllTestSuitesOnDemand((line) => {
        setTestLogs((prev) => [...prev.slice(-11), line]);
      });
      setTestSummary(summary);
    } catch (err) {
      setTestLogs((prev) => [...prev, `Runner error: ${err instanceof Error ? err.message : String(err)}`]);
    } finally {
      setTestsRunning(false);
    }
  };

  return (
    <>
      {open && (
        <aside
          data-testid="debug-panel"
          className="fixed left-3 bottom-3 z-30 w-[min(360px,calc(100vw-24px))] max-h-[75vh] overflow-y-auto rounded-lg border border-slate-700 bg-slate-950/92 p-3 text-xs text-slate-200 shadow-2xl"
        >
          <div className="mb-2 flex items-center justify-between border-b border-slate-800 pb-2">
            <span className="font-display font-semibold tracking-wider text-sky-400">
              TELEMETRY &amp; DEBUG LAYERS
            </span>
            <button
              type="button"
              onClick={onCloseDebug}
              className="flex h-8 w-8 items-center justify-center rounded border border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800"
              aria-label="Close Debug Panel"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-x-3 gap-y-1 font-mono-num text-[11px]">
            <div className="text-slate-400">FPS / Frame</div>
            <div className="text-right text-emerald-400">
              {hud.fps} fps ({hud.frameMs.toFixed(1)} ms)
            </div>
            <div className="text-slate-400">Draw Calls / Tris</div>
            <div className="text-right">
              {hud.drawCalls} / {(hud.triangles / 1000).toFixed(1)}k
            </div>
            <div className="text-slate-400">World Meters</div>
            <div className="text-right">
              {Math.round(hud.worldX)}, {Math.round(hud.worldY)}, {Math.round(hud.worldZ)}
            </div>
            <div className="text-slate-400">Floating Origin</div>
            <div className="text-right text-amber-300">
              {hud.originX}, {hud.originZ}
            </div>
            <div className="text-slate-400">Chunk (128m)</div>
            <div className="text-right">
              ({hud.chunkCx}, {hud.chunkCz}) | {hud.loadedChunks} loaded ({hud.pendingChunks} q)
            </div>
            <div className="text-slate-400">Active Zone</div>
            <div className="text-right text-sky-300">{LAND_USE_ZONES[hud.zone].label}</div>
            <div className="text-slate-400">Traffic / Peds</div>
            <div className="text-right text-emerald-300">
              {hud.activeTraffic} cars / {hud.activePedestrians} peds
            </div>
          </div>

          <div className="mt-3 border-t border-slate-800 pt-2">
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Overlay Layers
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {DEBUG_BUTTONS.map((btn) => {
                const active = debugState[btn.key];
                return (
                  <button
                    key={btn.key}
                    type="button"
                    data-debug-key={btn.hotkey}
                    onClick={() => onToggleDebugKey(btn.key)}
                    className={`flex min-h-[38px] items-center justify-between rounded border px-2 py-1 text-left text-[11px] font-medium transition ${
                      active
                        ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                        : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    <span>{btn.label}</span>
                    <span className="font-mono-num rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                      {btn.hotkey}
                    </span>
                  </button>
                );
              })}
              <button
                type="button"
                onClick={onToggleFly}
                className={`flex min-h-[38px] items-center justify-between rounded border px-2 py-1 text-left text-[11px] font-medium transition ${
                  hud.mode === 'survey_fly'
                    ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200'
                    : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
                }`}
              >
                <span>Survey Flight</span>
                <span className="font-mono-num rounded bg-slate-800 px-1.5 py-0.5 text-[10px]">G</span>
              </button>
              <button
                type="button"
                data-testid="profiler-toggle-button"
                onClick={onToggleProfiler}
                className={`flex min-h-[38px] items-center justify-between rounded border px-2 py-1 text-left text-[11px] font-medium transition ${
                  profilerOpen
                    ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                    : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
                }`}
              >
                <span>Profiler HUD</span>
                <span className="font-mono-num rounded bg-slate-800 px-1.5 py-0.5 text-[10px]">O</span>
              </button>
              <button
                type="button"
                onClick={onTeleportLab}
                data-testid="teleport-lab-button"
                className="flex min-h-[38px] items-center justify-between rounded border border-cyan-500/50 bg-cyan-500/15 px-2 py-1 text-left text-[11px] font-semibold text-cyan-200 transition hover:bg-cyan-500/25"
              >
                <span>Junction Lab</span>
                <span className="font-mono-num rounded bg-slate-900 px-1.5 py-0.5 text-[10px]">L</span>
              </button>
              <button
                type="button"
                onClick={onOpenValidation}
                data-testid="debug-open-validation-button"
                className="flex min-h-[38px] items-center justify-between rounded border border-emerald-500/45 bg-emerald-500/15 px-2 py-1 text-left text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
              >
                <span>Checks Report</span>
                <span className="font-mono-num rounded bg-slate-900 px-1.5 py-0.5 text-[10px]">⇧V</span>
              </button>
            </div>
          </div>

          <div className="mt-3 border-t border-slate-800 pt-2">
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Quality Preset
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {(['low', 'medium', 'high'] as QualityPresetId[]).map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => onChangeQuality(q)}
                  className={`min-h-[36px] rounded border px-2 py-1 text-[11px] font-semibold uppercase ${
                    hud.quality === q
                      ? 'border-amber-400 bg-amber-500/20 text-amber-200'
                      : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  {q}
                </button>
              ))}
            </div>
            <div className="mt-1 text-[10px] text-slate-400">
              {QUALITY_PRESETS[hud.quality].label}
            </div>
          </div>

          <div className="mt-3 border-t border-slate-800 pt-2">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Unit Test Suites (4 km Cached)
              </span>
              <button
                type="button"
                data-testid="run-tests-button"
                disabled={testsRunning}
                onClick={() => void handleRunTests()}
                className="flex min-h-[34px] items-center gap-1 rounded border border-emerald-500/50 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
              >
                <Play className="h-3 w-3" />
                <span>{testsRunning ? 'Running...' : 'Run tests'}</span>
              </button>
            </div>
            {testSummary && (
              <div
                data-testid="test-runner-summary"
                className={`mb-1.5 rounded border px-2 py-1 font-mono-num text-[10px] ${
                  testSummary.failed === 0 && testSummary.timedOut === 0
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-red-500/40 bg-red-500/15 text-red-200'
                }`}
              >
                {testSummary.summaryLine}
              </div>
            )}
            {testLogs.length > 0 && (
              <div className="max-h-28 space-y-0.5 overflow-y-auto rounded border border-slate-800 bg-slate-950 p-1.5 font-mono-num text-[10px] text-slate-300">
                {testLogs.map((l, idx) => (
                  <div key={idx} className="truncate">
                    {l}
                  </div>
                ))}
                {testSummary?.failures.map((f, idx) => (
                  <div key={`fail-${idx}`} className="text-red-300">
                    FAIL {f.suite}/{f.name}: expected {f.expected}, actual {f.actual}
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="mt-3 border-t border-slate-800 pt-2">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                24 km Worker Audit (8m Coarse)
              </span>
              <div className="flex items-center gap-1.5">
                {checkStatus.state === 'running' ? (
                  <button
                    type="button"
                    data-testid="debug-cancel-check-button"
                    onClick={onCancelWorldCheck}
                    className="flex min-h-[32px] items-center gap-1 rounded border border-red-500/50 bg-red-500/15 px-2.5 py-1 text-[11px] font-semibold text-red-200 hover:bg-red-500/25"
                  >
                    <X className="h-3 w-3" />
                    <span>Cancel</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="debug-run-check-button"
                    onClick={onRunWorldCheck}
                    className="flex min-h-[32px] items-center gap-1 rounded border border-sky-500/50 bg-sky-500/15 px-2.5 py-1 text-[11px] font-semibold text-sky-200 hover:bg-sky-500/25"
                  >
                    <Play className="h-3 w-3" />
                    <span>Run check</span>
                  </button>
                )}
              </div>
            </div>
            {checkStatus.state !== 'idle' && (
              <div className="space-y-1 rounded border border-slate-800 bg-slate-950 p-1.5 font-mono-num text-[10px]">
                <div className="h-2 w-full overflow-hidden rounded bg-slate-800">
                  <div
                    role="progressbar"
                    aria-valuenow={checkStatus.progressPct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    className={`h-full transition-all ${
                      checkStatus.state === 'error' || checkStatus.state === 'timeout'
                        ? 'bg-red-500'
                        : checkStatus.state === 'cancelled'
                          ? 'bg-amber-400'
                          : 'bg-sky-400'
                    }`}
                    style={{ width: `${checkStatus.progressPct}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-slate-300">
                  <span className="truncate">{checkStatus.label}</span>
                  <span className="ml-2 shrink-0 text-sky-300">{checkStatus.progressPct}%</span>
                </div>
                {checkStatus.timeouts.length > 0 && (
                  <div className="text-red-300">{checkStatus.timeouts.join(' | ')}</div>
                )}
              </div>
            )}
          </div>
        </aside>
      )}

      {showValidationModal && validation && (
        <div
          data-testid="validation-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4"
        >
          <div className="w-full max-w-xl rounded-xl border border-slate-700 bg-slate-900 p-4 text-slate-100 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                {validation.passed ? (
                  <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                ) : (
                  <AlertTriangle className="h-5 w-5 text-amber-400" />
                )}
                <div>
                  <h2 className="font-display text-base font-bold tracking-wide">
                    WORLD, ROAD &amp; SETTLEMENT VALIDATION REPORT
                  </h2>
                  <p className="font-mono-num text-[11px] text-slate-400">
                    Seed {validation.seed} • {(validation.stats.worldSizeMeters / 1000).toFixed(0)} km • Passes:{' '}
                    {validation.passesUsed}/5
                    {validation.loadTimeSeconds !== undefined
                      ? ` • Boot ${validation.loadTimeSeconds.toFixed(2)}s`
                      : ''}{' '}
                    • {validation.passed ? 'ALL CHECKS PASSED' : 'WARNINGS DETECTED'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onCloseValidation}
                className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
                aria-label="Close Validation Report"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {audit && (
              <div className="mt-3 grid grid-cols-2 gap-1.5 rounded-lg border border-slate-800 bg-slate-950/85 p-2.5 font-mono-num text-[11px] sm:grid-cols-3">
                <div>
                  <span className="text-slate-400">Dangling / Overlaps:</span>{' '}
                  <span
                    className={
                      audit.danglingEdges === 0 && audit.overlappingUnconnectedRoads === 0
                        ? 'text-emerald-300'
                        : 'text-red-300'
                    }
                  >
                    {audit.danglingEdges} / {audit.overlappingUnconnectedRoads}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">Patches / Merges:</span>{' '}
                  <span className="text-sky-300">
                    {audit.junctionsWithPatch}/{audit.junctionCount} • {audit.singleSurfaceMerges}/{audit.mergeZoneCount}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">Tunnels / Viaducts:</span>{' '}
                  <span className="text-cyan-300">
                    {validation.stats.tunnelCount ?? 0} / {validation.stats.viaductCount ?? 0}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">IC / Parclo:</span>{' '}
                  <span className="text-amber-300">
                    {validation.stats.interchangeCount ?? 0} / {validation.stats.parcloCount ?? 0}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">Car Bump / Clr:</span>{' '}
                  <span
                    className={
                      (audit.simulatedCarMaxBumpCmPerM ?? 0) < 5 &&
                      (audit.terrainClearanceViolations ?? 0) === 0
                        ? 'text-emerald-300'
                        : 'text-red-300'
                    }
                  >
                    {(audit.simulatedCarMaxBumpCmPerM ?? 0).toFixed(1)} cm/m ({audit.terrainClearanceViolations ?? 0})
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">Mesh / Env:</span>{' '}
                  <span
                    className={
                      audit.meshIssues === 0 && audit.envelopeViolations === 0
                        ? 'text-emerald-300'
                        : 'text-red-300'
                    }
                  >
                    {audit.meshIssues} / {audit.envelopeViolations}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">Caps / Cont:</span>{' '}
                  <span
                    className={
                      audit.endCapViolations === 0 && audit.continuityViolations === 0
                        ? 'text-emerald-300'
                        : 'text-red-300'
                    }
                  >
                    {audit.endCapViolations} / {audit.continuityViolations}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">Coplanar / Float:</span>{' '}
                  <span
                    className={
                      audit.coplanarDeckViolations === 0 && audit.floatingDeckViolations === 0
                        ? 'text-emerald-300'
                        : 'text-red-300'
                    }
                  >
                    {audit.coplanarDeckViolations} / {audit.floatingDeckViolations}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">Stilts / Moves:</span>{' '}
                  <span
                    className={
                      audit.urbanStreetsOnStilts === 0 && audit.interchangeMovementRatePct === 100
                        ? 'text-emerald-300'
                        : 'text-amber-300'
                    }
                  >
                    {audit.urbanStreetsOnStilts} / {audit.interchangeMovementRatePct}%
                  </span>
                </div>
                {validation.geometryAudit && (
                  <div>
                    <span className="text-slate-400">Zigzag / Detour:</span>{' '}
                    <span
                      className={
                        validation.geometryAudit.sharpCorners === 0 &&
                        validation.geometryAudit.zigzags === 0 &&
                        validation.geometryAudit.curvatureViolations === 0 &&
                        validation.geometryAudit.duplicateRoads === 0 &&
                        validation.geometryAudit.maxDetourRatio < 1.4
                          ? 'text-emerald-300'
                          : 'text-red-300'
                      }
                    >
                      {validation.geometryAudit.sharpCorners +
                        validation.geometryAudit.zigzags +
                        validation.geometryAudit.curvatureViolations +
                        validation.geometryAudit.duplicateRoads}{' '}
                      / {validation.geometryAudit.maxDetourRatio.toFixed(2)}x
                    </span>
                  </div>
                )}
                {validation.streetLightAudit && (
                  <div>
                    <span className="text-slate-400">Street Lights:</span>{' '}
                    <span
                      className={
                        validation.streetLightAudit.allStylesPresent &&
                        validation.streetLightAudit.insideLaneOrGoreViolations === 0 &&
                        validation.streetLightAudit.floatingPoleViolations === 0
                          ? 'text-emerald-300'
                          : 'text-amber-300'
                      }
                    >
                      {validation.streetLightAudit.totalLights} (8/8)
                    </span>
                  </div>
                )}
                {validation.coastalCity && (
                  <div>
                    <span className="text-slate-400">{validation.coastalCity.name}:</span>{' '}
                    <span className="text-sky-300">
                      {validation.coastalCity.areaKm2.toFixed(1)} km² ({validation.coastalCity.maxSlopePct.toFixed(1)}%)
                    </span>
                  </div>
                )}
              </div>
            )}

            <div className="mt-3 space-y-2 max-h-[34vh] overflow-y-auto pr-1">
              {[...validation.checks]
                .sort((a, b) => Number(a.passed) - Number(b.passed))
                .map((chk) => (
                <div
                  key={chk.id}
                  className={`flex items-start justify-between gap-3 rounded-lg border px-3 py-2 ${
                    chk.passed
                      ? 'border-slate-800 bg-slate-950/75'
                      : 'border-red-500/45 bg-red-950/35'
                  }`}
                >
                  <div>
                    <div className="text-xs font-semibold text-slate-100">{chk.label}</div>
                    <div className={`font-mono-num mt-0.5 text-[11px] ${chk.passed ? 'text-slate-400' : 'text-red-200'}`}>
                      {chk.passed ? chk.detail : `Reason: ${chk.detail}`}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded px-2 py-0.5 font-mono-num text-[10px] font-bold ${
                      chk.passed
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                        : 'bg-red-500/20 text-red-300 border border-red-500/40'
                    }`}
                  >
                    {chk.passed ? 'PASS' : 'FAIL'}
                  </span>
                </div>
              ))}

              {validation.structureTeleports && validation.structureTeleports.length > 0 && (
                <div className="rounded-lg border border-slate-800 bg-slate-950/75 p-2.5">
                  <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                    Tunnels &amp; Viaducts ({validation.structureTeleports.length}) — Click to Inspect
                  </div>
                  <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                    {validation.structureTeleports.slice(0, 8).map((st) => (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => {
                          onTeleport(st.x, st.z);
                          onCloseValidation();
                        }}
                        className="flex items-center justify-between rounded border border-slate-800 bg-slate-900 px-2 py-1 text-left text-[10px] hover:border-cyan-400"
                      >
                        <span className="truncate font-semibold text-slate-200">
                          {st.kind === 'tunnel' ? 'TUN' : 'VIA'} • {st.label}
                        </span>
                        <span className="font-mono-num ml-1 shrink-0 text-slate-400">
                          {st.lengthMeters}m ({st.maxGradePct}%)
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {validation.settlementFootprints && validation.settlementFootprints.length > 0 && (
                <div className="rounded-lg border border-slate-800 bg-slate-950/75 p-2.5">
                  <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                    Settlement Belts ({validation.settlementFootprints.length}) — Zero Isolated Suburbs
                  </div>
                  <div className="grid grid-cols-1 gap-1 sm:grid-cols-2 font-mono-num text-[10px]">
                    {validation.settlementFootprints.slice(0, 8).map((s) => (
                      <div key={s.settlementId} className="flex items-center justify-between rounded bg-slate-900/90 px-2 py-1">
                        <span className="truncate text-slate-200">{s.name}</span>
                        <span className="ml-1 shrink-0 text-slate-400">
                          {s.beltToCoreRatio}x • {s.suburbCount} sub • iso {s.isolatedSuburbCount}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {validation.gapFillAudit && (
                <div
                  data-testid="gap-fill-audit-panel"
                  className="rounded-lg border border-slate-800 bg-slate-950/80 p-2.5"
                >
                  <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                    <span>
                      Gap Filler ({validation.gapFillAudit.minCoveragePct}% min cov • +{validation.gapFillAudit.totalStreetsAdded} sts)
                    </span>
                    <span
                      className={`font-mono-num text-[10px] ${
                        validation.gapFillAudit.passed ? 'text-emerald-300' : 'text-red-300'
                      }`}
                    >
                      {validation.gapFillAudit.totalEmptyGapCount} gaps • {validation.gapFillAudit.maxGapMeters}m max
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-1 sm:grid-cols-2 font-mono-num text-[10px]">
                    {validation.gapFillAudit.settlements.map((s) => (
                      <div key={s.id} className="flex items-center justify-between rounded bg-slate-900/90 px-2 py-1">
                        <span className="truncate text-slate-200">{s.name}</span>
                        <span
                          className={`ml-1 shrink-0 ${
                            s.coveragePct >= 92 && s.emptyGapCount === 0 ? 'text-emerald-300' : 'text-amber-300'
                          }`}
                        >
                          {s.coveragePct}% • {s.largestGapMeters}m • +{s.buildingsAdded} bldg • {s.emptyGapCount} gap
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {validation.chunkGeometryAudit && (
                <div
                  data-testid="chunk-geometry-audit-panel"
                  className="rounded-lg border border-slate-800 bg-slate-950/80 p-2.5"
                >
                  <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                    <span>
                      Per-Chunk Geometry Audit ({validation.chunkGeometryAudit.chunksChecked} chunks • {validation.chunkGeometryAudit.passesUsed}p)
                    </span>
                    <span
                      className={`font-mono-num text-[10px] ${
                        validation.chunkGeometryAudit.passed ? 'text-emerald-300' : 'text-red-300'
                      }`}
                    >
                      {validation.chunkGeometryAudit.totalViolations} violations
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1 font-mono-num text-[10px] sm:grid-cols-3">
                    <div>
                      <span className="text-slate-400">Sliver Tris:</span>{' '}
                      <span className={validation.chunkGeometryAudit.smallOrSliverTris === 0 ? 'text-emerald-300' : 'text-red-300'}>
                        {validation.chunkGeometryAudit.smallOrSliverTris}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Curb/Lane:</span>{' '}
                      <span className={validation.chunkGeometryAudit.curbLaneOverlaps === 0 ? 'text-emerald-300' : 'text-red-300'}>
                        {validation.chunkGeometryAudit.curbLaneOverlaps}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Markings/Text:</span>{' '}
                      <span className={validation.chunkGeometryAudit.markingOverlaps + validation.chunkGeometryAudit.unreadableTextDecals === 0 ? 'text-emerald-300' : 'text-red-300'}>
                        {validation.chunkGeometryAudit.markingOverlaps}/{validation.chunkGeometryAudit.unreadableTextDecals}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Craters (&gt;1:1.5):</span>{' '}
                      <span className={validation.chunkGeometryAudit.steepTerrainCraters === 0 ? 'text-emerald-300' : 'text-red-300'}>
                        {validation.chunkGeometryAudit.steepTerrainCraters}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Skirt/Cutoff:</span>{' '}
                      <span className={validation.chunkGeometryAudit.thickDeckSkirts + validation.chunkGeometryAudit.cutoffDeckEnds === 0 ? 'text-emerald-300' : 'text-red-300'}>
                        {validation.chunkGeometryAudit.thickDeckSkirts}/{validation.chunkGeometryAudit.cutoffDeckEnds}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Signals/Poles:</span>{' '}
                      <span className={validation.chunkGeometryAudit.tiltedSignals + validation.chunkGeometryAudit.poleViolations === 0 ? 'text-emerald-300' : 'text-red-300'}>
                        {validation.chunkGeometryAudit.tiltedSignals}/{validation.chunkGeometryAudit.poleViolations}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {validation.trafficSignalAudit && (
                <div
                  data-testid="traffic-signal-audit-panel"
                  className="rounded-lg border border-slate-800 bg-slate-950/80 p-2.5"
                >
                  <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                    <span>
                      Traffic Signals ({validation.trafficSignalAudit.signalizedIntersections} int • {validation.trafficSignalAudit.signalDrawCalls} dc)
                    </span>
                    <span
                      className={`font-mono-num text-[10px] ${
                        validation.trafficSignalAudit.passed ? 'text-emerald-300' : 'text-red-300'
                      }`}
                    >
                      {validation.trafficSignalAudit.headsInsideLanes} in-lane • {validation.trafficSignalAudit.redLightViolations} viol
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1 font-mono-num text-[10px] sm:grid-cols-3">
                    <div>
                      <span className="text-slate-400">Heads / Ped:</span>{' '}
                      <span className="text-slate-200">
                        {validation.trafficSignalAudit.totalSignalHeads} / {validation.trafficSignalAudit.totalPedHeads}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Ramp / Stop:</span>{' '}
                      <span className="text-cyan-300">
                        {validation.trafficSignalAudit.rampTerminalsSignalized} / {validation.trafficSignalAudit.stopSignIntersections}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Cycle / Amb+Red:</span>{' '}
                      <span className="text-emerald-300">
                        {validation.trafficSignalAudit.cycleMinSec}-{validation.trafficSignalAudit.cycleMaxSec}s ({validation.trafficSignalAudit.amberSec}+{validation.trafficSignalAudit.allRedSec}s)
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {validation.highwayAlignmentAudit && (
                <div
                  data-testid="highway-alignment-audit-panel"
                  className="rounded-lg border border-slate-800 bg-slate-950/80 p-2.5"
                >
                  <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                    <span>Highway Alignment Audit ({validation.highwayAlignmentAudit.passesUsed} passes)</span>
                    <span
                      className={
                        validation.highwayAlignmentAudit.sharpCorners === 0 &&
                        validation.highwayAlignmentAudit.headingRateViolations === 0 &&
                        validation.highwayAlignmentAudit.joinErrors === 0 &&
                        validation.highwayAlignmentAudit.illegalHighwayEnds === 0 &&
                        validation.highwayAlignmentAudit.stubRoads === 0 &&
                        validation.highwayAlignmentAudit.corridorOverlaps === 0 &&
                        validation.highwayAlignmentAudit.atGradeCrossings === 0
                          ? 'font-mono-num text-[10px] text-emerald-300'
                          : 'font-mono-num text-[10px] text-red-300'
                      }
                    >
                      {validation.highwayAlignmentAudit.violations.length} violations
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1 font-mono-num text-[10px] sm:grid-cols-3">
                    <div>
                      <span className="text-slate-400">Corners/Hdg:</span>{' '}
                      <span
                        className={
                          validation.highwayAlignmentAudit.sharpCorners === 0 &&
                          validation.highwayAlignmentAudit.headingRateViolations === 0
                            ? 'text-emerald-300'
                            : 'text-red-300'
                        }
                      >
                        {validation.highwayAlignmentAudit.sharpCorners}/
                        {validation.highwayAlignmentAudit.headingRateViolations}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Join/Ends/Stubs:</span>{' '}
                      <span
                        className={
                          validation.highwayAlignmentAudit.joinErrors === 0 &&
                          validation.highwayAlignmentAudit.illegalHighwayEnds === 0 &&
                          validation.highwayAlignmentAudit.stubRoads === 0
                            ? 'text-emerald-300'
                            : 'text-red-300'
                        }
                      >
                        {validation.highwayAlignmentAudit.joinErrors}/
                        {validation.highwayAlignmentAudit.illegalHighwayEnds}/
                        {validation.highwayAlignmentAudit.stubRoads}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Corridor/Cross:</span>{' '}
                      <span
                        className={
                          validation.highwayAlignmentAudit.corridorOverlaps === 0 &&
                          validation.highwayAlignmentAudit.atGradeCrossings === 0
                            ? 'text-emerald-300'
                            : 'text-red-300'
                        }
                      >
                        {validation.highwayAlignmentAudit.corridorOverlaps}/
                        {validation.highwayAlignmentAudit.atGradeCrossings}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Disconn Comp:</span>{' '}
                      <span
                        className={
                          validation.highwayAlignmentAudit.disconnectedHighwayComponents === 0
                            ? 'text-emerald-300'
                            : 'text-red-300'
                        }
                      >
                        {validation.highwayAlignmentAudit.disconnectedHighwayComponents}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">MinR / Bank:</span>{' '}
                      <span className="text-sky-300">
                        {Math.round(validation.highwayAlignmentAudit.minArcRadiusMeters)}m /{' '}
                        {validation.highwayAlignmentAudit.maxBankingPct.toFixed(1)}%
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Car Sim Jump:</span>{' '}
                      <span
                        className={
                          validation.highwayAlignmentAudit.carSimFailures === 0
                            ? 'text-emerald-300'
                            : 'text-red-300'
                        }
                      >
                        {validation.highwayAlignmentAudit.carSimMaxJumpCm.toFixed(1)} cm (
                        {validation.highwayAlignmentAudit.carSimFailures} fail)
                      </span>
                    </div>
                  </div>
                  {validation.highwayAlignmentAudit.violations.length > 0 && (
                    <div className="mt-2 max-h-24 space-y-1 overflow-y-auto pr-1">
                      {validation.highwayAlignmentAudit.violations.slice(0, 10).map((hv, idx) => (
                        <div
                          key={`hv-${idx}-${hv.wx}`}
                          className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900 px-2 py-1 text-[10px]"
                        >
                          <div className="min-w-0 truncate text-red-200">
                            <span className="font-mono-num uppercase text-amber-300">[{hv.kind}]</span>{' '}
                            {hv.detail}
                          </div>
                          <button
                            type="button"
                            data-testid={`hw-violation-teleport-${idx}`}
                            onClick={() => {
                              onTeleport(hv.wx, hv.wz);
                              onCloseValidation();
                            }}
                            className="flex shrink-0 items-center gap-1 rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 font-semibold text-sky-300 hover:bg-sky-500/25"
                          >
                            <MapPin className="h-2.5 w-2.5" />
                            Teleport
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {audit && audit.rootCauseAudit && audit.rootCauseAudit.length > 0 && (
                <div className="rounded-lg border border-slate-800 bg-slate-950/75 p-2.5">
                  <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                    Part 0 Root-Cause Highway Rebuild Audit
                  </div>
                  <ul className="space-y-1 font-mono-num text-[10px] text-slate-300">
                    {audit.rootCauseAudit.slice(0, 6).map((line, idx) => (
                      <li key={idx} className="truncate">
                        • {line}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {validation.patternUsage && validation.patternUsage.length > 0 && (
                <div className="rounded-lg border border-slate-800 bg-slate-950/75 p-2.5">
                  <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                    14 Suburb Street Patterns
                  </div>
                  <div className="grid grid-cols-2 gap-1 font-mono-num text-[10px]">
                    {validation.patternUsage.map((p) => (
                      <div key={p.patternId} className="flex items-center justify-between rounded bg-slate-900/80 px-2 py-0.5">
                        <span className="truncate text-slate-300">{p.label}</span>
                        <span className="ml-1 shrink-0 text-emerald-300">{p.suburbCount}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="mt-3 rounded-lg border border-slate-800 bg-slate-950/75 p-2.5">
              <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                <span>Problem List ({problems.length})</span>
                {problems.length === 0 && (
                  <span className="font-mono-num text-[10px] text-emerald-400">0 issues detected</span>
                )}
              </div>
              {problems.length > 0 && (
                <div className="max-h-28 space-y-1.5 overflow-y-auto pr-1">
                  {problems.map((p) => (
                    <div
                      key={p.id}
                      className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-semibold text-red-300">{p.label}</div>
                        <div className="font-mono-num truncate text-[10px] text-slate-400">
                          {p.detail}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          onTeleport(p.wx, p.wz);
                          onCloseValidation();
                        }}
                        className="flex shrink-0 items-center gap-1 rounded border border-sky-500/40 bg-sky-500/15 px-2 py-1 text-[10px] font-semibold text-sky-300 hover:bg-sky-500/25"
                      >
                        <MapPin className="h-3 w-3" />
                        Teleport
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="mt-3 rounded-lg border border-slate-800 bg-slate-950/85 p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                    Full 24 km Gap &amp; Corridor Audit (Web Worker)
                  </div>
                  <div
                    data-testid="world-check-status-label"
                    className="font-mono-num text-[10px] text-slate-300"
                  >
                    {checkStatus.label}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {checkStatus.state === 'running' ? (
                    <button
                      type="button"
                      data-testid="cancel-world-check-button"
                      onClick={onCancelWorldCheck}
                      className="flex min-h-[34px] items-center gap-1 rounded border border-red-500/60 bg-red-500/20 px-3 text-xs font-semibold text-red-200 hover:bg-red-500/30"
                    >
                      <X className="h-3.5 w-3.5" />
                      Cancel
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid="run-world-check-button"
                      onClick={onRunWorldCheck}
                      className="flex min-h-[34px] items-center gap-1 rounded border border-sky-500/60 bg-sky-500/20 px-3 text-xs font-semibold text-sky-200 hover:bg-sky-500/30"
                    >
                      <Play className="h-3.5 w-3.5" />
                      Run check
                    </button>
                  )}
                </div>
              </div>
              {checkStatus.state !== 'idle' && (
                <div className="mt-2">
                  <div className="flex items-center justify-between font-mono-num text-[10px] text-slate-400">
                    <span>
                      Step {checkStatus.currentStep}/{Math.max(1, checkStatus.totalSteps)}
                    </span>
                    <span data-testid="world-check-progress-pct">{checkStatus.progressPct}%</span>
                  </div>
                  <div className="mt-1 h-2 w-full overflow-hidden rounded bg-slate-800">
                    <div
                      role="progressbar"
                      aria-valuenow={checkStatus.progressPct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      className={`h-full transition-all ${
                        checkStatus.state === 'error' || checkStatus.state === 'timeout'
                          ? 'bg-red-500'
                          : checkStatus.state === 'cancelled'
                            ? 'bg-amber-400'
                            : 'bg-emerald-400'
                      }`}
                      style={{ width: `${checkStatus.progressPct}%` }}
                    />
                  </div>
                  {checkStatus.timeouts.length > 0 && (
                    <div className="mt-1 font-mono-num text-[10px] text-red-300">
                      {checkStatus.timeouts.join(' • ')}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onRevalidate}
                  className="flex min-h-[42px] items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-3 text-xs font-semibold text-slate-200 hover:bg-slate-700"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Re-Run Checks
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onTeleportLab();
                    onCloseValidation();
                  }}
                  className="flex min-h-[42px] items-center gap-1.5 rounded-lg border border-cyan-500/50 bg-cyan-500/15 px-3 text-xs font-semibold text-cyan-200 hover:bg-cyan-500/25"
                >
                  <MapPin className="h-3.5 w-3.5" />
                  Go to Interchange Lab [L]
                </button>
              </div>
              <button
                type="button"
                onClick={onCloseValidation}
                className="min-h-[42px] rounded-lg bg-sky-500 px-5 text-xs font-bold text-slate-950 hover:bg-sky-400"
              >
                Continue Exploring
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

