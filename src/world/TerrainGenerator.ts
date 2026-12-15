import { FEATURE_FLAGS, JUNCTION_SOLVER_CONFIG, WORLD_CONFIG } from '../config/WorldConfig';
import {
  clamp,
  dist2D,
  distToPolyline2D,
  fbm2D,
  lerp,
  ridged2D,
  sdOrientedBox2D,
  smoothstep,
} from './Noise';
import {
  RegionPlan,
  evaluateCoastSignedDist,
  evaluateLakeSignedDist,
} from './RegionPlan';
import { RoadGraph, gradeSmoothedHeightAtRoadNetwork } from '../roads/RoadGraph';

export interface TerrainSample {
  height: number;
  slope: number;
  riverDist: number;
  riverWaterElevation: number;
  coastSignedDist: number;
  lakeSignedDist: number;
}

interface CachedSubFlattenNode {
  x: number;
  z: number;
  maxR: number;
  maxR2: number;
  r0: number;
  r1: number;
  floor: number;
  weight: number;
}

interface PlanTerrainLookup {
  cellSize: number;
  buckets: Map<string, CachedSubFlattenNode[]>;
}

const planTerrainLookupCache = new WeakMap<RegionPlan, PlanTerrainLookup>();

function getPlanTerrainLookup(plan: RegionPlan): PlanTerrainLookup {
  const cached = planTerrainLookupCache.get(plan);
  if (cached) return cached;

  const cellSize = 512;
  const buckets = new Map<string, CachedSubFlattenNode[]>();
  const subLikeSets = [
    { nodes: plan.suburbs, minH: 9, maxH: 26, weight: 0.72 },
    { nodes: plan.towns ?? [], minH: 8, maxH: 24, weight: 0.74 },
    { nodes: plan.neighborhoodSuburbs, minH: 8.5, maxH: 27, weight: 0.7 },
    { nodes: plan.villages, minH: 10, maxH: 28, weight: 0.68 },
  ];

  for (const grp of subLikeSets) {
    for (const node of grp.nodes) {
      const maxR = node.radius * 1.5;
      const floor = clamp(
        11 + (fbm2D(node.x * 0.0004, node.z * 0.0004, plan.seed + 911, 2) + 0.5) * 11,
        grp.minH,
        grp.maxH
      );
      const item: CachedSubFlattenNode = {
        x: node.x,
        z: node.z,
        maxR,
        maxR2: maxR * maxR,
        r0: node.radius * 0.44,
        r1: node.radius * 1.42,
        floor,
        weight: grp.weight,
      };
      const gx0 = Math.floor((node.x - maxR) / cellSize);
      const gx1 = Math.floor((node.x + maxR) / cellSize);
      const gz0 = Math.floor((node.z - maxR) / cellSize);
      const gz1 = Math.floor((node.z + maxR) / cellSize);
      for (let gz = gz0; gz <= gz1; gz++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const key = `${gx},${gz}`;
          let arr = buckets.get(key);
          if (!arr) {
            arr = [];
            buckets.set(key, arr);
          }
          arr.push(item);
        }
      }
    }
  }

  const lookup: PlanTerrainLookup = { cellSize, buckets };
  planTerrainLookupCache.set(plan, lookup);
  return lookup;
}

/**
 * Evaluates raw un-smoothed terrain elevation at continuous global world meters (wx, wz).
 * Because it depends solely on (wx, wz) and the deterministic RegionPlan, neighboring chunks
 * evaluate bit-identical values along shared edges.
 */
