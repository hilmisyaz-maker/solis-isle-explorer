/**
 * Central configuration constants for Solis Isle (Phase 1+ architecture).
 * Every spatial, quality, zoning, and validation constant lives here.
 */

export type QualityPresetId = 'low' | 'medium' | 'high';

export type LandUseZoneId =
  | 'water'
  | 'beach'
  | 'cbd'
  | 'inner_city'
  | 'inner_suburbs'
  | 'outer_suburbs'
  | 'industrial'
  | 'port'
  | 'parks'
  | 'farmland'
  | 'wilderness'
  | 'airport';

export interface QualityPresetConfig {
  id: QualityPresetId;
  label: string;
  chunkStreamRadius: number;
  maxLoadedChunks: number;
  maxChunkCacheEntries: number;
  maxPixelRatio: number;
  enableShadows: boolean;
  shadowMapSize: number;
  terrainLod0Segments: number;
  terrainLod1Segments: number;
  terrainLod2Segments: number;
  lod0DistanceMeters: number;
  lod1DistanceMeters: number;
  maxInstancesPerChunk: number;
  fogNear: number;
  fogFar: number;
  maxTrafficVehicles: number;
  maxPedestrians: number;
}

export type WorldSizeMeters = 16000 | 24000;

export const WORLD_CONFIG = {
  GAME_TITLE: 'SOLIS ISLE',
  GAME_SUBTITLE: '24 km Procedural Archipelago — Suburbs, Tunnels, Interchanges & Connected Roads',

  // World dimensions (meters)
  WORLD_SIZE_METERS: 24000,
  WORLD_HALF_METERS: 12000,
  WORLD_SIZE_OPTIONS: [16000, 24000] as const,
  OCEAN_SKIRT_METERS: 5500,
  CHUNK_SIZE_METERS: 128,
  CELL_SIZE_METERS: 1,
  CELLS_PER_CHUNK: 128,
  CELL_COUNT_PER_CHUNK: 128 * 128,
  FLOATING_ORIGIN_THRESHOLD_METERS: 512,

  // Vertical & water datum
  SEA_LEVEL_METERS: 0,
  LAKE_WATER_LEVEL_METERS: 14,
  BEACH_MAX_ELEVATION_METERS: 2.8,
  MAX_MOUNTAIN_ELEVATION_METERS: 235,
  CBD_TARGET_ELEVATION_METERS: 7.5,
  PORT_QUAY_ELEVATION_METERS: 3.4,
  AIRPORT_ELEVATION_METERS: 9.0,

  // Region planning bounds
  MIN_SUBURBS: 4,
  MAX_SUBURBS: 6,
  SUBURB_MIN_DIST_METERS: 3000,
  SUBURB_MAX_DIST_METERS: 7000,
  AIRPORT_RUNWAY_LENGTH_METERS: 1550,
  AIRPORT_RUNWAY_WIDTH_METERS: 480,
  AIRPORT_MIN_DIST_FROM_CBD_METERS: 3400,

  // Validation & generation
  DEFAULT_SEED: 482917,
  MAX_VALIDATION_PASSES: 5,
  WORKER_POOL_SIZE: 2,
  INITIAL_SPAWN_CHUNK_RADIUS: 1,
  INITIAL_SPAWN_RADIUS_METERS: 600,

  // Player explorer tuning
  PLAYER_WALK_SPEED: 11,
  PLAYER_SPRINT_SPEED: 26,
  PLAYER_FLY_SPEED: 95,
  PLAYER_FLY_BOOST_SPEED: 220,
  PLAYER_SWIM_SPEED: 8,
  PLAYER_JUMP_VELOCITY: 10.5,
  GRAVITY: 26,
  FIXED_DT: 1 / 60,

  // Cache versioning
  CACHE_DB_NAME: 'solis_isle_chunk_cache',
  CACHE_STORE_NAME: 'chunks',
  CACHE_WORLD_STORE_NAME: 'world_data',
  CACHE_META_STORE_NAME: 'cache_meta',
  CACHE_VERSION: 'v10',
} as const;

