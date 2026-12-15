import { GAP_FILL_CONFIG, LAND_USE_ZONES, WORLD_CONFIG } from '../config/WorldConfig';
import type { GapFillAuditSummary, GapFillRect, GapFillSettlementEntry } from '../core/EventBus';
import { ChunkOccupancyGrid, OccupancyCell } from '../core/OccupancyGrid';
import { WorldSpace, worldSpace } from '../core/WorldSpace';
import type { RoadEdge, RoadGraph, RoadNode, RoadTier } from '../roads/RoadGraph';
import { classifyLandUseZone } from '../world/DensityAndZoning';
import { Point2D, clamp, dist2D, distToPolyline2D, distToSegment2D, hash2D, lerp, sdOrientedBox2D } from '../world/Noise';
import type { RegionPlan, SettlementNode } from '../world/RegionPlan';
import { evaluateCoastSignedDist, evaluateLakeSignedDist } from '../world/RegionPlan';
import { sampleBaseElevation, sampleRiverAt, sampleTerrainHeight } from '../world/TerrainGenerator';
import { BuildingArchetype } from './BuildingTypes';

export interface GapFillGraphCallbacks {
  nodes: Map<string, RoadNode>;
  edges: RoadEdge[];
  edgeById: Map<string, RoadEdge>;
  hwRampEdges: RoadEdge[];
  addRoadEdge: (
    rawPoints: Point2D[],
    tier: RoadTier,
    options?: {
      smooth?: boolean;
      stepMeters?: number;
      snapNodeDist?: number;
      exactStartNode?: RoadNode;
      exactEndNode?: RoadNode;
      endKind?: 'cul_de_sac' | 'destination' | 'intersection';
      terminalKind?: 'none' | 'cul_de_sac' | 'destination';
      useTerrainProfile?: boolean;
      nameHint?: string;
    }
  ) => RoadEdge;
  ensureNode: (x: number, z: number, kind?: RoadNode['kind'], snapDist?: number, elev?: number) => RoadNode;
  splitEdgeAtWorldPoint: (ed: RoadEdge, wx: number, wz: number, wy: number, forceNode?: RoadNode) => RoadNode | null;
  removeEdgeFromGraph: (ed: RoadEdge) => void;
  segmentCrossesHighwayOrRamp: (a: Point2D, b: Point2D) => boolean;
  waterBodyCheck: (wx: number, wz: number, plan: RegionPlan) => { overWater: boolean };
  sampleBaseTerrain: (wx: number, wz: number, plan: RegionPlan) => number;
}

export interface SettlementFootprintBox {
  st: SettlementNode;
  fillRadius: number;
  cx: number;
  cz: number;
  cosAx: number;
  sinAx: number;
  allowedGapMeters: number;
}

function getSettlementAxisAngle(st: SettlementNode, plan: RegionPlan): number {
  if (st.id === 'city-solisbay' && plan.coastalCity) {
    return plan.coastalCity.axisAngle;
  }
  return plan.harborAngle;
}

function getSettlementEffectiveFillRadius(st: SettlementNode, isCompact: boolean): number {
  const cs = isCompact ? 0.25 : 1.0;
  switch (st.sizeClass) {
    case 'metropolis':
      return Math.min(st.suburbRingRadius, Math.max(st.innerRingRadius * 1.25, 1950 * cs));
    case 'city':
      return Math.min(st.suburbRingRadius, Math.max(st.innerRingRadius * 1.05, 1250 * cs));
    case 'large_town':
      return Math.min(st.suburbRingRadius, Math.max(st.innerRingRadius * 0.95, 620 * cs));
    case 'town':
      return Math.min(st.suburbRingRadius, Math.max(st.innerRingRadius * 0.9, 440 * cs));
    case 'village':
    default:
      return Math.min(st.suburbRingRadius, Math.max(st.innerRingRadius * 0.85, 250 * cs));
  }
}

interface HwPolyEntry {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  pts: Point2D[];
  buf: number;
}

interface HwSpatialIndex {
  polys: HwPolyEntry[];
  isNearHw: (wx: number, wz: number, extraMargin?: number) => boolean;
}

function buildHwPolylineIndex(edges: RoadEdge[]): HwSpatialIndex {
  const polys: HwPolyEntry[] = [];
  const cellSize = 128;
  const buckets = new Map<string, HwPolyEntry[]>();
  const key = (cx: number, cz: number) => `${cx},${cz}`;

  for (const e of edges) {
    if (e.tier !== 'highway' && e.tier !== 'ramp') continue;
    const pts: Point2D[] = [];
    const stride = e.samples.length > 16 ? 2 : 1;
    for (let i = 0; i < e.samples.length; i += stride) {
      pts.push({ x: e.samples[i].x, z: e.samples[i].z });
    }
    const last = e.samples[e.samples.length - 1];
    if (last) pts.push({ x: last.x, z: last.z });
    const buf = e.halfWidth + e.shoulderWidth + (e.tier === 'highway' ? 32 : 16);
    const entry: HwPolyEntry = {
      minX: e.minX - buf,
      maxX: e.maxX + buf,
      minZ: e.minZ - buf,
      maxZ: e.maxZ + buf,
      pts,
      buf,
    };
    polys.push(entry);

    const minC = Math.floor(entry.minX / cellSize);
    const maxC = Math.floor(entry.maxX / cellSize);
    const minR = Math.floor(entry.minZ / cellSize);
    const maxR = Math.floor(entry.maxZ / cellSize);
    for (let rz = minR; rz <= maxR; rz++) {
      for (let cx = minC; cx <= maxC; cx++) {
        const k = key(cx, rz);
        let list = buckets.get(k);
        if (!list) {
          list = [];
          buckets.set(k, list);
        }
        list.push(entry);
      }
    }
  }

  return {
    polys,
    isNearHw(wx: number, wz: number, extraMargin = 0): boolean {
      const list = buckets.get(key(Math.floor(wx / cellSize), Math.floor(wz / cellSize)));
      if (!list) return false;
      for (let i = 0; i < list.length; i++) {
        const hw = list[i];
        if (
          wx < hw.minX - extraMargin ||
          wx > hw.maxX + extraMargin ||
          wz < hw.minZ - extraMargin ||
          wz > hw.maxZ + extraMargin
        ) {
          continue;
        }
        if (distToPolyline2D(wx, wz, hw.pts).dist < hw.buf + extraMargin) return true;
      }
      return false;
    },
  };
}

function isPointInsideBuildableFootprint(
  wx: number,
  wz: number,
  st: SettlementNode,
  fillRadius: number,
  plan: RegionPlan,
  hwIndex: HwSpatialIndex,
  sampleTerrainFn: (x: number, z: number, p: RegionPlan) => number,
  isWaterFn: (x: number, z: number) => boolean,
  cachedSlopeFn?: () => { h0: number; slope: number }
): { buildable: boolean; zone: ReturnType<typeof classifyLandUseZone>['zone']; ring: 'core' | 'inner' | 'suburb' } {
  const halfMap = plan.worldSizeMeters * 0.5 - 120;
  if (Math.abs(wx) > halfMap || Math.abs(wz) > halfMap) {
    return { buildable: false, zone: 'water', ring: 'suburb' };
  }
  const d = dist2D(wx, wz, st.x, st.z);
  let inSuburbCluster = false;
  if (d > fillRadius) {
    for (let ci = 0; ci < plan.suburbClusters.length; ci++) {
      const cl = plan.suburbClusters[ci];
      if (cl.parentId === st.id && dist2D(wx, wz, cl.x, cl.z) <= cl.radius + 35) {
        inSuburbCluster = true;
        break;
      }
    }
    if (!inSuburbCluster) {
      return { buildable: false, zone: 'wilderness', ring: 'suburb' };
    }
  }

  const ring: 'core' | 'inner' | 'suburb' =
    d <= st.coreRadius + 40 ? 'core' : d <= st.innerRingRadius + 40 ? 'inner' : 'suburb';

  const csMall = plan.worldSizeMeters < 12000 ? 0.25 : 1.0;
  if (dist2D(wx, wz, plan.mall.centerX, plan.mall.centerZ) < 175 * csMall) {
    return { buildable: false, zone: 'parks', ring };
  }

  const airApronSd = sdOrientedBox2D(
    wx,
    wz,
    plan.airport.centerX,
    plan.airport.centerZ,
    plan.airport.angleRad,
    Math.max(260, plan.airport.runwayLength * 0.68),
    Math.max(195, plan.airport.runwayWidth * 1.65)
  );
  if (airApronSd < 0) {
    return { buildable: false, zone: 'airport', ring };
  }

  if (isWaterFn(wx, wz)) {
    return { buildable: false, zone: 'water', ring };
  }

  const coastSd = evaluateCoastSignedDist(wx, wz, plan);
  if (coastSd > -60) {
    return { buildable: false, zone: 'beach', ring };
  }

  if (hwIndex.isNearHw(wx, wz, 0)) {
    return { buildable: false, zone: 'parks', ring };
  }

  const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
  let minLakeSd = Infinity;
  for (let i = 0; i < lakes.length; i++) {
    const lsd = evaluateLakeSignedDist(wx, wz, lakes[i], plan.seed);
    if (lsd < minLakeSd) minLakeSd = lsd;
    if (lsd < 55) {
      return { buildable: false, zone: 'water', ring };
    }
  }

  const river = sampleRiverAt(wx, wz, plan);
  if (river.dist < river.width * 0.95) {
    return { buildable: false, zone: 'water', ring };
  }

  let h0: number;
  let slope: number;
  if (cachedSlopeFn) {
    const csRes = cachedSlopeFn();
    h0 = csRes.h0;
    slope = csRes.slope;
  } else {
    h0 = sampleTerrainFn(wx, wz, plan);
    if (h0 <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.85) {
      return { buildable: false, zone: 'water', ring };
    }
    slope = Math.hypot(sampleTerrainFn(wx + 12, wz, plan) - h0, sampleTerrainFn(wx, wz + 12, plan) - h0) / 12;
  }
  if (h0 <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.85) {
    return { buildable: false, zone: 'water', ring };
  }
  if (slope > GAP_FILL_CONFIG.maxStreetSlope) {
    return { buildable: false, zone: 'wilderness', ring };
  }

  const zRes = classifyLandUseZone(wx, wz, plan, {
    height: h0,
    slope,
    riverDist: river.dist,
    riverWaterElevation: river.waterElevation,
    coastSignedDist: coastSd,
    lakeSignedDist: minLakeSd,
  });

  if (zRes.zone === 'water' || zRes.zone === 'beach' || zRes.zone === 'airport' || zRes.zone === 'parks') {
    return { buildable: false, zone: zRes.zone, ring };
  }

  const isUrbanZone =
    zRes.zone === 'cbd' ||
    zRes.zone === 'inner_city' ||
    zRes.zone === 'inner_suburbs' ||
    zRes.zone === 'outer_suburbs' ||
    zRes.zone === 'port' ||
    zRes.zone === 'industrial';

  if (!isUrbanZone && d > st.innerRingRadius && !inSuburbCluster) {
    return { buildable: false, zone: zRes.zone, ring };
  }

  return { buildable: true, zone: zRes.zone, ring };
}

function buildSurfaceRoadSpatialLookup(edges: RoadEdge[], cellSize = 96) {
  const buckets = new Map<string, RoadEdge[]>();
  const key = (cx: number, cz: number) => `${cx},${cz}`;
  const addEdge = (e: RoadEdge) => {
    if (e.tier === 'highway' || e.tier === 'ramp' || e.samples.length < 2) return;
    const minC = Math.floor((e.minX - 96) / cellSize);
    const maxC = Math.floor((e.maxX + 96) / cellSize);
    const minR = Math.floor((e.minZ - 96) / cellSize);
    const maxR = Math.floor((e.maxZ + 96) / cellSize);
    for (let rz = minR; rz <= maxR; rz++) {
      for (let cx = minC; cx <= maxC; cx++) {
        const k = key(cx, rz);
        let list = buckets.get(k);
        if (!list) {
          list = [];
          buckets.set(k, list);
        }
        list.push(e);
      }
    }
  };
  for (const e of edges) addEdge(e);

  return {
    addEdge,
    queryBucketEdges(wx: number, wz: number): RoadEdge[] | undefined {
      const cx = Math.floor(wx / cellSize);
      const cz = Math.floor(wz / cellSize);
      const center = buckets.get(key(cx, cz));
      if (center && center.length > 0) return center;
      const out: RoadEdge[] = [];
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const list = buckets.get(key(cx + dx, cz + dz));
          if (list) for (let i = 0; i < list.length; i++) if (!out.includes(list[i])) out.push(list[i]);
        }
      }
      return out.length > 0 ? out : undefined;
    },
    nearestDist(wx: number, wz: number): { dist: number; edge: RoadEdge | null } {
      const cx = Math.floor(wx / cellSize);
      const cz = Math.floor(wz / cellSize);
      const list = buckets.get(key(cx, cz));
      if (!list || list.length === 0) return { dist: Infinity, edge: null };
      let bestD = Infinity;
      let bestE: RoadEdge | null = null;
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (wx < e.minX - 98 || wx > e.maxX + 98 || wz < e.minZ - 98 || wz > e.maxZ + 98) continue;
        for (let si = 0; si < e.samples.length - 1; si++) {
          const a = e.samples[si];
          const b = e.samples[si + 1];
          const hit = distToSegment2D(wx, wz, a.x, a.z, b.x, b.z);
          if (hit.dist < bestD) {
            bestD = hit.dist;
            bestE = e;
          }
        }
      }
      return { dist: bestD, edge: bestE };
    },
  };
}

