import type { LandUseZoneId, QualityPresetId } from '../config/WorldConfig';
import type { HighwayAlignmentAudit } from '../roads/HighwayAlignment';
import type { RoadGeometryAuditSummary } from '../roads/RoadGeometryMath';
import type { RoadAuditSummary, RoadProblemItem } from '../roads/RoadGraph';
import type { StreetLightAuditSummary } from '../roads/StreetLightPlanner';

export interface OriginRecenterPayload {
  originX: number;
  originY: number;
  originZ: number;
  deltaX: number;
  deltaY: number;
  deltaZ: number;
}

import type { SettlementFootprintStats } from '../world/RegionPlan';

export interface DebugOverlayState {
  zoning: boolean;
  envelope: boolean;
  interchanges: boolean;
  terrainClearance: boolean;
  roads: boolean;
  junctions: boolean;
  buildings: boolean;
  highwayLevels: boolean;
  rampTopology: boolean;
  chunkSeams: boolean;
  errors: boolean;
  geometryViolations: boolean;
}

export interface StructureTeleportItem {
  id: string;
  label: string;
  kind: 'tunnel' | 'viaduct';
  x: number;
  y: number;
  z: number;
  lengthMeters: number;
  maxGradePct: number;
}

export interface SettlementReportEntry {
  id: string;
  name: string;
  sizeClass: string;
  population: number;
  buildingCount: number;
  suburbCount: number;
  civicLandmarks: string[];
  emptyLotRatioPct: number;
}

export interface PatternUsageEntry {
  patternId: string;
  label: string;
  suburbCount: number;
  percentOfSuburbs: number;
}

