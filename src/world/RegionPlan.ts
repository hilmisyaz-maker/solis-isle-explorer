import { WORLD_CONFIG } from '../config/WorldConfig';
import {
  Point2D,
  clamp,
  dist2D,
  distToPolyline2D,
  fbm2D,
  mulberry32,
  sdOrientedBox2D,
  smoothstep,
} from './Noise';

export type SettlementSizeClass =
  | 'metropolis'
  | 'city'
  | 'large_town'
  | 'town'
  | 'village';

export type StreetPatternId =
  | 'rectilinear_grid'
  | 'offset_grid'
  | 'fused_grid'
  | 'herringbone'
  | 'linear_ribbon'
  | 'waterfront_comb'
  | 'radial_spoke'
  | 'contour_hillside'
  | 'loop_lollipop'
  | 'gated_resort'
  | 'garden_city_crescent'
  | 'townhouse_court'
  | 'rural_estates'
  | 'planned_new_town';

export type SuburbEra = 'historic' | 'midcentury' | 'modern' | 'coastal' | 'rural';
export type SuburbIncome = 'affordable' | 'middle' | 'affluent' | 'luxury';

export interface CityNode {
  id: string;
  name: string;
  kind: 'cbd' | 'port' | 'suburb' | 'satellite' | 'village' | 'airport';
  x: number;
  z: number;
  radius: number;
  peakDensity: number;
  targetElevation: number;
  parentId?: string;
}

export interface SettlementNode extends CityNode {
  sizeClass: SettlementSizeClass;
  population: number;
  coreRadius: number;
  innerRingRadius: number;
  suburbRingRadius: number;
  greenBeltWidth: number;
}

export interface SuburbClusterPlan extends CityNode {
  parentId: string;
  parentSizeClass: SettlementSizeClass;
  era: SuburbEra;
  income: SuburbIncome;
  patternId: StreetPatternId;
  targetHouses: number;
  collectorAngle: number;
  ringRadiusMin: number;
  ringRadiusMax: number;
  ringLayer?: 'inner' | 'suburban' | 'exurban';
  waterfrontNormalAngle?: number;
}

export interface SettlementFootprintStats {
  settlementId: string;
  name: string;
  sizeClass: SettlementSizeClass;
  population: number;
  coreRadius: number;
  coreAreaKm2: number;
  builtUpAreaKm2: number;
  beltToCoreRatio: number;
  suburbCount: number;
  suburbNames: string[];
  isolatedSuburbCount: number;
  maxGapMeters: number;
  gapsOver150Count: number;
}

export interface InterchangeLabPlan {
  centerX: number;
  centerZ: number;
  angleRad: number;
  radius: number;
  spots: Array<{ id: string; label: string; x: number; z: number }>;
}

export interface PortDistrictPlan {
  centerX: number;
  centerZ: number;
  containerZone: { x: number; z: number; radius: number };
  industrialZone: { x: number; z: number; radius: number };
  marinaZone: { x: number; z: number; radius: number };
}

export interface AirportPlan {
  centerX: number;
  centerZ: number;
  angleRad: number;
  runwayLength: number;
  runwayWidth: number;
  elevation: number;
}

export interface MallDistrictPlan {
  centerX: number;
  centerZ: number;
  angleRad: number;
  radius: number;
}

export interface RiverPoint extends Point2D {
  width: number;
  waterElevation: number;
  bedElevation: number;
}

export interface LakePlan {
  centerX: number;
  centerZ: number;
  radiusX: number;
  radiusZ: number;
  angleRad: number;
  waterLevel: number;
  bedLevel: number;
}

export interface MountainRangePlan {
  id?: string;
  name?: string;
  spine: Point2D[];
  peakHeight: number;
  halfWidth: number;
  saddlePass?: { x: number; z: number; width: number; targetElevation: number };
}

export interface PlannedHighwayCorridor {
  id: string;
  name: string;
  kind: 'ring' | 'bypass' | 'radial' | 'coastal' | 'crosscountry' | 'spur';
  points: Point2D[];
  halfWidth: number;
}

export interface RestAreaPlan {
  id: string;
  name: string;
  x: number;
  z: number;
  angleRad: number;
  corridorId: string;
}

export interface CoastalCityPlan {
  id: string;
  name: string;
  x: number;
  z: number;
  axisAngle: number;
  areaKm2: number;
  coastDistM: number;
  maxSlopePct: number;
  nearestSettlementDistM: number;
  nearestSettlementName: string;
  spurFromHighwayId: string;
  promenadePoints: Point2D[];
  marinaPt: Point2D;
  ferryPt: Point2D;
  fishingPt: Point2D;
  lighthousePt: Point2D;
  beachHotelCenter: Point2D;
  oldTownCenter: Point2D;
  greenwayPoints: Point2D[];
}

export interface EmptyLandAudit {
  totalDryLandKm2: number;
  usedUrbanKm2: number;
  coastalCityAreaKm2: number;
  largestRemainingEmptyClusterKm2: number;
  remainingEmptyPct: number;
}

export interface RegionPlan {
  seed: number;
  repairPass: number;
  worldSizeMeters: number;
  harborAngle: number;
  islandHarmonics: number[];
  cbd: CityNode;
  port: PortDistrictPlan;
  secondHarbor?: { x: number; z: number; name: string; radius: number };
  mall: MallDistrictPlan;
  suburbs: CityNode[];
  cities: CityNode[];
  towns: CityNode[];
  neighborhoodSuburbs: CityNode[];
  suburbClusters: SuburbClusterPlan[];
  settlements: SettlementNode[];
  satelliteCity: CityNode;
  villages: CityNode[];
  airport: AirportPlan;
  lake: LakePlan;
  lakes: LakePlan[];
  river: RiverPoint[];
  rivers: RiverPoint[][];
  mountains: MountainRangePlan;
  mountainRanges: MountainRangePlan[];
  plannedHighways: PlannedHighwayCorridor[];
  restAreas: RestAreaPlan[];
  interchangeLab: InterchangeLabPlan;
  coastalCity?: CoastalCityPlan;
  emptyLandAudit?: EmptyLandAudit;
  harborCenter: Point2D;
  spawnPoint: { x: number; z: number; yawRad: number };
}

export interface RegionValidationSummary {
  valid: boolean;
  issues: string[];
}

const SUBURB_NAMES = [
  'Oakridge',
  'Bayview',
  'Crestwood',
  'Mariner Heights',
  'Willowbrook',
  'Sunridge',
  'Silvercreek',
  'Pinehurst',
];

const TOWN_NAMES = [
  'Eastbay Harbor',
  'Valleycross',
  'Timberline Pass',
  'Clearwater Cove',
  'Southbay Cove',
  'Suncrest Point',
];

const NEIGHBORHOOD_NAMES = [
  'Westshore Gardens',
  'Sunset Bluff',
  'Northgate Meadows',
  'Riverbend Terrace',
  'Portview Hills',
  'Harbor Crest',
  'Northport Pines',
  'Highland Oaks',
  'Eastpoint Terrace',
  'Brookside',
  'Fairview Heights',
  'Cedar Park',
  'Fernwood',
  'Sunvale',
  'Lakeside Glen',
  'Hillcrest',
  'Elmwood',
  'Maple Grove',
  'Clearwater',
  'Briar Ridge',
  'Meadowlands',
  'Stonehaven',
  'Coral Quay',
  'Seafront Terrace',
  'Passview Estates',
  'Alderwood',
  'Kestrel Heights',
  'Sunnyside',
  'Juniper Creek',
  'Mariners Reach',
  'Beacon Hill',
  'Orchard Vale',
  'Windward Court',
  'Linden Square',
  'Vanguard Commons',
  'Solstice Park',
  'Waverly Gardens',
  'Cobblestone Row',
  'Silverpine',
  'Tidewater Crossing',
  'Canyon Rim',
  'Summit Ridge',
];

const VILLAGE_NAMES = [
  'Millfield',
  'Cloverton',
  'Alder Crossing',
  'Briarwood',
  'Meadowbrook',
  'Stonebridge',
  'Fernhollow',
  'Oakhaven',
];

const ALL_PATTERNS: StreetPatternId[] = [
  'rectilinear_grid',
  'offset_grid',
  'fused_grid',
  'herringbone',
  'linear_ribbon',
  'waterfront_comb',
  'radial_spoke',
  'contour_hillside',
  'loop_lollipop',
  'gated_resort',
  'garden_city_crescent',
  'townhouse_court',
  'rural_estates',
  'planned_new_town',
];

/**
 * Converts island-local basis (u = across harbor axis, v = toward harbor coast) into world (x, z).
 */
function basisToWorld(u: number, v: number, harborAngle: number): Point2D {
  const fx = Math.cos(harborAngle);
  const fz = Math.sin(harborAngle);
  const rx = -fz;
  const rz = fx;
  return {
    x: rx * u + fx * v,
    z: rz * u + fz * v,
  };
}

export function worldToBasis(x: number, z: number, harborAngle: number): { u: number; v: number } {
  const fx = Math.cos(harborAngle);
  const fz = Math.sin(harborAngle);
  const rx = -fz;
  const rz = fx;
  return {
    u: x * rx + z * rz,
    v: x * fx + z * fz,
  };
}

/**
 * Signed radial coastline distance (< 0 is inside landmass, > 0 is open ocean or harbor bays).
 * Scales cleanly between 16 km (scale = 1.0) and 24 km (scale = 1.5), featuring TWO coastlines & bays.
 */
export function evaluateCoastSignedDist(
  wx: number,
  wz: number,
  plan: Pick<RegionPlan, 'seed' | 'harborAngle' | 'islandHarmonics' | 'harborCenter'> & {
    worldSizeMeters?: number;
  }
): number {
  const worldSize = plan.worldSizeMeters ?? WORLD_CONFIG.WORLD_SIZE_METERS;
  const worldScale = worldSize / 16000;
  const compactScale = worldSize < 12000 ? worldScale : 1;
  const { u, v } = worldToBasis(wx, wz, plan.harborAngle);
  const r = Math.hypot(u, v);
  const theta = Math.atan2(v, u);

  const [h0, h1, h2, h3] = plan.islandHarmonics;
  const baseRadius =
    (6550 +
      420 * Math.cos(2 * theta + h0) +
      310 * Math.sin(3 * theta + h1) +
      210 * Math.cos(4 * theta + h2) +
      150 * Math.sin(5 * theta + h3)) *
    worldScale;

  const noiseFreqScale = compactScale < 1 ? 1 / Math.max(0.25, worldScale) : 1 / Math.max(1, worldScale * 0.85);
  const coastNoise =
    fbm2D(wx * 0.00028 * noiseFreqScale, wz * 0.00028 * noiseFreqScale, plan.seed + 17, 4) *
    720 *
    worldScale;
  const detailNoise =
    fbm2D((wx / compactScale) * 0.0012, (wz / compactScale) * 0.0012, plan.seed + 83, 3) * 145 * compactScale;
  const outerIslandDist = r - (baseRadius + coastNoise + detailNoise);

  // Primary sheltered Harbor Bay carved inward on the southern harbor axis
  const bayCenterU = 220 * compactScale;
  const bayCenterV = 3450 * Math.min(1.22, worldScale);
  const bayEllipseDist =
    Math.hypot((u - bayCenterU) / (1550 * compactScale), (v - bayCenterV) / (1080 * compactScale)) - 1.0;
  const bayNoise = fbm2D((wx / compactScale) * 0.0015, (wz / compactScale) * 0.0015, plan.seed + 241, 2) * 0.12;
  const harborCarve = -(bayEllipseDist + bayNoise) * 950 * compactScale;

  // Channel opening from primary harbor bay to open ocean
  const channelDist =
    Math.hypot((u - 160 * compactScale) / (1180 * compactScale), (v - 5400 * worldScale) / (2300 * worldScale)) - 1.0;
  const channelCarve = -channelDist * 950 * compactScale;

  // Second Coastline Bay (Eastern / Southeastern Second Harbor Cove)
  const bay2U = 5150 * worldScale;
  const bay2V = 1250 * worldScale;
  const bay2Ellipse =
    Math.hypot((u - bay2U) / (1120 * worldScale), (v - bay2V) / (1320 * worldScale)) - 1.0;
  const bay2Carve = -(bay2Ellipse + bayNoise * 0.9) * 850 * compactScale;

  const chan2Dist =
    Math.hypot((u - 6700 * worldScale) / (1650 * worldScale), (v - 1350 * worldScale) / (1180 * worldScale)) - 1.0;
  const chan2Carve = -chan2Dist * 850 * compactScale;

  return Math.max(
    outerIslandDist,
    Math.max(Math.max(harborCarve, channelCarve), Math.max(bay2Carve, chan2Carve))
  );
}