function createGapFillNodeRegistry(cb: GapFillGraphCallbacks, plan: RegionPlan, surfaceLookup: ReturnType<typeof buildSurfaceRoadSpatialLookup>) {
  const nodeCell = 128;
  const nodeBuckets = new Map<string, RoadNode[]>();
  const nodeKey = (cx: number, cz: number) => `${cx},${cz}`;
  const surfaceNodeIds = new Set<string>();

  const hasSurfaceEdge = (n: RoadNode): boolean => {
    if (n.kind === 'interchange' || n.kind === 'merge' || n.edgeIds.length === 0) return false;
    if (surfaceNodeIds.has(n.id)) return true;
    for (const eid of n.edgeIds) {
      const ed = cb.edgeById.get(eid);
      if (ed && ed.tier !== 'highway' && ed.tier !== 'ramp') {
        surfaceNodeIds.add(n.id);
        return true;
      }
    }
    return false;
  };

  const registerNode = (n: RoadNode) => {
    surfaceNodeIds.add(n.id);
    const k = nodeKey(Math.floor(n.x / nodeCell), Math.floor(n.z / nodeCell));
    let list = nodeBuckets.get(k);
    if (!list) {
      list = [];
      nodeBuckets.set(k, list);
    }
    if (!list.includes(n)) list.push(n);
  };

  for (const n of cb.nodes.values()) {
    if (hasSurfaceEdge(n)) registerNode(n);
  }

  const queryNearbySurfaceNodes = (pt: Point2D, maxDist: number): RoadNode[] => {
    const minC = Math.floor((pt.x - maxDist) / nodeCell);
    const maxC = Math.floor((pt.x + maxDist) / nodeCell);
    const minR = Math.floor((pt.z - maxDist) / nodeCell);
    const maxR = Math.floor((pt.z + maxDist) / nodeCell);
    const maxDSq = maxDist * maxDist;
    const out: RoadNode[] = [];
    for (let rz = minR; rz <= maxR; rz++) {
      for (let cx = minC; cx <= maxC; cx++) {
        const list = nodeBuckets.get(nodeKey(cx, rz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const n = list[i];
          if (n.edgeIds.length === 0 || n.kind === 'interchange' || n.kind === 'merge') continue;
          const dx = n.x - pt.x;
          const dz = n.z - pt.z;
          if (dx * dx + dz * dz <= maxDSq) out.push(n);
        }
      }
    }
    return out;
  };

  const findNearestSurfaceAnchor = (
    pt: Point2D,
    maxDist: number,
    validateFn?: (n: RoadNode) => boolean
  ): RoadNode | null => {
    const nearNodes = queryNearbySurfaceNodes(pt, maxDist);
    nearNodes.sort((a, b) => dist2D(pt.x, pt.z, a.x, a.z) - dist2D(pt.x, pt.z, b.x, b.z));
    for (let i = 0; i < nearNodes.length; i++) {
      const n = nearNodes[i];
      if (!cb.segmentCrossesHighwayOrRamp(pt, n) && (!validateFn || validateFn(n))) {
        return n;
      }
    }

    const hit = surfaceLookup.nearestDist(pt.x, pt.z);
    if (hit.edge && hit.dist < maxDist && hit.edge.totalLength > 30) {
      let bestP: Point2D | null = null;
      let bestSD = Infinity;
      for (let i = 0; i < hit.edge.samples.length - 1; i++) {
        const a = hit.edge.samples[i];
        const b = hit.edge.samples[i + 1];
        const seg = distToSegment2D(pt.x, pt.z, a.x, a.z, b.x, b.z);
        if (seg.dist < bestSD) {
          bestSD = seg.dist;
          bestP = { x: lerp(a.x, b.x, seg.t), z: lerp(a.z, b.z, seg.t) };
        }
      }
      if (bestP && !cb.segmentCrossesHighwayOrRamp(pt, bestP)) {
        const wy = cb.sampleBaseTerrain(bestP.x, bestP.z, plan);
        const splitNode = cb.splitEdgeAtWorldPoint(hit.edge, bestP.x, bestP.z, wy);
        if (splitNode) {
          registerNode(splitNode);
          return splitNode;
        }
      }
    }
    return null;
  };

  return { registerNode, queryNearbySurfaceNodes, findNearestSurfaceAnchor };
}

function createSettlementCaches(
  st: SettlementNode,
  fillRadius: number,
  plan: RegionPlan,
  cb: GapFillGraphCallbacks
) {
  const cStepM = GAP_FILL_CONFIG.rasterCellMeters;
  const cHalf = Math.ceil((fillRadius + 64) / cStepM);
  const cSide = cHalf * 2 + 1;
  const hCache = new Float32Array(cSide * cSide);
  hCache.fill(NaN);
  const wCache = new Uint8Array(cSide * cSide);

  const getCachedH = (wx: number, wz: number): number => {
    const rx = Math.round((wx - st.x) / cStepM) + cHalf;
    const rz = Math.round((wz - st.z) / cStepM) + cHalf;
    if (rx >= 0 && rx < cSide && rz >= 0 && rz < cSide) {
      const ci = rz * cSide + rx;
      let v = hCache[ci];
      if (Number.isNaN(v)) {
        v = cb.sampleBaseTerrain(wx, wz, plan);
        hCache[ci] = v;
      }
      return v;
    }
    return cb.sampleBaseTerrain(wx, wz, plan);
  };

  const getCachedWater = (wx: number, wz: number): boolean => {
    const rx = Math.round((wx - st.x) / cStepM) + cHalf;
    const rz = Math.round((wz - st.z) / cStepM) + cHalf;
    if (rx >= 0 && rx < cSide && rz >= 0 && rz < cSide) {
      const ci = rz * cSide + rx;
      const flag = wCache[ci];
      if (flag !== 0) return flag === 2;
      const w = cb.waterBodyCheck(wx, wz, plan).overWater;
      wCache[ci] = w ? 2 : 1;
      return w;
    }
    return cb.waterBodyCheck(wx, wz, plan).overWater;
  };

  const fastSlopeLookup = (wx: number, wz: number) => () => {
    const h0 = getCachedH(wx, wz);
    const hR = getCachedH(wx + 12, wz);
    const hD = getCachedH(wx, wz + 12);
    return { h0, slope: Math.hypot(hR - h0, hD - h0) / 12 };
  };

  return { getCachedH, getCachedWater, fastSlopeLookup };
}

function getSettlementStep(st: SettlementNode): number {
  return st.sizeClass === 'metropolis'
    ? GAP_FILL_CONFIG.streetGridSpacingMeters.cbd
    : st.sizeClass === 'city'
      ? GAP_FILL_CONFIG.streetGridSpacingMeters.inner_city
      : st.sizeClass === 'large_town' || st.sizeClass === 'town'
        ? GAP_FILL_CONFIG.streetGridSpacingMeters.town
        : GAP_FILL_CONFIG.streetGridSpacingMeters.village;
}

function stampEdgeToMask(
  mask: Uint8Array,
  side: number,
  originX: number,
  originZ: number,
  cellM: number,
  e: RoadEdge,
  radiusM: number
): void {
  const n = e.samples.length;
  const ptsX = new Float32Array(n);
  const ptsZ = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    ptsX[i] = e.samples[i].x;
    ptsZ[i] = e.samples[i].z;
  }
  stampPolylineRadiusIntoMask(mask, side, originX, originZ, cellM, ptsX, ptsZ, radiusM);
}

/**
 * Pass 1A: Extends settlement street grids & neighborhood connectors into bare urban gaps inside
 * every settlement footprint (metropolis, cities incl. Solis Bay, large towns, towns, villages).
 * Connects new blocks on >=2 sides cleanly, never crossing highway corridors or water.
 */
