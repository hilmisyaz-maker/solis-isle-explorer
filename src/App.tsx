import { useCallback, useEffect, useRef, useState } from 'react';
import {
  QualityPresetId,
  WORLD_CONFIG,
  detectRecommendedQuality,
} from './config/WorldConfig';
import {
  DebugOverlayState,
  LoadingProgressPayload,
  ValidationReportData,
  getBootStage,
  plog,
  setBootStage,
  worldEvents,
} from './core/EventBus';
import { GameEngine, HudSnapshot } from './core/GameEngine';
import { runStartupSelfCheck } from './core/StartupSelfCheck';
import { InputActionName } from './input/InputManager';
import {
  INITIAL_WORLD_CHECK_STATUS,
  WorldCheckController,
  WorldCheckStatus,
} from './testing/WorldCheckController';
import { DebugOverlay } from './tools/DebugOverlay';
import { FullMapModal } from './ui/FullMapModal';
import { GameHud } from './ui/GameHud';
import { LoadingOverlay, BootLogEntry } from './ui/LoadingOverlay';
import { PauseModal } from './ui/PauseModal';
import {
  GameSettings,
  SettingsModal,
  loadSettings,
  resolveEffectiveQuality,
} from './ui/SettingsModal';
import { TitleScreen } from './ui/TitleScreen';
import { TouchControls } from './ui/TouchControls';
import { CheckCircle2, AlertTriangle, RotateCcw, X } from 'lucide-react';

type ScreenState = 'title' | 'loading' | 'playing' | 'paused';

interface BootErrorInfo {
  message: string;
  file?: string;
  line?: number;
  col?: number;
  stage?: string;
  stack?: string;
}

function parseErrorLocation(
  stack?: string,
  fallbackFile?: string,
  fallbackLine?: number,
  fallbackCol?: number
): { file?: string; line?: number; col?: number } {
  if (fallbackFile && fallbackLine) {
    return { file: fallbackFile, line: fallbackLine, col: fallbackCol };
  }
  if (stack) {
    const match = stack.match(/(?:https?:\/\/[^\s)]+|\/[^\s)]+|[^\s(]+\.[tj]sx?):(\d+):(\d+)/);
    if (match) {
      const full = match[0];
      const colonLast = full.lastIndexOf(':');
      const colonPrev = full.lastIndexOf(':', colonLast - 1);
      const file = colonPrev > 0 ? full.slice(0, colonPrev) : fallbackFile;
      return {
        file,
        line: Number(match[1]) || fallbackLine,
        col: Number(match[2]) || fallbackCol,
      };
    }
  }
  return { file: fallbackFile, line: fallbackLine, col: fallbackCol };
}

const INITIAL_HUD: HudSnapshot = {
  fps: 60,
  frameMs: 16.6,
  drawCalls: 0,
  triangles: 0,
  worldX: 0,
  worldY: 10,
  worldZ: 0,
  originX: 0,
  originZ: 0,
  chunkCx: 0,
  chunkCz: 0,
  loadedChunks: 0,
  pendingChunks: 0,
  speedMps: 0,
  yawRad: 0,
  elevationMeters: 10,
  mode: 'ground',
  regionName: 'Solis Coast',
  zone: 'wilderness',
  quality: 'medium',
  seed: WORLD_CONFIG.DEFAULT_SEED,
  activeTraffic: 0,
  activePedestrians: 0,
  isDusk: false,
  jsMs: 2.0,
  activeLights: 0,
  shadowCasters: 1,
  drivingVehicle: null,
  nearbyVehicle: null,
};

function formatTimeShort(): string {
  const d = new Date();
  return `${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(Math.floor(d.getMilliseconds() / 100))}`;
}