export const QUALITY_PRESETS: Record<QualityPresetId, QualityPresetConfig> = {
  low: {
    id: 'low',
    label: 'Low (Battery)',
    chunkStreamRadius: 4,
    maxLoadedChunks: 120,
    maxChunkCacheEntries: 350,
    maxPixelRatio: 1.0,
    enableShadows: false,
    shadowMapSize: 512,
    terrainLod0Segments: 32,
    terrainLod1Segments: 16,
    terrainLod2Segments: 8,
    lod0DistanceMeters: 280,
    lod1DistanceMeters: 560,
    maxInstancesPerChunk: 18,
    fogNear: 560,
    fogFar: 1450,
    maxTrafficVehicles: 35,
    maxPedestrians: 20,
  },
  medium: {
    id: 'medium',
    label: 'Medium (Android)',
    chunkStreamRadius: 6,
    maxLoadedChunks: 220,
    maxChunkCacheEntries: 550,
    maxPixelRatio: 1.35,
    enableShadows: true,
    shadowMapSize: 1024,
    terrainLod0Segments: 64,
    terrainLod1Segments: 32,
    terrainLod2Segments: 16,
    lod0DistanceMeters: 380,
    lod1DistanceMeters: 780,
    maxInstancesPerChunk: 36,
    fogNear: 920,
    fogFar: 2500,
    maxTrafficVehicles: 75,
    maxPedestrians: 45,
  },
  high: {
    id: 'high',
    label: 'High (Desktop)',
    chunkStreamRadius: 8,
    maxLoadedChunks: 360,
    maxChunkCacheEntries: 900,
    maxPixelRatio: 1.5,
    enableShadows: true,
    shadowMapSize: 1024,
    terrainLod0Segments: 64,
    terrainLod1Segments: 32,
    terrainLod2Segments: 16,
    lod0DistanceMeters: 480,
    lod1DistanceMeters: 1020,
    maxInstancesPerChunk: 64,
    fogNear: 1250,
    fogFar: 3500,
    maxTrafficVehicles: 140,
    maxPedestrians: 90,
  },
};

export interface ZoneMeta {
  id: LandUseZoneId;
  numericId: number;
  label: string;
  mapHex: string;
  terrainTintHex: string;
}

export const LAND_USE_ZONES: Record<LandUseZoneId, ZoneMeta> = {
  water: {
    id: 'water',
    numericId: 0,
    label: 'Ocean / River / Lake',
    mapHex: '#0c4a6e',
    terrainTintHex: '#155e75',
  },
  beach: {
    id: 'beach',
    numericId: 1,
    label: 'Coastal Beach',
    mapHex: '#e9d59c',
    terrainTintHex: '#dfd09f',
  },
  cbd: {
    id: 'cbd',
    numericId: 2,
    label: 'Metropolis CBD',
    mapHex: '#ef4444',
    terrainTintHex: '#7f8794',
  },
  inner_city: {
    id: 'inner_city',
    numericId: 3,
    label: 'Inner City Ring',
    mapHex: '#f97316',
    terrainTintHex: '#7b8378',
  },
  inner_suburbs: {
    id: 'inner_suburbs',
    numericId: 4,
    label: 'Inner Suburbs',
    mapHex: '#eab308',
    terrainTintHex: '#638651',
  },
  outer_suburbs: {
    id: 'outer_suburbs',
    numericId: 5,
    label: 'Outer Suburbs',
    mapHex: '#a3e635',
    terrainTintHex: '#5b8a47',
  },
  industrial: {
    id: 'industrial',
    numericId: 6,
    label: 'Industrial Waterfront',
    mapHex: '#a855f7',
    terrainTintHex: '#6f6c66',
  },
  port: {
    id: 'port',
    numericId: 7,
    label: 'Port & Container Terminal',
    mapHex: '#3b82f6',
    terrainTintHex: '#737980',
  },
  parks: {
    id: 'parks',
    numericId: 8,
    label: 'Civic Parks & Greenbelts',
    mapHex: '#10b981',
    terrainTintHex: '#3f8a4b',
  },
  farmland: {
    id: 'farmland',
    numericId: 9,
    label: 'Countryside Farmland',
    mapHex: '#84cc16',
    terrainTintHex: '#768f45',
  },
  wilderness: {
    id: 'wilderness',
    numericId: 10,
    label: 'Hills, Forests & Mountains',
    mapHex: '#166534',
    terrainTintHex: '#426b39',
  },
  airport: {
    id: 'airport',
    numericId: 11,
    label: 'International Airport Zone',
    mapHex: '#94a3b8',
    terrainTintHex: '#7c828a',
  },
};

export const ZONE_BY_NUMERIC_ID: ZoneMeta[] = Object.values(LAND_USE_ZONES).sort(
  (a, b) => a.numericId - b.numericId
);

/**
 * Auto-detects Android Chrome / mobile vs desktop hardware tier.
 */
export function detectRecommendedQuality(): QualityPresetId {
  if (typeof navigator === 'undefined') {
    return 'medium';
  }
  const ua = navigator.userAgent || '';
  const isMobile = /Android|iPhone|iPad|Mobile/i.test(ua);
  const cores = typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : 4;
  const deviceMemory =
    typeof (navigator as { deviceMemory?: number }).deviceMemory === 'number'
      ? (navigator as { deviceMemory?: number }).deviceMemory!
      : 4;

  if (isMobile) {
    // Start conservatively on phones: the player can raise quality in Settings
    // after the world is running. This avoids WebGL memory spikes on mobile.
    return 'low';
  }
  return cores >= 6 && deviceMemory >= 8 ? 'high' : 'medium';
}