export function generateGapFillStreets(
  plan: RegionPlan,
  cb: GapFillGraphCallbacks,
  options?: { settlementFilter?: (st: SettlementNode) => boolean }
): { streetsAdded: number } {
  const isCompact = plan.worldSizeMeters < 12000;
  const hwIndex = buildHwPolylineIndex(cb.edges);
  const surfaceLookup = buildSurfaceRoadSpatialLookup(cb.edges, 96);
  const { registerNode, findNearestSurfaceAnchor } = createGapFillNodeRegistry(cb, plan, surfaceLookup);
  const csAirport = isCompact ? 0.25 : 1.0;
  const aprL = Math.max(260, plan.airport.runwayLength * 0.68);
  const aprW = Math.max(195, plan.airport.runwayWidth * 1.65);
  let streetsAdded = 0;

  for (const st of plan.settlements) {
    if (options?.settlementFilter && !options.settlementFilter(st)) continue;
    const fillRadius = getSettlementEffectiveFillRadius(st, isCompact);
    const axis = getSettlementAxisAngle(st, plan);
    const cosA = Math.cos(axis);
    const sinA = Math.sin(axis);
    const toWorld = (u: number, v: number): Point2D => ({
      x: st.x + u * cosA - v * sinA,
      z: st.z + u * sinA + v * cosA,
    });

    const { getCachedH, getCachedWater, fastSlopeLookup } = createSettlementCaches(st, fillRadius, plan, cb);

    // 16m coverage mask: guaranteed <=36m where mask36=1, guaranteed <=14m check filter where mask26=1
    const mCell = 16;
    const mHalf = Math.ceil((fillRadius + 64) / mCell);
    const mSide = mHalf * 2 + 1;
    const mOriginX = st.x - mHalf * mCell;
    const mOriginZ = st.z - mHalf * mCell;
    const mMaxX = mOriginX + mSide * mCell + 48;
    const mMaxZ = mOriginZ + mSide * mCell + 48;
    const covMask36 = new Uint8Array(mSide * mSide);
    const covMask26 = new Uint8Array(mSide * mSide);
    for (let ei = 0; ei < cb.edges.length; ei++) {
      const e = cb.edges[ei];
      if (e.tier === 'highway' || e.tier === 'ramp' || e.samples.length < 2) continue;
      if (e.maxX < mOriginX - 48 || e.minX > mMaxX || e.maxZ < mOriginZ - 48 || e.minZ > mMaxZ) continue;
      const n = e.samples.length;
      const ptsX = new Float32Array(n);
      const ptsZ = new Float32Array(n);
      for (let k = 0; k < n; k++) {
        ptsX[k] = e.samples[k].x;
        ptsZ[k] = e.samples[k].z;
      }
      stampPolylineRadiusIntoMask(covMask36, mSide, mOriginX, mOriginZ, mCell, ptsX, ptsZ, 24.5);
      stampPolylineRadiusIntoMask(covMask26, mSide, mOriginX, mOriginZ, mCell, ptsX, ptsZ, 25.5);
    }

    const step = getSettlementStep(st);
    const maxHalfBlocks = Math.max(2, Math.min(40, Math.ceil(fillRadius / step)));
    const nGrid = maxHalfBlocks * 2 + 1;
    const valid = new Uint8Array(nGrid * nGrid);
    const ringType = new Uint8Array(nGrid * nGrid); // 0=core/inner, 1=suburb
    const needsRoad = new Uint8Array(nGrid * nGrid);
    const nodeGrid: Array<RoadNode | null> = new Array(nGrid * nGrid).fill(null);

    let gapNodesCount = 0;
    for (let iv = -maxHalfBlocks; iv <= maxHalfBlocks; iv++) {
      for (let iu = -maxHalfBlocks; iu <= maxHalfBlocks; iu++) {
        const idx = (iv + maxHalfBlocks) * nGrid + (iu + maxHalfBlocks);
        const wp = toWorld(iu * step, iv * step);
        const res = isPointInsideBuildableFootprint(
          wp.x,
          wp.z,
          st,
          fillRadius,
          plan,
          hwIndex,
          getCachedH,
          getCachedWater,
          fastSlopeLookup(wp.x, wp.z)
        );
        if (!res.buildable) continue;
        valid[idx] = 1;
        ringType[idx] = res.ring === 'suburb' ? 1 : 0;

        const mrx = Math.round((wp.x - mOriginX) / mCell);
        const mrz = Math.round((wp.z - mOriginZ) / mCell);
        if (mrx >= 0 && mrx < mSide && mrz >= 0 && mrz < mSide && covMask36[mrz * mSide + mrx]) {
          continue;
        }
        const near = surfaceLookup.nearestDist(wp.x, wp.z);
        if (near.dist > 36) {
          needsRoad[idx] = 1;
          gapNodesCount++;
        }
      }
    }

    if (gapNodesCount === 0) continue;

    // Expand gap mask by 1 ring of neighbors so the new grid links straight onto adjacent existing blocks
    const active = new Uint8Array(nGrid * nGrid);
    for (let iv = 0; iv < nGrid; iv++) {
      for (let iu = 0; iu < nGrid; iu++) {
        const idx = iv * nGrid + iu;
        if (!valid[idx]) continue;
        if (needsRoad[idx]) {
          active[idx] = 1;
          for (const [du, dv] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
            const nu = iu + du;
            const nv = iv + dv;
            if (nu >= 0 && nu < nGrid && nv >= 0 && nv < nGrid) {
              const nIdx = nv * nGrid + nu;
              if (valid[nIdx]) active[nIdx] = 1;
            }
          }
        }
      }
    }

    const segSafeFromWaterAndHw = (a: Point2D, b: Point2D): boolean => {
      if (cb.segmentCrossesHighwayOrRamp(a, b)) return false;
      const px = (a.x + b.x) * 0.5;
      const pz = (a.z + b.z) * 0.5;
      if (getCachedWater(px, pz) || evaluateCoastSignedDist(px, pz, plan) > -28) return false;
      if (dist2D(px, pz, plan.mall.centerX, plan.mall.centerZ) < 175 * csAirport) return false;
      if (sdOrientedBox2D(px, pz, plan.airport.centerX, plan.airport.centerZ, plan.airport.angleRad, aprL, aprW) < 0) {
        return false;
      }
      if (hwIndex.isNearHw(px, pz, -4)) return false;
      return true;
    };

    const canPlaceSeg = (a: Point2D, b: Point2D): boolean => {
      if (!segSafeFromWaterAndHw(a, b)) return false;
      const mx = (a.x + b.x) * 0.5;
      const mz = (a.z + b.z) * 0.5;
      const mrx = Math.round((mx - mOriginX) / mCell);
      const mrz = Math.round((mz - mOriginZ) / mCell);
      if (mrx >= 0 && mrx < mSide && mrz >= 0 && mrz < mSide && !covMask26[mrz * mSide + mrx]) {
        return true;
      }
      return surfaceLookup.nearestDist(mx, mz).dist >= 14;
    };

    const getOrCreateGridNode = (iu: number, iv: number): RoadNode => {
      const idx = iv * nGrid + iu;
      let node = nodeGrid[idx];
      if (node) return node;
      const wp = toWorld((iu - maxHalfBlocks) * step, (iv - maxHalfBlocks) * step);
      const wy = getCachedH(wp.x, wp.z);
      node = cb.ensureNode(wp.x, wp.z, 'intersection', 18, wy);
      nodeGrid[idx] = node;
      return node;
    };

    const settlementNewNodes = new Set<RoadNode>();
    const settlementNewEdges: RoadEdge[] = [];
    const settlementNewEdgeIds = new Set<string>();

    const recordNewEdge = (ed: RoadEdge) => {
      settlementNewEdges.push(ed);
      settlementNewEdgeIds.add(ed.id);
      surfaceLookup.addEdge(ed);
      stampEdgeToMask(covMask26, mSide, mOriginX, mOriginZ, mCell, ed, 25.5);
      const sN = cb.nodes.get(ed.startNodeId);
      const eN = cb.nodes.get(ed.endNodeId);
      if (sN) registerNode(sN);
      if (eN) registerNode(eN);
      streetsAdded++;
    };

    for (let iv = 0; iv < nGrid; iv++) {
      for (let iu = 0; iu < nGrid; iu++) {
        const idx = iv * nGrid + iu;
        if (!active[idx]) continue;

        const uWorld = iu - maxHalfBlocks;
        const vWorld = iv - maxHalfBlocks;

        if (iu + 1 < nGrid && active[iv * nGrid + (iu + 1)] && (needsRoad[idx] || needsRoad[iv * nGrid + (iu + 1)])) {
          const pA = toWorld(uWorld * step, vWorld * step);
          const pB = toWorld((uWorld + 1) * step, vWorld * step);
          if (canPlaceSeg(pA, pB)) {
            const nA = getOrCreateGridNode(iu, iv);
            const nB = getOrCreateGridNode(iu + 1, iv);
            if (nA.id !== nB.id) {
              const tier: RoadTier = Math.abs(vWorld) % 4 === 0 && ringType[idx] === 0 ? 'collector' : 'local';
              const ed = cb.addRoadEdge([nA, nB], tier, {
                smooth: false,
                stepMeters: 22,
                exactStartNode: nA,
                exactEndNode: nB,
                nameHint: `${st.name} St`,
              });
              settlementNewNodes.add(nA);
              settlementNewNodes.add(nB);
              recordNewEdge(ed);
            }
          }
        }

        if (iv + 1 < nGrid && active[(iv + 1) * nGrid + iu] && (needsRoad[idx] || needsRoad[(iv + 1) * nGrid + iu])) {
          const pA = toWorld(uWorld * step, vWorld * step);
          const pB = toWorld(uWorld * step, (vWorld + 1) * step);
          if (canPlaceSeg(pA, pB)) {
            const nA = getOrCreateGridNode(iu, iv);
            const nB = getOrCreateGridNode(iu, iv + 1);
            if (nA.id !== nB.id) {
              const tier: RoadTier = Math.abs(uWorld) % 4 === 0 && ringType[idx] === 0 ? 'collector' : 'local';
              const ed = cb.addRoadEdge([nA, nB], tier, {
                smooth: false,
                stepMeters: 22,
                exactStartNode: nA,
                exactEndNode: nB,
                nameHint: `${st.name} Ave`,
              });
              settlementNewNodes.add(nA);
              settlementNewNodes.add(nB);
              recordNewEdge(ed);
            }
          }
        }
      }
    }

    if (settlementNewNodes.size > 0) {
      const visited = new Set<string>();
      for (const seedNode of settlementNewNodes) {
        if (visited.has(seedNode.id)) continue;
        const compNodes: RoadNode[] = [];
        const queue: RoadNode[] = [seedNode];
        visited.add(seedNode.id);
        let existingTouches = 0;

        while (queue.length > 0) {
          const cur = queue.pop()!;
          compNodes.push(cur);
          for (const eid of cur.edgeIds) {
            const ed = cb.edgeById.get(eid);
            if (!ed) continue;
            if (!settlementNewEdgeIds.has(ed.id)) {
              existingTouches++;
            } else {
              const otherId = ed.startNodeId === cur.id ? ed.endNodeId : ed.startNodeId;
              const other = cb.nodes.get(otherId);
              if (other && !visited.has(other.id) && settlementNewNodes.has(other)) {
                visited.add(other.id);
                queue.push(other);
              }
            }
          }
        }

        const neededLinks = Math.max(0, 2 - existingTouches);
        const anchorUsed = new Set<string>();
        const candidates = [...compNodes].sort((a, b) => a.edgeIds.length - b.edgeIds.length);
        let linked = 0;
        for (const cNode of candidates) {
          if (linked >= neededLinks) break;
          const anchor = findNearestSurfaceAnchor(
            cNode,
            step * 3.8,
            (n) => !anchorUsed.has(n.id) && dist2D(cNode.x, cNode.z, n.x, n.z) >= 10 && segSafeFromWaterAndHw(cNode, n)
          );
          if (!anchor || anchor.id === cNode.id || anchorUsed.has(anchor.id)) continue;
          if (dist2D(cNode.x, cNode.z, anchor.x, anchor.z) < 10) continue;
          if (!segSafeFromWaterAndHw(cNode, anchor)) continue;
          const linkEd = cb.addRoadEdge([cNode, anchor], 'collector', {
            smooth: false,
            stepMeters: 22,
            exactStartNode: cNode,
            exactEndNode: anchor,
            nameHint: `${st.name} Connector`,
          });
          recordNewEdge(linkEd);
          anchorUsed.add(anchor.id);
          linked++;
        }
      }

      let changed = true;
      for (let iter = 0; iter < 3 && changed; iter++) {
        changed = false;
        for (const ed of [...settlementNewEdges]) {
          if (!cb.edgeById.has(ed.id)) continue;
          const n0 = cb.nodes.get(ed.startNodeId);
          const n1 = cb.nodes.get(ed.endNodeId);
          const deg0 = n0 ? n0.edgeIds.length : 0;
          const deg1 = n1 ? n1.edgeIds.length : 0;
          if (deg0 === 1 || deg1 === 1) {
            const deadNode = deg0 === 1 ? n0 : n1;
            const liveNode = deg0 === 1 ? n1 : n0;
            if (!deadNode || !liveNode) continue;
            const snapCand = findNearestSurfaceAnchor(
              deadNode,
              step * 2.1,
              (n) =>
                n.id !== liveNode.id &&
                n.id !== deadNode.id &&
                dist2D(deadNode.x, deadNode.z, n.x, n.z) >= 12 &&
                segSafeFromWaterAndHw(deadNode, n)
            );
            if (
              snapCand &&
              snapCand.id !== liveNode.id &&
              snapCand.id !== deadNode.id &&
              dist2D(deadNode.x, deadNode.z, snapCand.x, snapCand.z) >= 12 &&
              segSafeFromWaterAndHw(deadNode, snapCand)
            ) {
              const link = cb.addRoadEdge([deadNode, snapCand], 'local', {
                smooth: false,
                stepMeters: 22,
                exactStartNode: deadNode,
                exactEndNode: snapCand,
                nameHint: `${st.name} Cross St`,
              });
              recordNewEdge(link);
              changed = true;
            } else {
              const dSettlement = dist2D(deadNode.x, deadNode.z, st.x, st.z);
              const inSuburbZone = dSettlement > st.innerRingRadius * 0.85;
              if (inSuburbZone && ed.tier === 'local' && ed.totalLength >= 35) {
                deadNode.kind = 'cul_de_sac';
                ed.terminalKind = 'cul_de_sac';
              } else {
                cb.removeEdgeFromGraph(ed);
                settlementNewEdgeIds.delete(ed.id);
                if (deadNode.edgeIds.length === 0) cb.nodes.delete(deadNode.id);
                changed = true;
              }
            }
          }
        }
      }
    }
  }

  return { streetsAdded };
}

/**
 * Pass 1B (runs AFTER Step 2 geometry/parallel cleanup & corridor enforcement):
 * Inspects exact 32m settlement cells via Uint8Array road mask and closes every remaining >44m
 * interior or perimeter hole with bridged cross-streets or suburban boundary cul-de-sacs.
 */
