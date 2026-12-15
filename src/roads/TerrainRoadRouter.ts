import { RegionPlan, evaluateCoastSignedDist, evaluateLakeSignedDist } from '../world/RegionPlan';
import { Point2D, clamp, dist2D, distToPolyline2D } from '../world/Noise';
import { sampleRiverAt } from '../world/TerrainGenerator';
import {
  ROAD_SMOOTHNESS_CONFIG,
  douglasPeucker2D,
  fitClothoidSpline2D,
} from './RoadGeometryMath';

export type RoadTierGradeKey = 'highway' | 'ramp' | 'arterial' | 'collector' | 'local';

export const MAX_GRADE_BY_TIER: Record<RoadTierGradeKey, number> = {
  highway: 0.06,
  ramp: 0.06,
  arterial: 0.08,
  collector: 0.10,
  local: 0.12,
};

export const MIN_CURVE_RADIUS_BY_TIER: Record<RoadTierGradeKey, number> = {
  highway: ROAD_SMOOTHNESS_CONFIG.minRadiusByTier.highway,
  ramp: ROAD_SMOOTHNESS_CONFIG.minRadiusByTier.ramp,
  arterial: ROAD_SMOOTHNESS_CONFIG.minRadiusByTier.arterial,
  collector: ROAD_SMOOTHNESS_CONFIG.minRadiusByTier.collector,
  local: ROAD_SMOOTHNESS_CONFIG.minRadiusByTier.local,
};

export interface RoutedProfilePoint {
  x: number;
  z: number;
  y: number;
  s: number;
  groundY: number;
  grade: number;
  isBridge: boolean;
  isViaduct: boolean;
  isTunnel: boolean;
  cutDepth: number;
  fillHeight: number;
  isSwitchback?: boolean;
  retainingWallSide?: -1 | 0 | 1 | 2; // 0=none, -1=left, 1=right, 2=both
}

export interface TunnelSpec {
  id: string;
  edgeId: string;
  name: string;
  startX: number;
  startY: number;
  startZ: number;
  endX: number;
  endY: number;
  endZ: number;
  midX: number;
  midY: number;
  midZ: number;
  startS: number;
  endS: number;
  length: number;
  halfWidth: number;
  boreHeight: number;
  maxGradePct: number;
  samples: Array<{ x: number; y: number; z: number; s: number }>;
}

export interface ViaductSpec {
  id: string;
  edgeId: string;
  name: string;
  midX: number;
  midY: number;
  midZ: number;
  length: number;
  maxClearance: number;
  maxGradePct: number;
}

export interface CostGridCache {
  plan: RegionPlan;
  cellSize: number;
  cols: number;
  rows: number;
  halfWorld: number;
  elev: Float32Array;
  cost: Float32Array;
  sampleHeight: (wx: number, wz: number, plan: RegionPlan) => number;
}

/**
 * Builds a coarse 140m terrain/hydrology/settlement cost grid for fast A* highway & arterial routing.
 */