/**
 * Defaults to 16 km on Android/mobile for memory/streaming efficiency, 24 km on desktop.
 */
export function detectRecommendedWorldSizeMeters(): WorldSizeMeters {
  if (typeof navigator === 'undefined') {
    return 24000;
  }
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|Mobile/i.test(ua)) {
    return 16000;
  }
  return 24000;
}

export const FEATURE_FLAGS = {
  highwayAlignment: true,
  gapFill: true,
  trafficLights: true,
  junctionSolverV2: true,
  roadSpatialHash: true,
};

export const GAP_FILL_CONFIG = {
  minCoveragePct: 92,
  maxCoreInnerGapMeters: 60,
  maxSuburbGapMeters: 100,
  maxOpenSpacePct: 8,
  minTypesPerBlock: 3,
  rasterCellMeters: 32,
  auditCoarseCellMeters: 8,
  streetGridSpacingMeters: {
    cbd: 82,
    inner_city: 82,
    suburban: 84,
    port: 84,
    industrial: 86,
    town: 84,
    village: 84,
  },
  maxStreetSlope: 0.22,
  highwayCorridorBufferMeters: 28,
  farFillMaxPerSettlement: 56,
} as const;

export const TRAFFIC_SIGNAL_CONFIG = {
  cycleSecByClass: {
    arterialMajor: 64,
    arterialCollector: 56,
    collector: 46,
    rampTerminal: 50,
  },
  minCycleSec: 40,
  maxCycleSec: 70,
  amberSec: 3.0,
  allRedSec: 1.5,
  pedClearanceSec: 4.0,
  greenWaveSpeedMps: 14.5,
  maxSignalDrawCalls: 3,
  mastArmHeightMeters: 5.5,
  poleHeadHeightMeters: 4.3,
  pedHeadHeightMeters: 2.65,
  stopSignHeightMeters: 2.8,
  mastArmMinMeters: 6.0,
  mastArmMaxMeters: 8.0,
  poleHalfWidthMeters: 0.16,
  armHalfWidthMeters: 0.12,
} as const;

export const JUNCTION_SOLVER_CONFIG = {
  mergeNodeDistMeters: 12,
  minInteriorAngleDeg: 25,
  roundaboutMinApproaches: 6,
  townFilletRadiusMeters: [6, 12] as const,
  arterialFilletRadiusMeters: [15, 25] as const,
  minTriAreaSqM: 0.1,
  minTriAngleDeg: 20,
  stopBarBeforeCrosswalkMeters: 2.0,
  maxDeckSkirtMeters: 0.55,
  maxDeckRailHeightMeters: 0.98,
  minUnderpassClearanceMeters: 5.5,
  maxUnderpassRampGrade: 0.06,
  trenchSlopeRatio: 2.2,
  maxTerrainSlopeNearRoad: 1 / 1.5,
  terrainAuditRadiusMeters: 15,
  minPoleBuildingClearanceMeters: 3.0,
  minHighMastBuildingClearanceMeters: 15.0,
  maxSignalTiltDeg: 2.0,
  poleHeightBoundsByStyle: {
    local_lantern: [5.0, 6.0],
    cbd_decorative: [5.0, 6.0],
    promenade: [4.8, 6.0],
    arterial_single: [9.0, 10.0],
    freeway_double: [11.0, 12.0],
    bridge_parapet: [5.0, 6.5],
    tunnel_strip: [5.5, 6.8],
    high_mast: [25.0, 30.0],
  } as const,
} as const;

export const HIGHWAY_ALIGNMENT_CONFIG = {
  arcRadiusMinMeters: 300,
  arcRadiusMaxMeters: 800,
  arcRadiusHardMinMeters: 200,
  rampRadiusMinMeters: 45,
  rampRadiusMaxMeters: 60,
  minSpiralLengthMeters: 80,
  minStraightLengthMeters: 150,
  minSBendSeparationMeters: 300,
  maxHeadingChangeDegPerMeter: 0.5,
  maxBankingSlope: 0.04,
  maxGrade: 0.06,
  sampleStepMeters: 16,
  corridorShoulderExtraMeters: 12,
  parallelPushoutMeters: 30,
  minCrossingSpacingMeters: 1000,
  minVerticalClearanceMeters: 6.0,
  maxJoinGapMeters: 0.05,
  maxJoinHeadingDeg: 1.0,
  maxJoinHeightDiffMeters: 0.02,
  maxSettlementInterchangeDistMeters: 4000,
  maxBackgroundRepairPasses: 4,
} as const;