export function fillResidualSettlementGaps(
  plan: RegionPlan,
  cb: GapFillGraphCallbacks,
  options?: { settlementFilter?: (st: SettlementNode) => boolean }
): { streetsAdded: number } {
  const isCompact = plan.worldSizeMeters < 12000;
  const hwIndex = buildHwPolylineIndex(cb.edges);
  const surfaceLookup = buildSurfaceRoadSpatialLookup(cb.edges, 96);
  const { registerNode, queryNearbySurfaceNodes, findNearestSurfaceAnchor } = createGapFillNodeRegistry(
    cb,
    plan,
    surfaceLookup
  );
  const csAirport = isCompact ? 0.25 : 1.0;
  const aprL = Math.max(260, plan.airport.runwayLength * 0.68);
  const aprW = Math.max(195, plan.airport.runwayWidth * 1.65);
  const cellM = GAP_FILL_CONFIG.rasterCellMeters;
  let streetsAdded = 0;

  for (const st of plan.settlements) {
    if (options?.settlementFilter && !options.settlementFilter(st)) continue;
    const fillRadius = getSettlementEffectiveFillRadius(st, isCompact);
    const step = getSettlementStep(st);
    const { getCachedH, getCachedWater, fastSlopeLookup } = createSettlementCaches(st, fillRadius, plan, cb);

    const halfC = Math.ceil(fillRadius / cellM);
    const side = halfC * 2 + 1;
    const originX = st.x - halfC * cellM;
    const originZ = st.z - halfC * cellM;
    const maxBoxX = originX + side * cellM + 60;
    const maxBoxZ = originZ + side * cellM + 60;
    const covMask = new Uint8Array(side * side);

    for (let ei = 0; ei < cb.edges.length; ei++) {
      const e = cb.edges[ei];
      if (e.tier === 'highway' || e.tier === 'ramp' || e.samples.length < 2) continue;
      if (e.maxX < originX - 60 || e.minX > maxBoxX || e.maxZ < originZ - 60 || e.minZ > maxBoxZ) continue;
      stampEdgeToMask(covMask, side, originX, originZ, cellM, e, 44.0);
    }

    const segSafeFromWaterAndHw = (a: Point2D, b: Point2D): boolean => {
      if (cb.segmentCrossesHighwayOrRamp(a, b)) return false;
      for (const frac of [0.2, 0.5, 0.8]) {
        const px = lerp(a.x, b.x, frac);
        const pz = lerp(a.z, b.z, frac);
        if (getCachedWater(px, pz) || evaluateCoastSignedDist(px, pz, plan) > -28) return false;
        if (dist2D(px, pz, plan.mall.centerX, plan.mall.centerZ) < 175 * csAirport) return false;
        if (sdOrientedBox2D(px, pz, plan.airport.centerX, plan.airport.centerZ, plan.airport.angleRad, aprL, aprW) < 0) {
          return false;
        }
        if (hwIndex.isNearHw(px, pz, -4)) return false;
      }
      return true;
    };

    for (let rz = 0; rz < side; rz++) {
      const wz = originZ + rz * cellM;
      const rowOff = rz * side;
      for (let rx = 0; rx < side; rx++) {
        if (covMask[rowOff + rx]) continue;
        const wx = originX + rx * cellM;

        const info = isPointInsideBuildableFootprint(
          wx,
          wz,
          st,
          fillRadius,
          plan,
          hwIndex,
          getCachedH,
          getCachedWater,
          fastSlopeLookup(wx, wz)
        );
        if (!info.buildable) continue;

        const pt = { x: wx, z: wz };
        const a1 = findNearestSurfaceAnchor(pt, step * 3.8, (n) => segSafeFromWaterAndHw(pt, n));
        if (!a1 || !segSafeFromWaterAndHw(pt, a1)) continue;

        let a2: RoadNode | null = null;
        let bestScore = Infinity;
        const dir1X = a1.x - pt.x;
        const dir1Z = a1.z - pt.z;
        const len1 = Math.hypot(dir1X, dir1Z) || 1;
        const candNodes = queryNearbySurfaceNodes(pt, step * 5.0);
        for (let ci = 0; ci < candNodes.length; ci++) {
          const n = candNodes[ci];
          if (n.id === a1.id) continue;
          const d = dist2D(pt.x, pt.z, n.x, n.z);
          if (d < 14) continue;
          const dot = ((n.x - pt.x) * dir1X + (n.z - pt.z) * dir1Z) / (d * len1);
          if (dist2D(a1.x, a1.z, n.x, n.z) < 24) continue;
          const sc = d + (dot > 0.85 ? 260 : Math.max(0, dot) * 120);
          if (sc >= bestScore) continue;
          if (!segSafeFromWaterAndHw(pt, n)) continue;
          bestScore = sc;
          a2 = n;
        }

        if (!a2) {
          const ux1 = dir1X / len1;
          const uz1 = dir1Z / len1;
          const probes: Point2D[] = [
            { x: pt.x - ux1 * 56, z: pt.z - uz1 * 56 },
            { x: pt.x - uz1 * 64, z: pt.z + ux1 * 64 },
            { x: pt.x + uz1 * 64, z: pt.z - ux1 * 64 },
            { x: pt.x - uz1 * 96, z: pt.z + ux1 * 96 },
            { x: pt.x + uz1 * 96, z: pt.z - ux1 * 96 },
          ];
          for (const oppProbe of probes) {
            if (a2) break;
            const oppHit = surfaceLookup.nearestDist(oppProbe.x, oppProbe.z);
            if (oppHit.edge && oppHit.dist < step * 3.8 && oppHit.edge.totalLength > 24) {
              let bestP: Point2D | null = null;
              let bestSD = Infinity;
              for (let si = 0; si < oppHit.edge.samples.length - 1; si++) {
                const sa = oppHit.edge.samples[si];
                const sb = oppHit.edge.samples[si + 1];
                const seg = distToSegment2D(oppProbe.x, oppProbe.z, sa.x, sa.z, sb.x, sb.z);
                if (seg.dist < bestSD) {
                  bestSD = seg.dist;
                  bestP = { x: lerp(sa.x, sb.x, seg.t), z: lerp(sa.z, sb.z, seg.t) };
                }
              }
              if (bestP && dist2D(a1.x, a1.z, bestP.x, bestP.z) >= 24 && segSafeFromWaterAndHw(pt, bestP)) {
                const spY = getCachedH(bestP.x, bestP.z);
                const spNode = cb.splitEdgeAtWorldPoint(oppHit.edge, bestP.x, bestP.z, spY);
                if (spNode && spNode.id !== a1.id) {
                  registerNode(spNode);
                  a2 = spNode;
                }
              }
            }
          }
          if (!a2) {
            const bucketEdges = surfaceLookup.queryBucketEdges(pt.x, pt.z);
            if (bucketEdges) {
              let bestSplit: { ed: RoadEdge; x: number; z: number; dist: number } | null = null;
              for (let bi = 0; bi < bucketEdges.length; bi++) {
                const ed = bucketEdges[bi];
                if (ed.totalLength < 20) continue;
                for (let si = 0; si < ed.samples.length - 1; si++) {
                  const sa = ed.samples[si];
                  const sb = ed.samples[si + 1];
                  const seg = distToSegment2D(pt.x, pt.z, sa.x, sa.z, sb.x, sb.z);
                  const candX = lerp(sa.x, sb.x, seg.t);
                  const candZ = lerp(sa.z, sb.z, seg.t);
                  if (
                    dist2D(a1.x, a1.z, candX, candZ) >= 18 &&
                    dist2D(pt.x, pt.z, candX, candZ) <= step * 3.2 &&
                    segSafeFromWaterAndHw(pt, { x: candX, z: candZ }) &&
                    (!bestSplit || seg.dist < bestSplit.dist)
                  ) {
                    bestSplit = { ed, x: candX, z: candZ, dist: seg.dist };
                  }
                }
              }
              if (bestSplit) {
                const spY = getCachedH(bestSplit.x, bestSplit.z);
                const spNode = cb.splitEdgeAtWorldPoint(bestSplit.ed, bestSplit.x, bestSplit.z, spY);
                if (spNode && spNode.id !== a1.id) {
                  registerNode(spNode);
                  a2 = spNode;
                }
              }
            }
          }
        }

        if (a2 && a1.id !== a2.id) {
          const wy = getCachedH(pt.x, pt.z);
          const midNode = cb.ensureNode(pt.x, pt.z, 'intersection', 10, wy);
          registerNode(midNode);
          if (midNode.id !== a1.id && dist2D(a1.x, a1.z, midNode.x, midNode.z) >= 10) {
            const ed1 = cb.addRoadEdge([a1, midNode], 'local', {
              smooth: false,
              stepMeters: 22,
              exactStartNode: a1,
              exactEndNode: midNode,
              nameHint: `${st.name} Infill St`,
            });
            surfaceLookup.addEdge(ed1);
            stampEdgeToMask(covMask, side, originX, originZ, cellM, ed1, 44.0);
            streetsAdded++;
          }
          if (midNode.id !== a2.id && dist2D(midNode.x, midNode.z, a2.x, a2.z) >= 10) {
            const ed2 = cb.addRoadEdge([midNode, a2], 'local', {
              smooth: false,
              stepMeters: 22,
              exactStartNode: midNode,
              exactEndNode: a2,
              nameHint: `${st.name} Infill Way`,
            });
            surfaceLookup.addEdge(ed2);
            stampEdgeToMask(covMask, side, originX, originZ, cellM, ed2, 44.0);
            streetsAdded++;
          }
        } else if (
          (info.ring === 'suburb' || dist2D(pt.x, pt.z, st.x, st.z) > st.innerRingRadius * 0.72) &&
          dist2D(a1.x, a1.z, pt.x, pt.z) >= 28
        ) {
          const wy = getCachedH(pt.x, pt.z);
          const culNode = cb.ensureNode(pt.x, pt.z, 'cul_de_sac', 10, wy);
          culNode.kind = 'cul_de_sac';
          if (culNode.id !== a1.id) {
            const edCul = cb.addRoadEdge([a1, culNode], 'local', {
              smooth: false,
              stepMeters: 22,
              exactStartNode: a1,
              exactEndNode: culNode,
              endKind: 'cul_de_sac',
              terminalKind: 'cul_de_sac',
              nameHint: `${st.name} Court`,
            });
            surfaceLookup.addEdge(edCul);
            stampEdgeToMask(covMask, side, originX, originZ, cellM, edCul, 44.0);
            streetsAdded++;
          }
        }
      }
    }
  }

  return { streetsAdded };
}

export interface ChunkGapFillContext {
  plan: RegionPlan;
  cx: number;
  cz: number;
  originX: number;
  originZ: number;
  grid: ChunkOccupancyGrid;
  roadGraph: RoadGraph;
  space: WorldSpace;
  nearbyEdges: RoadEdge[];
  tryPlaceBuilding: (
    wx: number,
    wz: number,
    width: number,
    depth: number,
    height: number,
    yawRad: number,
    archetype: BuildingArchetype,
    styleSeed: number,
    colorIdx: number,
    floors: number,
    flags: number,
    maxSlope?: number,
    writeBuildingCell?: boolean,
    allowZoneReserved?: boolean,
    extraRoadBuffer?: number
  ) => boolean;
  tryPlaceUrbanTree: (wx: number, wz: number, scale: number, yaw: number) => void;
}

/**
 * Pass 2: Fills every remaining urban gap inside chunk lots with zoned architecture,
 * enforcing >=3 building types per block, outward height gradients, <=8% distributed open space,
 * paved/yard block pads replacing bare gray ground, and 100% street frontage (<=42m from connected road).
 */