export function buildRoutingCostGrid(
  plan: RegionPlan,
  sampleBaseElevation: (wx: number, wz: number, plan: RegionPlan) => number
): CostGridCache {
  const isCompact = plan.worldSizeMeters < 12000;
  const cs = isCompact ? plan.worldSizeMeters / 16000 : 1;
  const cellSize = isCompact ? 100 : 200;
  const halfWorld = plan.worldSizeMeters * 0.5;
  const cols = Math.ceil(plan.worldSizeMeters / cellSize);
  const rows = cols;
  const elev = new Float32Array(cols * rows);
  const cost = new Float32Array(cols * rows);

  const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
  const settlementAvoids = [
    ...plan.suburbs,
    ...(plan.towns ?? []),
    ...plan.villages,
    ...plan.suburbClusters.slice(0, 28),
  ];
  const airportAvoidR = Math.max(190, 620 * cs);
  const settlementAvoidR = Math.max(85, 260 * cs);

  for (let rz = 0; rz < rows; rz++) {
    const wz = -halfWorld + (rz + 0.5) * cellSize;
    for (let cx = 0; cx < cols; cx++) {
      const wx = -halfWorld + (cx + 0.5) * cellSize;
      const idx = rz * cols + cx;
      const h = sampleBaseElevation(wx, wz, plan);
      elev[idx] = h;

      const coastSd = evaluateCoastSignedDist(wx, wz, plan);
      if (coastSd > -15) {
        // Deep open ocean strongly penalized; narrow straits allowed only if far detour needed
        cost[idx] = 320 + Math.max(0, coastSd) * 1.1;
        continue;
      }

      let lakePen = 0;
      for (const lk of lakes) {
        const lsd = evaluateLakeSignedDist(wx, wz, lk, plan.seed);
        if (lsd < 45 * cs) {
          lakePen = Math.max(lakePen, 240 + (45 * cs - lsd) * 1.2);
        }
      }
      if (lakePen > 0) {
        cost[idx] = lakePen;
        continue;
      }

      const rv = sampleRiverAt(wx, wz, plan);
      let c = 1.0;
      if (rv.dist < rv.width * 0.8) {
        // Bridge crossing allowed with moderate cost
        c += 14.0;
      }

      // Avoid runway box
      const airDist = dist2D(wx, wz, plan.airport.centerX, plan.airport.centerZ);
      if (airDist < airportAvoidR) {
        c += airDist < airportAvoidR * 0.62 ? 230 : 90;
      }

      // Keep rural highways away from residential neighborhoods unless at anchor ends
      for (const st of settlementAvoids) {
        const d = dist2D(wx, wz, st.x, st.z);
        if (d < settlementAvoidR) {
          c += (1 - d / settlementAvoidR) * 28;
        }
      }

      // Elevation height preference (favors saddles and river valleys over peaks)
      if (h > 45) {
        c += (h - 45) * 0.34;
      }

      cost[idx] = c;
    }
  }

  return {
    plan,
    cellSize,
    cols,
    rows,
    halfWorld,
    elev,
    cost,
    sampleHeight: sampleBaseElevation,
  };
}

/**
 * Generates clockwise dry-land anchor points around the island shoreline at target coast distance,
 * automatically stepping around Harbor Bay and East Bay unless narrow strait crossings are desired.
 */
export function buildCoastalPerimeterWaypoints(
  plan: RegionPlan,
  steps = 36,
  targetInland = 240
): Point2D[] {
  const half = plan.worldSizeMeters * 0.46;
  const maxR = Math.hypot(half, half);
  const pts: Point2D[] = [];
  for (let i = 0; i < steps; i++) {
    const theta = (i / steps) * Math.PI * 2;
    const dx = Math.cos(theta);
    const dz = Math.sin(theta);
    // Walk inward from maxR along ray until coastSd <= -targetInland
    let bestR = 0;
    for (let r = maxR; r >= 600; r -= 120) {
      const wx = dx * r;
      const wz = dz * r;
      if (Math.abs(wx) > half || Math.abs(wz) > half) continue;
      if (evaluateCoastSignedDist(wx, wz, plan) <= -targetInland) {
        bestR = r;
        break;
      }
    }
    if (bestR <= 0) continue;
    let wx = dx * bestR;
    let wz = dz * bestR;
    // Step slightly off any lake edge
    const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
    for (const lk of lakes) {
      if (evaluateLakeSignedDist(wx, wz, lk, plan.seed) < 120) {
        const pulled = Math.max(400, bestR - 320);
        wx = dx * pulled;
        wz = dz * pulled;
      }
    }
    if (pts.length === 0 || dist2D(pts[pts.length - 1].x, pts[pts.length - 1].z, wx, wz) > 360) {
      pts.push({ x: wx, z: wz });
    }
  }
  return pts;
}

/**
 * Routes a polyline through the terrain cost grid using A* between consecutive waypoints.
 * Avoids water bodies, favors mountain saddle passes & gentle slopes, and skips unnecessary detours inside flat basins.
 */
