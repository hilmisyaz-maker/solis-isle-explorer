import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import {
  LandUseZoneId,
  QUALITY_PRESETS,
  QualityPresetId,
  WORLD_CONFIG,
  detectRecommendedQuality,
} from '../config/WorldConfig';
import { SkylineImpostors } from '../city/SkylineImpostors';
import { ZonePreviewOverlay } from '../city/ZonePreview';
import { InputActionName, InputManager } from '../input/InputManager';
import { ExplorerController, ExplorerMode } from '../player/ExplorerController';
import {
  RoadGraph,
  buildRoadGraph,
  createEmptyRoadGraph,
  queryNearestRoadAt,
} from '../roads/RoadGraph';
import type { HighwayAlignmentAudit } from '../roads/HighwayAlignment';
import { GlobalRoadRenderer } from '../roads/GlobalRoadRenderer';
import { RoadPlannerOverlay } from '../roads/RoadPlanner';
import { planStreetLights } from '../roads/StreetLightPlanner';
import { StreetLightRenderer } from '../roads/StreetLightRenderer';
import { TrafficManager } from '../traffic/TrafficManager';
import { ChunkManager } from '../world/ChunkManager';
import { OverviewMapImage, buildOverviewMapRaster } from '../world/OverviewMapData';
import { RegionPlan, buildValidatedRegionPlan } from '../world/RegionPlan';
import { sampleBaseElevation } from '../world/TerrainGenerator';
import { runFastBootValidation } from '../world/ValidationReport';
import { WaterAndSkySystem } from '../world/WaterAndSky';
import { DriveableVehicleClass } from '../vehicles/DriveableVehicleConfig';
import { DriveableVehicleManager } from '../vehicles/DriveableVehicleManager';
import {
  ChunkGeometryAuditSummary,
  DebugOverlayState,
  GapFillAuditSummary,
  ValidationReportData,
  plog,
  setBootStage,
  worldEvents,
} from './EventBus';
import { runStartupSelfCheck } from './StartupSelfCheck';
import { worldSpace } from './WorldSpace';

export interface HudSnapshot {
  fps: number;
  frameMs: number;
  drawCalls: number;
  triangles: number;
  worldX: number;
  worldY: number;
  worldZ: number;
  originX: number;
  originZ: number;
  chunkCx: number;
  chunkCz: number;
  loadedChunks: number;
  pendingChunks: number;
  speedMps: number;
  yawRad: number;
  elevationMeters: number;
  mode: ExplorerMode;
  regionName: string;
  zone: LandUseZoneId;
  quality: QualityPresetId;
  seed: number;
  activeTraffic: number;
  activePedestrians: number;
  isDusk: boolean;
  jsMs: number;
  activeLights: number;
  shadowCasters: number;
  drivingVehicle: { kind: DriveableVehicleClass; label: string; domain: 'land' | 'water' | 'air'; airborne: boolean } | null;
  nearbyVehicle: { kind: DriveableVehicleClass; label: string; dist: number } | null;
}

export interface EngineCallbacks {
  onHudUpdate: (hud: HudSnapshot) => void;
  onAction: (action: InputActionName) => void;
  onAutoPause?: () => void;
}

export class GameEngine {
  private readonly container: HTMLElement;
  private readonly callbacks: EngineCallbacks;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly pmremGenerator: THREE.PMREMGenerator;
  private readonly envRT: THREE.WebGLRenderTarget;

  private readonly isSoftwareGl: boolean;
  private readonly gl2: WebGL2RenderingContext | null = null;
  private qualityId: QualityPresetId;

  private plan: RegionPlan;
  private roadGraph: RoadGraph;
  private overviewImage: OverviewMapImage;
  private builtWorldSeed: number | null = null;
  private readonly waterAndSky: WaterAndSkySystem;
  private readonly chunkManager: ChunkManager;
  private readonly globalRoadRenderer: GlobalRoadRenderer;
  private readonly skylineImpostors: SkylineImpostors;
  private readonly trafficManager: TrafficManager;
  private readonly explorer: ExplorerController;
  private readonly roadOverlay: RoadPlannerOverlay;
  private readonly streetLightRenderer: StreetLightRenderer;
  private readonly zoneOverlay: ZonePreviewOverlay;
  private readonly driveableVehicles: DriveableVehicleManager;
  readonly input: InputManager;

  private debugState: DebugOverlayState = {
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
  };

  private readonly tmpCamDir = new THREE.Vector3();

  private latestValidation: ValidationReportData | null = null;
  private initialLoadTimeSeconds: number | undefined;
  private paused = true;
  private disposed = false;
  private animId = 0;
  private lastTimestamp = 0;
  private lastRenderTimestamp = 0;
  private fpsWallTimestamp = 0;
  private accumulator = 0;
  private elapsedSec = 0;
  private lastHudEmitMs = 0;
  private fpsSamples = 0;
  private fpsTimer = 0;
  private measuredFps = 60;
  private lastFrameMs = 16.6;
  private smoothedJsMs = 2.0;
  private shadowFrameCounter = 0;
  private fpsCap30 = false;
  private adaptiveDprScale = 1.0;
  private lowFpsStreak = 0;
  private highFpsStreak = 0;
  private readonly vehicleHeadlightSpot: THREE.SpotLight;