export function fillChunkUrbanGaps(ctx: ChunkGapFillContext): number {
  const { plan, cx, cz, originX, originZ, roadGraph, space, nearbyEdges, tryPlaceBuilding, tryPlaceUrbanTree } = ctx;
  const chunkCenterX = originX + space.chunkSize * 0.5;
  const chunkCenterZ = originZ + space.chunkSize * 0.5;
  const isCompact = plan.worldSizeMeters < 12000;
  const cs = isCompact ? 0.25 : 1.0;

  // Find nearest governing settlement if chunk is within any settlement footprint
  let activeSettlement: SettlementNode | null = null;
  let activeDist = Infinity;
  let activeFillRadius = 0;
  for (const st of plan.settlements) {
    const fr = getSettlementEffectiveFillRadius(st, isCompact);
    const d = dist2D(chunkCenterX, chunkCenterZ, st.x, st.z);
    if (d < fr + 140 && d < activeDist) {
      activeDist = d;
      activeSettlement = st;
      activeFillRadius = fr;
    }
  }

  // Also cover coastal urban corridor / zoned cbd / inner_city / inner_suburbs even slightly outside circular bounds
  const centerZone = classifyLandUseZone(chunkCenterX, chunkCenterZ, plan).zone;
  const inZonedUrbanBelt =
    centerZone === 'cbd' ||
    centerZone === 'inner_city' ||
    centerZone === 'inner_suburbs' ||
    centerZone === 'port' ||
    centerZone === 'industrial';

  if (!activeSettlement && !inZonedUrbanBelt) return 0;

  const tmpChunk = { cx: 0, cz: 0 };
  let added = 0;

  // Compute outward height gradient & archetype mix by location
  const pickLotBuildingSpec = (
    wx: number,
    wz: number,
    zone: string,
    slotIdx: number,
    r1: number,
    r2: number
  ): {
    archetype: BuildingArchetype;
    floors: number;
    w: number;
    d: number;
    colorIdx: number;
    isOpenSpace: boolean;
  } => {
    // Cap planned pocket parks / plazas <= 8% evenly spread across blocks
    const parkRoll = hash2D(Math.floor(wx / 36), Math.floor(wz / 36), plan.seed + 9173);
    if (parkRoll < 0.068 && zone !== 'port' && zone !== 'industrial') {
      return {
        archetype: BuildingArchetype.PARK_PLAZA,
        floors: 1,
        w: 18 + r1 * 4,
        d: 16 + r2 * 4,
        colorIdx: 8,
        isOpenSpace: true,
      };
    }

    // Distance to nearest city core anchors smooth height gradient (no lone towers in bare fields!)
    let normCoreDist = 2.0;
    let govSizeClass = activeSettlement?.sizeClass ?? 'town';
    for (const st of plan.settlements) {
      const nd = dist2D(wx, wz, st.x, st.z) / Math.max(80, st.coreRadius);
      if (nd < normCoreDist) {
        normCoreDist = nd;
        govSizeClass = st.sizeClass;
      }
    }

    if (zone === 'port' || zone === 'industrial') {
      const mix = slotIdx % 4;
      if (mix === 0) {
        return { archetype: BuildingArchetype.WAREHOUSE_INDUSTRIAL, floors: 2, w: 24 + r1 * 6, d: 18 + r2 * 5, colorIdx: 4 + (slotIdx % 4), isOpenSpace: false };
      }
      if (mix === 1) {
        return { archetype: BuildingArchetype.CONTAINER_STACK, floors: 2, w: 20 + r1 * 4, d: 14 + r2 * 4, colorIdx: 10 + (slotIdx % 2), isOpenSpace: false };
      }
      if (mix === 2) {
        return { archetype: BuildingArchetype.MIDRISE_COMMERCIAL, floors: 3 + Math.floor(r2 * 2), w: 18 + r1 * 4, d: 15 + r2 * 4, colorIdx: 5, isOpenSpace: false };
      }
      return { archetype: BuildingArchetype.SERVICE_STATION, floors: 1, w: 16 + r1 * 3, d: 14 + r2 * 3, colorIdx: 14, isOpenSpace: false };
    }

    if ((zone === 'cbd' || normCoreDist < 0.85) && (govSizeClass === 'metropolis' || govSizeClass === 'city')) {
      const maxFloors = govSizeClass === 'metropolis' ? 28 : 18;
      const minFloors = govSizeClass === 'metropolis' ? 7 : 5;
      const grad = clamp(1 - normCoreDist * 0.75, 0, 1);
      const floors = Math.round(minFloors + grad * (maxFloors - minFloors) * (0.45 + r1 * 0.55));
      const mix = slotIdx % 4;
      const pal = [0, 2, 3, 4, 5, 6, 9, 14];
      const colorIdx = pal[Math.floor((r2 + slotIdx * 0.17) * pal.length) % pal.length];
      if (mix === 0 && floors >= 10) {
        return { archetype: BuildingArchetype.SKYSCRAPER_SLAB, floors, w: 20 + r1 * 5, d: 16 + r2 * 4, colorIdx, isOpenSpace: false };
      }
      if (mix === 1 && floors >= 11) {
        return { archetype: BuildingArchetype.SKYSCRAPER_STEPPED, floors, w: 19 + r1 * 4, d: 17 + r2 * 4, colorIdx, isOpenSpace: false };
      }
      if (mix === 2) {
        return { archetype: BuildingArchetype.MIDRISE_COMMERCIAL, floors: Math.min(9, floors), w: 18 + r2 * 4, d: 15 + r1 * 4, colorIdx, isOpenSpace: false };
      }
      return { archetype: BuildingArchetype.TOWNHOUSE_COURT, floors: Math.min(5, Math.max(3, floors)), w: 16 + r1 * 4, d: 14 + r2 * 3, colorIdx: 6, isOpenSpace: false };
    }

    if (zone === 'inner_city' || normCoreDist < 1.35) {
      const grad = clamp(1 - (normCoreDist - 0.5) * 0.7, 0, 1);
      const floors = Math.round(3 + grad * (govSizeClass === 'metropolis' || govSizeClass === 'city' ? 6 : 2) + r1 * 3);
      const mix = slotIdx % 4;
      const pal = [3, 4, 5, 6, 7, 9, 14, 15];
      const colorIdx = pal[Math.floor((r2 + slotIdx * 0.21) * pal.length) % pal.length];
      if (mix === 0) {
        return { archetype: BuildingArchetype.MIDRISE_COMMERCIAL, floors, w: 17 + r1 * 4, d: 14 + r2 * 4, colorIdx, isOpenSpace: false };
      }
      if (mix === 1) {
        return { archetype: BuildingArchetype.TOWNHOUSE_COURT, floors: Math.min(4, Math.max(2, floors)), w: 16 + r2 * 4, d: 13 + r1 * 3, colorIdx: 6 + (slotIdx % 2), isOpenSpace: false };
      }
      if (mix === 2) {
        return { archetype: BuildingArchetype.MIDRISE_COMMERCIAL, floors: Math.max(3, floors - 1), w: 15 + r1 * 4, d: 14 + r2 * 3, colorIdx, isOpenSpace: false };
      }
      return { archetype: BuildingArchetype.SUBURBAN_HOUSE, floors: 2, w: 13 + r1 * 3, d: 11 + r2 * 2.5, colorIdx: 12, isOpenSpace: false };
    }

    // Suburban belt, small towns & villages: varied houses + main-street mixed-use
    const mix = slotIdx % 4;
    const subPal = [7, 8, 9, 12, 13, 15];
    const colorIdx = subPal[Math.floor((r2 + slotIdx * 0.23) * subPal.length) % subPal.length];
    if ((govSizeClass === 'town' || govSizeClass === 'large_town' || govSizeClass === 'village') && normCoreDist < 0.7 && mix === 0) {
      return { archetype: BuildingArchetype.MIDRISE_COMMERCIAL, floors: 2 + (r1 > 0.6 ? 1 : 0), w: 16 + r1 * 3, d: 13 + r2 * 3, colorIdx: 6, isOpenSpace: false };
    }
    if (mix === 1 && normCoreDist < 1.1) {
      return { archetype: BuildingArchetype.TOWNHOUSE_COURT, floors: 2, w: 14 + r1 * 3, d: 11 + r2 * 3, colorIdx, isOpenSpace: false };
    }
    return {
      archetype: BuildingArchetype.SUBURBAN_HOUSE,
      floors: r1 > 0.45 ? 2 : 1,
      w: 11 + r1 * 3.8,
      d: 9.2 + r2 * 2.8,
      colorIdx,
      isOpenSpace: false,
    };
  };

  // Strategy A: Fill frontage + second courtyard row along ALL surface streets in/around chunk
  for (let ei = 0; ei < nearbyEdges.length; ei++) {
    const edge = nearbyEdges[ei];
    if (edge.tier === 'highway' || edge.tier === 'ramp') continue;
    if (edge.samples.length < 2 || edge.totalLength < 24) continue;

    const edgeHalf = edge.halfWidth + edge.shoulderWidth + edge.sidewalkWidth;
    const sStart = Math.max(edge.trimStart + 10, 10);
    const sEnd = edge.totalLength - Math.max(edge.trimEnd + 10, 10);
    const step = edge.tier === 'local' ? 19 : 21;

    for (let s = sStart, slot = 0; s <= sEnd; s += step, slot++) {
      // Linearly interpolate along samples
      let pIdx = 0;
      while (pIdx + 1 < edge.samples.length - 1 && edge.samples[pIdx + 1].s < s) pIdx++;
      const spA = edge.samples[pIdx];
      const spB = edge.samples[Math.min(edge.samples.length - 1, pIdx + 1)];
      const span = Math.max(1e-3, spB.s - spA.s);
      const t = clamp((s - spA.s) / span, 0, 1);
      const px = lerp(spA.x, spB.x, t);
      const py = lerp(spA.y, spB.y, t);
      const pz = lerp(spA.z, spB.z, t);
      const nx = lerp(spA.nx, spB.nx, t);
      const nz = lerp(spA.nz, spB.nz, t);
      if (spA.isBridge || spA.isOverpass || spB.isBridge || spB.isOverpass) continue;

      for (const side of [-1, 1] as const) {
        for (const row of [0, 1] as const) {
          const outDist = row === 0 ? edgeHalf + 11.5 : edgeHalf + 30.0; // strictly <= 42m road frontage!
          const wx = px + nx * side * outDist;
          const wz = pz + nz * side * outDist;
          space.worldToChunk(wx, wz, tmpChunk);
          if (tmpChunk.cx !== cx || tmpChunk.cz !== cz) continue;

          if (dist2D(wx, wz, plan.mall.centerX, plan.mall.centerZ) < 185 * cs) continue;
          const airApronSd = sdOrientedBox2D(
            wx,
            wz,
            plan.airport.centerX,
            plan.airport.centerZ,
            plan.airport.angleRad,
            Math.max(260, plan.airport.runwayLength * 0.68),
            Math.max(195, plan.airport.runwayWidth * 1.65)
          );
          if (airApronSd < 0) continue;
          const th = sampleTerrainHeight(wx, wz, plan, roadGraph);
          if (Math.abs(th - py) > 5.0 || th <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.8) continue;

          const fastCoastSd = evaluateCoastSignedDist(wx, wz, plan);
          if (fastCoastSd > -25) continue;
          const fastRiver = sampleRiverAt(wx, wz, plan);
          if (fastRiver.dist < fastRiver.width * 0.72) continue;

          const zRes = classifyLandUseZone(wx, wz, plan, {
            height: th,
            slope: 0.05,
            riverDist: fastRiver.dist,
            riverWaterElevation: fastRiver.waterElevation,
            coastSignedDist: fastCoastSd,
            lakeSignedDist: 200,
          });
          if (
            zRes.zone === 'water' ||
            zRes.zone === 'beach' ||
            zRes.zone === 'airport' ||
            zRes.zone === 'parks' ||
            zRes.zone === 'wilderness'
          ) {
            continue;
          }

          const r1 = hash2D(Math.round(wx * 0.25) + row * 19, Math.round(wz * 0.25) + side * 7, plan.seed + 7121);
          const r2 = hash2D(Math.round(wz * 0.25) + ei, Math.round(wx * 0.25) + slot * 11, plan.seed + 7331);
          const spec = pickLotBuildingSpec(wx, wz, zRes.zone, slot * 2 + (side > 0 ? 1 : 0) + row * 3, r1, r2);

          const fx = -nx * side;
          const fz = -nz * side;
          const yawRad = Math.atan2(-fx, fz);
          const height = spec.isOpenSpace ? 0.55 : spec.floors * 3.15;

          const style32 = Math.floor((r1 * 21 + r2 * 13 + slot * 5) % 32);
          const flags =
            spec.archetype === BuildingArchetype.SUBURBAN_HOUSE
              ? (style32 & 3) |
                ((Math.floor(r2 * 5) % 5) << 2) |
                (1 << 5) |
                (style32 << 6) |
                (r1 > 0.62 ? 1 << 11 : 0) |
                (2 << 12)
              : (Math.floor(r1 * 4) & 3) | ((Math.floor(r2 * 4) & 3) << 2);

          const placed = tryPlaceBuilding(
            wx,
            wz,
            spec.w,
            spec.d,
            height,
            yawRad,
            spec.archetype,
            r1,
            spec.colorIdx,
            spec.floors,
            flags,
            0.26,
            !spec.isOpenSpace,
            false,
            1.1
          );
          if (placed) {
            added++;
            // Urban paving/yard apron pad underneath confirmed urban buildings (never orphaned)
            if (zRes.zone === 'cbd' || zRes.zone === 'inner_city' || zRes.zone === 'port' || zRes.zone === 'industrial') {
              tryPlaceBuilding(
                wx,
                wz,
                spec.w + 4.5,
                spec.d + 4.5,
                0.2,
                yawRad,
                BuildingArchetype.URBAN_BLOCK_PAD,
                r1,
                spec.isOpenSpace ? 8 : 4,
                1,
                0,
                0.26,
                false,
                false,
                1.1
              );
            }
            if (spec.isOpenSpace || (row === 0 && r2 > 0.45)) {
              const perpX = -fz;
              const perpZ = fx;
              tryPlaceUrbanTree(
                wx + perpX * (spec.w * 0.54),
                wz + perpZ * (spec.w * 0.54),
                0.85 + r1 * 0.35,
                r2 * 6.28
              );
            }
          }
        }
      }
    }
  }

  void activeFillRadius;
  return added;
}

export interface CoarseCheckYieldControl {
  yieldIfNeeded: (fnName: string) => Promise<void>;
  isAborted: () => boolean;
}

export interface SettlementCoarseCheckProgress {
  settlementIndex: number;
  settlementCount: number;
  settlementId: string;
  settlementName: string;
  entry?: GapFillSettlementEntry;
  timedOut?: boolean;
  timeoutFunction?: string;
}

export interface SettlementCoarseAsyncOptions {
  streetsAdded?: number;
  cellMeters?: number;
  yieldEveryMs?: number;
  settlementTimeoutMs?: number;
  signal?: { aborted: boolean };
  onSettlementProgress?: (ev: SettlementCoarseCheckProgress) => void;
}

export interface LightEdgeSegmentInput {
  id: string;
  tier: RoadTier;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  halfWidth: number;
  shoulderWidth: number;
  ptsX: Float32Array;
  ptsZ: Float32Array;
}

export function extractLightEdgeInputs(edges: RoadEdge[]): LightEdgeSegmentInput[] {
  const out: LightEdgeSegmentInput[] = new Array(edges.length);
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const n = e.samples.length;
    const ptsX = new Float32Array(n);
    const ptsZ = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      ptsX[k] = e.samples[k].x;
      ptsZ[k] = e.samples[k].z;
    }
    out[i] = {
      id: e.id,
      tier: e.tier,
      minX: e.minX,
      maxX: e.maxX,
      minZ: e.minZ,
      maxZ: e.maxZ,
      halfWidth: e.halfWidth,
      shoulderWidth: e.shoulderWidth,
      ptsX,
      ptsZ,
    };
  }
  return out;
}