export function sampleBaseElevation(wx: number, wz: number, plan: RegionPlan): number {
  const cs = (plan.worldSizeMeters ?? WORLD_CONFIG.WORLD_SIZE_METERS) < 12000
    ? (plan.worldSizeMeters ?? WORLD_CONFIG.WORLD_SIZE_METERS) / 16000
    : 1;
  const coastSd = evaluateCoastSignedDist(wx, wz, plan);

  // 1. Ocean floor & coastal beach ramp
  if (coastSd > 60 * cs) {
    const deep = clamp((coastSd - 60 * cs) / (1400 * cs), 0, 1);
    const seabedNoise = fbm2D((wx / cs) * 0.001, (wz / cs) * 0.001, plan.seed + 301, 3) * 3.5;
    return -1.5 - deep * 34 + seabedNoise;
  }

  // Smooth coastal transition from ocean shelf (-3m..0m) through beach (0m..2.8m) to inland elevation
  const inlandBlend = smoothstep(-260 * cs, 45 * cs, -coastSd);
  const shelfElevation = lerp(-2.8, 3.8, smoothstep(60 * cs, -140 * cs, coastSd));

  // 2. Rolling countryside base + hills
  const rollingHills =
    (fbm2D(wx * 0.00045, wz * 0.00045, plan.seed + 503, 4) * 0.5 + 0.5) * (cs < 1 ? 20 : 30) +
    fbm2D(wx * 0.0016, wz * 0.0016, plan.seed + 607, 3) * (cs < 1 ? 4.5 : 6.5);

  // 3. Mountain ranges using ridged multifractal noise + carved lowest-saddle passes
  let mountainBoost = 0;
  const ranges = plan.mountainRanges && plan.mountainRanges.length > 0 ? plan.mountainRanges : [plan.mountains];
  for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
    const mr = ranges[rIdx];
    const mtnHit = distToPolyline2D(wx, wz, mr.spine);
    const mtnMask = 1 - smoothstep(mr.halfWidth * 0.25, mr.halfWidth * 1.45, mtnHit.dist);
    if (mtnMask <= 0.001) continue;
    const ridge = ridged2D(wx * 0.00085, wz * 0.00085, plan.seed + 719 + rIdx * 97, 4);
    let boost = mtnMask * ((cs < 1 ? 18 : 32) + ridge * (mr.peakHeight - (cs < 1 ? 22 : 40)));
    if (mr.saddlePass) {
      const dPass = dist2D(wx, wz, mr.saddlePass.x, mr.saddlePass.z);
      const passFactor = 1 - smoothstep(mr.saddlePass.width * 0.35, mr.saddlePass.width * 1.55, dPass);
      boost = lerp(boost, Math.min(boost, Math.max(18, mr.saddlePass.targetElevation - 16)), passFactor * 0.88);
    }
    if (boost > mountainBoost) mountainBoost = boost;
  }

  let h = shelfElevation + inlandBlend * (rollingHills + mountainBoost);

  // 4. Grade & flatten urban basins (CBD, Port, Airport, Cities, Suburbs, Towns, Villages)
  const cbdDist = dist2D(wx, wz, plan.cbd.x, plan.cbd.z);
  const cbdFlat = 1 - smoothstep(plan.cbd.radius * 0.72, plan.cbd.radius * 1.55, cbdDist);
  h = lerp(h, plan.cbd.targetElevation, cbdFlat * 0.94);

  const portDist = dist2D(wx, wz, plan.port.centerX, plan.port.centerZ);
  const portFlat = 1 - smoothstep(520 * cs, 1250 * cs, portDist);
  h = lerp(h, WORLD_CONFIG.PORT_QUAY_ELEVATION_METERS, portFlat * 0.92 * inlandBlend);

  if (plan.secondHarbor) {
    const shDist = dist2D(wx, wz, plan.secondHarbor.x, plan.secondHarbor.z);
    const shFlat = 1 - smoothstep(320 * cs, 820 * cs, shDist);
    h = lerp(h, WORLD_CONFIG.PORT_QUAY_ELEVATION_METERS + 1.2, shFlat * 0.86 * inlandBlend);
  }

  if (plan.coastalCity) {
    const cc = plan.coastalCity;
    const promHit = distToPolyline2D(wx, wz, cc.promenadePoints);
    if (promHit.dist < 420 * cs) {
      const promFlat = 1 - smoothstep(140 * cs, 420 * cs, promHit.dist);
      h = lerp(h, WORLD_CONFIG.PORT_QUAY_ELEVATION_METERS + 1.4, promFlat * 0.84 * inlandBlend);
    }
    const lhDist = dist2D(wx, wz, cc.lighthousePt.x, cc.lighthousePt.z);
    if (lhDist < 90 * cs) {
      const headFlat = 1 - smoothstep(25 * cs, 90 * cs, lhDist);
      h = lerp(h, Math.max(h, 6.2), headFlat * 0.85 * inlandBlend);
    }
  }

  const airportSd = sdOrientedBox2D(
    wx,
    wz,
    plan.airport.centerX,
    plan.airport.centerZ,
    plan.airport.angleRad,
    plan.airport.runwayLength * 0.5,
    plan.airport.runwayWidth * 0.5
  );
  const airportFlat = 1 - smoothstep(0, 260 * cs, airportSd);
  h = lerp(h, plan.airport.elevation, airportFlat * 0.98);

  if (plan.interchangeLab) {
    const labDist = dist2D(wx, wz, plan.interchangeLab.centerX, plan.interchangeLab.centerZ);
    if (labDist < plan.interchangeLab.radius + 320 * cs) {
      const labFlat = 1 - smoothstep(
        plan.interchangeLab.radius - 120 * cs,
        plan.interchangeLab.radius + 300 * cs,
        labDist
      );
      h = lerp(h, 14.0, labFlat * 0.98);
    }
  }

  const lookup = getPlanTerrainLookup(plan);
  const bucket = lookup.buckets.get(`${Math.floor(wx / lookup.cellSize)},${Math.floor(wz / lookup.cellSize)}`);
  if (bucket) {
    for (let i = 0; i < bucket.length; i++) {
      const node = bucket[i];
      const dx = wx - node.x;
      const dz = wz - node.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > node.maxR2) continue;
      const d = Math.sqrt(d2);
      const flat = 1 - smoothstep(node.r0, node.r1, d);
      h = lerp(h, node.floor, flat * node.weight);
    }
  }

  const cityNodes = plan.cities && plan.cities.length > 0 ? plan.cities : [plan.satelliteCity];
  for (const ct of cityNodes) {
    const d = dist2D(wx, wz, ct.x, ct.z);
    if (d > ct.radius * 1.55) continue;
    const flat = 1 - smoothstep(ct.radius * 0.5, ct.radius * 1.5, d);
    h = lerp(h, ct.targetElevation, flat * 0.85);
  }

  // 5. Interior Lakes basin carving
  const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
  for (const lk of lakes) {
    const lakeSd = evaluateLakeSignedDist(wx, wz, lk, plan.seed);
    if (lakeSd < 360 * cs) {
      const rimBlend = 1 - smoothstep(-20 * cs, 360 * cs, lakeSd);
      const lakeRimTarget = lk.waterLevel + 3.2;
      h = lerp(h, Math.max(h, lakeRimTarget), rimBlend * 0.85);
      if (lakeSd < 40 * cs) {
        const bedBlend = smoothstep(40 * cs, -140 * cs, lakeSd);
        h = lerp(lakeRimTarget, lk.bedLevel, bedBlend);
      }
    }
  }

  // 6. River valleys & channel carving across all rivers (never raise deeper lakebed centers)
  const riverSample = sampleRiverAt(wx, wz, plan);
  const valleyHalfWidth = riverSample.width * 3.4;
  if (riverSample.dist < valleyHalfWidth) {
    const valleyT = 1 - smoothstep(riverSample.width * 0.75, valleyHalfWidth, riverSample.dist);
    const bankTarget = riverSample.waterElevation + 2.4;
    h = lerp(h, Math.min(h, bankTarget), valleyT * 0.85);
    if (riverSample.dist < riverSample.width * 0.95) {
      const channelT = smoothstep(riverSample.width * 0.95, riverSample.width * 0.2, riverSample.dist);
      h = Math.min(h, lerp(bankTarget, riverSample.bedElevation, channelT));
    }
  }

  return h;
}