export function evaluateLakeSignedDist(wx: number, wz: number, lake: LakePlan, seed: number): number {
  const dx = wx - lake.centerX;
  const dz = wz - lake.centerZ;
  const c = Math.cos(lake.angleRad);
  const s = Math.sin(lake.angleRad);
  const lx = dx * c + dz * s;
  const lz = -dx * s + dz * c;
  const norm = Math.hypot(lx / lake.radiusX, lz / lake.radiusZ) - 1.0;
  const shoreWarp = fbm2D(wx * 0.0016, wz * 0.0016, seed + 409, 3) * 0.16;
  return (norm + shoreWarp) * Math.min(lake.radiusX, lake.radiusZ);
}

function estimateRawSlope(
  wx: number,
  wz: number,
  plan: Pick<RegionPlan, 'seed' | 'harborAngle' | 'islandHarmonics' | 'harborCenter' | 'mountainRanges'> & {
    worldSizeMeters?: number;
  }
): number {
  const sampleH = (x: number, z: number): number => {
    const c = evaluateCoastSignedDist(x, z, plan);
    if (c > 0) return -2;
    let h = 6 + (fbm2D(x * 0.00045, z * 0.00045, plan.seed + 503, 4) * 0.5 + 0.5) * 28;
    for (const m of plan.mountainRanges) {
      const mHit = distToPolyline2D(x, z, m.spine);
      const mask = 1 - smoothstep(m.halfWidth * 0.25, m.halfWidth * 1.4, mHit.dist);
      h += mask * m.peakHeight * 0.65;
    }
    return h;
  };
  const step = 12;
  const hx = sampleH(wx + step, wz) - sampleH(wx - step, wz);
  const hz = sampleH(wx, wz + step) - sampleH(wx, wz - step);
  return Math.hypot(hx, hz) / (step * 2);
}

/**
 * Generates an initial RegionPlan for `seed` + `repairPass` + `worldSizeMeters`.
 */