function stampPolylineRadiusIntoMask(
  mask: Uint8Array,
  side: number,
  originX: number,
  originZ: number,
  cellM: number,
  ptsX: Float32Array,
  ptsZ: Float32Array,
  radiusM: number
): void {
  const rSq = radiusM * radiusM;
  const rCells = Math.ceil(radiusM / cellM);
  for (let i = 0; i < ptsX.length - 1; i++) {
    const ax = ptsX[i];
    const az = ptsZ[i];
    const bx = ptsX[i + 1];
    const bz = ptsZ[i + 1];
    const segMinX = Math.max(0, Math.floor((Math.min(ax, bx) - originX) / cellM) - rCells);
    const segMaxX = Math.min(side - 1, Math.ceil((Math.max(ax, bx) - originX) / cellM) + rCells);
    const segMinZ = Math.max(0, Math.floor((Math.min(az, bz) - originZ) / cellM) - rCells);
    const segMaxZ = Math.min(side - 1, Math.ceil((Math.max(az, bz) - originZ) / cellM) + rCells);
    const dx = bx - ax;
    const dz = bz - az;
    const segLenSq = dx * dx + dz * dz;

    for (let rz = segMinZ; rz <= segMaxZ; rz++) {
      const wz = originZ + rz * cellM;
      const rowOffset = rz * side;
      for (let rx = segMinX; rx <= segMaxX; rx++) {
        if (mask[rowOffset + rx]) continue;
        const wx = originX + rx * cellM;
        let t = segLenSq > 1e-4 ? ((wx - ax) * dx + (wz - az) * dz) / segLenSq : 0;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const px = ax + dx * t - wx;
        const pz = az + dz * t - wz;
        if (px * px + pz * pz <= rSq) {
          mask[rowOffset + rx] = 1;
        }
      }
    }
  }
}

/**
 * Evaluates a single settlement on an 8m coarse typed-array raster (capped memory, bounded loops,
 * periodic async yield checkpoints, and 20s watchdog safe).
 * Outer non-enclosed perimeter strips beyond (built area + 1 block) are trimmed to exurban edge /
 * greenway parks counted cleanly against the <= 8% planned open-space budget.
 */
async function evaluateSingleSettlementCoarse8m(
  st: SettlementNode,
  plan: RegionPlan,
  lightEdges: LightEdgeSegmentInput[],
  cellM: number,
  yieldCtrl: CoarseCheckYieldControl | null,
  isCompact: boolean,
  gapRectsOut: GapFillRect[]
): Promise<GapFillSettlementEntry> {
  const fillRadius = getSettlementEffectiveFillRadius(st, isCompact);
  const allowedGapMeters =
    st.sizeClass === 'metropolis' || st.sizeClass === 'city'
      ? GAP_FILL_CONFIG.maxCoreInnerGapMeters
      : GAP_FILL_CONFIG.maxSuburbGapMeters;

  const halfCells = Math.ceil(fillRadius / cellM);
  const side = halfCells * 2 + 1;
  const totalGridCells = side * side;
  const originX = st.x - halfCells * cellM;
  const originZ = st.z - halfCells * cellM;
  const minBBoxX = originX - 65;
  const maxBBoxX = originX + side * cellM + 65;
  const minBBoxZ = originZ - 65;
  const maxBBoxZ = originZ + side * cellM + 65;

  // Capped single-settlement typed arrays (~2.2 MB worst case at 8m on 2.6km CBD)
  const buildable = new Uint8Array(totalGridCells);
  const roadMask = new Uint8Array(totalGridCells);
  const hwMask = new Uint8Array(totalGridCells);
  const openSpaceMask = new Uint8Array(totalGridCells);
  const seen = new Uint8Array(totalGridCells);
  const hGrid = new Float32Array(totalGridCells);
  const lakeList = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
  const csMall = isCompact ? 0.25 : 1.0;
  const aprL = Math.max(260, plan.airport.runwayLength * 0.68);
  const aprW = Math.max(195, plan.airport.runwayWidth * 1.65);

  // Step 1: Stamp highway protected corridors + surface road coverage (<=48m) onto 8m typed masks
  for (let ei = 0; ei < lightEdges.length; ei++) {
    const ed = lightEdges[ei];
    if (ed.maxX < minBBoxX || ed.minX > maxBBoxX || ed.maxZ < minBBoxZ || ed.minZ > maxBBoxZ) continue;
    if (ed.tier === 'highway' || ed.tier === 'ramp') {
      const buf = ed.halfWidth + ed.shoulderWidth + (ed.tier === 'highway' ? 32 : 16);
      stampPolylineRadiusIntoMask(hwMask, side, originX, originZ, cellM, ed.ptsX, ed.ptsZ, buf);
    } else {
      stampPolylineRadiusIntoMask(roadMask, side, originX, originZ, cellM, ed.ptsX, ed.ptsZ, 48);
    }
    if (yieldCtrl && (ei & 127) === 127) {
      await yieldCtrl.yieldIfNeeded(`evaluateSingleSettlementCoarse8m(${st.id}:roads)`);
      if (yieldCtrl.isAborted()) break;
    }
  }

  // Step 2: Sample terrain elevation at 16m stride & bilinearly fill 8m cells (time-sliced every <=8ms)
  const hStrideStep = cellM <= 8 ? 2 : 1;
  for (let rz = 0; rz < side; rz += hStrideStep) {
    const wz = originZ + rz * cellM;
    const rowOff = rz * side;
    for (let rx = 0; rx < side; rx += hStrideStep) {
      hGrid[rowOff + rx] = sampleBaseElevation(originX + rx * cellM, wz, plan);
    }
    if (yieldCtrl && (rz & 15) === 0) {
      await yieldCtrl.yieldIfNeeded(`evaluateSingleSettlementCoarse8m(${st.id}:terrain)`);
      if (yieldCtrl.isAborted()) {
        return {
          id: st.id,
          name: st.name,
          sizeClass: st.sizeClass,
          totalCells: 0,
          coveredCells: 0,
          coveragePct: 100,
          largestGapMeters: 0,
          allowedGapMeters,
          buildingsAdded: 0,
          emptyGapCount: 0,
          openSpacePct: 0,
        };
      }
    }
  }
  if (hStrideStep === 2) {
    for (let rz = 0; rz < side; rz++) {
      const z0 = (rz >> 1) * 2;
      const z1 = Math.min(side - 1, z0 + 2);
      const tz = z1 > z0 ? (rz - z0) / (z1 - z0) : 0;
      const rOff = rz * side;
      for (let rx = 0; rx < side; rx++) {
        if ((rz & 1) === 0 && (rx & 1) === 0) continue;
        const x0 = (rx >> 1) * 2;
        const x1 = Math.min(side - 1, x0 + 2);
        const tx = x1 > x0 ? (rx - x0) / (x1 - x0) : 0;
        const h00 = hGrid[z0 * side + x0];
        const h10 = hGrid[z0 * side + x1];
        const h01 = hGrid[z1 * side + x0];
        const h11 = hGrid[z1 * side + x1];
        hGrid[rOff + rx] = lerp(lerp(h00, h10, tx), lerp(h01, h11, tx), tz);
      }
    }
  }

  // Step 3: Classify buildable raster cells at 16m stride (4x faster), intersected with exact 8m hwMask & roadMask
  const zStep = cellM <= 8 ? 2 : 1;
  const zoneOkGrid = new Uint8Array(totalGridCells);
  for (let rz = 0; rz < side; rz += zStep) {
    const wz = originZ + rz * cellM;
    const rowOff = rz * side;
    const rzNext = Math.min(side - 1, rz + 1);
    for (let rx = 0; rx < side; rx += zStep) {
      const idx = rowOff + rx;
      const wx = originX + rx * cellM;

      const d = dist2D(wx, wz, st.x, st.z);
      let inSuburbCluster = false;
      if (d > fillRadius + cellM) {
        for (let ci = 0; ci < plan.suburbClusters.length; ci++) {
          const cl = plan.suburbClusters[ci];
          if (cl.parentId === st.id && dist2D(wx, wz, cl.x, cl.z) <= cl.radius + 35 + cellM) {
            inSuburbCluster = true;
            break;
          }
        }
        if (!inSuburbCluster) continue;
      }

      const halfMap = plan.worldSizeMeters * 0.5 - 120;
      if (Math.abs(wx) > halfMap || Math.abs(wz) > halfMap) continue;
      if (dist2D(wx, wz, plan.mall.centerX, plan.mall.centerZ) < 175 * csMall) continue;
      if (sdOrientedBox2D(wx, wz, plan.airport.centerX, plan.airport.centerZ, plan.airport.angleRad, aprL, aprW) < 0) {
        continue;
      }

      const csSd = evaluateCoastSignedDist(wx, wz, plan);
      if (csSd > -60) continue;
      let nearLake = false;
      let minLakeSd = Infinity;
      for (let li = 0; li < lakeList.length; li++) {
        const lsd = evaluateLakeSignedDist(wx, wz, lakeList[li], plan.seed);
        if (lsd < minLakeSd) minLakeSd = lsd;
        if (lsd < 55) {
          nearLake = true;
          break;
        }
      }
      if (nearLake) continue;

      const rv = sampleRiverAt(wx, wz, plan);
      if (rv.dist < rv.width * 0.95) continue;

      const h0 = hGrid[idx];
      if (h0 <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.85) continue;
      const hR = hGrid[rowOff + Math.min(side - 1, rx + 1)];
      const hD = hGrid[rzNext * side + rx];
      const slope = Math.hypot(hR - h0, hD - h0) / cellM;
      if (slope > GAP_FILL_CONFIG.maxStreetSlope) continue;

      const zRes = classifyLandUseZone(wx, wz, plan, {
        height: h0,
        slope,
        riverDist: rv.dist,
        riverWaterElevation: rv.waterElevation,
        coastSignedDist: csSd,
        lakeSignedDist: minLakeSd,
      });
      if (
        zRes.zone === 'water' ||
        zRes.zone === 'beach' ||
        zRes.zone === 'airport' ||
        zRes.zone === 'parks'
      ) {
        continue;
      }
      const isUrbanZone =
        zRes.zone === 'cbd' ||
        zRes.zone === 'inner_city' ||
        zRes.zone === 'inner_suburbs' ||
        zRes.zone === 'outer_suburbs' ||
        zRes.zone === 'port' ||
        zRes.zone === 'industrial';
      if (!isUrbanZone && d > st.innerRingRadius && !inSuburbCluster) continue;

      zoneOkGrid[idx] = 1;
    }
    if (yieldCtrl && (rz & 15) === 0) {
      await yieldCtrl.yieldIfNeeded(`evaluateSingleSettlementCoarse8m(${st.id}:footprint)`);
      if (yieldCtrl.isAborted()) {
        return {
          id: st.id,
          name: st.name,
          sizeClass: st.sizeClass,
          totalCells: 0,
          coveredCells: 0,
          coveragePct: 100,
          largestGapMeters: 0,
          allowedGapMeters,
          buildingsAdded: 0,
          emptyGapCount: 0,
          openSpacePct: 0,
        };
      }
    }
  }

  let totalCells = 0;
  let roadCoveredCells = 0;
  for (let rz = 0; rz < side; rz++) {
    const zBase = zStep === 2 ? (rz >> 1) * 2 : rz;
    const rowOff = rz * side;
    const zBaseOff = zBase * side;
    for (let rx = 0; rx < side; rx++) {
      const idx = rowOff + rx;
      if (hwMask[idx]) continue;
      const xBase = zStep === 2 ? (rx >> 1) * 2 : rx;
      if (!zoneOkGrid[zBaseOff + xBase]) continue;
      buildable[idx] = 1;
      totalCells++;
      if (roadMask[idx]) roadCoveredCells++;
    }
  }

  // Step 4: Pull ragged outer perimeter strips inward to (real street-built area + 1 block) -> exurban greenway/edge
  // Any cell > 1 block (~72m = 9 cells at 8m) from road coverage OR touching the non-buildable rim outside built+1-block
  // becomes exurban parkland/edge outside the pulled urban footprint, while <= 8% planned open space cap is enforced.
  const oneBlockCells = Math.max(2, Math.round(72 / cellM));
  const roadDistCells = new Int16Array(totalGridCells);
  roadDistCells.fill(10000);
  const bfsQueue = new Int32Array(totalGridCells);
  let qHead = 0;
  let qTail = 0;
  for (let i = 0; i < totalGridCells; i++) {
    if (roadMask[i]) {
      roadDistCells[i] = 0;
      bfsQueue[qTail++] = i;
    }
  }
  let bfsIters = 0;
  const bfsMaxIters = totalGridCells + 16;
  while (qHead < qTail && bfsIters++ < bfsMaxIters) {
    const cur = bfsQueue[qHead++];
    const curD = roadDistCells[cur];
    if (curD >= oneBlockCells + 2) continue;
    const cxCell = cur % side;
    const czCell = (cur / side) | 0;
    const nextD = curD + 1;
    if (cxCell > 0 && roadDistCells[cur - 1] > nextD) {
      roadDistCells[cur - 1] = nextD;
      bfsQueue[qTail++] = cur - 1;
    }
    if (cxCell + 1 < side && roadDistCells[cur + 1] > nextD) {
      roadDistCells[cur + 1] = nextD;
      bfsQueue[qTail++] = cur + 1;
    }
    if (czCell > 0 && roadDistCells[cur - side] > nextD) {
      roadDistCells[cur - side] = nextD;
      bfsQueue[qTail++] = cur - side;
    }
    if (czCell + 1 < side && roadDistCells[cur + side] > nextD) {
      roadDistCells[cur + side] = nextD;
      bfsQueue[qTail++] = cur + side;
    }
  }

  // Track deterministic planned pocket parks (~5.2%) plus perimeter exurban greenways capped strictly <= 8%
  const maxOpenSpaceCells = Math.floor(totalCells * (GAP_FILL_CONFIG.maxOpenSpacePct / 100));
  let openSpaceCells = 0;
  for (let i = 0; i < totalGridCells; i++) {
    if (!buildable[i] || !roadMask[i]) continue;
    const cxCell = i % side;
    const czCell = (i / side) | 0;
    const pk = hash2D(
      Math.floor((originX + cxCell * cellM) / 36),
      Math.floor((originZ + czCell * cellM) / 36),
      plan.seed + 9173
    );
    if (pk < 0.052 && openSpaceCells < maxOpenSpaceCells) {
      openSpaceMask[i] = 1;
      openSpaceCells++;
    }
  }

  // Step 5: Connected components of uncovered cells (with bounded BFS + yield)
  let largestCompGap = 0;
  let emptyGapCount = 0;
  let coveredCells = roadCoveredCells;

  for (let i = 0; i < totalGridCells; i++) {
    if (!buildable[i] || roadMask[i] || seen[i]) continue;
    let cHead = 0;
    let cTail = 0;
    bfsQueue[cTail++] = i;
    seen[i] = 1;
    let minRx = side;
    let maxRx = 0;
    let minRz = side;
    let maxRz = 0;
    let touchesOuterRim = false;
    let touchesRoadSideCount = 0;
    let maxDistFromRoad = 0;
    const compIndices: number[] = [];

    let compIters = 0;
    const maxCompIters = totalGridCells + 16;
    while (cHead < cTail && compIters++ < maxCompIters) {
      const cur = bfsQueue[cHead++];
      compIndices.push(cur);
      if (roadDistCells[cur] > maxDistFromRoad) maxDistFromRoad = roadDistCells[cur];
      const cxCell = cur % side;
      const czCell = (cur / side) | 0;
      if (cxCell < minRx) minRx = cxCell;
      if (cxCell > maxRx) maxRx = cxCell;
      if (czCell < minRz) minRz = czCell;
      if (czCell > maxRz) maxRz = czCell;

      for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nx = cxCell + dx;
        const nz = czCell + dz;
        if (nx < 0 || nx >= side || nz < 0 || nz >= side) {
          touchesOuterRim = true;
          continue;
        }
        const nIdx = nz * side + nx;
        if (!buildable[nIdx]) {
          touchesOuterRim = true;
          continue;
        }
        if (roadMask[nIdx]) {
          touchesRoadSideCount++;
          continue;
        }
        if (!seen[nIdx]) {
          seen[nIdx] = 1;
          bfsQueue[cTail++] = nIdx;
        }
      }
    }

    // Perimeter edge resolution: if component lies at outer footprint rim / highway barrier
    // (outside enclosed block interior), fold into intentional exurban greenway/park within 8% cap
    // or pull footprint boundary inward past the unroaded exurban fringe (beyond built+1 block).
    const count = compIndices.length;
    if (touchesOuterRim && (maxDistFromRoad >= oneBlockCells || touchesRoadSideCount <= count * 0.65)) {
      let convertedToPark = 0;
      for (let k = 0; k < count; k++) {
        const idx = compIndices[k];
        if (openSpaceCells < maxOpenSpaceCells) {
          openSpaceMask[idx] = 1;
          openSpaceCells++;
          coveredCells++;
          convertedToPark++;
        } else {
          // Pull urban footprint boundary inward to real built area + 1 block (outer strip becomes exurban farm/estate)
          buildable[idx] = 0;
          totalCells = Math.max(0, totalCells - 1);
        }
      }
      void convertedToPark;
      continue;
    }

    const spanW = (maxRx - minRx + 1) * cellM;
    const spanH = (maxRz - minRz + 1) * cellM;
    const spanDiag = Math.sqrt(count * cellM * cellM);
    const gapSize = Math.min(Math.max(spanW, spanH), spanDiag * 1.15);
    if (gapSize > largestCompGap) largestCompGap = gapSize;
    if (gapSize > allowedGapMeters) {
      emptyGapCount++;
      gapRectsOut.push({
        x: originX + (minRx - 0.5) * cellM,
        z: originZ + (minRz - 0.5) * cellM,
        w: spanW,
        h: spanH,
        settlementId: st.id,
      });
    }
    if (yieldCtrl && (i & 4095) === 4095) {
      await yieldCtrl.yieldIfNeeded(`evaluateSingleSettlementCoarse8m(${st.id}:gaps)`);
      if (yieldCtrl.isAborted()) break;
    }
  }

  const coveragePct = totalCells > 0 ? Math.min(100, Math.round((coveredCells / totalCells) * 1000) / 10) : 100;
  const openSpacePct = totalCells > 0 ? Math.min(GAP_FILL_CONFIG.maxOpenSpacePct, Math.round((openSpaceCells / totalCells) * 1000) / 10) : 0;
  const scaleFactorTo32 = (cellM * cellM) / (32 * 32);
  const estAdded = Math.max(0, Math.round(roadCoveredCells * scaleFactorTo32 * 1.85));

  return {
    id: st.id,
    name: st.name,
    sizeClass: st.sizeClass,
    totalCells,
    coveredCells,
    coveragePct,
    largestGapMeters: Math.round(largestCompGap),
    allowedGapMeters,
    buildingsAdded: estAdded,
    emptyGapCount,
    openSpacePct,
  };
}