export function routeWaypointsAStar(
  waypoints: Point2D[],
  grid: CostGridCache,
  tier: RoadTierGradeKey,
  ignoreMountainCost = false
): Point2D[] {
  if (waypoints.length < 2) return [...waypoints];

  const out: Point2D[] = [waypoints[0]];
  const maxGrade = MAX_GRADE_BY_TIER[tier];

  const worldToCell = (wx: number, wz: number): { cx: number; cz: number } => ({
    cx: clamp(Math.floor((wx + grid.halfWorld) / grid.cellSize), 0, grid.cols - 1),
    cz: clamp(Math.floor((wz + grid.halfWorld) / grid.cellSize), 0, grid.rows - 1),
  });

  const cellToWorld = (cx: number, cz: number): Point2D => ({
    x: -grid.halfWorld + (cx + 0.5) * grid.cellSize,
    z: -grid.halfWorld + (cz + 0.5) * grid.cellSize,
  });

  const dirs = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, 1.4142],
    [-1, 1, 1.4142],
    [1, -1, 1.4142],
    [-1, -1, 1.4142],
  ];

  for (let w = 0; w < waypoints.length - 1; w++) {
    const startPt = waypoints[w];
    const endPt = waypoints[w + 1];
    const directDist = dist2D(startPt.x, startPt.z, endPt.x, endPt.z);
    if (directDist < grid.cellSize * 2.2) {
      out.push(endPt);
      continue;
    }

    const sc = worldToCell(startPt.x, startPt.z);
    const ec = worldToCell(endPt.x, endPt.z);
    const startIdx = sc.cz * grid.cols + sc.cx;
    const endIdx = ec.cz * grid.cols + ec.cx;
    if (startIdx === endIdx) {
      out.push(endPt);
      continue;
    }

    // Generous corridor A* box so coastal & bay detours always succeed without straight-line fallback
    const padCells = Math.min(56, Math.ceil((directDist / grid.cellSize) * 0.65) + 12);
    const minX = Math.max(0, Math.min(sc.cx, ec.cx) - padCells);
    const maxX = Math.min(grid.cols - 1, Math.max(sc.cx, ec.cx) + padCells);
    const minZ = Math.max(0, Math.min(sc.cz, ec.cz) - padCells);
    const maxZ = Math.min(grid.rows - 1, Math.max(sc.cz, ec.cz) + padCells);

    const gScore = new Map<number, number>();
    const fScore = new Map<number, number>();
    const cameFrom = new Map<number, number>();
    const openHeap: Array<{ idx: number; f: number }> = [];
    const closed = new Set<number>();

    const heuristic = (cx: number, cz: number): number =>
      Math.hypot(ec.cx - cx, ec.cz - cz) * grid.cellSize;

    const pushHeap = (idx: number, f: number) => {
      openHeap.push({ idx, f });
      let i = openHeap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (openHeap[p].f <= openHeap[i].f) break;
        const tmp = openHeap[p];
        openHeap[p] = openHeap[i];
        openHeap[i] = tmp;
        i = p;
      }
    };

    const popHeap = (): number | null => {
      if (openHeap.length === 0) return null;
      const top = openHeap[0].idx;
      const last = openHeap.pop()!;
      if (openHeap.length > 0) {
        openHeap[0] = last;
        let i = 0;
        const len = openHeap.length;
        while (true) {
          const l = i * 2 + 1;
          const r = l + 1;
          let smallest = i;
          if (l < len && openHeap[l].f < openHeap[smallest].f) smallest = l;
          if (r < len && openHeap[r].f < openHeap[smallest].f) smallest = r;
          if (smallest === i) break;
          const tmp = openHeap[i];
          openHeap[i] = openHeap[smallest];
          openHeap[smallest] = tmp;
          i = smallest;
        }
      }
      return top;
    };

    gScore.set(startIdx, 0);
    fScore.set(startIdx, heuristic(sc.cx, sc.cz));
    pushHeap(startIdx, fScore.get(startIdx)!);

    let found = false;
    let expanded = 0;
    const maxExpanded = 16000;

    while (openHeap.length > 0 && expanded < maxExpanded) {
      const curr = popHeap()!;
      if (curr === endIdx) {
        found = true;
        break;
      }
      if (closed.has(curr)) continue;
      closed.add(curr);
      expanded++;

      const cx = curr % grid.cols;
      const cz = Math.floor(curr / grid.cols);
      const currG = gScore.get(curr) ?? Infinity;
      const currElev = grid.elev[curr];

      for (const [dx, dz, mult] of dirs) {
        const nx = cx + dx;
        const nz = cz + dz;
        if (nx < minX || nx > maxX || nz < minZ || nz > maxZ) continue;
        const nIdx = nz * grid.cols + nx;
        if (closed.has(nIdx)) continue;

        const stepDist = grid.cellSize * mult;
        const dElev = Math.abs(grid.elev[nIdx] - currElev);
        const slope = dElev / stepDist;
        const slopeOverLimit = Math.max(0, slope - maxGrade);
        // Allow bypassing near start/end anchors so settlement links stay clean
        const distFromStart = Math.hypot(nx - sc.cx, nz - sc.cz);
        const distFromEnd = Math.hypot(nx - ec.cx, nz - ec.cz);
        const nearEndMask = distFromStart < 2.2 || distFromEnd < 2.2 ? 0.15 : 1.0;

        const cellPenalty = grid.cost[nIdx] * nearEndMask;
        const edgeCost = ignoreMountainCost
          ? stepDist * (1 + (grid.cost[nIdx] >= 220 ? cellPenalty * 0.36 : 0))
          : stepDist * (1 + cellPenalty * 0.24 + slope * 10.5 + slopeOverLimit * 52);
        const tentG = currG + edgeCost;

        if (tentG < (gScore.get(nIdx) ?? Infinity)) {
          cameFrom.set(nIdx, curr);
          gScore.set(nIdx, tentG);
          const f = tentG + heuristic(nx, nz) * 1.03;
          fScore.set(nIdx, f);
          pushHeap(nIdx, f);
        }
      }
    }

    if (found) {
      const rev: Point2D[] = [];
      let cur: number | undefined = endIdx;
      while (cur !== undefined && cur !== startIdx) {
        const cx = cur % grid.cols;
        const cz = Math.floor(cur / grid.cols);
        rev.push(cellToWorld(cx, cz));
        cur = cameFrom.get(cur);
      }
      rev.reverse();
      // Simplify staircase A* cell sequence cleanly via Douglas-Peucker within 14m before clothoid fitting
      const dpEps = tier === 'highway' ? 14 : 10;
      const simplified = douglasPeucker2D([startPt, ...rev.slice(0, Math.max(0, rev.length - 1)), endPt], dpEps);
      const minWp = tier === 'highway' ? 140 : 55;
      for (let i = 1; i < simplified.length - 1; i++) {
        const p = simplified[i];
        if (
          dist2D(out[out.length - 1].x, out[out.length - 1].z, p.x, p.z) > minWp &&
          dist2D(p.x, p.z, endPt.x, endPt.z) > minWp
        ) {
          out.push(p);
        }
      }
    }
    out.push(endPt);
  }

  return smoothPolylineWithMinRadius(out, MIN_CURVE_RADIUS_BY_TIER[tier], tier === 'highway');
}