export default function App() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<GameEngine | null>(null);
  // Prevent overlapping world boot attempts from rapid repeated taps.
  const bootInProgressRef = useRef(false);

  const [screen, setScreen] = useState<ScreenState>('title');
  const [seed, setSeed] = useState<number>(WORLD_CONFIG.DEFAULT_SEED);
  const [settings, setSettings] = useState<GameSettings>(() => loadSettings());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [quality, setQuality] = useState<QualityPresetId>(() =>
    loadSettings().qualityChoice === 'auto'
      ? detectRecommendedQuality()
      : resolveEffectiveQuality(loadSettings().qualityChoice)
  );
  const [hud, setHud] = useState<HudSnapshot>(INITIAL_HUD);
  const [loadingProgress, setLoadingProgress] = useState<LoadingProgressPayload | null>(null);
  const [bootLogs, setBootLogs] = useState<BootLogEntry[]>([]);
  const [bootError, setBootError] = useState<BootErrorInfo | null>(null);
  const [validation, setValidation] = useState<ValidationReportData | null>(null);
  const [checkStatus, setCheckStatus] = useState<WorldCheckStatus>(INITIAL_WORLD_CHECK_STATUS);
  const checkControllerRef = useRef<WorldCheckController | null>(null);
  const [showValidationToast, setShowValidationToast] = useState(false);
  const [showValidationModal, setShowValidationModal] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const [profilerOpen, setProfilerOpen] = useState(false);
  const [junctionLabOpen, setJunctionLabOpen] = useState(false);
  const [dayBaseline, setDayBaseline] = useState<Pick<HudSnapshot, 'fps' | 'drawCalls' | 'triangles' | 'activeLights' | 'shadowCasters' | 'jsMs'> | null>(null);
  const [nightBaseline, setNightBaseline] = useState<Pick<HudSnapshot, 'fps' | 'drawCalls' | 'triangles' | 'activeLights' | 'shadowCasters' | 'jsMs'> | null>(null);
  const [mapOpen, setMapOpen] = useState(false);
  const [debugState, setDebugState] = useState<DebugOverlayState>({
    zoning: false,
    envelope: false,
    interchanges: false,
    terrainClearance: false,
    roads: false,
    junctions: false,
    buildings: false,
    highwayLevels: false,
    rampTopology: false,
    chunkSeams: false,
    errors: false,
    geometryViolations: false,
  });

  const appendBootLog = useCallback((message: string) => {
    setBootLogs((prev) => {
      if (prev.length > 0 && prev[prev.length - 1].message === message) return prev;
      return [...prev.slice(-24), { time: formatTimeShort(), message }];
    });
  }, []);

  // Expose DOM body state for clean browser verification
  useEffect(() => {
    document.body.dataset.state = bootError ? 'error' : screen;
  }, [screen, bootError]);

  // Global safe-boot runtime error and unhandledrejection trap
  useEffect(() => {
    const isBenignHmr = (msg: string) =>
      msg.includes('WebSocket') || msg.includes('vite/hmr') || msg.includes('ResizeObserver');

    const prevOnError = window.onerror;
    const onError = (e: ErrorEvent) => {
      const msg = e.message || String(e.error || 'Unknown script error');
      if (isBenignHmr(msg)) return;
      const stage = getBootStage();
      const stack = e.error instanceof Error ? e.error.stack : `${e.filename}:${e.lineno}:${e.colno}`;
      const loc = parseErrorLocation(stack, e.filename || undefined, e.lineno || undefined, e.colno || undefined);
      appendBootLog(`ERROR [${stage}]: ${msg}`);
      setBootError((prev) =>
        prev && prev.message === msg
          ? prev
          : { message: msg, file: loc.file, line: loc.line, col: loc.col, stage, stack }
      );
    };

    window.onerror = (message, source, lineno, colno, error) => {
      const msg = error instanceof Error ? error.message : String(message || 'Script error');
      if (!isBenignHmr(msg)) {
        const stage = getBootStage();
        const stack = error instanceof Error ? error.stack : undefined;
        const loc = parseErrorLocation(stack, source || undefined, lineno || undefined, colno || undefined);
        appendBootLog(`ONERROR [${stage}]: ${msg}`);
        setBootError((prev) =>
          prev && prev.message === msg
            ? prev
            : { message: msg, file: loc.file, line: loc.line, col: loc.col, stage, stack }
        );
      }
      if (typeof prevOnError === 'function') {
        return prevOnError(message, source, lineno, colno, error);
      }
      return false;
    };

    const onRejection = (e: PromiseRejectionEvent) => {
      const reason = e.reason;
      const msg = reason instanceof Error ? reason.message : String(reason || 'Unhandled rejection');
      if (isBenignHmr(msg)) return;
      const stage = getBootStage();
      const stack = reason instanceof Error ? reason.stack : undefined;
      const loc = parseErrorLocation(stack);
      appendBootLog(`PROMISE ERROR [${stage}]: ${msg}`);
      setBootError((prev) =>
        prev && prev.message === msg
          ? prev
          : { message: msg, file: loc.file, line: loc.line, col: loc.col, stage, stack }
      );
    };

    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.onerror = prevOnError;
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, [appendBootLog]);

  const screenRef = useRef<ScreenState>(screen);
  screenRef.current = screen;
  const modalStateRef = useRef({ settingsOpen, showValidationModal, mapOpen, debugOpen, junctionLabOpen });
  modalStateRef.current = { settingsOpen, showValidationModal, mapOpen, debugOpen, junctionLabOpen };

  const handleEngineAction = useCallback((action: InputActionName) => {
    switch (action) {
      case 'toggleMap':
        if (modalStateRef.current.settingsOpen) return;
        setMapOpen((prev) => {
          const next = !prev;
          if (screenRef.current === 'playing') {
            engineRef.current?.setPaused(next);
          }
          return next;
        });
        break;
      case 'togglePause': {
        const m = modalStateRef.current;
        if (m.settingsOpen) {
          setSettingsOpen(false);
          if (screenRef.current === 'playing') engineRef.current?.setPaused(false);
          return;
        }
        if (m.showValidationModal) {
          setShowValidationModal(false);
          return;
        }
        if (m.junctionLabOpen) {
          setJunctionLabOpen(false);
          return;
        }
        if (m.mapOpen) {
          setMapOpen(false);
          if (screenRef.current === 'playing') engineRef.current?.setPaused(false);
          return;
        }
        if (m.debugOpen) {
          setDebugOpen(false);
          return;
        }
        setScreen((prev) => {
          if (prev === 'playing') {
            engineRef.current?.setPaused(true);
            return 'paused';
          }
          if (prev === 'paused') {
            engineRef.current?.setPaused(false);
            return 'playing';
          }
          return prev;
        });
        break;
      }
      case 'toggleDebugPanel':
        setDebugOpen((prev) => !prev);
        break;
      case 'toggleProfiler':
        setProfilerOpen((prev) => !prev);
        break;
      case 'toggleValidation':
        setShowValidationToast(false);
        setShowValidationModal((prev) => !prev);
        break;
      case 'teleportLab':
        setJunctionLabOpen(true);
        break;
    }
  }, []);

  const lastBaselineUpdateMsRef = useRef(0);
  const lastBaselineDuskRef = useRef<boolean | null>(null);

  const bootWorldSafe = useCallback(
    async (engine: GameEngine, targetSeed: number, nextQuality: QualityPresetId) => {
      if (bootInProgressRef.current) return;
      bootInProgressRef.current = true;
      checkControllerRef.current?.cancelCheck();
      setCheckStatus(INITIAL_WORLD_CHECK_STATUS);
      setBootError(null);
      setBootLogs([]);
      setBootStage('boot-start');
      plog('boot-start', `Seed=${targetSeed}, quality=${nextQuality}`);
      engine.setQualityPreset(nextQuality);
      setLoadingProgress({ loaded: 2, total: 100, phaseLabel: 'Starting world generation...', ready: false });
      setScreen('loading');
      try {
        await engine.initializeWorld(targetSeed);
        appendBootLog('World chunks streamed. Entering island...');
        setScreen('playing');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : undefined;
        const stage = getBootStage();
        const loc = parseErrorLocation(stack);
        console.error('[SafeBoot] World initialization failed:', err);
        appendBootLog(`BOOT FAILED [${stage}]: ${msg}`);
        setBootError({
          message: msg,
          file: loc.file,
          line: loc.line,
          col: loc.col,
          stage,
          stack,
        });
      } finally {
        bootInProgressRef.current = false;
      }
    },
    [appendBootLog]
  );

  // Mount Three.js engine once
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const unsubBootLog = worldEvents.on('bootLog', ({ stage, message }) => {
      appendBootLog(`[${stage}] ${message}`);
    });

    const selfCheck = runStartupSelfCheck();
    if (!selfCheck.ok) {
      setBootError({
        message: `Startup self-check failed — missing functions: ${selfCheck.missing.join(', ')}`,
        stage: getBootStage(),
      });
      unsubBootLog();
      return;
    }

    let engine: GameEngine;
    let resolvedInitQuality: QualityPresetId = quality;
    try {
      setBootStage('webgl-init');
      plog('webgl-init', 'Initializing WebGL renderer...');
      const initialQualityChoice =
        settings.qualityChoice === 'auto' ? null : quality;
      engine = new GameEngine(container, WORLD_CONFIG.DEFAULT_SEED, initialQualityChoice, {
        onHudUpdate: (snap) => {
          setHud(snap);
          if (screenRef.current === 'playing') {
            const now = performance.now();
            if (
              lastBaselineDuskRef.current !== snap.isDusk ||
              now - lastBaselineUpdateMsRef.current >= 450
            ) {
              lastBaselineDuskRef.current = snap.isDusk;
              lastBaselineUpdateMsRef.current = now;
              const b = {
                fps: snap.fps,
                drawCalls: snap.drawCalls,
                triangles: snap.triangles,
                activeLights: snap.activeLights,
                shadowCasters: snap.shadowCasters,
                jsMs: snap.jsMs,
              };
              if (snap.isDusk) setNightBaseline(b);
              else setDayBaseline(b);
            }
          }
        },
        onAction: handleEngineAction,
        onAutoPause: () => {
          setScreen((prev) => (prev === 'playing' ? 'paused' : prev));
        },
      });
      resolvedInitQuality = engine.getQualityPreset();
      setQuality(resolvedInitQuality);
      engine.setFpsCap(settings.fpsCap30);
      engine.setLaneAssist(settings.laneAssist);
      engine.setAudioVolume(settings.audioVolume);
      engine.input.setLookSensitivity(settings.lookSensitivity);
      engineRef.current = engine;
      setBootStage('title');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      const loc = parseErrorLocation(stack);
      setBootError({
        message: `WebGL Engine initialization failed: ${msg}`,
        file: loc.file,
        line: loc.line,
        col: loc.col,
        stage: getBootStage(),
        stack,
      });
      unsubBootLog();
      return;
    }

    const unsubProgress = worldEvents.on('loadingProgress', (p) => {
      setLoadingProgress(p);
      appendBootLog(`${p.phaseLabel} (${p.loaded}/${p.total})`);
    });
    const unsubDebug = worldEvents.on('debugOverlayChanged', (st) => setDebugState(st));
    const unsubVal = worldEvents.on('validationCompleted', (report) => {
      setValidation(report);
      setShowValidationToast(true);
      const passedCount = report.checks.filter((c) => c.passed).length;
      appendBootLog(`Validation ${passedCount}/${report.checks.length} (${report.passed ? 'PASS' : 'WARN'})`);
    });

    checkControllerRef.current = new WorldCheckController(
      (st) => setCheckStatus(st),
      (gapFillAudit, highwayAlignmentAudit, timeouts, chunkGeometryAudit) => {
        engineRef.current?.applyWorkerCheckResult(
          gapFillAudit,
          highwayAlignmentAudit,
          timeouts,
          chunkGeometryAudit
        );
      }
    );

    const params = new URLSearchParams(window.location.search);
    if (params.get('autostart') === '1') {
      void bootWorldSafe(engine, WORLD_CONFIG.DEFAULT_SEED, resolvedInitQuality);
    }

    return () => {
      unsubBootLog();
      unsubProgress();
      unsubDebug();
      unsubVal();
      checkControllerRef.current?.dispose();
      checkControllerRef.current = null;
      engine.dispose();
      engineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleRunWorldCheck = useCallback(() => {
    const engine = engineRef.current;
    const ctrl = checkControllerRef.current;
    if (!engine || !ctrl) return;
    ctrl.startCheck(engine.getPlan(), engine.getRoadGraph());
  }, []);

  const handleCancelWorldCheck = useCallback(() => {
    checkControllerRef.current?.cancelCheck();
  }, []);

  const handleStartWorld = useCallback(
    async (targetSeed = seed, overrideQuality?: QualityPresetId) => {
      const engine = engineRef.current;
      if (!engine) return;
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      setSeed(targetSeed);
      await bootWorldSafe(engine, targetSeed, overrideQuality ?? quality);
    },
    [bootWorldSafe, quality, seed]
  );

  useEffect(() => {
    if (screen !== 'title' || bootError) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')) {
        return;
      }
      if (e.code === 'Enter' || e.code === 'Space') {
        e.preventDefault();
        void handleStartWorld(seed);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [screen, bootError, seed, handleStartWorld]);

  const handleChangeQuality = (nextQuality: QualityPresetId) => {
    setQuality(nextQuality);
    engineRef.current?.setQualityPreset(nextQuality);
  };

  const applyGameSettings = useCallback((next: GameSettings) => {
    setSettings(next);
    const resolvedQ = resolveEffectiveQuality(next.qualityChoice);
    setQuality(resolvedQ);
    const eng = engineRef.current;
    if (eng) {
      eng.setQualityPreset(resolvedQ);
      eng.setFpsCap(next.fpsCap30);
      eng.setLaneAssist(next.laneAssist);
      eng.setAudioVolume(next.audioVolume);
      eng.input.setLookSensitivity(next.lookSensitivity);
    }
  }, []);

  const handleToggleDebugKey = useCallback((key: keyof DebugOverlayState) => {
    engineRef.current?.toggleDebugKey(key);
  }, []);

  const handleToggleViolations = useCallback(() => {
    engineRef.current?.toggleDebugKey('geometryViolations');
  }, []);

  const handleCloseMap = useCallback(() => {
    setMapOpen(false);
    if (screenRef.current === 'playing') engineRef.current?.setPaused(false);
  }, []);

  const handleTeleport = useCallback((wx: number, wz: number) => {
    engineRef.current?.teleportTo(wx, wz);
  }, []);

  const handleTouchStickMove = useCallback((x: number, z: number) => {
    engineRef.current?.input.setTouchStick(x, z);
  }, []);

  const handleTouchLookDelta = useCallback((dx: number, dy: number) => {
    engineRef.current?.input.addTouchLookDelta(dx, dy);
  }, []);

  const handleTouchButtonState = useCallback(
    (btn: 'sprint' | 'jump' | 'descend' | 'left' | 'right' | 'forward' | 'brake', pressed: boolean) => {
      engineRef.current?.input.setTouchButton(btn, pressed);
    },
    []
  );

  const engine = engineRef.current;

  return (
    <div className="relative h-full w-full overflow-hidden bg-slate-950">
      <div ref={containerRef} className="h-full w-full" />

      {bootError && (
        <div
          data-testid="error-overlay"
          className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/92 p-4 text-slate-100"
        >
          <div className="w-full max-w-lg rounded-xl border border-red-500/60 bg-slate-900 p-5 shadow-2xl">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 text-red-400">
                <AlertTriangle className="h-5 w-5 shrink-0" />
                <h2 className="font-display text-sm font-bold tracking-wider">
                  SOLIS ISLE — ERROR DETECTED
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setBootError(null)}
                className="flex h-8 w-8 items-center justify-center rounded border border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700"
                aria-label="Dismiss Error Overlay"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-2 font-mono-num text-xs text-red-200">{bootError.message}</p>
            <div className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 rounded border border-red-500/30 bg-slate-950/80 px-2.5 py-1.5 font-mono-num text-[10px]">
              <span className="text-slate-400">STAGE</span>
              <span className="truncate text-amber-300">{bootError.stage ?? getBootStage()}</span>
              <span className="text-slate-400">FILE</span>
              <span className="truncate text-slate-200">{bootError.file ?? 'unknown'}</span>
              <span className="text-slate-400">LINE</span>
              <span className="text-slate-200">
                {bootError.line ? `${bootError.line}${bootError.col ? `:${bootError.col}` : ''}` : 'unknown'}
              </span>
            </div>
            {bootLogs.length > 0 && (
              <div className="mt-3 max-h-28 overflow-y-auto rounded border border-slate-800 bg-slate-950 p-2 font-mono-num text-[10px] text-slate-400">
                {bootLogs.slice(-8).map((entry, idx) => (
                  <div key={`${entry.time}-${idx}`} className="truncate">
                    [{entry.time}] {entry.message}
                  </div>
                ))}
              </div>
            )}
            {bootError.stack && (
              <pre className="mt-2 max-h-24 overflow-auto rounded border border-slate-800 bg-slate-950 p-2 font-mono-num text-[10px] text-slate-500">
                {bootError.stack}
              </pre>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  setQuality('low');
                  void handleStartWorld(seed, 'low');
                }}
                className="min-h-[42px] rounded-lg bg-amber-500 px-3.5 text-xs font-bold text-slate-950 hover:bg-amber-400"
              >
                Retry Low Quality
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="flex min-h-[42px] items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 text-xs font-semibold text-slate-100 hover:bg-slate-700"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reload
              </button>
            </div>
          </div>
        </div>
      )}

      {screen === 'title' && !bootError && (
        <TitleScreen
          seed={seed}
          quality={quality}
          onChangeSeed={setSeed}
          onChangeQuality={handleChangeQuality}
          onStart={() => void handleStartWorld(seed)}
        />
      )}

      {screen === 'loading' && !bootError && (
        <LoadingOverlay progress={loadingProgress} bootLogs={bootLogs} />
      )}

      {(screen === 'playing' || screen === 'paused') && engine && (
        <>
          <GameHud
            hud={hud}
            plan={engine.getPlan()}
            roadGraph={engine.getRoadGraph()}
            overviewImage={engine.getOverviewImage()}
            validation={validation}
            touchActive={settings.alwaysShowTouch}
            onOpenMap={() => {
              setMapOpen(true);
              engine.setPaused(true);
            }}
            onOpenPause={() => {
              engine.setPaused(true);
              setScreen('paused');
            }}
            onOpenSettings={() => {
              engine.setPaused(true);
              setSettingsOpen(true);
            }}
            onToggleDebug={() => setDebugOpen((p) => !p)}
            onOpenValidation={() => {
              setShowValidationToast(false);
              setShowValidationModal((p) => !p);
            }}
            onToggleFly={() => engine.toggleFlyMode()}
            onToggleDusk={() => engine.toggleDuskMode()}
            onEnterExitVehicle={() => engine.toggleEnterExitVehicle()}
            onHorn={() => engine.triggerHorn()}
          />

          <TouchControls
            visible={
              screen === 'playing' &&
              !mapOpen &&
              !showValidationModal &&
              !debugOpen &&
              !settingsOpen
            }
            mode={hud.mode}
            drivingVehicle={hud.drivingVehicle}
            leftHanded={settings.leftHanded}
            scale={settings.touchScale}
            opacity={settings.touchOpacity}
            alwaysShowTouch={settings.alwaysShowTouch}
            onStickMove={handleTouchStickMove}
            onLookDelta={handleTouchLookDelta}
            onButtonState={handleTouchButtonState}
            onToggleFly={() => engine.toggleFlyMode()}
            onExitVehicle={() => engine.toggleEnterExitVehicle()}
            onHorn={() => engine.triggerHorn()}
          />

          {/* Automatic on-screen Phase 1 Validation Report summary card */}
          {showValidationToast && validation && !showValidationModal && !mapOpen && (
            <div
              data-testid="validation-toast"
              className="fixed bottom-36 left-3 right-3 z-30 rounded-lg border border-slate-700 bg-slate-950/92 p-3 text-xs text-slate-100 shadow-2xl sm:bottom-auto sm:top-20 sm:right-auto sm:w-[340px]"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  {validation.passed ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                  ) : (
                    <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                  )}
                  <div>
                    <div className="font-display text-xs font-bold tracking-wider">
                      WORLD VALIDATION: {validation.passed ? 'PASSED' : 'WARNINGS'}
                    </div>
                    <div className="font-mono-num text-[10px] text-slate-400">
                      Seed {validation.seed} • Seam Δ {validation.stats.maxSeamDeltaMeters.toFixed(3)}m •{' '}
                      {validation.stats.clusterSuburbCount ?? validation.stats.suburbCount} Suburbs •{' '}
                      {validation.stats.tunnelCount ?? 0} Tunnels
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowValidationToast(false)}
                  className="flex h-7 w-7 items-center justify-center rounded border border-slate-800 bg-slate-900 text-slate-400 hover:text-white"
                  aria-label="Dismiss Validation Summary"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="mt-2 grid grid-cols-2 gap-1 font-mono-num text-[10px]">
                {validation.checks.map((c) => (
                  <div
                    key={c.id}
                    className={`truncate rounded px-1.5 py-0.5 ${
                      c.passed ? 'bg-emerald-500/15 text-emerald-300' : 'bg-red-500/15 text-red-300'
                    }`}
                  >
                    {c.passed ? 'OK' : 'FAIL'} • {c.label}
                  </div>
                ))}
              </div>
              <div className="mt-2 flex gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setShowValidationToast(false);
                    setShowValidationModal(true);
                  }}
                  className="flex-1 rounded border border-slate-700 bg-slate-900 py-1.5 text-[11px] font-semibold text-sky-300 hover:bg-slate-800"
                >
                  Inspect Full Report [Shift+V]
                </button>
                {checkStatus.state === 'running' ? (
                  <button
                    type="button"
                    onClick={handleCancelWorldCheck}
                    className="rounded border border-red-500/60 bg-red-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-red-200 hover:bg-red-500/25"
                  >
                    Cancel ({checkStatus.progressPct}%)
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleRunWorldCheck}
                    className="rounded border border-emerald-500/50 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25"
                  >
                    Run check
                  </button>
                )}
              </div>
              {checkStatus.state !== 'idle' && (
                <div className="mt-1.5 space-y-1">
                  <div className="h-1.5 w-full overflow-hidden rounded bg-slate-800">
                    <div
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
                  <div className="font-mono-num truncate text-[10px] text-slate-400">
                    {checkStatus.label}
                  </div>
                </div>
              )}
            </div>
          )}

          <DebugOverlay
            open={debugOpen}
            profilerOpen={profilerOpen}
            showValidationModal={showValidationModal}
            hud={hud}
            debugState={debugState}
            validation={validation}
            checkStatus={checkStatus}
            onCloseDebug={() => setDebugOpen(false)}
            onToggleProfiler={() => setProfilerOpen((p) => !p)}
            onOpenValidation={() => {
              setShowValidationToast(false);
              setShowValidationModal(true);
            }}
            onCloseValidation={() => setShowValidationModal(false)}
            onToggleDebugKey={handleToggleDebugKey}
            onChangeQuality={handleChangeQuality}
            onRevalidate={() => engine.revalidateNow()}
            onRunWorldCheck={handleRunWorldCheck}
            onCancelWorldCheck={handleCancelWorldCheck}
            onToggleFly={() => engine.toggleFlyMode()}
            onTeleport={(wx, wz) => engine.teleportTo(wx, wz)}
            onTeleportLab={() => {
              engine.teleportToLab();
              setJunctionLabOpen(true);
            }}
          />

          {junctionLabOpen && validation?.junctionLabCases && validation.junctionLabCases.length > 0 && (
            <div
              data-testid="junction-lab-card"
              className="pointer-events-auto fixed bottom-3 right-3 z-30 w-[min(370px,calc(100vw-24px))] rounded-xl border border-cyan-500/50 bg-slate-950/92 p-3 text-xs text-slate-100 shadow-2xl"
            >
              <div className="mb-2 flex items-center justify-between border-b border-slate-800 pb-1.5">
                <div>
                  <div className="font-display text-xs font-bold tracking-wider text-cyan-300">
                    JUNCTION &amp; INTERCHANGE LAB [L]
                  </div>
                  <div className="font-mono-num text-[10px] text-slate-400">
                    {validation.junctionLabCases.filter((c) => c.passed).length}/{validation.junctionLabCases.length} test cases passed • Click to inspect
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setJunctionLabOpen(false)}
                  className="flex h-7 w-7 items-center justify-center rounded border border-slate-800 bg-slate-900 text-slate-400 hover:text-white"
                  aria-label="Close Junction Lab"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="max-h-60 space-y-1 overflow-y-auto pr-1">
                {validation.junctionLabCases.map((jc) => (
                  <button
                    key={jc.id}
                    type="button"
                    data-testid={`lab-case-${jc.id}`}
                    onClick={() => engine.teleportTo(jc.wx, jc.wz, 28)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1.5 text-left hover:border-cyan-400"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-slate-100">{jc.label}</div>
                      <div className="font-mono-num truncate text-[10px] text-slate-400">{jc.detail}</div>
                    </div>
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 font-mono-num text-[10px] font-bold ${
                        jc.passed
                          ? 'border border-emerald-500/40 bg-emerald-500/20 text-emerald-300'
                          : 'border border-red-500/40 bg-red-500/20 text-red-300'
                      }`}
                    >
                      {jc.passed ? 'PASS' : 'FAIL'}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {profilerOpen && (
            <div
              data-testid="profiler-overlay"
              className="pointer-events-auto fixed left-3 top-16 sm:left-auto sm:right-3 sm:top-16 z-30 w-64 rounded-lg border border-sky-500/45 bg-slate-950/92 p-2.5 font-mono-num text-[11px] text-slate-200 shadow-2xl"
            >
              <div className="mb-1.5 flex items-center justify-between border-b border-slate-800 pb-1">
                <span className="font-display text-[11px] font-bold tracking-wider text-sky-300">
                  PROFILER ({hud.isDusk ? 'NIGHT' : 'DAY'} • {hud.quality.toUpperCase()})
                </span>
                <button
                  type="button"
                  onClick={() => setProfilerOpen(false)}
                  className="text-slate-400 hover:text-white"
                  aria-label="Close Profiler"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[10px]">
                <span className="text-slate-400">FPS / JS ms</span>
                <span className="text-right text-emerald-300">
                  {hud.fps} fps • {hud.jsMs.toFixed(1)} ms
                </span>
                <span className="text-slate-400">Draw Calls / Tris</span>
                <span className="text-right">
                  {hud.drawCalls} / {(hud.triangles / 1000).toFixed(1)}k
                </span>
                <span className="text-slate-400">Active Point/Spot</span>
                <span className="text-right text-amber-300">{hud.activeLights}</span>
                <span className="text-slate-400">Shadow Casters</span>
                <span className="text-right text-cyan-300">{hud.shadowCasters}</span>
              </div>
              {(dayBaseline || nightBaseline) && (
                <div className="mt-1.5 border-t border-slate-800 pt-1 text-[9px] text-slate-400">
                  {dayBaseline && (
                    <div>
                      DAY: {dayBaseline.fps}fps | {dayBaseline.drawCalls}dc | {(dayBaseline.triangles / 1000).toFixed(0)}k tri | {dayBaseline.jsMs.toFixed(1)}ms
                    </div>
                  )}
                  {nightBaseline && (
                    <div className="text-sky-300">
                      NIGHT: {nightBaseline.fps}fps | {nightBaseline.drawCalls}dc | {(nightBaseline.triangles / 1000).toFixed(0)}k tri | {nightBaseline.jsMs.toFixed(1)}ms
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <FullMapModal
            open={mapOpen}
            overviewImage={engine.getOverviewImage()}
            plan={engine.getPlan()}
            roadGraph={engine.getRoadGraph()}
            gapFillAudit={validation?.gapFillAudit}
            playerX={hud.worldX}
            playerZ={hud.worldZ}
            showViolations={debugState.geometryViolations}
            onToggleViolations={handleToggleViolations}
            onClose={handleCloseMap}
            onTeleport={handleTeleport}
          />

          <PauseModal
            open={screen === 'paused' && !settingsOpen && !mapOpen && !showValidationModal}
            seed={seed}
            quality={quality}
            onResume={() => {
              engine.setPaused(false);
              setScreen('playing');
            }}
            onResetSpawn={() => {
              const sp = engine.getPlan().spawnPoint;
              engine.teleportTo(sp.x, sp.z);
            }}
            onRegenerateSeed={(nextSeed) => {
              setScreen('loading');
              void handleStartWorld(nextSeed);
            }}
            onChangeQuality={handleChangeQuality}
            onOpenValidation={() => setShowValidationModal(true)}
            onOpenSettings={() => setSettingsOpen(true)}
          />

          <SettingsModal
            open={settingsOpen}
            settings={settings}
            onChange={applyGameSettings}
            onClose={() => {
              setSettingsOpen(false);
              if (screen === 'playing') engine.setPaused(false);
            }}
          />
        </>
      )}
    </div>
  );
}