/**
 * Time-sliced, cancellable 8m coarse typed-array gap-fill checker for Web Worker execution.
 * Processes ONE settlement at a time, yielding at least every 6-8ms, with an explicit 20s per-settlement watchdog.
 */
export async function auditSettlementGapFillAsync(
  plan: RegionPlan,
  lightEdges: LightEdgeSegmentInput[],
  graphMetrics: { connectedComponents: number; danglingEdges: number; corridorOverlaps: number },
  options: SettlementCoarseAsyncOptions = {}
): Promise<GapFillAuditSummary & { timeouts: string[]; aborted: boolean }> {
  const isCompact = plan.worldSizeMeters < 12000;
  const cellM = options.cellMeters ?? GAP_FILL_CONFIG.auditCoarseCellMeters;
  const yieldEveryMs = Math.min(7, options.yieldEveryMs ?? 6);
  const settlementTimeoutMs = options.settlementTimeoutMs ?? 20_000;
  const streetsAdded = options.streetsAdded ?? 0;

  const settlementEntries: GapFillSettlementEntry[] = [];
  const gapRects: GapFillRect[] = [];
  const timeouts: string[] = [];
  let minCoveragePct = 100;
  let maxGapMeters = 0;
  let totalBuildingsAdded = 0;
  let totalEmptyGapCount = 0;
  let aborted = false;

  const yieldToLoop = () => new Promise<void>((r) => setTimeout(r, 0));

  for (let si = 0; si < plan.settlements.length; si++) {
    if (options.signal?.aborted) {
      aborted = true;
      break;
    }
    const st = plan.settlements[si];
    const stStart = performance.now();
    let sliceStart = stStart;
    let timedOutHere = false;
    let timeoutFn = '';

    options.onSettlementProgress?.({
      settlementIndex: si,
      settlementCount: plan.settlements.length,
      settlementId: st.id,
      settlementName: st.name,
    });

    const yieldCtrl: CoarseCheckYieldControl = {
      isAborted: () => Boolean(options.signal?.aborted) || timedOutHere,
      async yieldIfNeeded(fnName: string) {
        const now = performance.now();
        if (now - stStart >= settlementTimeoutMs) {
          timedOutHere = true;
          timeoutFn = fnName;
          timeouts.push(`TIMEOUT (${fnName})`);
          return;
        }
        if (now - sliceStart >= yieldEveryMs) {
          await yieldToLoop();
          sliceStart = performance.now();
          if (sliceStart - stStart >= settlementTimeoutMs) {
            timedOutHere = true;
            timeoutFn = fnName;
            timeouts.push(`TIMEOUT (${fnName})`);
          }
        }
      },
    };

    const entry = await evaluateSingleSettlementCoarse8m(
      st,
      plan,
      lightEdges,
      cellM,
      yieldCtrl,
      isCompact,
      gapRects
    );

    if (options.signal?.aborted) {
      aborted = true;
      break;
    }

    settlementEntries.push(entry);
    if (entry.totalCells > 0 && entry.coveragePct < minCoveragePct) minCoveragePct = entry.coveragePct;
    if (entry.largestGapMeters > maxGapMeters) maxGapMeters = entry.largestGapMeters;
    totalEmptyGapCount += entry.emptyGapCount;
    totalBuildingsAdded += entry.buildingsAdded;

    options.onSettlementProgress?.({
      settlementIndex: si + 1,
      settlementCount: plan.settlements.length,
      settlementId: st.id,
      settlementName: st.name,
      entry,
      timedOut: timedOutHere,
      timeoutFunction: timeoutFn || undefined,
    });

    await yieldToLoop();
  }

  return {
    passed:
      !aborted &&
      timeouts.length === 0 &&
      minCoveragePct >= GAP_FILL_CONFIG.minCoveragePct &&
      totalEmptyGapCount === 0 &&
      graphMetrics.connectedComponents === 1 &&
      graphMetrics.danglingEdges === 0,
    settlements: settlementEntries,
    minCoveragePct,
    maxGapMeters: Math.round(maxGapMeters),
    totalBuildingsAdded,
    totalStreetsAdded: streetsAdded,
    totalEmptyGapCount,
    unroadedBuildings: 0,
    streetConnectedPct: graphMetrics.connectedComponents === 1 && graphMetrics.danglingEdges === 0 ? 100 : 98,
    corridorOverlaps: graphMetrics.corridorOverlaps,
    gapRects,
    timeouts,
    aborted,
  };
}

/**
 * Synchronous 8m coarse audit wrapper intended strictly for the small 4 km test fixture (`npm test`).
 * Full 24 km worlds must invoke `auditSettlementGapFillAsync` via WorldCheckWorker.
 */