  private readonly tmpChunk = { cx: 0, cz: 0 };

  constructor(
    container: HTMLElement,
    initialSeed: number,
    initialQuality: QualityPresetId | null,
    callbacks: EngineCallbacks
  ) {
    this.container = container;
    this.callbacks = callbacks;

    // Detect software WebGL (SwiftShader) solely to cap rendering cost
    const probeCanvas = document.createElement('canvas');
    // Three.js r187 requires WebGL 2. Fail early with a useful device message
    // instead of probing WebGL 1 and failing later during renderer creation.
    const probeGl = probeCanvas.getContext('webgl2');
    if (!probeGl) {
      throw new Error('WebGL 2 is unavailable. Update Android System WebView/Chrome, enable hardware acceleration, and check that the device supports WebGL 2.');
    }
    const dbg = probeGl.getExtension('WEBGL_debug_renderer_info');
    const rendererStr = dbg
      ? String(probeGl.getParameter(dbg.UNMASKED_RENDERER_WEBGL))
      : String(probeGl.getParameter(probeGl.RENDERER));
    const swGl = /SwiftShader|llvmpipe|Software/i.test(rendererStr);
    // Release the probe context before Three.js creates its rendering context.
    probeGl.getExtension('WEBGL_lose_context')?.loseContext();
    this.isSoftwareGl = swGl;
    this.qualityId = initialQuality ?? (swGl ? 'low' : detectRecommendedQuality());

    const qualityCfg = QUALITY_PRESETS[this.qualityId];
    this.renderer = new THREE.WebGLRenderer({
      antialias: !this.isSoftwareGl && this.qualityId !== 'low',
      powerPreference: 'high-performance',
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.96;
    this.renderer.shadowMap.enabled = !this.isSoftwareGl && qualityCfg.enableShadows;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;
    this.applyRendererPixelRatio();

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    this.renderer.setSize(width, height);
    container.appendChild(this.renderer.domElement);

    const ctx = this.renderer.getContext();
    if (typeof WebGL2RenderingContext !== 'undefined' && ctx instanceof WebGL2RenderingContext) {
      this.gl2 = ctx;
    }

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(62, width / height, 0.5, 4800);

    this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    this.envRT = this.pmremGenerator.fromScene(new RoomEnvironment(), 0.04);
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = 0.22;

    // Pooled single SpotLight reserved for player vehicle headlights (visible=true forever to prevent shader recompiles)
    this.vehicleHeadlightSpot = new THREE.SpotLight(0xfff5dc, 0, 85, Math.PI / 5.5, 0.48, 1.5);
    this.vehicleHeadlightSpot.castShadow = false;
    this.vehicleHeadlightSpot.visible = true;
    this.scene.add(this.vehicleHeadlightSpot);
    this.scene.add(this.vehicleHeadlightSpot.target);

    // Build lightweight RegionPlan initially; heavy RoadGraph/GlobalRoadRenderer run asynchronously in initializeWorld
    const built = buildValidatedRegionPlan(initialSeed);
    this.plan = built.plan;
    this.roadGraph = createEmptyRoadGraph(this.plan);
    this.overviewImage = buildOverviewMapRaster(this.plan, 256, worldSpace);

    this.waterAndSky = new WaterAndSkySystem(
      this.scene,
      qualityCfg.fogNear,
      qualityCfg.fogFar,
      !this.isSoftwareGl && qualityCfg.enableShadows,
      qualityCfg.shadowMapSize
    );
    this.waterAndSky.rebuildInlandHydrology(this.plan);

    this.chunkManager = new ChunkManager(this.scene, this.plan, this.roadGraph, qualityCfg);
    this.globalRoadRenderer = new GlobalRoadRenderer(
      this.scene,
      this.chunkManager.getRoadMaterials()
    );
    this.skylineImpostors = new SkylineImpostors(this.scene, this.plan, this.roadGraph);
    this.trafficManager = new TrafficManager(this.scene, this.roadGraph, qualityCfg, this.plan.seed);
    this.explorer = new ExplorerController(this.scene, this.plan, this.roadGraph);
    const tunnelChunkTmp = { cx: 0, cz: 0 };
    const isUndergroundInTunnel = (wx: number, wz: number, wy: number): boolean => {
      const hit = queryNearestRoadAt(wx, wz, this.roadGraph, tunnelChunkTmp, 18, wy);
      return Boolean(
        hit &&
          hit.isTunnel &&
          Math.abs(wy - hit.y) < 10.5 &&
          hit.dist <= hit.surfaceHalf + 3.5
      );
    };
    this.explorer.setCollisionResolver((wx, wz, playerY, radius) => {
      const bCol = isUndergroundInTunnel(wx, wz, playerY)
        ? { wx, wz, roofY: null }
        : this.chunkManager.resolvePlayerCollision(wx, wz, playerY, radius);
      const tCol = this.trafficManager.resolvePlayerVehicleCollision(bCol.wx, bCol.wz, playerY, radius);
      return { wx: tCol.wx, wz: tCol.wz, roofY: bCol.roofY };
    });
    this.explorer.setVisible(false);
    this.camera.position.set(0, 26, 75);
    this.camera.lookAt(0, 6, -120);
    this.roadOverlay = new RoadPlannerOverlay(this.scene);
    this.streetLightRenderer = new StreetLightRenderer(this.scene);
    this.zoneOverlay = new ZonePreviewOverlay(this.scene);
    this.zoneOverlay.rebuildFromPlan(this.plan);
    this.driveableVehicles = new DriveableVehicleManager(this.scene, this.plan, this.roadGraph);
    this.driveableVehicles.setCollisionResolver((wx, wz, wy, radius) => {
      const bCol = isUndergroundInTunnel(wx, wz, wy)
        ? { wx, wz, roofY: null }
        : this.chunkManager.resolvePlayerCollision(wx, wz, wy, radius);
      const tCol = this.trafficManager.resolvePlayerVehicleCollision(bCol.wx, bCol.wz, wy, radius);
      const collided =
        Math.hypot(tCol.wx - wx, tCol.wz - wz) > 0.01;
      return { wx: tCol.wx, wz: tCol.wz, collided };
    });

    this.input = new InputManager((action) => this.handleInputAction(action));
    this.input.attach(this.renderer.domElement);

    window.addEventListener('resize', this.handleResize);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    this.startLoop();
  }

  private readonly handleVisibilityChange = (): void => {
    if (this.disposed) return;
    if (document.hidden && !this.paused) {
      this.setPaused(true);
      this.callbacks.onAutoPause?.();
    }
  };

  private applyRendererPixelRatio(): void {
    const presetMax = QUALITY_PRESETS[this.qualityId].maxPixelRatio;
    const baseDpr = this.isSoftwareGl ? 0.6 : Math.min(window.devicePixelRatio || 1, presetMax, 1.5);
    const minDpr = this.isSoftwareGl ? 0.55 : 0.65;
    const dpr = Math.max(minDpr, baseDpr * this.adaptiveDprScale);
    this.renderer.setPixelRatio(dpr);
  }

  private readonly handleResize = (): void => {
    if (this.disposed) return;
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.applyRendererPixelRatio();
    this.renderer.setSize(width, height);
  };

  private handleInputAction(action: InputActionName): void {
    switch (action) {
      case 'toggleFly':
        this.explorer.toggleSurveyFly();
        break;
      case 'toggleZ':
        this.toggleDebugKey('zoning');
        break;
      case 'toggleE':
        this.toggleDebugKey('envelope');
        break;
      case 'toggleI':
        this.toggleDebugKey('interchanges');
        break;
      case 'toggleT':
        this.toggleDebugKey('terrainClearance');
        break;
      case 'toggleR':
        this.toggleDebugKey('roads');
        break;
      case 'toggleJ':
        this.toggleDebugKey('junctions');
        break;
      case 'toggleB':
        this.toggleDebugKey('buildings');
        break;
      case 'toggleH':
        this.toggleDebugKey('highwayLevels');
        break;
      case 'toggleP':
        this.toggleDebugKey('rampTopology');
        break;
      case 'toggleS':
        this.toggleDebugKey('chunkSeams');
        break;
      case 'toggleF':
        this.toggleDebugKey('errors');
        break;
      case 'toggleK':
      case 'toggleViolations':
        this.toggleDebugKey('geometryViolations');
        break;
      case 'toggleDusk':
        this.toggleDuskMode();
        break;
      case 'toggleVehicle':
        this.toggleEnterExitVehicle();
        break;
      case 'horn':
        this.driveableVehicles.triggerHorn();
        break;
      case 'teleportLab':
        this.teleportToLab();
        this.callbacks.onAction('teleportLab');
        break;
      default:
        this.callbacks.onAction(action);
        break;
    }
  }

  toggleEnterExitVehicle(): boolean {
    if (this.driveableVehicles.isDriving()) {
      const exit = this.driveableVehicles.exitActiveVehicle();
      this.vehicleHeadlightSpot.intensity = 0;
      this.input.clearTouchControls();
      if (exit) {
        this.explorer.setSurveyFly(false);
        this.explorer.teleportTo(exit.wx, exit.wz, exit.yawRad, undefined, exit.wy);
      }
      this.explorer.setVisible(true);
      this.emitHudSnapshot(true);
      return false;
    }
    const pos = this.explorer.getWorldPosition();
    const entered = this.driveableVehicles.tryEnterNearest(pos.x, pos.y, pos.z);
    if (entered) {
      this.input.clearTouchControls();
      this.explorer.setSurveyFly(false);
      this.explorer.setVisible(false);
      this.explorer.setDrivingPose(
        entered.wx,
        entered.wy,
        entered.wz,
        entered.yawRad,
        entered.speedMps
      );
      this.emitHudSnapshot(true);
      return true;
    }
    return false;
  }

  triggerHorn(): void {
    this.driveableVehicles.triggerHorn();
  }

  setLaneAssist(enabled: boolean): void {
    this.driveableVehicles.setLaneAssist(enabled);
  }

  setAudioVolume(volume: number): void {
    this.driveableVehicles.setAudioVolume(volume);
  }

  setFpsCap(cap30: boolean): void {
    this.fpsCap30 = cap30;
  }

  toggleDuskMode(): boolean {
    const next = !this.waterAndSky.isDuskMode();
    this.setDuskMode(next);
    return next;
  }

  setDuskMode(dusk: boolean): void {
    this.waterAndSky.setDuskMode(dusk);
    this.shadowFrameCounter = 0;
    const pos = this.explorer.getWorldPosition();
    this.waterAndSky.update(this.elapsedSec, pos.x, pos.y, pos.z, 0.25);
    const duskFactor = this.waterAndSky.getDuskFactor();
    this.chunkManager.updateDuskFactor(duskFactor);
    this.skylineImpostors.setDuskFactor(duskFactor);
    this.camera.getWorldDirection(this.tmpCamDir);
    this.streetLightRenderer.update(
      duskFactor,
      pos.x,
      pos.y,
      pos.z,
      this.tmpCamDir.x,
      this.tmpCamDir.z,
      this.qualityId
    );
    this.emitHudSnapshot(true);
  }

  isDuskMode(): boolean {
    return this.waterAndSky.isDuskMode();
  }

  toggleDebugKey(key: keyof DebugOverlayState): DebugOverlayState {
    this.debugState = { ...this.debugState, [key]: !this.debugState[key] };
    this.chunkManager.setZoningOverlay(this.debugState.zoning);
    this.roadOverlay.setVisibility(
      this.debugState.roads,
      this.debugState.envelope,
      this.debugState.interchanges,
      this.debugState.junctions,
      this.debugState.terrainClearance,
      this.debugState.highwayLevels,
      this.debugState.rampTopology,
      this.debugState.chunkSeams,
      this.debugState.errors,
      this.debugState.geometryViolations
    );
    this.zoneOverlay.setVisible(this.debugState.buildings || this.debugState.zoning);
    worldEvents.emit('debugOverlayChanged', this.debugState);
    return this.debugState;
  }

  getDebugState(): DebugOverlayState {
    return this.debugState;
  }

  getPlan(): RegionPlan {
    return this.plan;
  }

  getRoadGraph(): RoadGraph {
    return this.roadGraph;
  }

  getOverviewImage(): OverviewMapImage {
    return this.overviewImage;
  }

  getLatestValidation(): ValidationReportData | null {
    return this.latestValidation;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.input.clearAll();
    }
  }

  isSoftwareRenderer(): boolean {
    return this.isSoftwareGl;
  }

  getQualityPreset(): QualityPresetId {
    return this.qualityId;
  }

  setQualityPreset(preset: QualityPresetId): void {
    this.qualityId = preset;
    const cfg = QUALITY_PRESETS[preset];
    this.renderer.shadowMap.enabled = !this.isSoftwareGl && cfg.enableShadows;
    this.renderer.shadowMap.needsUpdate = true;
    this.applyRendererPixelRatio();
    this.chunkManager.setQuality(cfg);
    this.trafficManager.setQuality(cfg);
    this.waterAndSky.applyQualitySettings(
      cfg.fogNear,
      cfg.fogFar,
      !this.isSoftwareGl && cfg.enableShadows,
      cfg.shadowMapSize,
      this.scene
    );
    worldEvents.emit('qualityChanged', { preset });
  }

  async initializeWorld(seed = this.plan.seed): Promise<ValidationReportData> {
    this.setPaused(true);
    const bootStartMs = performance.now();
    const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    setBootStage('self-check');
    const selfCheck = runStartupSelfCheck();
    if (!selfCheck.ok) {
      throw new Error(`Startup self-check failed — missing functions: ${selfCheck.missing.join(', ')}`);
    }

    if (seed !== this.plan.seed || this.builtWorldSeed !== seed) {
      setBootStage('region-plan');
      plog('region-plan', `Planning 24 km island regions & settlements (seed=${seed})...`);
      worldEvents.emit('loadingProgress', {
        loaded: 6,
        total: 100,
        ready: false,
        phaseLabel: 'Planning 24 km island regions & settlements...',
      });
      await nextFrame();

      if (seed !== this.plan.seed) {
        const built = buildValidatedRegionPlan(seed);
        this.plan = built.plan;
        this.overviewImage = buildOverviewMapRaster(this.plan, 256, worldSpace);
        this.waterAndSky.rebuildInlandHydrology(this.plan);
      }

      setBootStage('road-graph');
      plog('road-graph', 'Routing highways, bridges, tunnels & interchanges...');
      worldEvents.emit('loadingProgress', {
        loaded: 18,
        total: 100,
        ready: false,
        phaseLabel: 'Routing highways, bridges, tunnels & interchanges...',
      });
      await nextFrame();

      this.roadGraph = buildRoadGraph(this.plan, sampleBaseElevation, {
        deferBackgroundAudit: true,
      });

      setBootStage('scene-meshes');
      plog('scene-meshes', 'Building continuous highway & ramp meshes...');
      worldEvents.emit('loadingProgress', {
        loaded: 45,
        total: 100,
        ready: false,
        phaseLabel: 'Building continuous highway & ramp meshes...',
      });
      await nextFrame();

      this.chunkManager.setPlan(this.plan, this.roadGraph);
      this.globalRoadRenderer.rebuild(this.roadGraph, (wx, wz) => sampleBaseElevation(wx, wz, this.plan));
      this.skylineImpostors.rebuild(this.plan, this.roadGraph);
      this.trafficManager.setGraph(this.roadGraph, this.plan.seed);
      this.explorer.setPlan(this.plan, this.roadGraph);
      this.roadOverlay.rebuildFromGraph(this.roadGraph);
      this.streetLightRenderer.rebuild(planStreetLights(this.roadGraph, this.plan));
      this.zoneOverlay.rebuildFromPlan(this.plan);
      this.driveableVehicles.rebuild(this.plan, this.roadGraph);
      this.builtWorldSeed = this.plan.seed;
    }

    // Spawn player on the edge of the initial loaded area
    setBootStage('spawn-chunks');
    plog('spawn-chunks', 'Streaming spawn chunks...');
    worldSpace.resetOrigin(0, 0, 0);
    this.explorer.spawnAtDefault(this.plan);
    this.waterAndSky.syncFloatingOrigin();

    // Stream initial chunks around spawn via Worker + IndexedDB cache
    await this.chunkManager.preloadSpawnArea(
      this.plan.spawnPoint.x,
      this.plan.spawnPoint.z,
      WORLD_CONFIG.INITIAL_SPAWN_CHUNK_RADIUS
    );

    const loadTimeSeconds = Math.round(((performance.now() - bootStartMs) / 1000) * 100) / 100;
    this.initialLoadTimeSeconds = loadTimeSeconds;

    // Run lightweight boot validation (<150ms); full gap/corridor audits run in WorldCheckWorker on demand
    setBootStage('validation');
    plog('validation', 'Running fast boot validation...');
    const report = runFastBootValidation(
      this.plan,
      {
        loadedChunksCount: this.chunkManager.getLoadedCount(),
        chunkBudget: QUALITY_PRESETS[this.qualityId].maxLoadedChunks,
        occupiedRatioSample: this.chunkManager.getSampledOccupancyRatio(),
        roadGraph: this.roadGraph,
        loadTimeSeconds,
      },
      worldSpace
    );

    this.trafficManager.warmup(this.plan.spawnPoint.x, this.plan.spawnPoint.z);
    this.latestValidation = report;
    this.printValidationToConsole(report);
    worldEvents.emit('validationCompleted', report);

    setBootStage('ready');
    plog('ready', `Island ready in ${loadTimeSeconds.toFixed(2)}s`);
    this.explorer.setVisible(true);
    // Do not compile every visible shader synchronously during boot.
    // Three.js compiles materials lazily as the first streamed frames render;
    // this lets the player enter the world sooner on mobile GPUs.
    this.renderer.shadowMap.needsUpdate = true;
    this.setPaused(false);
    this.emitHudSnapshot(true);

    return report;
  }

  private printValidationToConsole(report: ValidationReportData): void {
    const a = report.roadAudit;
    console.group(
      `[Solis Isle World Validation] Seed=${report.seed} | Passes=${report.passesUsed} | Status=${
        report.passed ? 'PASS' : 'FAIL'
      }`
    );
    console.log(
      `Dangling: ${a.danglingEdges} | Overlaps: ${a.overlappingUnconnectedRoads} | Patches: ${a.junctionsWithPatch}/${a.junctionCount} | Single-Surface Merges: ${a.singleSurfaceMerges}/${a.mergeZoneCount}`
    );
    console.log(
      `Water/Cliff: ${a.waterOrCliffDeadEnds} | Mesh: ${a.meshIssues} | Env: ${a.envelopeViolations} | Tunnels/Viaducts: ${report.stats.tunnelCount ?? 0}/${report.stats.viaductCount ?? 0} | Bump: ${(a.simulatedCarMaxBumpCmPerM ?? 0).toFixed(2)} cm/m`
    );
    for (const chk of report.checks) {
      console.log(`${chk.passed ? 'PASS' : 'FAIL'} | ${chk.label}: ${chk.detail}`);
    }
    if (report.gapFillAudit) {
      const gf = report.gapFillAudit;
      console.log(
        `GapFill: ${gf.passed ? 'PASS' : 'FAIL'} | minCov=${gf.minCoveragePct}% | maxGap=${gf.maxGapMeters}m | streetsAdded=${gf.totalStreetsAdded} | buildingsAdded=${gf.totalBuildingsAdded} | emptyGaps=${gf.totalEmptyGapCount}`
      );
    }
    if (report.trafficSignalAudit) {
      const ts = report.trafficSignalAudit;
      console.log(
        `TrafficSignals: ${ts.passed ? 'PASS' : 'FAIL'} | int=${ts.signalizedIntersections} (ramps=${ts.rampTerminalsSignalized}) | heads=${ts.totalSignalHeads} | insideLanes=${ts.headsInsideLanes} | violations=${ts.redLightViolations} | dc=${ts.signalDrawCalls}`
      );
    }
    console.groupEnd();
  }

  revalidateNow(): ValidationReportData {
    const report = runFastBootValidation(
      this.plan,
      {
        loadedChunksCount: this.chunkManager.getLoadedCount(),
        chunkBudget: QUALITY_PRESETS[this.qualityId].maxLoadedChunks,
        occupiedRatioSample: this.chunkManager.getSampledOccupancyRatio(),
        roadGraph: this.roadGraph,
        loadTimeSeconds: this.initialLoadTimeSeconds,
      },
      worldSpace
    );
    if (this.latestValidation?.gapFillAudit) {
      report.gapFillAudit = this.latestValidation.gapFillAudit;
    }
    this.latestValidation = report;
    this.printValidationToConsole(report);
    worldEvents.emit('validationCompleted', report);
    return report;
  }

  applyWorkerCheckResult(
    gapFillAudit: GapFillAuditSummary | undefined,
    highwayAlignmentAudit: HighwayAlignmentAudit | undefined,
    timeouts: string[] = [],
    chunkGeometryAudit?: ChunkGeometryAuditSummary
  ): ValidationReportData | null {
    const base =
      this.latestValidation ??
      runFastBootValidation(
        this.plan,
        {
          loadedChunksCount: this.chunkManager.getLoadedCount(),
          chunkBudget: QUALITY_PRESETS[this.qualityId].maxLoadedChunks,
          occupiedRatioSample: this.chunkManager.getSampledOccupancyRatio(),
          roadGraph: this.roadGraph,
          loadTimeSeconds: this.initialLoadTimeSeconds,
        },
        worldSpace
      );

    if (highwayAlignmentAudit) {
      this.roadGraph.highwayAlignmentAudit = highwayAlignmentAudit;
    }
    if (chunkGeometryAudit) {
      this.roadOverlay.setChunkGeometryViolations(chunkGeometryAudit.violationPoints ?? []);
    }

    const filteredChecks = base.checks.filter(
      (c) => c.id !== 'worker-gap-fill' && c.id !== 'worker-corridor' && c.id !== 'worker-chunk-geometry'
    );
    if (gapFillAudit) {
      filteredChecks.push({
        id: 'worker-gap-fill',
        label: 'Coarse 8m Settlement Gap & Perimeter Check',
        passed: gapFillAudit.passed && gapFillAudit.totalEmptyGapCount === 0 && timeouts.length === 0,
        detail:
          timeouts.length > 0
            ? timeouts[0]
            : `Min cov ${gapFillAudit.minCoveragePct}% • Empty gaps ${gapFillAudit.totalEmptyGapCount} • Max gap ${gapFillAudit.maxGapMeters}m`,
      });
    }
    if (highwayAlignmentAudit) {
      filteredChecks.push({
        id: 'worker-corridor',
        label: 'Highway Corridor Overlaps & Alignment Check',
        passed:
          highwayAlignmentAudit.corridorOverlaps === 0 &&
          highwayAlignmentAudit.atGradeCrossings === 0 &&
          highwayAlignmentAudit.passed,
        detail: `Corridor overlaps ${highwayAlignmentAudit.corridorOverlaps} • Crossings ${highwayAlignmentAudit.atGradeCrossings} • Corners ${highwayAlignmentAudit.sharpCorners}`,
      });
    }
    if (chunkGeometryAudit) {
      filteredChecks.push({
        id: 'worker-chunk-geometry',
        label: 'Per-Chunk Junction, Deck, Terrain & Pole Audit',
        passed: chunkGeometryAudit.passed,
        detail: `${chunkGeometryAudit.chunksChecked} chunks (${chunkGeometryAudit.passesUsed} pass) • ${chunkGeometryAudit.totalViolations} violations`,
      });
    }

    const updated: ValidationReportData = {
      ...base,
      timestampIso: new Date().toISOString(),
      checks: filteredChecks,
      passed: filteredChecks.every((c) => c.passed) && timeouts.length === 0,
      gapFillAudit: gapFillAudit ?? base.gapFillAudit,
      highwayAlignmentAudit: highwayAlignmentAudit ?? base.highwayAlignmentAudit,
      chunkGeometryAudit: chunkGeometryAudit ?? base.chunkGeometryAudit,
    };
    this.latestValidation = updated;
    worldEvents.emit('validationCompleted', updated);
    return updated;
  }

  teleportTo(worldX: number, worldZ: number, extraAltitude?: number): void {
    if (this.driveableVehicles.isDriving()) {
      this.driveableVehicles.exitActiveVehicle();
      this.vehicleHeadlightSpot.intensity = 0;
      this.input.clearTouchControls();
      this.explorer.setVisible(true);
    }
    this.explorer.teleportTo(worldX, worldZ, undefined, extraAltitude);
    this.waterAndSky.syncFloatingOrigin();
    const pos = this.explorer.getWorldPosition();
    this.chunkManager.warmupAround(pos.x, pos.z, 3);
    this.chunkManager.update(pos.x, pos.z);
    this.globalRoadRenderer.updateVisibility(pos.x, pos.z, QUALITY_PRESETS[this.qualityId].fogFar + 1800);
    this.trafficManager.warmup(pos.x, pos.z);
    this.emitHudSnapshot(true);
  }

  teleportToLab(): void {
    if (!this.plan.interchangeLab) return;
    this.explorer.setSurveyFly(true);
    this.teleportTo(this.plan.interchangeLab.centerX, this.plan.interchangeLab.centerZ, 95);
  }

  toggleFlyMode(): ExplorerMode {
    const mode = this.explorer.toggleSurveyFly();
    this.emitHudSnapshot(true);
    return mode;
  }

  private startLoop(): void {
    this.lastTimestamp = performance.now();
    this.lastRenderTimestamp = this.lastTimestamp;
    this.fpsWallTimestamp = this.lastTimestamp;
    const step = (now: number) => {
      if (this.disposed) return;

      if (this.fpsCap30 && now - this.lastRenderTimestamp < 32.5) {
        this.animId = requestAnimationFrame(step);
        return;
      }
      this.lastRenderTimestamp = now;
      const jsStart = performance.now();

      const wallElapsedSec = Math.max(0.001, (now - this.lastTimestamp) / 1000);
      const rawDt = Math.min(0.25, wallElapsedSec);
      this.lastTimestamp = now;
      this.lastFrameMs = wallElapsedSec * 1000;

      this.fpsSamples++;
      const wallFpsElapsed = (now - this.fpsWallTimestamp) / 1000;
      if (wallFpsElapsed >= 0.5) {
        this.measuredFps = Math.max(1, Math.round(this.fpsSamples / wallFpsElapsed));
        this.fpsSamples = 0;
        this.fpsWallTimestamp = now;

        if (!this.paused && !this.isSoftwareGl) {
          if (this.measuredFps < 26) {
            this.lowFpsStreak++;
            this.highFpsStreak = 0;
            if (this.lowFpsStreak >= 5 && this.adaptiveDprScale > 0.85) {
              this.adaptiveDprScale = Math.max(0.85, this.adaptiveDprScale - 0.08);
              this.applyRendererPixelRatio();
              this.lowFpsStreak = 0;
            }
          } else {
            this.lowFpsStreak = 0;
            if (this.measuredFps > 52 && this.adaptiveDprScale < 1.0) {
              this.highFpsStreak++;
              if (this.highFpsStreak >= 8) {
                this.adaptiveDprScale = Math.min(1.0, this.adaptiveDprScale + 0.05);
                this.applyRendererPixelRatio();
                this.highFpsStreak = 0;
              }
            } else {
              this.highFpsStreak = 0;
            }
          }
        }
      }

      const ePosPre = this.explorer.getWorldPosition();
      this.waterAndSky.update(this.elapsedSec, ePosPre.x, ePosPre.y, ePosPre.z, rawDt);
      const duskFactor = this.waterAndSky.getDuskFactor();
      const effectiveFogFar = this.waterAndSky.getEffectiveFogFar();

      if (!this.paused) {
        this.elapsedSec += rawDt;
        this.accumulator = Math.min(0.25, this.accumulator + rawDt);
        let substeps = 0;
        while (this.accumulator >= WORLD_CONFIG.FIXED_DT && substeps < 15) {
          const snap = this.input.readSnapshot();
          if (this.driveableVehicles.isDriving()) {
            this.driveableVehicles.update(
              WORLD_CONFIG.FIXED_DT,
              snap,
              this.camera,
              this.vehicleHeadlightSpot,
              duskFactor
            );
            const av = this.driveableVehicles.getActiveVehicle();
            if (av) {
              this.explorer.setDrivingPose(av.wx, av.wy, av.wz, av.yawRad, av.speedMps);
            }
          } else {
            this.vehicleHeadlightSpot.intensity = 0;
            this.explorer.update(WORLD_CONFIG.FIXED_DT, snap, this.camera);
          }
          const ePos = this.explorer.getWorldPosition();
          this.trafficManager.update(WORLD_CONFIG.FIXED_DT, ePos.x, ePos.z, duskFactor);
          this.accumulator -= WORLD_CONFIG.FIXED_DT;
          substeps++;
        }
        const pos = this.explorer.getWorldPosition();
        this.chunkManager.update(pos.x, pos.z, effectiveFogFar);
        this.chunkManager.updateDuskFactor(duskFactor);
        this.skylineImpostors.setDuskFactor(duskFactor);
        this.globalRoadRenderer.updateVisibility(pos.x, pos.z, effectiveFogFar + 1600);
        this.waterAndSky.syncFloatingOrigin();
        this.camera.getWorldDirection(this.tmpCamDir);
        this.streetLightRenderer.update(
          duskFactor,
          pos.x,
          pos.y,
          pos.z,
          this.tmpCamDir.x,
          this.tmpCamDir.z,
          this.qualityId
        );
      } else {
        const pos = this.explorer.getWorldPosition();
        this.chunkManager.updateDuskFactor(duskFactor);
        this.skylineImpostors.setDuskFactor(duskFactor);
        this.camera.getWorldDirection(this.tmpCamDir);
        this.streetLightRenderer.update(
          duskFactor,
          pos.x,
          pos.y,
          pos.z,
          this.tmpCamDir.x,
          this.tmpCamDir.z,
          this.qualityId
        );
      }

      // Throttle directional shadow map updates to once every 3 frames (disabled on Low at night)
      this.shadowFrameCounter++;
      const shadowsAllowed =
        !this.isSoftwareGl &&
        QUALITY_PRESETS[this.qualityId].enableShadows &&
        !(this.qualityId === 'low' && duskFactor > 0.25);
      this.renderer.shadowMap.enabled = shadowsAllowed;
      if (shadowsAllowed && this.shadowFrameCounter % 3 === 0) {
        this.renderer.shadowMap.needsUpdate = true;
      }

      this.renderer.render(this.scene, this.camera);
      const jsElapsed = performance.now() - jsStart;
      this.smoothedJsMs = this.smoothedJsMs * 0.85 + jsElapsed * 0.15;

      this.emitHudSnapshot(false);
      this.afterDraw(step);
    };

    this.animId = requestAnimationFrame(step);
  }

  private afterDraw(tick: (now: number) => void): void {
    if (!this.isSoftwareGl || !this.gl2) {
      this.animId = requestAnimationFrame(tick);
      return;
    }
    // Software WebGL frame pacing: avoid unbounded queue backup under SwiftShader
    const gl = this.gl2;
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) {
      this.animId = requestAnimationFrame(tick);
      return;
    }
    gl.flush();
    const startMs = performance.now();
    const poll = () => {
      if (this.disposed) {
        gl.deleteSync(sync);
        return;
      }
      const status = gl.clientWaitSync(sync, 0, 0);
      if (status !== gl.TIMEOUT_EXPIRED || performance.now() - startMs > 1200) {
        gl.deleteSync(sync);
        setTimeout(() => {
          if (!this.disposed) {
            this.animId = requestAnimationFrame(tick);
          }
        }, 85);
      } else {
        setTimeout(poll, 12);
      }
    };
    setTimeout(poll, 0);
  }