export function sampleRiverAt(
  wx: number,
  wz: number,
  plan: RegionPlan
): { dist: number; width: number; waterElevation: number; bedElevation: number } {
  const rivers = plan.rivers && plan.rivers.length > 0 ? plan.rivers : [plan.river];
  let bestDist = Infinity;
  let bestWidth = 40;
  let bestWater = 2;
  let bestBed = -2;

  for (const pts of rivers) {
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const lenSq = vx * vx + vz * vz || 1e-6;
      const t = clamp(((wx - a.x) * vx + (wz - a.z) * vz) / lenSq, 0, 1);
      const d = Math.hypot(wx - (a.x + vx * t), wz - (a.z + vz * t));
      if (d < bestDist) {
        bestDist = d;
        bestWidth = lerp(a.width, b.width, t);
        bestWater = lerp(a.waterElevation, b.waterElevation, t);
        bestBed = lerp(a.bedElevation, b.bedElevation, t);
      }
    }
  }

  return {
    dist: bestDist,
    width: bestWidth,
    waterElevation: bestWater,
    bedElevation: bestBed,
  };
}

const tmpRoadChunk = { cx: 0, cz: 0 };

/**
 * Deterministic erosion-like smoothing pass (thermal & hydraulic relaxation kernel)
 * plus smooth ground-level road bed grading (1:1.5 cut, 1:2 fill) when roadGraph is supplied.
 */