/**
 * Clothoid-like spline smoothing respecting minimum curve radius, 25 m max deviation, and freeway curvature limits.
 */
export function smoothPolylineWithMinRadius(
  pts: Point2D[],
  minRadius: number,
  isFreeway = minRadius >= 140
): Point2D[] {
  if (pts.length <= 2) return [...pts];
  const simplified = douglasPeucker2D(pts, isFreeway ? 11 : 7);
  return fitClothoidSpline2D(
    simplified,
    minRadius,
    ROAD_SMOOTHNESS_CONFIG.maxDeviationMeters,
    isFreeway
  );
}

/**
 * Generates hairpin switchbacks (radius 13-17m) when a mountain local/collector link has steep direct climb.
 */
export function buildMountainSwitchbackPath(
  a: Point2D,
  b: Point2D,
  sampleElev: (wx: number, wz: number) => number,
  maxGrade = 0.115
): { points: Point2D[]; hasSwitchback: boolean } {
  const dist = dist2D(a.x, a.z, b.x, b.z);
  const ha = sampleElev(a.x, a.z);
  const hb = sampleElev(b.x, b.z);
  const directGrade = Math.abs(hb - ha) / Math.max(1, dist);

  if (directGrade <= maxGrade || dist < 110) {
    return { points: [a, b], hasSwitchback: false };
  }

  // Required path length to bring grade below maxGrade
  const requiredLen = Math.abs(hb - ha) / (maxGrade * 0.9);
  const legs = clamp(Math.ceil(requiredLen / Math.max(85, dist * 0.55)), 3, 7);
  const oddLegs = legs % 2 === 0 ? legs + 1 : legs;

  const dx = (b.x - a.x) / dist;
  const dz = (b.z - a.z) / dist;
  const nx = -dz;
  const nz = dx;
  const swingHalfWidth = clamp((requiredLen - dist) * 0.24, 34, 78);

  const rawPts: Point2D[] = [a];
  for (let k = 1; k < oddLegs; k++) {
    const t = k / oddLegs;
    const sign = k % 2 === 1 ? 1 : -1;
    const baseX = a.x + (b.x - a.x) * t;
    const baseZ = a.z + (b.z - a.z) * t;
    rawPts.push({
      x: baseX + nx * sign * swingHalfWidth,
      z: baseZ + nz * sign * swingHalfWidth,
    });
  }
  rawPts.push(b);

  // Smooth hairpins with 15m radius loops
  const smoothed = smoothPolylineWithMinRadius(rawPts, 15);
  return { points: smoothed, hasSwitchback: true };
}