  private emitHudSnapshot(force: boolean): void {
    const now = performance.now();
    if (!force && now - this.lastHudEmitMs < 110) return;
    this.lastHudEmitMs = now;

    const tel = this.explorer.getTelemetry();
    const origin = worldSpace.getOrigin();
    const tStats = this.trafficManager.getStats();
    worldSpace.worldToChunk(tel.worldX, tel.worldZ, this.tmpChunk);

    const activeLights =
      this.streetLightRenderer.getActivePointLightCount() +
      (this.vehicleHeadlightSpot.intensity > 0.01 ? 1 : 0);
    const shadowCasters =
      this.renderer.shadowMap.enabled && this.waterAndSky.sunLight.castShadow ? 1 : 0;

    const activeVeh = this.driveableVehicles.getActiveVehicle();
    const nearestRes = !activeVeh
      ? this.driveableVehicles.getNearestEnterableVehicle(tel.worldX, tel.worldY, tel.worldZ, 3.0)
      : { vehicle: null, dist: Infinity };

    this.callbacks.onHudUpdate({
      fps: this.measuredFps,
      frameMs: this.lastFrameMs,
      drawCalls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      worldX: tel.worldX,
      worldY: tel.worldY,
      worldZ: tel.worldZ,
      originX: origin.x,
      originZ: origin.z,
      chunkCx: this.tmpChunk.cx,
      chunkCz: this.tmpChunk.cz,
      loadedChunks: this.chunkManager.getLoadedCount(),
      pendingChunks: this.chunkManager.getPendingCount(),
      speedMps: tel.speedMps,
      yawRad: tel.yawRad,
      elevationMeters: tel.elevationMeters,
      mode: tel.mode,
      regionName: tel.regionName,
      zone: tel.zone,
      quality: this.qualityId,
      seed: this.plan.seed,
      activeTraffic: tStats.activeVehicles,
      activePedestrians: tStats.activePedestrians,
      isDusk: this.waterAndSky.isDuskMode(),
      jsMs: this.smoothedJsMs,
      activeLights,
      shadowCasters,
      drivingVehicle: activeVeh
        ? {
            kind: activeVeh.kind,
            label: activeVeh.label,
            domain: activeVeh.domain,
            airborne: activeVeh.airborne,
          }
        : null,
      nearbyVehicle: nearestRes.vehicle
        ? {
            kind: nearestRes.vehicle.kind,
            label: nearestRes.vehicle.label,
            dist: nearestRes.dist,
          }
        : null,
    });
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.animId);
    window.removeEventListener('resize', this.handleResize);
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    this.input.detach();
    this.chunkManager.dispose();
    this.globalRoadRenderer.dispose();
    this.skylineImpostors.dispose();
    this.trafficManager.dispose();
    this.roadOverlay.dispose();
    this.streetLightRenderer.dispose();
    this.zoneOverlay.dispose();
    this.driveableVehicles.dispose();
    this.envRT.dispose();
    this.pmremGenerator.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