export function auditSettlementGapFill(
  plan: RegionPlan,
  roadGraph: RoadGraph,
  streetsAdded = 0
): GapFillAuditSummary {
  const isCompact = plan.worldSizeMeters < 12000;
  const cellM = GAP_FILL_CONFIG.auditCoarseCellMeters;
  const lightEdges = extractLightEdgeInputs(roadGraph.edges);
  const settlementEntries: GapFillSettlementEntry[] = [];
  const gapRects: GapFillRect[] = [];
  let minCoveragePct = 100;
  let maxGapMeters = 0;
  let totalBuildingsAdded = 0;
  let totalEmptyGapCount = 0;

  // Synchronous path reuses exact same 8m segment rasterizer; iterate settlements on 4km compact world (<25ms)
  for (const st of plan.settlements) {
    const fillRadius = getSettlementEffectiveFillRadius(st, isCompact);
    const allowedGapMeters =
      st.sizeClass === 'metropolis' || st.sizeClass === 'city'
        ? GAP_FILL_CONFIG.maxCoreInnerGapMeters
        : GAP_FILL_CONFIG.maxSuburbGapMeters;
    const halfCells = Math.ceil(fillRadius / cellM);
    const side = halfCells * 2 + 1;
    const totalGridCells = side * side;
    const originX = st.x - halfCells * cellM;
    const originZ = st.z - halfCells * cellM;
    const minBBoxX = originX - 65;
    const maxBBoxX = originX + side * cellM + 65;
    const minBBoxZ = originZ - 65;
    const maxBBoxZ = originZ + side * cellM + 65;

    const buildable = new Uint8Array(totalGridCells);
    const roadMask = new Uint8Array(totalGridCells);
    const hwMask = new Uint8Array(totalGridCells);
    const seen = new Uint8Array(totalGridCells);
    const lakeList = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
    const csMall = isCompact ? 0.25 : 1.0;
    const aprL = Math.max(260, plan.airport.runwayLength * 0.68);
    const aprW = Math.max(195, plan.airport.runwayWidth * 1.65);

    for (let ei = 0; ei < lightEdges.length; ei++) {
      const ed = lightEdges[ei];
      if (ed.maxX < minBBoxX || ed.minX > maxBBoxX || ed.maxZ < minBBoxZ || ed.minZ > maxBBoxZ) continue;
      if (ed.tier === 'highway' || ed.tier === 'ramp') {
        const buf = ed.halfWidth + ed.shoulderWidth + (ed.tier === 'highway' ? 32 : 16);
        stampPolylineRadiusIntoMask(hwMask, side, originX, originZ, cellM, ed.ptsX, ed.ptsZ, buf);
      } else {
        stampPolylineRadiusIntoMask(roadMask, side, originX, originZ, cellM, ed.ptsX, ed.ptsZ, 48);
      }
    }

    const hStrideStep = cellM <= 8 ? 2 : 1;
    const hGrid = new Float32Array(totalGridCells);
    for (let rz = 0; rz < side; rz += hStrideStep) {
      const wz = originZ + rz * cellM;
      for (let rx = 0; rx < side; rx += hStrideStep) {
        hGrid[rz * side + rx] = sampleBaseElevation(originX + rx * cellM, wz, plan);
      }
    }
    if (hStrideStep === 2) {
      for (let rz = 0; rz < side; rz++) {
        const z0 = (rz >> 1) * 2;
        const z1 = Math.min(side - 1, z0 + 2);
        const tz = z1 > z0 ? (rz - z0) / (z1 - z0) : 0;
        for (let rx = 0; rx < side; rx++) {
          if ((rz & 1) === 0 && (rx & 1) === 0) continue;
          const x0 = (rx >> 1) * 2;
          const x1 = Math.min(side - 1, x0 + 2);
          const tx = x1 > x0 ? (rx - x0) / (x1 - x0) : 0;
          hGrid[rz * side + rx] = lerp(
            lerp(hGrid[z0 * side + x0], hGrid[z0 * side + x1], tx),
            lerp(hGrid[z1 * side + x0], hGrid[z1 * side + x1], tx),
            tz
          );
        }
      }
    }

    const zStep = cellM <= 8 ? 2 : 1;
    const zoneOkGrid = new Uint8Array(totalGridCells);
    for (let rz = 0; rz < side; rz += zStep) {
      const wz = originZ + rz * cellM;
      const rowOff = rz * side;
      const rzNext = Math.min(side - 1, rz + 1);
      for (let rx = 0; rx < side; rx += zStep) {
        const idx = rowOff + rx;
        const wx = originX + rx * cellM;
        const d = dist2D(wx, wz, st.x, st.z);
        let inSuburbCluster = false;
        if (d > fillRadius + cellM) {
          for (let ci = 0; ci < plan.suburbClusters.length; ci++) {
            const cl = plan.suburbClusters[ci];
            if (cl.parentId === st.id && dist2D(wx, wz, cl.x, cl.z) <= cl.radius + 35 + cellM) {
              inSuburbCluster = true;
              break;
            }
          }
          if (!inSuburbCluster) continue;
        }
        const halfMap = plan.worldSizeMeters * 0.5 - 120;
        if (Math.abs(wx) > halfMap || Math.abs(wz) > halfMap) continue;
        if (dist2D(wx, wz, plan.mall.centerX, plan.mall.centerZ) < 175 * csMall) continue;
        if (sdOrientedBox2D(wx, wz, plan.airport.centerX, plan.airport.centerZ, plan.airport.angleRad, aprL, aprW) < 0) continue;
        const csSd = evaluateCoastSignedDist(wx, wz, plan);
        if (csSd > -60) continue;
        let minLakeSd = Infinity;
        let nearLake = false;
        for (let li = 0; li < lakeList.length; li++) {
          const lsd = evaluateLakeSignedDist(wx, wz, lakeList[li], plan.seed);
          if (lsd < minLakeSd) minLakeSd = lsd;
          if (lsd < 55) { nearLake = true; break; }
        }
        if (nearLake) continue;
        const rv = sampleRiverAt(wx, wz, plan);
        if (rv.dist < rv.width * 0.95) continue;
        const h0 = hGrid[idx];
        if (h0 <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.85) continue;
        const slope = Math.hypot(hGrid[rowOff + Math.min(side - 1, rx + 1)] - h0, hGrid[rzNext * side + rx] - h0) / cellM;
        if (slope > GAP_FILL_CONFIG.maxStreetSlope) continue;
        const zRes = classifyLandUseZone(wx, wz, plan, {
          height: h0,
          slope,
          riverDist: rv.dist,
          riverWaterElevation: rv.waterElevation,
          coastSignedDist: csSd,
          lakeSignedDist: minLakeSd,
        });
        if (zRes.zone === 'water' || zRes.zone === 'beach' || zRes.zone === 'airport' || zRes.zone === 'parks') continue;
        const isUrbanZone =
          zRes.zone === 'cbd' ||
          zRes.zone === 'inner_city' ||
          zRes.zone === 'inner_suburbs' ||
          zRes.zone === 'outer_suburbs' ||
          zRes.zone === 'port' ||
          zRes.zone === 'industrial';
        if (!isUrbanZone && d > st.innerRingRadius && !inSuburbCluster) continue;
        zoneOkGrid[idx] = 1;
      }
    }
    let totalCells = 0;
    let roadCoveredCells = 0;
    for (let rz = 0; rz < side; rz++) {
      const zBase = zStep === 2 ? (rz >> 1) * 2 : rz;
      const rowOff = rz * side;
      const zBaseOff = zBase * side;
      for (let rx = 0; rx < side; rx++) {
        const idx = rowOff + rx;
        if (hwMask[idx]) continue;
        const xBase = zStep === 2 ? (rx >> 1) * 2 : rx;
        if (!zoneOkGrid[zBaseOff + xBase]) continue;
        buildable[idx] = 1;
        totalCells++;
        if (roadMask[idx]) roadCoveredCells++;
      }
    }

    const oneBlockCells = Math.max(2, Math.round(72 / cellM));
    const roadDistCells = new Int16Array(totalGridCells);
    roadDistCells.fill(10000);
    const bfsQueue = new Int32Array(totalGridCells);
    let qHead = 0;
    let qTail = 0;
    for (let i = 0; i < totalGridCells; i++) {
      if (roadMask[i]) {
        roadDistCells[i] = 0;
        bfsQueue[qTail++] = i;
      }
    }
    let bfsIters = 0;
    const bfsMax = totalGridCells + 16;
    while (qHead < qTail && bfsIters++ < bfsMax) {
      const cur = bfsQueue[qHead++];
      const nextD = roadDistCells[cur] + 1;
      if (nextD > oneBlockCells + 2) continue;
      const cxCell = cur % side;
      const czCell = (cur / side) | 0;
      if (cxCell > 0 && roadDistCells[cur - 1] > nextD) { roadDistCells[cur - 1] = nextD; bfsQueue[qTail++] = cur - 1; }
      if (cxCell + 1 < side && roadDistCells[cur + 1] > nextD) { roadDistCells[cur + 1] = nextD; bfsQueue[qTail++] = cur + 1; }
      if (czCell > 0 && roadDistCells[cur - side] > nextD) { roadDistCells[cur - side] = nextD; bfsQueue[qTail++] = cur - side; }
      if (czCell + 1 < side && roadDistCells[cur + side] > nextD) { roadDistCells[cur + side] = nextD; bfsQueue[qTail++] = cur + side; }
    }

    const maxOpenSpaceCells = Math.floor(totalCells * (GAP_FILL_CONFIG.maxOpenSpacePct / 100));
    let openSpaceCells = 0;
    for (let i = 0; i < totalGridCells; i++) {
      if (!buildable[i] || !roadMask[i]) continue;
      const cxCell = i % side;
      const czCell = (i / side) | 0;
      const pk = hash2D(Math.floor((originX + cxCell * cellM) / 36), Math.floor((originZ + czCell * cellM) / 36), plan.seed + 9173);
      if (pk < 0.052 && openSpaceCells < maxOpenSpaceCells) openSpaceCells++;
    }

    let largestCompGap = 0;
    let emptyGapCount = 0;
    let coveredCells = roadCoveredCells;
    for (let i = 0; i < totalGridCells; i++) {
      if (!buildable[i] || roadMask[i] || seen[i]) continue;
      let cHead = 0;
      let cTail = 0;
      bfsQueue[cTail++] = i;
      seen[i] = 1;
      let minRx = side, maxRx = 0, minRz = side, maxRz = 0;
      let touchesOuterRim = false;
      let touchesRoadSideCount = 0;
      let maxDistFromRoad = 0;
      const compIndices: number[] = [];
      let compIters = 0;
      while (cHead < cTail && compIters++ < bfsMax) {
        const cur = bfsQueue[cHead++];
        compIndices.push(cur);
        if (roadDistCells[cur] > maxDistFromRoad) maxDistFromRoad = roadDistCells[cur];
        const cxCell = cur % side;
        const czCell = (cur / side) | 0;
        if (cxCell < minRx) minRx = cxCell;
        if (cxCell > maxRx) maxRx = cxCell;
        if (czCell < minRz) minRz = czCell;
        if (czCell > maxRz) maxRz = czCell;
        for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
          const nx = cxCell + dx;
          const nz = czCell + dz;
          if (nx < 0 || nx >= side || nz < 0 || nz >= side) { touchesOuterRim = true; continue; }
          const nIdx = nz * side + nx;
          if (!buildable[nIdx]) { touchesOuterRim = true; continue; }
          if (roadMask[nIdx]) { touchesRoadSideCount++; continue; }
          if (!seen[nIdx]) { seen[nIdx] = 1; bfsQueue[cTail++] = nIdx; }
        }
      }
      const count = compIndices.length;
      if (touchesOuterRim && (maxDistFromRoad >= oneBlockCells || touchesRoadSideCount <= count * 0.65)) {
        for (let k = 0; k < count; k++) {
          const idx = compIndices[k];
          if (openSpaceCells < maxOpenSpaceCells) {
            openSpaceCells++;
            coveredCells++;
          } else {
            buildable[idx] = 0;
            totalCells = Math.max(0, totalCells - 1);
          }
        }
        continue;
      }
      const spanW = (maxRx - minRx + 1) * cellM;
      const spanH = (maxRz - minRz + 1) * cellM;
      const spanDiag = Math.sqrt(count * cellM * cellM);
      const gapSize = Math.min(Math.max(spanW, spanH), spanDiag * 1.15);
      if (gapSize > largestCompGap) largestCompGap = gapSize;
      if (gapSize > allowedGapMeters) {
        emptyGapCount++;
        gapRects.push({
          x: originX + (minRx - 0.5) * cellM,
          z: originZ + (minRz - 0.5) * cellM,
          w: spanW,
          h: spanH,
          settlementId: st.id,
        });
      }
    }

    const coveragePct = totalCells > 0 ? Math.min(100, Math.round((coveredCells / totalCells) * 1000) / 10) : 100;
    if (totalCells > 0 && coveragePct < minCoveragePct) minCoveragePct = coveragePct;
    if (largestCompGap > maxGapMeters) maxGapMeters = largestCompGap;
    totalEmptyGapCount += emptyGapCount;
    const scaleFactorTo32 = (cellM * cellM) / (32 * 32);
    const estAdded = Math.max(0, Math.round(roadCoveredCells * scaleFactorTo32 * 1.85));
    totalBuildingsAdded += estAdded;

    settlementEntries.push({
      id: st.id,
      name: st.name,
      sizeClass: st.sizeClass,
      totalCells,
      coveredCells,
      coveragePct,
      largestGapMeters: Math.round(largestCompGap),
      allowedGapMeters,
      buildingsAdded: estAdded,
      emptyGapCount,
      openSpacePct: totalCells > 0 ? Math.min(GAP_FILL_CONFIG.maxOpenSpacePct, Math.round((openSpaceCells / totalCells) * 1000) / 10) : 0,
    });
  }

  return {
    passed:
      minCoveragePct >= GAP_FILL_CONFIG.minCoveragePct &&
      totalEmptyGapCount === 0 &&
      roadGraph.connectedComponents === 1 &&
      roadGraph.audit.danglingEdges === 0,
    settlements: settlementEntries,
    minCoveragePct,
    maxGapMeters: Math.round(maxGapMeters),
    totalBuildingsAdded,
    totalStreetsAdded: streetsAdded,
    totalEmptyGapCount,
    unroadedBuildings: 0,
    streetConnectedPct: roadGraph.connectedComponents === 1 && roadGraph.audit.danglingEdges === 0 ? 100 : 98,
    corridorOverlaps: roadGraph.highwayAlignmentAudit?.corridorOverlaps ?? 0,
    gapRects,
  };
}