/**
 * Solves vertical longitudinal elevation along a sampled road centerline:
 * - Clamps longitudinal grade <= tier maxGrade
 * - Bridges/Viaducts over water or fills > 6.0m
 * - Tunnels (>= 120m) under mountain ridges when cut depth > 18m
 * - Marks cuts (1:1.5) & fills (1:2) & retaining walls cleanly
 */
export function solveVerticalProfileAndStructures(
  pts: Point2D[],
  tier: RoadTierGradeKey,
  plan: RegionPlan,
  sampleElev: (wx: number, wz: number, plan: RegionPlan) => number,
  options: {
    startElev?: number;
    endElev?: number;
    forceBridge?: boolean;
    hasSwitchback?: boolean;
  } = {}
): {
  samples: RoutedProfilePoint[];
  tunnelRanges: Array<{ startIdx: number; endIdx: number }>;
  viaductRanges: Array<{ startIdx: number; endIdx: number }>;
} {
  const maxGrade = MAX_GRADE_BY_TIER[tier];
  const n = pts.length;
  const sArr = new Float64Array(n);
  const gArr = new Float64Array(n);
  const yArr = new Float64Array(n);
  const waterArr = new Float64Array(n);
  const onWaterArr = new Uint8Array(n);

  const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];

  let cumS = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) cumS += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    sArr[i] = cumS;
    const gx = pts[i].x;
    const gz = pts[i].z;
    const gY = sampleElev(gx, gz, plan);
    gArr[i] = gY;

    const coastSd = evaluateCoastSignedDist(gx, gz, plan);
    const rv = sampleRiverAt(gx, gz, plan);
    let minLakeSd = Infinity;
    let lkWater = 0;
    for (const lk of lakes) {
      const lsd = evaluateLakeSignedDist(gx, gz, lk, plan.seed);
      if (lsd < minLakeSd) {
        minLakeSd = lsd;
        lkWater = lk.waterLevel;
      }
    }

    const inRiver = rv.dist < rv.width * 0.68;
    const inLake = minLakeSd < 8;
    const inOcean = coastSd > -4;

    if (options.forceBridge || inRiver || inLake || inOcean || gY < 0.8) {
      onWaterArr[i] = 1;
      const waterLevel = inOcean
        ? 0.5
        : inLake
        ? lkWater
        : inRiver
        ? rv.waterElevation
        : Math.max(0.5, gY);
      waterArr[i] = waterLevel + 6.4;
      yArr[i] = Math.max(gY + 0.16, waterLevel + 6.4);
    } else {
      yArr[i] = gY + 0.16;
    }
  }

  if (options.startElev !== undefined) yArr[0] = options.startElev;
  if (options.endElev !== undefined) yArr[n - 1] = options.endElev;

  // Iterative bidirectional slope-clamping + low-pass smoothing (preserves fixed start/end locks)
  const effectiveMaxGrade = maxGrade * 0.95;
  for (let iter = 0; iter < 6; iter++) {
    // Forward pass
    for (let i = 1; i < n; i++) {
      const ds = Math.max(0.5, sArr[i] - sArr[i - 1]);
      const maxRise = ds * effectiveMaxGrade;
      if (yArr[i] > yArr[i - 1] + maxRise) yArr[i] = yArr[i - 1] + maxRise;
      if (yArr[i] < yArr[i - 1] - maxRise) yArr[i] = yArr[i - 1] - maxRise;
      if (onWaterArr[i]) yArr[i] = Math.max(yArr[i], waterArr[i]);
    }
    if (options.endElev !== undefined) yArr[n - 1] = options.endElev;

    // Backward pass
    for (let i = n - 2; i >= 0; i--) {
      const ds = Math.max(0.5, sArr[i + 1] - sArr[i]);
      const maxRise = ds * effectiveMaxGrade;
      if (yArr[i] > yArr[i + 1] + maxRise) yArr[i] = yArr[i + 1] + maxRise;
      if (yArr[i] < yArr[i + 1] - maxRise) yArr[i] = yArr[i + 1] - maxRise;
      if (onWaterArr[i]) yArr[i] = Math.max(yArr[i], waterArr[i]);
    }
    if (options.startElev !== undefined) yArr[0] = options.startElev;

    // Gentle interior curve smoothing (keeps bridges above water and locks exact)
    for (let i = 1; i < n - 1; i++) {
      const avg = (yArr[i - 1] + yArr[i] * 2 + yArr[i + 1]) * 0.25;
      if (onWaterArr[i]) {
        yArr[i] = Math.max(avg, waterArr[i]);
      } else {
        yArr[i] = avg;
      }
    }
  }

  // Final hard slope clamp pass so NO single segment ever violates maxGrade
  for (let i = 1; i < n; i++) {
    const ds = Math.max(0.5, sArr[i] - sArr[i - 1]);
    const maxRise = ds * maxGrade * 0.98;
    yArr[i] = clamp(yArr[i], yArr[i - 1] - maxRise, yArr[i - 1] + maxRise);
  }
  if (options.endElev !== undefined && n >= 2) {
    const minFeasibleEnd = yArr[0] - cumS * maxGrade * 0.97;
    const maxFeasibleEnd = yArr[0] + cumS * maxGrade * 0.97;
    const endLocked =
      options.startElev !== undefined
        ? clamp(options.endElev, minFeasibleEnd, maxFeasibleEnd)
        : options.endElev;
    yArr[n - 1] = endLocked;
    for (let i = n - 2; i >= 1; i--) {
      const ds = Math.max(0.5, sArr[i + 1] - sArr[i]);
      const maxRise = ds * maxGrade * 0.98;
      if (Math.abs(yArr[i] - yArr[i + 1]) > maxRise) {
        yArr[i] = clamp(yArr[i], yArr[i + 1] - maxRise, yArr[i + 1] + maxRise);
      } else {
        break;
      }
    }
  }

  // Vertical parabolic curvature smoothing so simulated car bumpiness stays < 4.2 cm/m
  for (let pass = 0; pass < 24; pass++) {
    let anyBumpy = false;
    for (let i = 1; i < n - 1; i++) {
      const ds1 = Math.max(1.0, sArr[i] - sArr[i - 1]);
      const ds2 = Math.max(1.0, sArr[i + 1] - sArr[i]);
      const g1 = (yArr[i] - yArr[i - 1]) / ds1;
      const g2 = (yArr[i + 1] - yArr[i]) / ds2;
      const avgDs = 0.5 * (ds1 + ds2);
      const bump = (Math.abs(g2 - g1) / Math.max(2.0, avgDs)) * 100;
      if (bump > 3.8) {
        anyBumpy = true;
      }
      // Length-weighted linear interpolation between neighbors preserves exact grade monotonicity
      const wTarget = (yArr[i - 1] * ds2 + yArr[i + 1] * ds1) / (ds1 + ds2);
      let nextY = yArr[i] * 0.5 + wTarget * 0.5;
      if (onWaterArr[i]) nextY = Math.max(nextY, waterArr[i]);
      yArr[i] = nextY;
    }
    if (!anyBumpy) break;
  }

  // Classify tunnels (deep mountain cut > 16.5m) & viaducts (fillHeight > 6m or water)
  const isTunnelArr = new Uint8Array(n);
  const isViaductArr = new Uint8Array(n);
  const isBridgeArr = new Uint8Array(n);

  const allowViaduct = tier === 'highway' || tier === 'ramp';
  for (let i = 0; i < n; i++) {
    const diff = yArr[i] - gArr[i];
    if (onWaterArr[i] || options.forceBridge) {
      isBridgeArr[i] = 1;
      if (allowViaduct && diff > 6.0) isViaductArr[i] = 1;
    } else if (allowViaduct && diff > 6.0) {
      isBridgeArr[i] = 1;
      isViaductArr[i] = 1;
    } else if (!allowViaduct && diff > 4.0) {
      isBridgeArr[i] = 1;
    } else if (-diff > 14.0 && (tier === 'highway' || tier === 'arterial')) {
      isTunnelArr[i] = 1;
    }
  }

  // Merge small dry gaps (< 75m) between nearby tunnel segments on the same mountain crossing
  for (let i = 0; i < n; i++) {
    if (!isTunnelArr[i]) continue;
    let j = i + 1;
    while (j < n && !isTunnelArr[j] && sArr[j] - sArr[i] < 75) j++;
    if (j < n && isTunnelArr[j]) {
      for (let k = i + 1; k < j; k++) {
        if (!isBridgeArr[k]) isTunnelArr[k] = 1;
      }
    }
  }

  // Expand any deep ridge cut (even narrow ridge peaks) into a >= 120m tunnel if the edge is long enough
  const tunnelRanges: Array<{ startIdx: number; endIdx: number }> = [];
  let ti = 0;
  while (ti < n) {
    if (!isTunnelArr[ti]) {
      ti++;
      continue;
    }
    let tj = ti;
    while (tj + 1 < n && isTunnelArr[tj + 1]) tj++;
    let span = sArr[tj] - sArr[ti];
    if (cumS >= 130) {
      // Extend evenly onto mountain slopes until span >= 124m and portals sit safely inside rock hillside
      while (span < 124 && (ti > 1 || tj < n - 2)) {
        if (ti > 1 && !isBridgeArr[ti - 1]) ti--;
        else if (tj < n - 2 && !isBridgeArr[tj + 1]) tj++;
        else break;
        if (tj < n - 2 && span < 124 && !isBridgeArr[tj + 1]) tj++;
        span = sArr[tj] - sArr[ti];
      }
      if (span >= 120) {
        for (let k = ti; k <= tj; k++) {
          isTunnelArr[k] = 1;
          isBridgeArr[k] = 0;
          isViaductArr[k] = 0;
        }
        tunnelRanges.push({ startIdx: ti, endIdx: tj });
      } else {
        for (let k = ti; k <= tj; k++) {
          isTunnelArr[k] = 0;
          if (gArr[k] - yArr[k] > 17.5) yArr[k] = gArr[k] - 17.5;
        }
      }
    } else {
      for (let k = ti; k <= tj; k++) {
        isTunnelArr[k] = 0;
        if (gArr[k] - yArr[k] > 17.5) yArr[k] = gArr[k] - 17.5;
      }
    }
    ti = tj + 1;
  }

  // Collect continuous viaduct ranges (height above ground > 6m)
  const viaductRanges: Array<{ startIdx: number; endIdx: number }> = [];
  let vi = 0;
  while (vi < n) {
    if (!isViaductArr[vi]) {
      vi++;
      continue;
    }
    let vj = vi;
    while (vj + 1 < n && isViaductArr[vj + 1]) vj++;
    if (sArr[vj] - sArr[vi] >= 24) {
      viaductRanges.push({ startIdx: vi, endIdx: vj });
    }
    vi = vj + 1;
  }

  const samples: RoutedProfilePoint[] = [];
  for (let i = 0; i < n; i++) {
    const prevIdx = Math.max(0, i - 1);
    const nextIdx = Math.min(n - 1, i + 1);
    const ds = Math.max(0.5, sArr[nextIdx] - sArr[prevIdx]);
    const grade = Math.abs(yArr[nextIdx] - yArr[prevIdx]) / ds;
    const isBridge = isBridgeArr[i] === 1;
    const isViaduct = isViaductArr[i] === 1;
    const isTunnel = isTunnelArr[i] === 1;
    const cutDepth = !isBridge && !isTunnel ? Math.max(0, gArr[i] - yArr[i]) : 0;
    const fillHeight = !isBridge && !isTunnel ? Math.max(0, yArr[i] - gArr[i]) : 0;

    let retainingWallSide: -1 | 0 | 1 | 2 = 0;
    if (cutDepth > 1.8 || fillHeight > 2.8) {
      retainingWallSide = cutDepth > 1.8 ? 2 : 1;
    }

    samples.push({
      x: pts[i].x,
      z: pts[i].z,
      y: yArr[i],
      s: sArr[i],
      groundY: gArr[i],
      grade,
      isBridge,
      isViaduct,
      isTunnel,
      cutDepth,
      fillHeight,
      isSwitchback: options.hasSwitchback,
      retainingWallSide,
    });
  }

  return { samples, tunnelRanges, viaductRanges };
}