export interface ValidationCheckItem {
  id: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface GapFillRect {
  x: number;
  z: number;
  w: number;
  h: number;
  settlementId: string;
}

export interface GapFillSettlementEntry {
  id: string;
  name: string;
  sizeClass: string;
  totalCells: number;
  coveredCells: number;
  coveragePct: number;
  largestGapMeters: number;
  allowedGapMeters: number;
  buildingsAdded: number;
  emptyGapCount: number;
  openSpacePct: number;
}

export interface GapFillAuditSummary {
  passed: boolean;
  settlements: GapFillSettlementEntry[];
  minCoveragePct: number;
  maxGapMeters: number;
  totalBuildingsAdded: number;
  totalStreetsAdded: number;
  totalEmptyGapCount: number;
  unroadedBuildings: number;
  streetConnectedPct: number;
  corridorOverlaps: number;
  gapRects: GapFillRect[];
}

export interface TrafficSignalAuditSummary {
  passed: boolean;
  signalizedIntersections: number;
  rampTerminalsSignalized: number;
  stopSignIntersections: number;
  totalSignalHeads: number;
  totalPedHeads: number;
  headsInsideLanes: number;
  redLightViolations: number;
  signalDrawCalls: number;
  cycleMinSec: number;
  cycleMaxSec: number;
  amberSec: number;
  allRedSec: number;
  missingApproaches: number;
}

export type JunctionLabCaseKind =
  | '3-way'
  | '4-way'
  | '5-way'
  | 'skewed'
  | 'y-median'
  | 'roundabout'
  | 'overpass'
  | 'underpass';

export interface JunctionLabCaseResult {
  id: JunctionLabCaseKind;
  label: string;
  passed: boolean;
  wx: number;
  wz: number;
  minAngleDeg?: number;
  patchTriangles?: number;
  crosswalkCount?: number;
  stopBarCount?: number;
  clearanceMeters?: number;
  detail: string;
}

export interface ChunkGeometryAuditSummary {
  passed: boolean;
  chunksChecked: number;
  passesUsed: number;
  smallOrSliverTris: number;
  curbLaneOverlaps: number;
  markingOverlaps: number;
  unreadableTextDecals: number;
  steepTerrainCraters: number;
  thickDeckSkirts: number;
  cutoffDeckEnds: number;
  tiltedSignals: number;
  poleViolations: number;
  totalViolations: number;
  violationPoints?: Array<{ wx: number; wz: number; label: string }>;
}

export interface ValidationReportData {
  seed: number;
  passesUsed: number;
  passed: boolean;
  timestampIso: string;
  checks: ValidationCheckItem[];
  roadAudit: RoadAuditSummary & {
    meshIssues: number;
    envelopeViolations: number;
    connectedComponents: number;
  };
  problems: RoadProblemItem[];
  stats: {
    worldSizeMeters: number;
    loadedChunks: number;
    chunkBudget: number;
    maxSeamDeltaMeters: number;
    suburbCount: number;
    villageCount: number;
    occupiedCellRatio: number;
    cityCount?: number;
    townCount?: number;
    clusterSuburbCount?: number;
    tunnelCount?: number;
    viaductCount?: number;
    cutCount?: number;
    fillCount?: number;
    switchbackCount?: number;
    terrainClearanceViolations?: number;
    simulatedCarMaxBumpCmPerM?: number;
    interchangeCount?: number;
    parcloCount?: number;
    globalMeshIssues?: number;
    maxGradesByTier?: Record<string, number>;
  };
  structureTeleports?: StructureTeleportItem[];
  settlementReports?: SettlementReportEntry[];
  settlementFootprints?: SettlementFootprintStats[];
  gapFillAudit?: GapFillAuditSummary;
  trafficSignalAudit?: TrafficSignalAuditSummary;
  chunkGeometryAudit?: ChunkGeometryAuditSummary;
  junctionLabCases?: JunctionLabCaseResult[];
  interchangeLabCenter?: { x: number; z: number; label: string };
  patternUsage?: PatternUsageEntry[];
  geometryAudit?: RoadGeometryAuditSummary;
  streetLightAudit?: StreetLightAuditSummary;
  highwayAlignmentAudit?: HighwayAlignmentAudit;
  loadTimeSeconds?: number;
  coastalCity?: {
    name: string;
    x: number;
    z: number;
    areaKm2: number;
    coastDistM: number;
    maxSlopePct: number;
    nearestSettlementDistM: number;
    nearestSettlementName: string;
  };
}

export interface LoadingProgressPayload {
  loaded: number;
  total: number;
  ready: boolean;
  phaseLabel: string;
  stageId?: string;
  elapsedMs?: number;
}

export interface EventMap {
  originRecentered: OriginRecenterPayload;
  chunkLoaded: { cx: number; cz: number; fromCache: boolean };
  chunkUnloaded: { cx: number; cz: number };
  validationCompleted: ValidationReportData;
  qualityChanged: { preset: QualityPresetId };
  regionEntered: { regionName: string; zone: LandUseZoneId };
  debugOverlayChanged: DebugOverlayState;
  loadingProgress: LoadingProgressPayload;
  bootLog: { stage: string; message: string };
}

type Listener<T> = (payload: T) => void;

/**
 * Lightweight typed publish/subscribe event bus decoupled from React & Three.js.
 */
export class EventBus {
  private listeners = new Map<keyof EventMap, Set<Listener<unknown>>>();

  on<K extends keyof EventMap>(event: K, listener: Listener<EventMap[K]>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as Listener<unknown>);
    return () => {
      set?.delete(listener as Listener<unknown>);
    };
  }

  emit<K extends keyof EventMap>(event: K, payload: EventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        (fn as Listener<EventMap[K]>)(payload);
      } catch (err) {
        console.error(`[EventBus] listener error on "${String(event)}":`, err);
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

export const worldEvents = new EventBus();

let plogEnabled = true;
let currentBootStage = 'init';
let lastPlogKey = '';

export function setPlogEnabled(enabled: boolean): void {
  plogEnabled = enabled;
}

export function isPlogEnabled(): boolean {
  return plogEnabled;
}

export function setBootStage(stage: string): void {
  if (stage) currentBootStage = stage;
}

export function getBootStage(): string {
  return currentBootStage;
}

export function plog(stage: string, message?: string): void {
  if (!plogEnabled) return;
  try {
    const safeStage = stage || currentBootStage || 'boot';
    const msg = message !== undefined && message !== '' ? message : safeStage;
    currentBootStage = safeStage;
    const dedupeKey = `${safeStage}::${msg}`;
    if (dedupeKey === lastPlogKey) return;
    lastPlogKey = dedupeKey;
    console.log(`[plog:${safeStage}] ${msg}`);
    worldEvents.emit('bootLog', { stage: safeStage, message: msg });
  } catch {
    // Logging must never throw
  }
}

if (typeof globalThis !== 'undefined') {
  (globalThis as { _plog?: typeof plog })._plog = plog;
}