export function sampleTerrainHeight(wx: number, wz: number, plan: RegionPlan, roadGraph?: RoadGraph): number {
  const center = sampleBaseElevation(wx, wz, plan);

  // Skip smoothing over deep ocean or dead-flat airport runway
  const coastSd = evaluateCoastSignedDist(wx, wz, plan);
  if (coastSd > 140) return center;

  const airportSd = sdOrientedBox2D(
    wx,
    wz,
    plan.airport.centerX,
    plan.airport.centerZ,
    plan.airport.angleRad,
    plan.airport.runwayLength * 0.48,
    plan.airport.runwayWidth * 0.45
  );
  if (airportSd < 0) return plan.airport.elevation;

  // Fast 5-tap thermal/hydraulic relaxation kernel (12m radius)
  const r = 12;
  const n1 = sampleBaseElevation(wx + r, wz, plan);
  const n2 = sampleBaseElevation(wx - r, wz, plan);
  const n3 = sampleBaseElevation(wx, wz + r, plan);
  const n4 = sampleBaseElevation(wx, wz - r, plan);
  const avgNear = (n1 + n2 + n3 + n4) * 0.25;

  const relief = Math.abs(center - avgNear);
  const erosionWeight = clamp(0.18 + relief * 0.03, 0.16, 0.42);
  let smoothed = lerp(center, avgNear, erosionWeight);

  if (roadGraph) {
    const cutRatio = FEATURE_FLAGS.junctionSolverV2 ? Math.max(2.45, JUNCTION_SOLVER_CONFIG.trenchSlopeRatio) : 1.5;
    smoothed = gradeSmoothedHeightAtRoadNetwork(wx, wz, smoothed, roadGraph, cutRatio, tmpRoadChunk);
  }

  return smoothed;
}

/**
 * Populates a 2D chunk terrain height buffer using smoothed/road-graded terrain heights.
 */
export function fillSmoothedChunkHeightGrid(
  out: Float32Array,
  originX: number,
  originZ: number,
  stepMeters: number,
  gridSide: number,
  borderCells: number,
  plan: RegionPlan,
  roadGraph?: RoadGraph
): Float32Array {
  for (let gz = 0; gz < gridSide; gz++) {
    const wz = originZ + (gz - borderCells) * stepMeters;
    const rowOffset = gz * gridSide;
    for (let gx = 0; gx < gridSide; gx++) {
      const wx = originX + (gx - borderCells) * stepMeters;
      out[rowOffset + gx] = sampleTerrainHeight(wx, wz, plan, roadGraph);
    }
  }
  return out;
}

/**
 * Full terrain + slope + hydrology sample used by zoning, occupancy grid, and player ground queries.
 */
export function sampleTerrainFull(wx: number, wz: number, plan: RegionPlan, roadGraph?: RoadGraph): TerrainSample {
  const h = sampleTerrainHeight(wx, wz, plan, roadGraph);
  const step = 3.0;
  const hx = sampleTerrainHeight(wx + step, wz, plan, roadGraph) - sampleTerrainHeight(wx - step, wz, plan, roadGraph);
  const hz = sampleTerrainHeight(wx, wz + step, plan, roadGraph) - sampleTerrainHeight(wx, wz - step, plan, roadGraph);
  const slope = Math.hypot(hx, hz) / (step * 2);
  const river = sampleRiverAt(wx, wz, plan);
  const coastSignedDist = evaluateCoastSignedDist(wx, wz, plan);

  const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
  let lakeSignedDist = Infinity;
  for (const lk of lakes) {
    const sd = evaluateLakeSignedDist(wx, wz, lk, plan.seed);
    if (sd < lakeSignedDist) lakeSignedDist = sd;
  }

  return {
    height: h,
    slope,
    riverDist: river.dist,
    riverWaterElevation: river.waterElevation,
    coastSignedDist,
    lakeSignedDist,
  };
}