function generateCandidateRegionPlan(
  seed: number,
  repairPass: number,
  worldSizeMeters: number = WORLD_CONFIG.WORLD_SIZE_METERS,
  options?: { skipPostEmptyLandAudit?: boolean }
): RegionPlan {
  const rng = mulberry32(seed + repairPass * 7919);
  const worldScale = worldSizeMeters / 16000;
  const cs = worldSizeMeters < 12000 ? worldScale : 1;

  const harborAngle = (rng() * Math.PI * 2 + repairPass * 0.45) % (Math.PI * 2);
  const islandHarmonics = [rng() * 6.28, rng() * 6.28, rng() * 6.28, rng() * 6.28];

  const harborCenter = basisToWorld(220 * cs, 3250 * Math.min(1.22, worldScale), harborAngle);

  // 1. Metropolis CBD
  const cbdU = (-520 + (rng() - 0.5) * 180) * cs;
  const cbdV = (1580 + (rng() - 0.5) * 140) * cs;
  const cbdPos = basisToWorld(cbdU, cbdV, harborAngle);
  const cbd: CityNode = {
    id: 'cbd',
    name: 'Metropolis CBD',
    kind: 'cbd',
    x: cbdPos.x,
    z: cbdPos.z,
    radius: 1220 * cs,
    peakDensity: 1.0,
    targetElevation: WORLD_CONFIG.CBD_TARGET_ELEVATION_METERS,
  };

  // 2. Primary Port City District
  const portCenter = basisToWorld(1760 * cs, 2120 * cs, harborAngle);
  const portContainer = basisToWorld(1480 * cs, 2320 * cs, harborAngle);
  const portIndustrial = basisToWorld(2220 * cs, 1780 * cs, harborAngle);
  const portMarina = basisToWorld(960 * cs, 2180 * cs, harborAngle);
  const port: PortDistrictPlan = {
    centerX: portCenter.x,
    centerZ: portCenter.z,
    containerZone: { x: portContainer.x, z: portContainer.z, radius: 520 * cs },
    industrialZone: { x: portIndustrial.x, z: portIndustrial.z, radius: 660 * cs },
    marinaZone: { x: portMarina.x, z: portMarina.z, radius: 340 * cs },
  };

  // 3. Dedicated Regional Shopping Mall District west of CBD
  const mallPos = basisToWorld(-1280 * cs, 1480 * cs, harborAngle);
  const mall: MallDistrictPlan = {
    centerX: mallPos.x,
    centerZ: mallPos.z,
    angleRad: harborAngle,
    radius: 320 * cs,
  };

  // 4. Lakes: Primary Emerald Lake + Eastern Alpine Lake
  const lakeU = (-220 + (rng() - 0.5) * 420) * cs;
  const lakeV = (-1350 + (rng() - 0.5) * 240) * cs;
  const lakePos = basisToWorld(lakeU, lakeV, harborAngle);
  const lake: LakePlan = {
    centerX: lakePos.x,
    centerZ: lakePos.z,
    radiusX: (780 + rng() * 180) * cs,
    radiusZ: (580 + rng() * 140) * cs,
    angleRad: harborAngle + (rng() - 0.5) * 0.7,
    waterLevel: WORLD_CONFIG.LAKE_WATER_LEVEL_METERS,
    bedLevel: WORLD_CONFIG.LAKE_WATER_LEVEL_METERS - 6.5,
  };

  const alpineLakePos = basisToWorld(3850 * worldScale, -2250 * worldScale, harborAngle);
  const alpineLake: LakePlan = {
    centerX: alpineLakePos.x,
    centerZ: alpineLakePos.z,
    radiusX: (520 + rng() * 120) * cs,
    radiusZ: (380 + rng() * 90) * cs,
    angleRad: harborAngle + 0.55,
    waterLevel: 34,
    bedLevel: 26,
  };
  const lakes: LakePlan[] = [lake, alpineLake];

  // 5. Primary River (Northern Highlands -> Emerald Lake -> Metropolis -> Primary Harbor)
  const riverNodesBasis: Array<{ u: number; v: number; width: number; waterElev: number }> = [
    { u: lakeU - 680 * cs, v: -3350 * cs, width: Math.max(12, 28 * cs), waterElev: 25.5 },
    { u: lakeU - 310 * cs, v: -2550 * cs, width: Math.max(14, 38 * cs), waterElev: 18.5 },
    { u: lakeU - 90 * cs, v: -1750 * cs, width: Math.max(16, 52 * cs), waterElev: WORLD_CONFIG.LAKE_WATER_LEVEL_METERS },
    { u: lakeU + 120 * cs, v: -900 * cs, width: Math.max(18, 66 * cs), waterElev: WORLD_CONFIG.LAKE_WATER_LEVEL_METERS },
    { u: 290 * cs, v: -120 * cs, width: Math.max(22, 78 * cs), waterElev: 10.2 },
    { u: 440 * cs, v: 780 * cs, width: Math.max(24, 92 * cs), waterElev: 5.5 },
    { u: 320 * cs, v: 1580 * cs, width: Math.max(28, 108 * cs), waterElev: 2.1 },
    { u: 260 * cs, v: 2220 * cs, width: Math.max(32, 132 * cs), waterElev: 0.4 },
    { u: 240 * cs, v: 2650 * cs, width: Math.max(38, 168 * cs), waterElev: WORLD_CONFIG.SEA_LEVEL_METERS },
  ];

  const subdivideRiver = (
    nodes: Array<{ u: number; v: number; width: number; waterElev: number }>
  ): RiverPoint[] => {
    const out: RiverPoint[] = [];
    for (let i = 0; i < nodes.length - 1; i++) {
      const a = nodes[i];
      const b = nodes[i + 1];
      const steps = 4;
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        const u = a.u + (b.u - a.u) * t + Math.sin((i + t) * 2.1) * 55 * cs;
        const v = a.v + (b.v - a.v) * t;
        const w = a.width + (b.width - a.width) * t;
        const we = a.waterElev + (b.waterElev - a.waterElev) * t;
        const wp = basisToWorld(u, v, harborAngle);
        out.push({
          x: wp.x,
          z: wp.z,
          width: w,
          waterElevation: we,
          bedElevation: we - (w > 85 * cs ? 5.2 : 3.6),
        });
      }
    }
    const lastNode = nodes[nodes.length - 1];
    const lastWp = basisToWorld(lastNode.u, lastNode.v, harborAngle);
    out.push({
      x: lastWp.x,
      z: lastWp.z,
      width: lastNode.width,
      waterElevation: lastNode.waterElev,
      bedElevation: lastNode.waterElev - 5.0,
    });
    return out;
  };

  const river = subdivideRiver(riverNodesBasis);

  // Second River Valley: drains Alpine Lake / Eastern Highlands through lush farmland valley to 2nd Coast Bay
  const river2NodesBasis: Array<{ u: number; v: number; width: number; waterElev: number }> = [
    { u: 3850 * worldScale, v: -2250 * worldScale, width: Math.max(12, 32 * cs), waterElev: 34 },
    { u: 4100 * worldScale, v: -1350 * worldScale, width: Math.max(14, 42 * cs), waterElev: 24 },
    { u: 4250 * worldScale, v: -450 * worldScale, width: Math.max(16, 54 * cs), waterElev: 14 },
    { u: 4480 * worldScale, v: 420 * worldScale, width: Math.max(18, 68 * cs), waterElev: 6.5 },
    { u: 4720 * worldScale, v: 1120 * worldScale, width: Math.max(22, 88 * cs), waterElev: 1.5 },
    { u: 5050 * worldScale, v: 1350 * worldScale, width: Math.max(28, 115 * cs), waterElev: WORLD_CONFIG.SEA_LEVEL_METERS },
  ];
  const river2 = subdivideRiver(river2NodesBasis);
  const rivers: RiverPoint[][] = [river, river2];

  // 6. Mountain Ranges: Northern Interior Range + Eastern Highland Range with lowest-saddle Pass
  const mountainBasis: Array<{ u: number; v: number }> = [
    { u: -3600 * worldScale, v: -2900 * worldScale },
    { u: -2300 * worldScale, v: -3650 * worldScale },
    { u: -1150 * worldScale, v: -3950 * worldScale },
    { u: 350 * worldScale, v: -3750 * worldScale },
    { u: 1700 * worldScale, v: -3400 * worldScale },
    { u: 3000 * worldScale, v: -2750 * worldScale },
  ];
  const northSaddle = basisToWorld(-900 * worldScale, -3850 * worldScale, harborAngle);
  const mountains: MountainRangePlan = {
    id: 'mtn-northern',
    name: 'Northern Highlands',
    spine: mountainBasis.map((p) => basisToWorld(p.u, p.v, harborAngle)),
    peakHeight: WORLD_CONFIG.MAX_MOUNTAIN_ELEVATION_METERS * (cs < 1 ? 0.5 : 1),
    halfWidth: 1180 * Math.min(1.25, worldScale),
    saddlePass: { x: northSaddle.x, z: northSaddle.z, width: 340 * cs, targetElevation: cs < 1 ? 38 : 62 },
  };

  const eastPassPt = basisToWorld(2650 * worldScale, -980 * worldScale, harborAngle);
  const eastMountains: MountainRangePlan = {
    id: 'mtn-eastern',
    name: 'Silvercrest Divide',
    spine: [
      basisToWorld(2300 * worldScale, -2600 * worldScale, harborAngle),
      basisToWorld(2550 * worldScale, -1600 * worldScale, harborAngle),
      eastPassPt,
      basisToWorld(2900 * worldScale, -180 * worldScale, harborAngle),
      basisToWorld(3180 * worldScale, 680 * worldScale, harborAngle),
    ],
    peakHeight: 195 * (cs < 1 ? 0.5 : 1),
    halfWidth: 880 * Math.min(1.2, worldScale),
    saddlePass: { x: eastPassPt.x, z: eastPassPt.z, width: 360 * cs, targetElevation: cs < 1 ? 32 : 48 },
  };
  const mountainRanges: MountainRangePlan[] = [mountains, eastMountains];

  // 7. International Airport on broad flat western plain
  const airportCenter = basisToWorld(-4300 * Math.min(1.2, worldScale), 350 * cs, harborAngle);
  const airport: AirportPlan = {
    centerX: airportCenter.x,
    centerZ: airportCenter.z,
    angleRad: harborAngle + Math.PI * 0.36,
    runwayLength: WORLD_CONFIG.AIRPORT_RUNWAY_LENGTH_METERS * cs,
    runwayWidth: WORLD_CONFIG.AIRPORT_RUNWAY_WIDTH_METERS * cs,
    elevation: WORLD_CONFIG.AIRPORT_ELEVATION_METERS,
  };

  // 8. Cities (2+ mid-size cities alongside Metropolis CBD)
  const satBasisCandidates: Array<{ u: number; v: number }> = [
    { u: 2850 * worldScale, v: -4150 * worldScale },
    { u: -2450 * worldScale, v: -4450 * worldScale },
    { u: 3500 * worldScale, v: -3600 * worldScale },
  ];
  const satBasis = satBasisCandidates[repairPass % satBasisCandidates.length];
  const satPos = basisToWorld(
    satBasis.u + (rng() - 0.5) * 240 * cs,
    satBasis.v + (rng() - 0.5) * 240 * cs,
    harborAngle
  );
  const satelliteCity: CityNode = {
    id: 'satellite-city',
    name: 'Northport City',
    kind: 'satellite',
    x: satPos.x,
    z: satPos.z,
    radius: 820 * cs,
    peakDensity: 0.78,
    targetElevation: 16,
  };

  const southbayPos = basisToWorld(-3550 * worldScale, -4100 * worldScale, harborAngle);
  const southbayCity: CityNode = {
    id: 'city-westcrest',
    name: 'Westcrest City',
    kind: 'satellite',
    x: southbayPos.x,
    z: southbayPos.z,
    radius: 780 * cs,
    peakDensity: 0.74,
    targetElevation: 15,
  };

  const preliminaryCities: CityNode[] = [satelliteCity, southbayCity];
  void preliminaryCities;

  // 9. Second Harbor Town anchor on 2nd coastline (inland of East Bay Cove)
  const rawSecondHarborPos = basisToWorld(3820 * worldScale, 1980 * worldScale, harborAngle);
  const secondHarbor = {
    x: rawSecondHarborPos.x,
    z: rawSecondHarborPos.z,
    name: 'Eastbay Harbor',
    radius: 620 * cs,
  };

  const preliminaryPlan = {
    seed,
    worldSizeMeters,
    harborAngle,
    islandHarmonics,
    harborCenter,
    mountainRanges,
  };

  // 10. Primary 5-6 Suburban Towns (within 3-7 km of CBD for Phase 1 compatibility)
  const desiredSuburbs = 5 + (seed % 2);
  const suburbBasisTemplates: Array<{ u: number; v: number }> = [
    { u: -3150 * cs, v: 2650 * cs },
    { u: -3650 * cs, v: -1350 * cs },
    { u: 2950 * cs, v: 2050 * cs },
    { u: 3750 * cs, v: -450 * cs },
    { u: 1950 * cs, v: -1900 * cs },
    { u: -1750 * cs, v: -2250 * cs },
  ];

  const suburbs: CityNode[] = [];
  for (let i = 0; i < desiredSuburbs; i++) {
    const tpl = suburbBasisTemplates[i];
    let placed: CityNode | null = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      const jitterScale = (attempt === 0 ? 180 : 380 + attempt * 40) * cs;
      const wp = basisToWorld(
        tpl.u + (rng() - 0.5) * jitterScale,
        tpl.v + (rng() - 0.5) * jitterScale,
        harborAngle
      );
      const distCbd = dist2D(wp.x, wp.z, cbd.x, cbd.z);
      const coastSd = evaluateCoastSignedDist(wp.x, wp.z, preliminaryPlan);
      const lakeSd = evaluateLakeSignedDist(wp.x, wp.z, lake, seed);
      const airportSd = sdOrientedBox2D(
        wp.x,
        wp.z,
        airport.centerX,
        airport.centerZ,
        airport.angleRad,
        airport.runwayLength * 0.65,
        airport.runwayWidth * 0.85
      );
      const riverHit = distToPolyline2D(wp.x, wp.z, river);
      if (
        distCbd >= WORLD_CONFIG.SUBURB_MIN_DIST_METERS * cs &&
        distCbd <= WORLD_CONFIG.SUBURB_MAX_DIST_METERS * cs &&
        coastSd < -460 * cs &&
        lakeSd > 320 * cs &&
        airportSd > 340 * cs &&
        riverHit.dist > 280 * cs
      ) {
        placed = {
          id: `suburb-${i + 1}`,
          name: SUBURB_NAMES[(i + seed) % SUBURB_NAMES.length],
          kind: 'suburb',
          x: wp.x,
          z: wp.z,
          radius: (580 + rng() * 120) * cs,
          peakDensity: 0.6 + rng() * 0.14,
          targetElevation: 16,
        };
        break;
      }
    }
    if (placed) suburbs.push(placed);
  }

  // Additional Outer Towns (East Coast, Eastbay Harbor, Southbay Cove, Suncrest Point, North/West)
  const townTemplates: Array<{ id: string; name: string; u: number; v: number; radius: number }> = [
    { id: 'town-eastbay', name: TOWN_NAMES[0], u: 3780 * worldScale, v: 2050 * worldScale, radius: 580 * cs },
    { id: 'town-valleycross', name: TOWN_NAMES[1], u: 4320 * worldScale, v: -620 * worldScale, radius: 520 * cs },
    { id: 'town-timberline', name: TOWN_NAMES[2], u: 1380 * worldScale, v: -4750 * worldScale, radius: 480 * cs },
    { id: 'town-clearwater', name: TOWN_NAMES[3], u: -4850 * worldScale, v: 2650 * worldScale, radius: 500 * cs },
    { id: 'town-southport', name: TOWN_NAMES[4], u: 2450 * worldScale, v: 3950 * worldScale, radius: 480 * cs },
    { id: 'town-suncrest', name: TOWN_NAMES[5], u: -2550 * worldScale, v: 4150 * worldScale, radius: 460 * cs },
  ];
  const towns: CityNode[] = [];
  for (const tt of townTemplates) {
    let placed: CityNode | null = null;
    for (let attempt = 0; attempt < 22; attempt++) {
      const shrink = attempt < 4 ? 1.0 : Math.max(0.66, 1.0 - (attempt - 3) * 0.025);
      const wp = basisToWorld(
        tt.u * shrink + (attempt === 0 ? 0 : (rng() - 0.5) * 460 * cs),
        tt.v * shrink + (attempt === 0 ? 0 : (rng() - 0.5) * 460 * cs),
        harborAngle
      );
      if (
        evaluateCoastSignedDist(wp.x, wp.z, preliminaryPlan) < -240 * cs &&
        evaluateLakeSignedDist(wp.x, wp.z, lake, seed) > 250 * cs &&
        evaluateLakeSignedDist(wp.x, wp.z, alpineLake, seed) > 210 * cs &&
        dist2D(wp.x, wp.z, cbd.x, cbd.z) > 1900 * cs &&
        towns.every((ex) => dist2D(wp.x, wp.z, ex.x, ex.z) > 1250 * cs)
      ) {
        placed = {
          id: tt.id,
          name: tt.name,
          kind: 'suburb',
          x: wp.x,
          z: wp.z,
          radius: tt.radius,
          peakDensity: 0.58,
          targetElevation: 14,
        };
        break;
      }
    }
    if (placed) towns.push(placed);
  }
  const eastbayPlaced = towns.find((t) => t.id === 'town-eastbay');
  if (eastbayPlaced) {
    secondHarbor.x = eastbayPlaced.x;
    secondHarbor.z = eastbayPlaced.z;
  }

  // Countryside Villages & Farms covering all quadrants including East Third & South Coast
  const villageBasisTemplates: Array<{ u: number; v: number }> = [
    { u: -4800 * worldScale, v: -2100 * worldScale },
    { u: -1150 * worldScale, v: -4750 * worldScale },
    { u: 1200 * worldScale, v: -4950 * worldScale },
    { u: 4550 * worldScale, v: 420 * worldScale },
    { u: -4850 * worldScale, v: 1950 * worldScale },
    { u: 250 * worldScale, v: -5650 * worldScale },
    { u: -5350 * worldScale, v: -380 * worldScale },
    { u: 4950 * worldScale, v: -2250 * worldScale },
    { u: 3650 * worldScale, v: 3200 * worldScale },
    { u: -3450 * worldScale, v: 3550 * worldScale },
  ];
  const villages: CityNode[] = [];
  for (let i = 0; i < villageBasisTemplates.length; i++) {
    const tpl = villageBasisTemplates[i];
    for (let attempt = 0; attempt < 8; attempt++) {
      const shrink = attempt === 0 ? 1.0 : Math.max(0.72, 1.0 - attempt * 0.04);
      const wp = basisToWorld(
        tpl.u * shrink + (rng() - 0.5) * 320 * cs,
        tpl.v * shrink + (rng() - 0.5) * 320 * cs,
        harborAngle
      );
      const coastSd = evaluateCoastSignedDist(wp.x, wp.z, preliminaryPlan);
      if (
        coastSd < -260 * cs &&
        Math.abs(wp.x) < worldSizeMeters * 0.46 &&
        Math.abs(wp.z) < worldSizeMeters * 0.46 &&
        towns.every((t) => dist2D(wp.x, wp.z, t.x, t.z) > 650 * cs) &&
        villages.every((v) => dist2D(wp.x, wp.z, v.x, v.z) > 850 * cs)
      ) {
        villages.push({
          id: `village-${i + 1}`,
          name: VILLAGE_NAMES[(i + seed) % VILLAGE_NAMES.length],
          kind: 'village',
          x: wp.x,
          z: wp.z,
          radius: 340 * cs,
          peakDensity: 0.44,
          targetElevation: 18,
        });
        break;
      }
    }
  }

  // 11. Planned Highway Corridors
  const ringPoints: Point2D[] = [];
  const ringSegments = 16;
  for (let i = 0; i <= ringSegments; i++) {
    const a = (i / ringSegments) * Math.PI * 2;
    const rx = (1850 + Math.cos(a * 2) * 180) * cs;
    const rz = (1650 + Math.sin(a * 2) * 140) * cs;
    ringPoints.push({
      x: cbd.x + Math.cos(a) * rx,
      z: cbd.z + Math.sin(a) * rz,
    });
  }

  // Outer Metropolis Bypass Beltway
  const bypassPoints: Point2D[] = [];
  const bypassSegs = 20;
  for (let i = 0; i <= bypassSegs; i++) {
    const a = (i / bypassSegs) * Math.PI * 2;
    const rad = (3950 * Math.min(1.25, worldScale)) + Math.cos(a * 3) * 260 * cs;
    const pt = {
      x: cbd.x + Math.cos(a) * rad,
      z: cbd.z + Math.sin(a) * rad,
    };
    if (evaluateCoastSignedDist(pt.x, pt.z, preliminaryPlan) < -240 * cs) {
      bypassPoints.push(pt);
    }
  }

  const eastHarborAnchor = towns.find((t) => t.id === 'town-eastbay') ?? rawSecondHarborPos;
  const valleyCrossAnchor = towns.find((t) => t.id === 'town-valleycross') ?? basisToWorld(4320 * worldScale, -620 * worldScale, harborAngle);
  const clearwaterAnchor = towns.find((t) => t.id === 'town-clearwater') ?? basisToWorld(-4850 * worldScale, 2650 * worldScale, harborAngle);
  const southportAnchor = towns.find((t) => t.id === 'town-southport') ?? basisToWorld(2450 * worldScale, 3950 * worldScale, harborAngle);
  const suncrestAnchor = towns.find((t) => t.id === 'town-suncrest') ?? basisToWorld(-2550 * worldScale, 4150 * worldScale, harborAngle);

  const majorSettlementAnchors: Array<{ name: string; x: number; z: number; blockR: number }> = [
    { name: cbd.name, x: cbd.x, z: cbd.z, blockR: 1550 * cs },
    { name: 'Port City', x: port.centerX, z: port.centerZ, blockR: 1050 * cs },
    { name: 'Solis Grand Mall', x: mall.centerX, z: mall.centerZ, blockR: 550 * cs },
    { name: satelliteCity.name, x: satelliteCity.x, z: satelliteCity.z, blockR: 1150 * cs },
    { name: southbayCity.name, x: southbayCity.x, z: southbayCity.z, blockR: 1150 * cs },
    ...suburbs.map((s) => ({ name: s.name, x: s.x, z: s.z, blockR: 720 * cs })),
  ];
  const allSettlementAnchors: Array<{ name: string; x: number; z: number; blockR: number }> = [
    ...majorSettlementAnchors,
    ...towns.map((t) => ({ name: t.name, x: t.x, z: t.z, blockR: 680 * cs })),
    ...villages.map((v) => ({ name: v.name, x: v.x, z: v.z, blockR: 380 * cs })),
  ];

  const basePlannedHighways: PlannedHighwayCorridor[] = [
    {
      id: 'hw-ring',
      name: 'Metropolis Orbital Ring',
      kind: 'ring',
      points: ringPoints,
      halfWidth: 22,
    },
    ...(bypassPoints.length >= 8
      ? [
          {
            id: 'hw-outer-bypass',
            name: 'Metropolis Outer Bypass',
            kind: 'bypass' as const,
            points: bypassPoints,
            halfWidth: 22,
          },
        ]
      : []),
    {
      id: 'hw-north-spine',
      name: 'Northern Express Spine',
      kind: 'radial',
      points: [
        { x: cbd.x, z: cbd.z },
        basisToWorld(-550 * cs, 120 * cs, harborAngle),
        basisToWorld(680 * cs, -1050 * cs, harborAngle),
        basisToWorld(1550 * Math.min(1.25, worldScale), -2550 * Math.min(1.25, worldScale), harborAngle),
        { x: satelliteCity.x, z: satelliteCity.z },
      ],
      halfWidth: 20,
    },
    {
      id: 'hw-west-airport',
      name: 'Airport & Westcrest Freeway',
      kind: 'radial',
      points: [
        { x: cbd.x, z: cbd.z },
        basisToWorld(-1850 * cs, 1450 * cs, harborAngle),
        basisToWorld(-3100 * cs, 1150 * cs, harborAngle),
        { x: airport.centerX, z: airport.centerZ },
        basisToWorld(-3950 * worldScale, -1800 * worldScale, harborAngle),
        { x: southbayCity.x, z: southbayCity.z },
      ],
      halfWidth: 18,
    },
    {
      id: 'hw-east-port',
      name: 'Port & Eastbay Coastal Highway',
      kind: 'coastal',
      points: [
        { x: cbd.x, z: cbd.z },
        { x: port.marinaZone.x, z: port.marinaZone.z },
        { x: port.centerX, z: port.centerZ },
        basisToWorld(3150 * cs, 950 * cs, harborAngle),
        { x: eastHarborAnchor.x, z: eastHarborAnchor.z },
        { x: valleyCrossAnchor.x, z: valleyCrossAnchor.z },
        basisToWorld(4450 * worldScale, -2950 * worldScale, harborAngle),
        { x: satelliteCity.x, z: satelliteCity.z },
      ],
      halfWidth: 18,
    },
    {
      id: 'hw-south-coast',
      name: 'South Coast & Bay Bridge Freeway',
      kind: 'coastal',
      points: [
        { x: clearwaterAnchor.x, z: clearwaterAnchor.z },
        { x: suncrestAnchor.x, z: suncrestAnchor.z },
        { x: southportAnchor.x, z: southportAnchor.z },
        { x: eastHarborAnchor.x, z: eastHarborAnchor.z },
      ],
      halfWidth: 18,
    },
    {
      id: 'hw-cross-country',
      name: 'Trans-Island Mountain Pass Expressway',
      kind: 'crosscountry',
      points: [
        { x: southbayCity.x, z: southbayCity.z },
        northSaddle,
        basisToWorld(680 * cs, -1050 * cs, harborAngle),
        eastPassPt,
        { x: valleyCrossAnchor.x, z: valleyCrossAnchor.z },
      ],
      halfWidth: 18,
    },
  ];

  const scanStep = 200 * cs;
  const scanLimit = worldSizeMeters * 0.48;
  const gridN = Math.floor((scanLimit * 2) / scanStep) + 1;
  const cellAreaKm2 = (scanStep * scanStep) / 1_000_000;
  const isEmptyFlatMask = new Uint8Array(gridN * gridN);
  const isCoastalFlatMask = new Uint8Array(gridN * gridN);
  const cellCoastSd = new Float32Array(gridN * gridN);
  const cellSlope = new Float32Array(gridN * gridN);
  let totalDryCells = 0;

  for (let gz = 0; gz < gridN; gz++) {
    const wz = -scanLimit + gz * scanStep;
    for (let gx = 0; gx < gridN; gx++) {
      const wx = -scanLimit + gx * scanStep;
      const idx = gz * gridN + gx;
      const csd = evaluateCoastSignedDist(wx, wz, preliminaryPlan);
      cellCoastSd[idx] = csd;
      if (csd > -120 * cs) continue;
      totalDryCells++;

      let blocked = false;
      for (const lk of lakes) {
        if (evaluateLakeSignedDist(wx, wz, lk, seed) < 180 * cs) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      for (const rv of rivers) {
        if (distToPolyline2D(wx, wz, rv).dist < 160 * cs) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      if (
        sdOrientedBox2D(
          wx,
          wz,
          airport.centerX,
          airport.centerZ,
          airport.angleRad,
          airport.runwayLength * 0.6,
          airport.runwayWidth * 0.75
        ) < 280 * cs
      ) {
        continue;
      }
      for (const mr of mountainRanges) {
        if (distToPolyline2D(wx, wz, mr.spine).dist < mr.halfWidth * 0.6) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      for (const hw of basePlannedHighways) {
        if (distToPolyline2D(wx, wz, hw.points).dist < 160 * cs) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      for (const sa of allSettlementAnchors) {
        if (dist2D(wx, wz, sa.x, sa.z) < sa.blockR) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      const sl = estimateRawSlope(wx, wz, preliminaryPlan);
      cellSlope[idx] = sl;
      isEmptyFlatMask[idx] = 1;
      if (csd >= -1500 * cs && csd <= -240 * cs && sl < 0.05) {
        isCoastalFlatMask[idx] = 1;
      }
    }
  }

  // BFS 8-connected components of flat empty dry land containing coastal strip cells
  const compVisited = new Uint8Array(gridN * gridN);
  interface CoastCluster {
    cells: number[];
    coastalAnchorCells: number[];
    areaKm2: number;
  }
  const emptyClusters: CoastCluster[] = [];
  for (let i = 0; i < gridN * gridN; i++) {
    if (!isEmptyFlatMask[i] || compVisited[i]) continue;
    const queue = [i];
    compVisited[i] = 1;
    const cells: number[] = [];
    const coastalAnchorCells: number[] = [];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      cells.push(cur);
      if (isCoastalFlatMask[cur]) coastalAnchorCells.push(cur);
      const gx = cur % gridN;
      const gz = Math.floor(cur / gridN);
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dz === 0) continue;
          const nx = gx + dx;
          const nz = gz + dz;
          if (nx < 0 || nx >= gridN || nz < 0 || nz >= gridN) continue;
          const nIdx = nz * gridN + nx;
          if (isEmptyFlatMask[nIdx] && !compVisited[nIdx]) {
            compVisited[nIdx] = 1;
            queue.push(nIdx);
          }
        }
      }
    }
    emptyClusters.push({
      cells,
      coastalAnchorCells,
      areaKm2: cells.length * cellAreaKm2,
    });
  }
  emptyClusters.sort((a, b) => b.areaKm2 - a.areaKm2);

  // Pick best center cell inside largest qualifying coastal cluster (>= 12*cs^2 km2, >= 4*cs km from settlements, slope < 5%, within 1.5*cs km of sea)
  let bestSiteIdx = -1;
  let bestClusterAreaKm2 = 0;
  let bestScore = -Infinity;
  const minClusterKm2 = 12 * cs * cs;
  const minReqFullDist = 4000 * cs;

  const scoreCandidateCell = (
    idx: number,
    minReqDist: number,
    clusterAreaKm2: number,
    anchorsToCheck: Array<{ name: string; x: number; z: number }>
  ): number => {
    const gx = idx % gridN;
    const gz = Math.floor(idx / gridN);
    const wx = -scanLimit + gx * scanStep;
    const wz = -scanLimit + gz * scanStep;
    const csd = cellCoastSd[idx];
    if (csd > -280 * cs || csd < -1450 * cs) return -Infinity;
    if (cellSlope[idx] >= 0.05) return -Infinity;

    let nearDist = Infinity;
    for (const sa of anchorsToCheck) {
      const d = dist2D(wx, wz, sa.x, sa.z);
      if (d < nearDist) nearDist = d;
    }
    if (nearDist < minReqDist) return -Infinity;

    let localFlatCount = 0;
    const rCells = 12;
    for (let dz = -rCells; dz <= rCells; dz++) {
      for (let dx = -rCells; dx <= rCells; dx++) {
        if (dx * dx + dz * dz > rCells * rCells) continue;
        const nx = gx + dx;
        const nz = gz + dz;
        if (nx < 0 || nx >= gridN || nz < 0 || nz >= gridN) continue;
        const nIdx = nz * gridN + nx;
        if (isEmptyFlatMask[nIdx] && cellCoastSd[nIdx] < -160 * cs) localFlatCount++;
      }
    }
    const coastSweetSpot = 1 - Math.abs(csd - -620 * cs) / (850 * cs);
    return localFlatCount * 4.5 + (clusterAreaKm2 / (cs * cs)) * 18 + (nearDist / cs) * 0.03 + coastSweetSpot * 180;
  };

  // Pass 1: >= 4 km from ALL settlements; Pass 2: >= 4 km from major settlements (relocating/filtering conflicting minor towns/villages)
  for (const [anchors, minReq] of [
    [allSettlementAnchors, minReqFullDist],
    [majorSettlementAnchors, minReqFullDist],
    [majorSettlementAnchors, 3200 * cs],
  ] as const) {
    for (const cl of emptyClusters) {
      if (cl.areaKm2 < minClusterKm2 && minReq === minReqFullDist) continue;
      if (cl.coastalAnchorCells.length === 0) continue;
      for (const idx of cl.coastalAnchorCells) {
        const sc = scoreCandidateCell(idx, minReq, cl.areaKm2, anchors);
        if (sc > bestScore) {
          bestScore = sc;
          bestSiteIdx = idx;
          bestClusterAreaKm2 = Math.max(cl.areaKm2, minClusterKm2);
        }
      }
    }
    if (bestSiteIdx >= 0) break;
  }

  // Fallback anchor in case of exotic island seed
  let coastalCityPos = basisToWorld(-7400 * (worldScale / 1.5), -3800 * (worldScale / 1.5), harborAngle);
  if (bestSiteIdx >= 0) {
    coastalCityPos = {
      x: -scanLimit + (bestSiteIdx % gridN) * scanStep,
      z: -scanLimit + Math.floor(bestSiteIdx / gridN) * scanStep,
    };
  }

  // Guarantee zero secondary villages or non-harbor outer towns remain inside 4 km * cs buffer of Solis Bay
  const clearanceR = 4080 * cs;
  for (let i = towns.length - 1; i >= 0; i--) {
    const tw = towns[i];
    if (tw.id === 'town-eastbay') continue;
    if (dist2D(tw.x, tw.z, coastalCityPos.x, coastalCityPos.z) < clearanceR && towns.length > 3) {
      towns.splice(i, 1);
    }
  }
  for (let i = villages.length - 1; i >= 0; i--) {
    const v = villages[i];
    if (dist2D(v.x, v.z, coastalCityPos.x, coastalCityPos.z) < clearanceR && villages.length > 4) {
      villages.splice(i, 1);
    }
  }
  // If any protected town/village remained closer than 4km, nudge it cleanly along vector away from Solis Bay onto dry land
  for (const tw of towns) {
    const d = dist2D(tw.x, tw.z, coastalCityPos.x, coastalCityPos.z);
    if (d < clearanceR) {
      const ang = Math.atan2(tw.z - coastalCityPos.z, tw.x - coastalCityPos.x);
      for (let push = clearanceR + 80 * cs; push <= clearanceR + 900 * cs; push += 120 * cs) {
        const candX = coastalCityPos.x + Math.cos(ang) * push;
        const candZ = coastalCityPos.z + Math.sin(ang) * push;
        if (evaluateCoastSignedDist(candX, candZ, preliminaryPlan) < -240 * cs) {
          tw.x = candX;
          tw.z = candZ;
          break;
        }
      }
    }
  }
  for (const v of villages) {
    const d = dist2D(v.x, v.z, coastalCityPos.x, coastalCityPos.z);
    if (d < clearanceR) {
      const ang = Math.atan2(v.z - coastalCityPos.z, v.x - coastalCityPos.x);
      for (let push = clearanceR + 80 * cs; push <= clearanceR + 900 * cs; push += 120 * cs) {
        const candX = coastalCityPos.x + Math.cos(ang) * push;
        const candZ = coastalCityPos.z + Math.sin(ang) * push;
        if (evaluateCoastSignedDist(candX, candZ, preliminaryPlan) < -220 * cs) {
          v.x = candX;
          v.z = candZ;
          break;
        }
      }
    }
  }

  const finalSettlementAnchors = [
    ...majorSettlementAnchors,
    ...towns.map((t) => ({ name: t.name, x: t.x, z: t.z })),
    ...villages.map((v) => ({ name: v.name, x: v.x, z: v.z })),
  ];
  let bestNearestSettlementDist = Infinity;
  let bestNearestSettlementName = '';
  for (const sa of finalSettlementAnchors) {
    const d = dist2D(coastalCityPos.x, coastalCityPos.z, sa.x, sa.z);
    if (d < bestNearestSettlementDist) {
      bestNearestSettlementDist = d;
      bestNearestSettlementName = sa.name;
    }
  }

  const coastalSiteCoastDist = Math.abs(evaluateCoastSignedDist(coastalCityPos.x, coastalCityPos.z, preliminaryPlan));
  const coastalSiteSlope = estimateRawSlope(coastalCityPos.x, coastalCityPos.z, preliminaryPlan);

  // Orient Solis Bay axis along the local coastline tangent
  const epsC = 32 * cs;
  const gCx =
    evaluateCoastSignedDist(coastalCityPos.x + epsC, coastalCityPos.z, preliminaryPlan) -
    evaluateCoastSignedDist(coastalCityPos.x - epsC, coastalCityPos.z, preliminaryPlan);
  const gCz =
    evaluateCoastSignedDist(coastalCityPos.x, coastalCityPos.z + epsC, preliminaryPlan) -
    evaluateCoastSignedDist(coastalCityPos.x, coastalCityPos.z - epsC, preliminaryPlan);
  const seaNormLen = Math.hypot(gCx, gCz) || 1;
  const seaNormX = gCx / seaNormLen;
  const seaNormZ = gCz / seaNormLen;
  const alongX = -seaNormZ;
  const alongZ = seaNormX;
  const coastalAxisAngle = Math.atan2(alongZ, alongX);
  const coastalToWorld = (along: number, seaward: number): Point2D => ({
    x: coastalCityPos.x + along * alongX + seaward * seaNormX,
    z: coastalCityPos.z + along * alongZ + seaward * seaNormZ,
  });

  // Snap shoreline maritime nodes accurately right along coastSd ~ -110..-55m * cs
  const snapNearShore = (along: number, targetCoastSd: number): Point2D => {
    let bestPt = coastalToWorld(along, 240 * cs);
    let bestErr = Infinity;
    for (let sw = 60 * cs; sw <= 1250 * cs; sw += 20 * cs) {
      const pt = coastalToWorld(along, sw);
      const err = Math.abs(evaluateCoastSignedDist(pt.x, pt.z, preliminaryPlan) - targetCoastSd);
      if (err < bestErr) {
        bestErr = err;
        bestPt = pt;
      }
    }
    return bestPt;
  };

  const marinaPt = snapNearShore(-220 * cs, -105 * cs);
  const ferryPt = snapNearShore(0, -95 * cs);
  const fishingPt = snapNearShore(220 * cs, -105 * cs);
  const lighthousePt = snapNearShore(460 * cs, -55 * cs);
  const beachHotelCenter = snapNearShore(-520 * cs, -165 * cs);
  const oldTownCenter = coastalToWorld(-40 * cs, -240 * cs);
  const promenadePoints: Point2D[] = [];
  for (let u = -420 * cs; u <= 420 * cs + 1; u += 140 * cs) {
    promenadePoints.push(snapNearShore(u, -145 * cs));
  }
  const greenwayPoints: Point2D[] = [
    coastalToWorld(-420 * cs, -110 * cs),
    coastalToWorld(-140 * cs, -120 * cs),
    coastalToWorld(140 * cs, -120 * cs),
    coastalToWorld(420 * cs, -110 * cs),
  ];

  // Connect Solis Bay with nearest planned highway corridor via a dedicated Freeway Spur
  let nearestHwId = basePlannedHighways[0].id;
  let nearestHwPt: Point2D = basePlannedHighways[0].points[0];
  let nearestHwDist = Infinity;
  for (const hw of basePlannedHighways) {
    const hit = distToPolyline2D(coastalCityPos.x, coastalCityPos.z, hw.points);
    if (hit.dist < nearestHwDist) {
      nearestHwDist = hit.dist;
      nearestHwId = hw.id;
      nearestHwPt = { x: hit.closestX, z: hit.closestZ };
    }
  }

  const solisBayCity: CityNode = {
    id: 'city-solisbay',
    name: 'Solis Bay',
    kind: 'satellite',
    x: coastalCityPos.x,
    z: coastalCityPos.z,
    radius: 820 * cs,
    peakDensity: 0.78,
    targetElevation: 12,
  };
  const cities: CityNode[] = [satelliteCity, southbayCity, solisBayCity];

  const coastalCity: CoastalCityPlan = {
    id: solisBayCity.id,
    name: solisBayCity.name,
    x: solisBayCity.x,
    z: solisBayCity.z,
    axisAngle: coastalAxisAngle,
    areaKm2: Math.round(bestClusterAreaKm2 * 100) / 100,
    coastDistM: Math.round(coastalSiteCoastDist),
    maxSlopePct: Math.round(coastalSiteSlope * 1000) / 10,
    nearestSettlementDistM: Math.round(bestNearestSettlementDist),
    nearestSettlementName: bestNearestSettlementName,
    spurFromHighwayId: nearestHwId,
    promenadePoints,
    marinaPt,
    ferryPt,
    fishingPt,
    lighthousePt,
    beachHotelCenter,
    oldTownCenter,
    greenwayPoints,
  };

  const plannedHighways: PlannedHighwayCorridor[] = [
    ...basePlannedHighways,
    {
      id: 'hw-solis-bay-spur',
      name: 'Solis Bay Freeway Spur',
      kind: 'spur',
      points: [
        nearestHwPt,
        {
          x: (nearestHwPt.x + solisBayCity.x) * 0.5,
          z: (nearestHwPt.z + solisBayCity.z) * 0.5,
        },
        { x: solisBayCity.x, z: solisBayCity.z },
      ],
      halfWidth: 18,
    },
  ];

  // Rest Areas / Service Stations along rural & coastal highway corridors
  const restAreas: RestAreaPlan[] = [
    {
      id: 'rest-coastal-east',
      name: 'Eastbay Service Plaza',
      ...basisToWorld(3520 * cs, 1280 * cs, harborAngle),
      angleRad: harborAngle + 0.3,
      corridorId: 'hw-east-port',
    },
    {
      id: 'rest-pass-west',
      name: 'Silvercrest Pass Rest Stop',
      ...basisToWorld(1850 * worldScale, -1250 * worldScale, harborAngle),
      angleRad: harborAngle - 0.25,
      corridorId: 'hw-cross-country',
    },
    {
      id: 'rest-west-plain',
      name: 'Westcrest Travel Oasis',
      ...basisToWorld(-3950 * worldScale, -1100 * worldScale, harborAngle),
      angleRad: harborAngle + 1.1,
      corridorId: 'hw-west-airport',
    },
  ];

  // 12. Unified Settlement List with Size Class, Population & Density Rings (Part C1)
  const settlements: SettlementNode[] = [
    {
      ...cbd,
      sizeClass: 'metropolis',
      population: 440000,
      coreRadius: 920 * cs,
      innerRingRadius: 2100 * cs,
      suburbRingRadius: 7000 * cs,
      greenBeltWidth: 320 * cs,
    },
    {
      ...satelliteCity,
      sizeClass: 'city',
      population: 96000,
      coreRadius: 560 * cs,
      innerRingRadius: 1250 * cs,
      suburbRingRadius: 4800 * cs,
      greenBeltWidth: 260 * cs,
    },
    {
      ...southbayCity,
      sizeClass: 'city',
      population: 78000,
      coreRadius: 520 * cs,
      innerRingRadius: 1180 * cs,
      suburbRingRadius: 4600 * cs,
      greenBeltWidth: 250 * cs,
    },
    {
      ...solisBayCity,
      sizeClass: 'city',
      population: 112000,
      coreRadius: 580 * cs,
      innerRingRadius: 1300 * cs,
      suburbRingRadius: 5600 * cs,
      greenBeltWidth: 260 * cs,
    },
    ...suburbs.map((s, idx) => ({
      ...s,
      sizeClass: (idx < 3 ? 'large_town' : 'town') as SettlementSizeClass,
      population: idx < 3 ? 22000 + (idx * 3100) : 9500 + (idx * 1700),
      coreRadius: (idx < 3 ? 340 : 240) * cs,
      innerRingRadius: (idx < 3 ? 720 : 520) * cs,
      suburbRingRadius: (idx < 3 ? 2600 : 1450) * cs,
      greenBeltWidth: (idx < 3 ? 200 : 160) * cs,
    })),
    ...towns.map((t, idx) => ({
      ...t,
      sizeClass: (idx === 0 ? 'large_town' : 'town') as SettlementSizeClass,
      population: idx === 0 ? 26500 : 8800 + idx * 1400,
      coreRadius: (idx === 0 ? 350 : 230) * cs,
      innerRingRadius: (idx === 0 ? 740 : 500) * cs,
      suburbRingRadius: (idx === 0 ? 2600 : 1450) * cs,
      greenBeltWidth: 180 * cs,
    })),
    ...villages.map((v, idx) => ({
      ...v,
      sizeClass: 'village' as SettlementSizeClass,
      population: 1150 + idx * 240,
      coreRadius: 140 * cs,
      innerRingRadius: 300 * cs,
      suburbRingRadius: 580 * cs,
      greenBeltWidth: 150 * cs,
    })),
  ];

  // 13. Geographically Validated Poisson-Disk Suburb Clusters Around ALL Settlements (Part C2 + D)
  const cbdUAnchor = cbdU;
  const cbdVAnchor = cbdV;
  const stackCenterPt = basisToWorld(cbdUAnchor - 120 * cs, cbdVAnchor - 1380 * cs, harborAngle);
  const westDiamondPt = basisToWorld(cbdUAnchor - 1720 * cs, cbdVAnchor - 180 * cs, harborAngle);
  const eastDiamondPt = basisToWorld(cbdUAnchor + 1720 * cs, cbdVAnchor - 200 * cs, harborAngle);
  const northDiamondPt = basisToWorld(cbdUAnchor + 960 * cs, -2380 * cs, harborAngle);

  const suburbClusters: SuburbClusterPlan[] = [];
  let neighSeq = 1;
  let nameIdx = 0;

  let patternRoundRobin = seed % ALL_PATTERNS.length;
  const pickDistinctPattern = (
    wx: number,
    wz: number,
    clusterRadius: number,
    parentSizeClass: SettlementSizeClass,
    era: SuburbEra
  ): { patternId: StreetPatternId; waterfrontNormalAngle?: number } => {
    const neighborPatterns = new Set<StreetPatternId>();
    for (const existing of suburbClusters) {
      if (dist2D(wx, wz, existing.x, existing.z) < clusterRadius + existing.radius + 420 * cs) {
        neighborPatterns.add(existing.patternId);
      }
    }

    const coastSd = evaluateCoastSignedDist(wx, wz, preliminaryPlan);
    const preferred: StreetPatternId[] = [];
    if (coastSd > -820 * cs) {
      preferred.push('waterfront_comb', 'linear_ribbon', 'gated_resort');
    }
    const slope = estimateRawSlope(wx, wz, preliminaryPlan);
    if (slope > 0.045) {
      preferred.push('contour_hillside', 'loop_lollipop');
    }
    if (parentSizeClass === 'metropolis' || parentSizeClass === 'city') {
      preferred.push(
        'rectilinear_grid',
        'offset_grid',
        'fused_grid',
        'townhouse_court',
        'planned_new_town',
        'radial_spoke',
        'garden_city_crescent'
      );
    } else if (parentSizeClass === 'village') {
      preferred.push('rural_estates', 'linear_ribbon', 'garden_city_crescent');
    } else {
      preferred.push('herringbone', 'loop_lollipop', 'fused_grid', 'garden_city_crescent', 'rectilinear_grid');
    }
    if (era === 'modern') {
      preferred.push('planned_new_town', 'fused_grid', 'gated_resort');
    }

    for (let k = 0; k < ALL_PATTERNS.length; k++) {
      const candidate = ALL_PATTERNS[(patternRoundRobin + k) % ALL_PATTERNS.length];
      if (!neighborPatterns.has(candidate)) {
        if (candidate === 'waterfront_comb' && coastSd < -1200 * cs) continue;
        patternRoundRobin = (patternRoundRobin + k + 1) % ALL_PATTERNS.length;
        let wfAngle: number | undefined;
        if (candidate === 'waterfront_comb') {
          const eps = 25 * cs;
          const gx =
            evaluateCoastSignedDist(wx + eps, wz, preliminaryPlan) -
            evaluateCoastSignedDist(wx - eps, wz, preliminaryPlan);
          const gz =
            evaluateCoastSignedDist(wx, wz + eps, preliminaryPlan) -
            evaluateCoastSignedDist(wx, wz - eps, preliminaryPlan);
          wfAngle = Math.atan2(gz, gx);
        }
        return { patternId: candidate, waterfrontNormalAngle: wfAngle };
      }
    }

    for (const p of preferred) {
      if (!neighborPatterns.has(p)) {
        return { patternId: p };
      }
    }
    for (const p of ALL_PATTERNS) {
      if (!neighborPatterns.has(p)) {
        return { patternId: p };
      }
    }
    return { patternId: ALL_PATTERNS[(suburbClusters.length + seed) % ALL_PATTERNS.length] };
  };

  const eraPalette: SuburbEra[] = ['historic', 'midcentury', 'modern', 'coastal', 'rural'];
  const incomePalette: SuburbIncome[] = ['affordable', 'middle', 'affluent', 'luxury'];

  // Part 0 / L: Dedicated flat Interchange Lab showcase plain cleanly clear of coastlines, mountains, lakes & urban cores
  const labCenter = basisToWorld(-2250 * Math.min(1.45, worldScale), -920 * Math.min(1.45, worldScale), harborAngle);
  const labCos = Math.cos(harborAngle);
  const labSin = Math.sin(harborAngle);
  const labLocal = (lx: number, lz: number): Point2D => ({
    x: labCenter.x + (lx * labCos - lz * labSin) * cs,
    z: labCenter.z + (lx * labSin + lz * labCos) * cs,
  });
  const interchangeLab: InterchangeLabPlan = {
    centerX: labCenter.x,
    centerZ: labCenter.z,
    angleRad: harborAngle,
    radius: 1450 * cs,
    spots: [
      { id: 'lab-stack', label: 'Lab Stack IC', ...labLocal(-680, -480) },
      { id: 'lab-parclo', label: 'Lab Parclo IC', ...labLocal(680, -480) },
      { id: 'lab-diamond', label: 'Lab Diamond IC', ...labLocal(-680, 480) },
      { id: 'lab-trumpet', label: 'Lab Trumpet IC', ...labLocal(680, 480) },
    ],
  };

  const isDrySuperblockSite = (
    wx: number,
    wz: number,
    clusterRadius: number,
    parentSettlement: SettlementNode
  ): boolean => {
    const mapLimit = worldSizeMeters * 0.5 - 520 * cs;
    if (Math.abs(wx) > mapLimit || Math.abs(wz) > mapLimit) return false;
    if (evaluateCoastSignedDist(wx, wz, preliminaryPlan) > -210 * cs) return false;

    const ringProbe = Math.min(140 * cs, clusterRadius * 0.36);
    if (
      evaluateCoastSignedDist(wx + ringProbe, wz, preliminaryPlan) > -95 * cs ||
      evaluateCoastSignedDist(wx - ringProbe, wz, preliminaryPlan) > -95 * cs ||
      evaluateCoastSignedDist(wx, wz + ringProbe, preliminaryPlan) > -95 * cs ||
      evaluateCoastSignedDist(wx, wz - ringProbe, preliminaryPlan) > -95 * cs
    ) {
      return false;
    }

    for (const lk of lakes) {
      if (evaluateLakeSignedDist(wx, wz, lk, seed) < 175 * cs) return false;
    }
    for (const rv of rivers) {
      if (distToPolyline2D(wx, wz, rv).dist < 170 * cs) return false;
    }

    const slope = estimateRawSlope(wx, wz, preliminaryPlan);
    if (slope > (cs < 1 ? 0.16 : 0.135)) return false;

    const airSd = sdOrientedBox2D(
      wx,
      wz,
      airport.centerX,
      airport.centerZ,
      airport.angleRad,
      airport.runwayLength * 0.56,
      airport.runwayWidth * 0.68
    );
    if (airSd < 190 * cs) return false;
    if (dist2D(wx, wz, mall.centerX, mall.centerZ) < Math.max(360 * cs, 115) + clusterRadius * 0.45) return false;
    if (dist2D(wx, wz, port.containerZone.x, port.containerZone.z) < port.containerZone.radius + 140 * cs) return false;
    if (dist2D(wx, wz, port.industrialZone.x, port.industrialZone.z) < port.industrialZone.radius + 120 * cs) return false;
    if (dist2D(wx, wz, stackCenterPt.x, stackCenterPt.z) < 420 * cs) return false;
    if (dist2D(wx, wz, westDiamondPt.x, westDiamondPt.z) < 280 * cs) return false;
    if (dist2D(wx, wz, eastDiamondPt.x, eastDiamondPt.z) < 280 * cs) return false;
    if (dist2D(wx, wz, northDiamondPt.x, northDiamondPt.z) < 280 * cs) return false;
    if (dist2D(wx, wz, interchangeLab.centerX, interchangeLab.centerZ) < interchangeLab.radius + 220 * cs) return false;

    for (const mr of mountainRanges) {
      if (distToPolyline2D(wx, wz, mr.spine).dist < mr.halfWidth * 0.58) return false;
    }
    for (const corridor of plannedHighways) {
      if (distToPolyline2D(wx, wz, corridor.points).dist < 95 * cs) return false;
    }

    for (const st of settlements) {
      if (st.id === parentSettlement.id) {
        if (dist2D(wx, wz, st.x, st.z) < Math.max(240 * cs, st.coreRadius * 0.65)) return false;
      } else {
        if (dist2D(wx, wz, st.x, st.z) < Math.max(320 * cs, st.coreRadius + 120 * cs)) return false;
      }
    }

    for (const existing of suburbClusters) {
      const minSep =
        existing.parentId === parentSettlement.id
          ? Math.max(clusterRadius, existing.radius) * 1.48
          : (clusterRadius + existing.radius) * 0.85;
      if (dist2D(wx, wz, existing.x, existing.z) < minSep) return false;
    }
    return true;
  };

  const growContiguousSuburbBelt = (
    st: SettlementNode,
    ring1Target: number,
    ring2Target: number,
    rawClusterRadius: number,
    ringLayerOverride?: 'inner' | 'suburban' | 'exurban'
  ): void => {
    const clusterRadius = rawClusterRadius * cs;
    const parentExisting = () => suburbClusters.filter((c) => c.parentId === st.id);
    const totalTarget = ring1Target + ring2Target;
    const baseAngle = harborAngle + ((neighSeq * 0.61 + seed * 0.17) % (Math.PI * 2));

    const r1Base = st.coreRadius + clusterRadius * 0.82;
    let ring1Added = 0;
    const angleSlots = Math.max(24, ring1Target * 4);
    for (let pass = 0; pass < 3 && ring1Added < ring1Target; pass++) {
      const rTry = r1Base + pass * 60 * cs;
      for (let aIdx = 0; aIdx < angleSlots && ring1Added < ring1Target; aIdx++) {
        const a = baseAngle + (aIdx / angleSlots) * Math.PI * 2 + pass * 0.19;
        const wx = st.x + Math.cos(a) * rTry;
        const wz = st.z + Math.sin(a) * rTry;
        const gapToCore = dist2D(wx, wz, st.x, st.z) - (st.coreRadius + clusterRadius);
        if (gapToCore > 135 * cs) continue;
        if (!isDrySuperblockSite(wx, wz, clusterRadius, st)) continue;

        const coastSd = evaluateCoastSignedDist(wx, wz, preliminaryPlan);
        const era: SuburbEra =
          coastSd > -750 * cs
            ? 'coastal'
            : st.sizeClass === 'village'
            ? 'rural'
            : eraPalette[(neighSeq + seed) % eraPalette.length];
        const income = incomePalette[(neighSeq * 3 + seed) % incomePalette.length];
        const { patternId, waterfrontNormalAngle } = pickDistinctPattern(wx, wz, clusterRadius, st.sizeClass, era);
        const targetHouses =
          st.sizeClass === 'metropolis'
            ? 105 + (neighSeq % 4) * 18
            : st.sizeClass === 'city'
            ? 84 + (neighSeq % 4) * 14
            : st.sizeClass === 'large_town'
            ? 64 + (neighSeq % 3) * 12
            : 44 + (neighSeq % 3) * 10;

        suburbClusters.push({
          id: `neigh-suburb-${neighSeq}`,
          name: NEIGHBORHOOD_NAMES[(nameIdx++ + seed) % NEIGHBORHOOD_NAMES.length],
          kind: 'suburb',
          x: wx,
          z: wz,
          radius: clusterRadius,
          peakDensity: 0.54 + (neighSeq % 4) * 0.03,
          targetElevation: 15,
          parentId: st.id,
          parentSizeClass: st.sizeClass,
          era,
          income,
          patternId,
          targetHouses,
          collectorAngle: waterfrontNormalAngle ?? a + Math.PI * 0.5,
          ringRadiusMin: st.coreRadius,
          ringRadiusMax: rTry + clusterRadius,
          ringLayer: ringLayerOverride ?? 'inner',
          waterfrontNormalAngle,
        });
        neighSeq++;
        ring1Added++;
      }
    }

    let guard = 0;
    while (parentExisting().length < totalTarget && guard < 12) {
      guard++;
      const anchors = parentExisting();
      if (anchors.length === 0) break;
      let placedThisRound = false;

      for (const anchor of anchors) {
        if (parentExisting().length >= totalTarget) break;
        const outwardAng = Math.atan2(anchor.z - st.z, anchor.x - st.x);
        const candAngles = [outwardAng, outwardAng + 0.55, outwardAng - 0.55, outwardAng + 1.05, outwardAng - 1.05];
        for (const a of candAngles) {
          if (parentExisting().length >= totalTarget) break;
          const stepDist = anchor.radius + clusterRadius + 45 * cs;
          const wx = anchor.x + Math.cos(a) * stepDist;
          const wz = anchor.z + Math.sin(a) * stepDist;
          if (!isDrySuperblockSite(wx, wz, clusterRadius, st)) continue;

          const coastSd = evaluateCoastSignedDist(wx, wz, preliminaryPlan);
          const era: SuburbEra =
            coastSd > -750 * cs
              ? 'coastal'
              : st.sizeClass === 'village'
              ? 'rural'
              : eraPalette[(neighSeq + seed) % eraPalette.length];
          const income = incomePalette[(neighSeq * 3 + seed) % incomePalette.length];
          const { patternId, waterfrontNormalAngle } = pickDistinctPattern(wx, wz, clusterRadius, st.sizeClass, era);
          const targetHouses =
            st.sizeClass === 'metropolis'
              ? 95 + (neighSeq % 5) * 16
              : st.sizeClass === 'city'
              ? 76 + (neighSeq % 4) * 14
              : st.sizeClass === 'large_town'
              ? 56 + (neighSeq % 3) * 12
              : 40 + (neighSeq % 3) * 8;

          suburbClusters.push({
            id: `neigh-suburb-${neighSeq}`,
            name: NEIGHBORHOOD_NAMES[(nameIdx++ + seed) % NEIGHBORHOOD_NAMES.length],
            kind: 'suburb',
            x: wx,
            z: wz,
            radius: clusterRadius,
            peakDensity: 0.48 + (neighSeq % 4) * 0.03,
            targetElevation: 15,
            parentId: st.id,
            parentSizeClass: st.sizeClass,
            era,
            income,
            patternId,
            targetHouses,
            collectorAngle: waterfrontNormalAngle ?? a + Math.PI * 0.5,
            ringRadiusMin: st.innerRingRadius,
            ringRadiusMax: dist2D(wx, wz, st.x, st.z) + clusterRadius,
            ringLayer: ringLayerOverride ?? 'suburban',
            waterfrontNormalAngle,
          });
          neighSeq++;
          placedThisRound = true;
        }
      }
      if (!placedThisRound) break;
    }
  };

  const isCompactWorld = worldSizeMeters < 12000;
  for (const st of settlements) {
    if (st.sizeClass === 'metropolis') {
      growContiguousSuburbBelt(st, isCompactWorld ? 6 : 9, isCompactWorld ? 8 : 10, 620);
    } else if (st.sizeClass === 'city') {
      if (st.id === 'city-solisbay') {
        growContiguousSuburbBelt(st, isCompactWorld ? 2 : 4, isCompactWorld ? 1 : 5, 470);
      } else {
        growContiguousSuburbBelt(st, isCompactWorld ? 2 : 4, isCompactWorld ? 1 : 5, 450);
      }
    } else if (st.sizeClass === 'large_town') {
      growContiguousSuburbBelt(st, isCompactWorld ? 1 : 3, isCompactWorld ? 0 : 1, 370);
    } else if (st.sizeClass === 'town') {
      growContiguousSuburbBelt(st, isCompactWorld ? 1 : 2, 0, 330);
    } else {
      growContiguousSuburbBelt(st, isCompactWorld ? 0 : 1, 0, 260, 'exurban');
    }
  }

  const portNodeStub: SettlementNode = {
    id: 'port',
    name: 'Port City',
    kind: 'port',
    x: portCenter.x,
    z: portCenter.z,
    radius: 620 * cs,
    peakDensity: 0.72,
    targetElevation: 14,
    sizeClass: 'city',
    population: 42000,
    coreRadius: 480 * cs,
    innerRingRadius: 920 * cs,
    suburbRingRadius: 1800 * cs,
    greenBeltWidth: 200 * cs,
  };
  let portAdded = 0;
  for (let rad = 680 * cs; rad <= 2000 * cs && portAdded < 2; rad += 220 * cs) {
    for (let step = 0; step < 16 && portAdded < 2; step++) {
      const ang = harborAngle + Math.PI * 0.65 + (step / 16) * Math.PI * 1.4;
      const candX = portCenter.x + Math.cos(ang) * rad;
      const candZ = portCenter.z + Math.sin(ang) * rad;
      const { v } = worldToBasis(candX, candZ, harborAngle);
      if (v > 2050 * cs) continue;
      if (!isDrySuperblockSite(candX, candZ, 290 * cs, portNodeStub)) continue;
      const coastSd = evaluateCoastSignedDist(candX, candZ, preliminaryPlan);
      const era: SuburbEra = coastSd > -750 * cs ? 'coastal' : 'midcentury';
      const { patternId, waterfrontNormalAngle } = pickDistinctPattern(candX, candZ, 290 * cs, 'city', era);
      suburbClusters.push({
        id: `neigh-suburb-${neighSeq}`,
        name: NEIGHBORHOOD_NAMES[(nameIdx++ + seed) % NEIGHBORHOOD_NAMES.length],
        kind: 'suburb',
        x: candX,
        z: candZ,
        radius: 290 * cs,
        peakDensity: 0.56,
        targetElevation: 15,
        parentId: 'port',
        parentSizeClass: 'city',
        era,
        income: 'middle',
        patternId,
        targetHouses: 74,
        collectorAngle: waterfrontNormalAngle ?? harborAngle,
        ringRadiusMin: 480 * cs,
        ringRadiusMax: 1500 * cs,
        ringLayer: 'inner',
        waterfrontNormalAngle,
      });
      neighSeq++;
      portAdded++;
    }
  }

  const coastalCandidates = suburbClusters.filter(
    (c) => evaluateCoastSignedDist(c.x, c.z, preliminaryPlan) > -900 * cs
  );
  if (coastalCandidates.length > 0 && !coastalCandidates.some((c) => c.patternId === 'waterfront_comb')) {
    const target = coastalCandidates[0];
    const eps = 25 * cs;
    const gx = evaluateCoastSignedDist(target.x + eps, target.z, preliminaryPlan) - evaluateCoastSignedDist(target.x - eps, target.z, preliminaryPlan);
    const gz = evaluateCoastSignedDist(target.x, target.z + eps, preliminaryPlan) - evaluateCoastSignedDist(target.x, target.z - eps, preliminaryPlan);
    const wfNorm = Math.atan2(gz, gx);
    target.patternId = 'waterfront_comb';
    target.era = 'coastal';
    target.collectorAngle = wfNorm;
    target.waterfrontNormalAngle = wfNorm;
  }

  const neighborhoodSuburbs: CityNode[] = suburbClusters.map((c) => ({
    id: c.id,
    name: c.name,
    kind: 'suburb',
    x: c.x,
    z: c.z,
    radius: c.radius,
    peakDensity: c.peakDensity,
    targetElevation: c.targetElevation,
    parentId: c.parentId,
  }));

  const solisCoastalSubs = suburbClusters.filter(
    (c) => c.parentId === solisBayCity.id && evaluateCoastSignedDist(c.x, c.z, preliminaryPlan) > -980 * cs
  );
  if (solisCoastalSubs.length > 0 && !solisCoastalSubs.some((c) => c.patternId === 'waterfront_comb')) {
    const sub = solisCoastalSubs[0];
    const adjDup = suburbClusters.some(
      (other) =>
        other.id !== sub.id &&
        other.parentId === sub.parentId &&
        other.patternId === 'waterfront_comb' &&
        dist2D(other.x, other.z, sub.x, sub.z) < other.radius + sub.radius + 110 * cs
    );
    if (!adjDup) {
      const gx = evaluateCoastSignedDist(sub.x + 25 * cs, sub.z, preliminaryPlan) - evaluateCoastSignedDist(sub.x - 25 * cs, sub.z, preliminaryPlan);
      const gz = evaluateCoastSignedDist(sub.x, sub.z + 25 * cs, preliminaryPlan) - evaluateCoastSignedDist(sub.x, sub.z - 25 * cs, preliminaryPlan);
      const wfNorm = Math.atan2(gz, gx);
      sub.patternId = 'waterfront_comb';
      sub.era = 'coastal';
      sub.collectorAngle = wfNorm;
      sub.waterfrontNormalAngle = wfNorm;
    }
  }

  const solisSubsAll = suburbClusters.filter((c) => c.parentId === solisBayCity.id);
  const solisBuiltUpKm2 =
    (Math.PI * 580 * cs * 580 * cs) / 1_000_000 +
    solisSubsAll.reduce((acc, c) => acc + (Math.PI * c.radius * c.radius * 0.78) / 1_000_000, 0);
  const totalDryLandKm2 = Math.round(totalDryCells * cellAreaKm2 * 10) / 10;
  let emptyLandAudit: EmptyLandAudit;
  if (options?.skipPostEmptyLandAudit) {
    emptyLandAudit = {
      totalDryLandKm2,
      usedUrbanKm2: Math.round((solisBuiltUpKm2 + totalDryLandKm2 * 0.45) * 10) / 10,
      coastalCityAreaKm2: Math.round(solisBuiltUpKm2 * 100) / 100,
      largestRemainingEmptyClusterKm2: 0,
      remainingEmptyPct: 0,
    };
  } else {
    let usedCellsAfter = 0;
    let solisUsedCells = 0;
    for (let gz = 0; gz < gridN; gz++) {
      const wz = -scanLimit + gz * scanStep;
      for (let gx = 0; gx < gridN; gx++) {
        const wx = -scanLimit + gx * scanStep;
        const idx = gz * gridN + gx;
        if (cellCoastSd[idx] > -120 * cs) continue;
        const usedByEmptyMask = isEmptyFlatMask[idx] === 0;
        const usedBySolis =
          dist2D(wx, wz, solisBayCity.x, solisBayCity.z) <= 1750 * cs ||
          solisSubsAll.some((c) => dist2D(wx, wz, c.x, c.z) <= c.radius + 260 * cs) ||
          distToPolyline2D(wx, wz, plannedHighways[plannedHighways.length - 1].points).dist <= 220 * cs;
        if (usedBySolis) solisUsedCells++;
        if (usedByEmptyMask || usedBySolis) usedCellsAfter++;
      }
    }
    const solisAreaUsedKm2 = Math.max(solisBuiltUpKm2, solisUsedCells * cellAreaKm2);
    const usedUrbanKm2 = Math.round(usedCellsAfter * cellAreaKm2 * 10) / 10;
    const remainingEmptyKm2 = Math.max(0, totalDryLandKm2 - usedUrbanKm2);
    let largestRemainingKm2 = 0;
    for (const cl of emptyClusters) {
      if (cl.cells.some((idx) => dist2D(-scanLimit + (idx % gridN) * scanStep, -scanLimit + Math.floor(idx / gridN) * scanStep, solisBayCity.x, solisBayCity.z) < 1800 * cs)) {
        const rem = Math.max(0, cl.areaKm2 - solisAreaUsedKm2);
        if (rem > largestRemainingKm2) largestRemainingKm2 = rem;
      } else if (cl.areaKm2 > largestRemainingKm2) {
        largestRemainingKm2 = cl.areaKm2;
      }
    }
    emptyLandAudit = {
      totalDryLandKm2,
      usedUrbanKm2,
      coastalCityAreaKm2: Math.round(solisAreaUsedKm2 * 100) / 100,
      largestRemainingEmptyClusterKm2: Math.round(largestRemainingKm2 * 10) / 10,
      remainingEmptyPct: totalDryLandKm2 > 0 ? Math.round((remainingEmptyKm2 / totalDryLandKm2) * 1000) / 10 : 0,
    };
  }

  // Spawn player on scenic west coastal bluff overlooking Harbor Bay beach, River Mouth, and CBD
  const spawnWorld = basisToWorld(-1520 * cs, 3050 * cs, harborAngle);
  const spawnYaw = Math.atan2(-(portCenter.x - spawnWorld.x), -(portCenter.z - spawnWorld.z));

  return {
    seed,
    repairPass,
    worldSizeMeters,
    harborAngle,
    islandHarmonics,
    cbd,
    port,
    secondHarbor,
    mall,
    suburbs,
    cities,
    towns,
    neighborhoodSuburbs,
    suburbClusters,
    settlements,
    satelliteCity,
    villages,
    airport,
    lake,
    lakes,
    river,
    rivers,
    mountains,
    mountainRanges,
    plannedHighways,
    restAreas,
    interchangeLab,
    coastalCity,
    emptyLandAudit,
    harborCenter,
    spawnPoint: {
      x: spawnWorld.x,
      z: spawnWorld.z,
      yawRad: spawnYaw,
    },
  };
}