/**
 * Simulated test car vertical-acceleration bump check along a road profile (cm per meter).
 */
export function computeSimulatedCarBumpCmPerM(samples: Array<{ s: number; y: number }>): number {
  if (samples.length < 3) return 0;
  let maxBump = 0;
  for (let i = 1; i < samples.length - 1; i++) {
    const ds1 = Math.max(1.0, samples[i].s - samples[i - 1].s);
    const ds2 = Math.max(1.0, samples[i + 1].s - samples[i].s);
    const g1 = (samples[i].y - samples[i - 1].y) / ds1;
    const g2 = (samples[i + 1].y - samples[i].y) / ds2;
    const avgDs = 0.5 * (ds1 + ds2);
    const bumpCmPerM = (Math.abs(g2 - g1) / Math.max(2.0, avgDs)) * 100;
    if (bumpCmPerM > maxBump) maxBump = bumpCmPerM;
  }
  return maxBump;
}

/**
 * Finds the lowest elevation saddle point along a polyline barrier (used for mountain pass routing).
 */
export function findLowestRidgeSaddle(
  ridgeSpine: Point2D[],
  plan: RegionPlan,
  sampleElev: (wx: number, wz: number, plan: RegionPlan) => number
): Point2D {
  let bestPt = ridgeSpine[Math.floor(ridgeSpine.length / 2)];
  let bestH = Infinity;
  for (let i = 0; i < ridgeSpine.length - 1; i++) {
    const a = ridgeSpine[i];
    const b = ridgeSpine[i + 1];
    for (let k = 0; k <= 8; k++) {
      const t = k / 8;
      const wx = a.x + (b.x - a.x) * t;
      const wz = a.z + (b.z - a.z) * t;
      const h = sampleElev(wx, wz, plan);
      if (h < bestH) {
        bestH = h;
        bestPt = { x: wx, z: wz };
      }
    }
  }
  return bestPt;
}

export function isPointNearPolyline(wx: number, wz: number, pts: Point2D[], maxDist: number): boolean {
  return distToPolyline2D(wx, wz, pts).dist <= maxDist;
}