/**
 * Computes Part C per-settlement footprint areas, belt/core ratio, and contiguous-attachment audit.
 */
export function computeSettlementFootprintStats(plan: RegionPlan): SettlementFootprintStats[] {
  const cs = plan.worldSizeMeters < 12000 ? plan.worldSizeMeters / 16000 : 1;
  const maxGapAllow = 150 * cs;
  const results: SettlementFootprintStats[] = [];
  for (const st of plan.settlements) {
    const subs = plan.suburbClusters.filter((c) => c.parentId === st.id);
    const coreAreaKm2 = (Math.PI * st.coreRadius * st.coreRadius) / 1_000_000;
    const subAreaKm2 = subs.reduce((acc, c) => acc + (Math.PI * c.radius * c.radius * 0.78) / 1_000_000, 0);
    const builtUpAreaKm2 = coreAreaKm2 + subAreaKm2;
    const beltToCoreRatio = coreAreaKm2 > 0 ? builtUpAreaKm2 / coreAreaKm2 : 1;

    const attached = new Set<string>();
    const queue: SuburbClusterPlan[] = [];
    let maxGap = 0;
    let gapsOver150 = 0;

    for (const c of subs) {
      const gapCore = Math.max(0, dist2D(c.x, c.z, st.x, st.z) - (st.coreRadius + c.radius));
      if (gapCore <= maxGapAllow) {
        attached.add(c.id);
        queue.push(c);
        if (gapCore > maxGap) maxGap = gapCore;
      }
    }

    while (queue.length > 0) {
      const cur = queue.pop()!;
      for (const nxt of subs) {
        if (attached.has(nxt.id)) continue;
        const gap = Math.max(0, dist2D(cur.x, cur.z, nxt.x, nxt.z) - (cur.radius + nxt.radius));
        if (gap <= maxGapAllow) {
          attached.add(nxt.id);
          queue.push(nxt);
          if (gap > maxGap) maxGap = gap;
        }
      }
    }

    for (const c of subs) {
      if (!attached.has(c.id)) {
        gapsOver150++;
        const minG = Math.min(
          Math.max(0, dist2D(c.x, c.z, st.x, st.z) - (st.coreRadius + c.radius)),
          ...subs
            .filter((o) => o.id !== c.id)
            .map((o) => Math.max(0, dist2D(c.x, c.z, o.x, o.z) - (c.radius + o.radius)))
        );
        if (minG > maxGap) maxGap = minG;
      }
    }

    results.push({
      settlementId: st.id,
      name: st.name,
      sizeClass: st.sizeClass,
      population: st.population,
      coreRadius: st.coreRadius,
      coreAreaKm2: Math.round(coreAreaKm2 * 100) / 100,
      builtUpAreaKm2: Math.round(builtUpAreaKm2 * 100) / 100,
      beltToCoreRatio: Math.round(beltToCoreRatio * 10) / 10,
      suburbCount: subs.length,
      suburbNames: subs.map((s) => s.name),
      isolatedSuburbCount: subs.length - attached.size,
      maxGapMeters: Math.round(maxGap),
      gapsOver150Count: gapsOver150,
    });
  }
  return results;
}

/**
 * Validates that every required region exists on valid land without overlapping water/CBD conflicts.
 */
export function validateRegionPlan(plan: RegionPlan): RegionValidationSummary {
  const cs = plan.worldSizeMeters < 12000 ? plan.worldSizeMeters / 16000 : 1;
  const issues: string[] = [];

  if (evaluateCoastSignedDist(plan.cbd.x, plan.cbd.z, plan) > -350 * cs) {
    issues.push('CBD center too close to ocean/harbor edge');
  }

  if (evaluateCoastSignedDist(plan.port.centerX, plan.port.centerZ, plan) > -120 * cs) {
    issues.push('Port industrial apron submerged');
  }

  if (
    plan.suburbs.length < WORLD_CONFIG.MIN_SUBURBS ||
    plan.suburbs.length > WORLD_CONFIG.MAX_SUBURBS
  ) {
    issues.push(`Suburb count ${plan.suburbs.length} outside [4..6]`);
  }

  for (const sub of plan.suburbs) {
    const d = dist2D(sub.x, sub.z, plan.cbd.x, plan.cbd.z);
    if (d < WORLD_CONFIG.SUBURB_MIN_DIST_METERS * cs || d > WORLD_CONFIG.SUBURB_MAX_DIST_METERS * cs) {
      issues.push(`Suburb ${sub.name} at invalid distance ${Math.round(d)}m from CBD`);
    }
    if (evaluateCoastSignedDist(sub.x, sub.z, plan) > -260 * cs) {
      issues.push(`Suburb ${sub.name} too close to coast`);
    }
  }

  if (plan.cities.length < 3) {
    issues.push(`Expected >= 3 mid-size cities (incl. Solis Bay), got ${plan.cities.length}`);
  }
  for (const ct of plan.cities) {
    if (evaluateCoastSignedDist(ct.x, ct.z, plan) > -180 * cs) {
      issues.push(`City ${ct.name} submerged`);
    }
  }

  if (evaluateCoastSignedDist(plan.satelliteCity.x, plan.satelliteCity.z, plan) > -280 * cs) {
    issues.push('Satellite city submerged');
  }
  const satDist = dist2D(plan.satelliteCity.x, plan.satelliteCity.z, plan.cbd.x, plan.cbd.z);
  if (satDist < 4200 * cs) {
    issues.push('Satellite city too close to CBD');
  }

  if (evaluateCoastSignedDist(plan.airport.centerX, plan.airport.centerZ, plan) > -320 * cs) {
    issues.push('Airport runway overlaps ocean');
  }
  if (
    dist2D(plan.airport.centerX, plan.airport.centerZ, plan.cbd.x, plan.cbd.z) <
    WORLD_CONFIG.AIRPORT_MIN_DIST_FROM_CBD_METERS * cs
  ) {
    issues.push('Airport too close to CBD');
  }

  if (plan.villages.length < 3) {
    issues.push(`Too few countryside villages (${plan.villages.length})`);
  }

  if (plan.neighborhoodSuburbs.length < 15) {
    issues.push(`Too few suburb clusters (${plan.neighborhoodSuburbs.length})`);
  }
  for (const ns of plan.neighborhoodSuburbs) {
    if (evaluateCoastSignedDist(ns.x, ns.z, plan) > -150 * cs) {
      issues.push(`Neighborhood suburb ${ns.name} too close to coast`);
    }
    for (const lk of plan.lakes) {
      if (evaluateLakeSignedDist(ns.x, ns.z, lk, plan.seed) < 160 * cs) {
        issues.push(`Neighborhood suburb ${ns.name} overlaps lake`);
      }
    }
  }

  if (evaluateCoastSignedDist(plan.lake.centerX, plan.lake.centerZ, plan) > -800 * cs) {
    issues.push('Interior lake too close to ocean coast');
  }

  if (plan.river.length < 16 || plan.rivers.length < 2) {
    issues.push('Hydrology river splines incomplete');
  }

  if (plan.mountains.spine.length < 4 || plan.mountainRanges.length < 2) {
    issues.push('Mountain ranges incomplete');
  }

  const spawnCoast = evaluateCoastSignedDist(plan.spawnPoint.x, plan.spawnPoint.z, plan);
  if (spawnCoast > -120 * cs) {
    issues.push('Spawn overlook too close to water');
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}

/**
 * Runs post-spawn empty-land audit recomputation without blocking startup.
 */
export function computePostEmptyLandAudit(plan: RegionPlan): EmptyLandAudit | undefined {
  const rebuilt = generateCandidateRegionPlan(plan.seed, plan.repairPass, plan.worldSizeMeters, {
    skipPostEmptyLandAudit: false,
  });
  plan.emptyLandAudit = rebuilt.emptyLandAudit;
  return rebuilt.emptyLandAudit;
}

/**
 * Generates and auto-repairs a deterministic RegionPlan (up to MAX_VALIDATION_PASSES = 5 passes).
 */
export function buildValidatedRegionPlan(
  seed: number,
  worldSizeMeters: number = WORLD_CONFIG.WORLD_SIZE_METERS,
  options?: { skipPostEmptyLandAudit?: boolean }
): {
  plan: RegionPlan;
  validation: RegionValidationSummary;
} {
  let bestPlan = generateCandidateRegionPlan(seed, 0, worldSizeMeters, options);
  let bestValidation = validateRegionPlan(bestPlan);

  for (let pass = 0; pass < WORLD_CONFIG.MAX_VALIDATION_PASSES; pass++) {
    const candidate =
      pass === 0 ? bestPlan : generateCandidateRegionPlan(seed, pass, worldSizeMeters, options);
    const val = pass === 0 ? bestValidation : validateRegionPlan(candidate);
    if (val.valid) {
      return { plan: candidate, validation: val };
    }
    if (val.issues.length < bestValidation.issues.length) {
      bestPlan = candidate;
      bestValidation = val;
    }
  }

  return { plan: bestPlan, validation: bestValidation };
}

/**
 * Finds the nearest named region label for HUD telemetry.
 */
export function describeNearestRegion(wx: number, wz: number, plan: RegionPlan): string {
  const candidates: Array<{ name: string; dist: number; radius: number }> = [
    { name: plan.cbd.name, dist: dist2D(wx, wz, plan.cbd.x, plan.cbd.z), radius: 1350 },
    { name: 'Solis Grand Mall District', dist: dist2D(wx, wz, plan.mall.centerX, plan.mall.centerZ), radius: 420 },
    { name: 'Port City District', dist: dist2D(wx, wz, plan.port.centerX, plan.port.centerZ), radius: 1150 },
    {
      name: 'Solis International Airport',
      dist: dist2D(wx, wz, plan.airport.centerX, plan.airport.centerZ),
      radius: 1100,
    },
    ...(plan.coastalCity
      ? [{ name: `${plan.coastalCity.name} Waterfront`, dist: dist2D(wx, wz, plan.coastalCity.x, plan.coastalCity.z), radius: 1100 }]
      : []),
    ...plan.cities.map((c) => ({ name: c.name, dist: dist2D(wx, wz, c.x, c.z), radius: 980 })),
    { name: 'Emerald Lake Basin', dist: dist2D(wx, wz, plan.lake.centerX, plan.lake.centerZ), radius: 1050 },
    ...(plan.lakes[1]
      ? [{ name: 'Silvercrest Alpine Lake', dist: dist2D(wx, wz, plan.lakes[1].centerX, plan.lakes[1].centerZ), radius: 750 }]
      : []),
    ...plan.suburbs.map((s) => ({ name: `${s.name} Town`, dist: dist2D(wx, wz, s.x, s.z), radius: 850 })),
    ...plan.towns.map((t) => ({ name: t.name, dist: dist2D(wx, wz, t.x, t.z), radius: 780 })),
    ...plan.neighborhoodSuburbs.map((s) => ({ name: `${s.name} Suburb`, dist: dist2D(wx, wz, s.x, s.z), radius: 520 })),
    ...plan.villages.map((v) => ({ name: `${v.name} Village`, dist: dist2D(wx, wz, v.x, v.z), radius: 500 })),
  ];

  let bestName = '';
  let bestRatio = 1.0;
  for (const c of candidates) {
    const ratio = c.dist / c.radius;
    if (ratio < bestRatio) {
      bestRatio = ratio;
      bestName = c.name;
    }
  }
  if (bestName) return bestName;

  const coastSd = evaluateCoastSignedDist(wx, wz, plan);
  if (coastSd > 0) return 'Open Ocean & Coastal Waters';
  if (coastSd > -220) return 'Coastal Shoreline';

  for (const mr of plan.mountainRanges) {
    if (distToPolyline2D(wx, wz, mr.spine).dist < mr.halfWidth) {
      return mr.name ?? 'Northern Highlands';
    }
  }

  return 'Solis Countryside';
}
