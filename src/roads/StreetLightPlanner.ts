import { BuildingArchetype, PACKED_BUILDING_STRIDE } from '../city/BuildingTypes';
import { JUNCTION_SOLVER_CONFIG } from '../config/WorldConfig';
import { WorldSpace } from '../core/WorldSpace';
import { generateChunkPayload } from '../world/ChunkData';
import {
  Point2D,
  clamp,
  dist2D,
  distToSegment2D,
  lerp,
} from '../world/Noise';
import { RegionPlan } from '../world/RegionPlan';
import { sampleTerrainHeight } from '../world/TerrainGenerator';
import {
  evaluateEdgeCrossSectionAtS,
  evaluateEdgeMergeExtrasAtS,
} from './RoadGeometryMath';
import { RoadEdge, RoadGraph } from './RoadGraph';

export type StreetLightStyleId =
  | 'freeway_double'
  | 'arterial_single'
  | 'local_lantern'
  | 'cbd_decorative'
  | 'tunnel_strip'
  | 'bridge_parapet'
  | 'high_mast'
  | 'promenade';

export interface StreetLightStyleSpec {
  id: StreetLightStyleId;
  label: string;
  heightMeters: number;
  armLengthMeters: number;
  spacingMeters: number;
  poleRadiusMeters: number;
  bulbRadiusMeters: number;
  bulbColorHex: number;
  poleColorHex: number;
  emissiveIntensity: number;
  poolRadiusMeters: number;
  haloScaleMeters: number;
  doubleArm: boolean;
  ceilingMounted?: boolean;
}

export const STREET_LIGHT_STYLE_CONFIG: Record<StreetLightStyleId, StreetLightStyleSpec> = {
  freeway_double: {
    id: 'freeway_double',
    label: 'Freeway Double-Arm LED',
    heightMeters: 11.5,
    armLengthMeters: 2.6,
    spacingMeters: 45,
    poleRadiusMeters: 0.26,
    bulbRadiusMeters: 0.42,
    bulbColorHex: 0xe8f3ff,
    poleColorHex: 0x626b75,
    emissiveIntensity: 3.1,
    poolRadiusMeters: 14.5,
    haloScaleMeters: 5.4,
    doubleArm: true,
  },
  arterial_single: {
    id: 'arterial_single',
    label: 'Arterial Single-Arm LED',
    heightMeters: 9.4,
    armLengthMeters: 2.2,
    spacingMeters: 35,
    poleRadiusMeters: 0.21,
    bulbRadiusMeters: 0.36,
    bulbColorHex: 0xffe6bd,
    poleColorHex: 0x525b66,
    emissiveIntensity: 2.7,
    poolRadiusMeters: 12.0,
    haloScaleMeters: 4.4,
    doubleArm: false,
  },
  local_lantern: {
    id: 'local_lantern',
    label: 'Local Post-Top Lantern',
    heightMeters: 5.4,
    armLengthMeters: 0.0,
    spacingMeters: 28,
    poleRadiusMeters: 0.14,
    bulbRadiusMeters: 0.32,
    bulbColorHex: 0xffd185,
    poleColorHex: 0x2f353d,
    emissiveIntensity: 2.4,
    poolRadiusMeters: 8.5,
    haloScaleMeters: 3.3,
    doubleArm: false,
  },
  cbd_decorative: {
    id: 'cbd_decorative',
    label: 'City Center Decorative Lamp',
    heightMeters: 5.6,
    armLengthMeters: 0.65,
    spacingMeters: 24,
    poleRadiusMeters: 0.15,
    bulbRadiusMeters: 0.34,
    bulbColorHex: 0xffdf9e,
    poleColorHex: 0x22272e,
    emissiveIntensity: 2.6,
    poolRadiusMeters: 9.5,
    haloScaleMeters: 3.7,
    doubleArm: false,
  },
  tunnel_strip: {
    id: 'tunnel_strip',
    label: 'Tunnel Ceiling LED Strip',
    heightMeters: 6.0,
    armLengthMeters: 3.6,
    spacingMeters: 22,
    poleRadiusMeters: 0.11,
    bulbRadiusMeters: 0.35,
    bulbColorHex: 0xdff5ff,
    poleColorHex: 0x9aa6b2,
    emissiveIntensity: 3.5,
    poolRadiusMeters: 10.5,
    haloScaleMeters: 4.0,
    doubleArm: false,
    ceilingMounted: true,
  },
  bridge_parapet: {
    id: 'bridge_parapet',
    label: 'Bridge Parapet Lamp',
    heightMeters: 6.4,
    armLengthMeters: 1.4,
    spacingMeters: 32,
    poleRadiusMeters: 0.16,
    bulbRadiusMeters: 0.34,
    bulbColorHex: 0xebf3ff,
    poleColorHex: 0x5c6672,
    emissiveIntensity: 2.8,
    poolRadiusMeters: 11.0,
    haloScaleMeters: 4.1,
    doubleArm: false,
  },
  high_mast: {
    id: 'high_mast',
    label: 'Interchange High-Mast Cluster',
    heightMeters: 27.5,
    armLengthMeters: 2.1,
    spacingMeters: 140,
    poleRadiusMeters: 0.58,
    bulbRadiusMeters: 0.78,
    bulbColorHex: 0xf2f7ff,
    poleColorHex: 0x707985,
    emissiveIntensity: 4.0,
    poolRadiusMeters: 28.0,
    haloScaleMeters: 9.5,
    doubleArm: true,
  },
  promenade: {
    id: 'promenade',
    label: 'Waterfront Promenade Lamp',
    heightMeters: 5.2,
    armLengthMeters: 0.55,
    spacingMeters: 22,
    poleRadiusMeters: 0.14,
    bulbRadiusMeters: 0.33,
    bulbColorHex: 0xffcf7a,
    poleColorHex: 0x26313a,
    emissiveIntensity: 2.8,
    poolRadiusMeters: 9.0,
    haloScaleMeters: 3.6,
    doubleArm: false,
  },
};

export interface PlannedStreetLight {
  id: string;
  style: StreetLightStyleId;
  edgeId: string;
  x: number;
  y: number;
  z: number;
  yawRad: number;
  armDirX: number;
  armDirZ: number;
  headX: number;
  headY: number;
  headZ: number;
  poolY: number;
  staggerPhase: number;
  isMedian: boolean;
}

export interface StreetLightAuditSummary {
  totalLights: number;
  countsByStyle: Record<StreetLightStyleId, number>;
  insideLaneOrGoreViolations: number;
  floatingPoleViolations: number;
  spacingViolations: number;
  allStylesPresent: boolean;
}

function pointInTriangle2D(px: number, pz: number, a: Point2D, b: Point2D, c: Point2D): boolean {
  const s1 = (px - b.x) * (a.z - b.z) - (a.x - b.x) * (pz - b.z);
  const s2 = (px - c.x) * (b.z - c.z) - (b.x - c.x) * (pz - c.z);
  const s3 = (px - a.x) * (c.z - a.z) - (c.x - a.x) * (pz - a.z);
  const hasNeg = s1 < 0 || s2 < 0 || s3 < 0;
  const hasPos = s1 > 0 || s2 > 0 || s3 > 0;
  return !(hasNeg && hasPos);
}

function pointToTriangleDistSq(px: number, pz: number, tri: [Point2D, Point2D, Point2D]): number {
  if (pointInTriangle2D(px, pz, tri[0], tri[1], tri[2])) return 0;
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const a = tri[i];
    const b = tri[(i + 1) % 3];
    const d = distToSegment2D(px, pz, a.x, a.z, b.x, b.z).dist;
    if (d * d < best) best = d * d;
  }
  return best;
}

interface GoreBox {
  tri: [Point2D, Point2D, Point2D];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function buildGoreList(graph: RoadGraph): GoreBox[] {
  const out: GoreBox[] = [];
  const pushTri = (tri: [Point2D, Point2D, Point2D]) => {
    out.push({
      tri,
      minX: Math.min(tri[0].x, tri[1].x, tri[2].x) - 4,
      maxX: Math.max(tri[0].x, tri[1].x, tri[2].x) + 4,
      minZ: Math.min(tri[0].z, tri[1].z, tri[2].z) - 4,
      maxZ: Math.max(tri[0].z, tri[1].z, tri[2].z) + 4,
    });
  };
  for (const edge of graph.edges) {
    if (edge.goreTriangle) pushTri(edge.goreTriangle);
    for (const mz of edge.mergeZones) {
      pushTri(mz.goreTriangle);
    }
  }
  for (const ic of graph.interchanges) {
    for (const tri of ic.gores) pushTri(tri);
  }
  return out;
}

function evalSampleAlongEdge(edge: RoadEdge, sTarget: number) {
  const samples = edge.samples;
  if (samples.length === 0) {
    return {
      x: 0,
      y: 0,
      z: 0,
      nx: 1,
      nz: 0,
      tx: 0,
      tz: 1,
      s: 0,
      isBridge: false,
      isOverpass: false,
      isViaduct: false,
      isTunnel: false,
      layer: 0 as 0 | 1 | 2,
    };
  }
  if (samples.length === 1 || sTarget <= samples[0].s) {
    const a = samples[0];
    const b = samples[Math.min(1, samples.length - 1)];
    const d = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    return {
      x: a.x,
      y: a.y,
      z: a.z,
      nx: a.nx,
      nz: a.nz,
      tx: (b.x - a.x) / d,
      tz: (b.z - a.z) / d,
      s: a.s,
      isBridge: a.isBridge,
      isOverpass: a.isOverpass,
      isViaduct: Boolean(a.isViaduct),
      isTunnel: Boolean(a.isTunnel),
      layer: (a.layer ?? 0) as 0 | 1 | 2,
    };
  }

  let lo = 0;
  let hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].s <= sTarget) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const span = Math.max(1e-4, b.s - a.s);
  const t = clamp((sTarget - a.s) / span, 0, 1);
  const nLen = Math.hypot(lerp(a.nx, b.nx, t), lerp(a.nz, b.nz, t)) || 1;
  const nx = lerp(a.nx, b.nx, t) / nLen;
  const nz = lerp(a.nz, b.nz, t) / nLen;
  const d = Math.hypot(b.x - a.x, b.z - a.z) || 1;

  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    z: lerp(a.z, b.z, t),
    nx,
    nz,
    tx: (b.x - a.x) / d,
    tz: (b.z - a.z) / d,
    s: lerp(a.s, b.s, t),
    isBridge: a.isBridge || b.isBridge,
    isOverpass: a.isOverpass || b.isOverpass,
    isViaduct: Boolean(a.isViaduct || b.isViaduct),
    isTunnel: Boolean(a.isTunnel || b.isTunnel),
    layer: (Math.max(a.layer ?? 0, b.layer ?? 0) as 0 | 1 | 2),
  };
}

function isInMergeZoneOrTaper(edge: RoadEdge, s: number, pad = 6): boolean {
  for (const mz of edge.mergeZones) {
    if (s >= mz.sStart - pad && s <= mz.sEnd + pad) return true;
  }
  return false;
}

function isClearOfOtherEdgesAndGores(
  wx: number,
  wz: number,
  ownerEdgeId: string,
  allowInMedian: boolean,
  graph: RoadGraph,
  gores: GoreBox[],
  isHighMast = false
): boolean {
  for (let i = 0; i < gores.length; i++) {
    const g = gores[i];
    if (wx < g.minX || wx > g.maxX || wz < g.minZ || wz > g.maxZ) continue;
    if (pointToTriangleDistSq(wx, wz, g.tri) <= (isHighMast ? 36 : 9)) {
      return false;
    }
  }

  for (let i = 0; i < graph.junctionPatches.length; i++) {
    const jp = graph.junctionPatches[i];
    const clearR = jp.radius + (isHighMast ? 12 : 0.8);
    if (dist2D(wx, wz, jp.x, jp.z) < clearR) {
      return false;
    }
  }

  for (let i = 0; i < graph.edges.length; i++) {
    const ed = graph.edges[i];
    if (ed.id === ownerEdgeId && allowInMedian) continue;
    if (wx < ed.minX - 24 || wx > ed.maxX + 24 || wz < ed.minZ - 24 || wz > ed.maxZ + 24) continue;

    const samples = ed.samples;
    for (let j = 0; j < samples.length - 1; j++) {
      const a = samples[j];
      const b = samples[j + 1];
      const segHit = distToSegment2D(wx, wz, a.x, a.z, b.x, b.z);
      const s = lerp(a.s, b.s, segHit.t);
      const cs = evaluateEdgeCrossSectionAtS(ed, s);
      const extras = evaluateEdgeMergeExtrasAtS(ed, s);

      if (ed.id === ownerEdgeId) {
        // Pole is on outer edge/sidewalk of ownerEdge; ensure it stays outside paved road & aux lanes
        const pavedClear = Math.max(cs.roadLeft, cs.roadRight) + (ed.tier === 'highway' ? 0.35 : 0.2);
        if (segHit.dist < pavedClear - 0.15) return false;
      } else {
        // Never intrude into any other edge's carriageway, ramp taper, or highway clear envelope (for high mast)
        const otherPaved =
          ed.halfWidth +
          ed.shoulderWidth +
          Math.max(extras.leftExtra, extras.rightExtra) +
          (isHighMast ? (ed.tier === 'highway' || ed.tier === 'ramp' ? 5.5 : 3.0) : 0.9);
        if (segHit.dist < otherPaved) return false;
      }
    }
  }

  return true;
}

function hashPhase(x: number, z: number): number {
  const h = Math.abs(Math.sin(x * 0.0173 + z * 0.0319) * 43758.5453);
  return (h - Math.floor(h)) * 0.42;
}

function isInsideCityCore(wx: number, wz: number, plan: RegionPlan): boolean {
  const cs = plan.worldSizeMeters < 12000 ? plan.worldSizeMeters / 16000 : 1;
  if (dist2D(wx, wz, plan.cbd.x, plan.cbd.z) <= 1050 * cs) return true;
  if (plan.coastalCity && dist2D(wx, wz, plan.coastalCity.x, plan.coastalCity.z) <= 820 * cs) return true;
  if (dist2D(wx, wz, plan.satelliteCity.x, plan.satelliteCity.z) <= 680 * cs) return true;
  for (const c of plan.cities) {
    if (dist2D(wx, wz, c.x, c.z) <= 680 * cs) return true;
  }
  return false;
}

function computePrimaryEdgeStyle(edge: RoadEdge, plan: RegionPlan): StreetLightStyleId {
  if (edge.tier === 'highway') return 'freeway_double';
  if (edge.tier === 'arterial') {
    const mid = edge.samples[Math.floor(edge.samples.length * 0.5)] ?? edge.samples[0];
    if (mid && isInsideCityCore(mid.x, mid.z, plan)) return 'cbd_decorative';
    return 'arterial_single';
  }
  if (edge.roadClass === 'rural' || edge.roadClass === 'trail') {
    return 'local_lantern';
  }
  const mid = edge.samples[Math.floor(edge.samples.length * 0.5)] ?? edge.samples[0];
  if (mid && isInsideCityCore(mid.x, mid.z, plan)) return 'cbd_decorative';
  return 'local_lantern';
}

export interface StreetLightPlanOptions {
  centerX?: number;
  centerZ?: number;
  maxRadiusMeters?: number;
}

export interface IncrementalStreetLightState {
  done: boolean;
  lights: PlannedStreetLight[];
  step: () => boolean;
}

function initStreetLightPlanner(
  graph: RoadGraph,
  plan: RegionPlan,
  options?: StreetLightPlanOptions
): {
  lights: PlannedStreetLight[];
  processChunk: (deadlineMs: number) => boolean;
} {
  const lights: PlannedStreetLight[] = [];
  const gores = buildGoreList(graph);
  const scopeR =
    options?.maxRadiusMeters !== undefined && Number.isFinite(options.maxRadiusMeters)
      ? options.maxRadiusMeters
      : Infinity;
  const scopeX = options?.centerX ?? 0;
  const scopeZ = options?.centerZ ?? 0;
  const scopeSq = Number.isFinite(scopeR) ? scopeR * scopeR : Infinity;
  const inScope = (x: number, z: number, extra = 0): boolean => {
    if (!Number.isFinite(scopeR)) return true;
    const dx = x - scopeX;
    const dz = z - scopeZ;
    const r = scopeR + extra;
    return dx * dx + dz * dz <= r * r;
  };
  const edgeInScope = (e: RoadEdge): boolean => {
    if (!Number.isFinite(scopeR)) return true;
    const pad = scopeR + 48;
    return !(e.maxX < scopeX - pad || e.minX > scopeX + pad || e.maxZ < scopeZ - pad || e.minZ > scopeZ + pad);
  };

  // Spatial cell hash for quick minimum spacing de-duplication among poles
  const CELL = 20;
  const grid = new Map<string, Array<{ x: number; z: number; style: StreetLightStyleId }>>();
  const tooClose = (x: number, z: number, minD: number, style: StreetLightStyleId): boolean => {
    const gx = Math.floor(x / CELL);
    const gz = Math.floor(z / CELL);
    const minSq = minD * minD;
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = grid.get(`${gx + dx},${gz + dz}`);
        if (!list) continue;
        for (const pt of list) {
          if (pt.style === 'tunnel_strip' && style !== 'tunnel_strip') continue;
          const ddx = pt.x - x;
          const ddz = pt.z - z;
          if (ddx * ddx + ddz * ddz < minSq) return true;
        }
      }
    }
    return false;
  };
  const registerPt = (x: number, z: number, style: StreetLightStyleId) => {
    const k = `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
    let list = grid.get(k);
    if (!list) {
      list = [];
      grid.set(k, list);
    }
    list.push({ x, z, style });
  };

  const edgeById = new Map<string, RoadEdge>();
  for (const e of graph.edges) edgeById.set(e.id, e);

  let seq = 0;
  const pushLight = (
    style: StreetLightStyleId,
    edgeId: string,
    x: number,
    y: number,
    z: number,
    armDirX: number,
    armDirZ: number,
    yawRad: number,
    poolY: number,
    isMedian: boolean
  ) => {
    if (!inScope(x, z, 2)) return;
    let resolvedY = y;
    let resolvedPoolY = poolY;
    const owner = edgeById.get(edgeId);
    if (owner && style !== 'tunnel_strip') {
      let nearestDist = Infinity;
      let nearestY = y;
      let nearestHalf = owner.halfWidth;
      for (let j = 0; j < owner.samples.length - 1; j++) {
        const a = owner.samples[j];
        const b = owner.samples[j + 1];
        const hit = distToSegment2D(x, z, a.x, a.z, b.x, b.z);
        if (hit.dist < nearestDist) {
          nearestDist = hit.dist;
          nearestY = lerp(a.y, b.y, hit.t);
          const cs = evaluateEdgeCrossSectionAtS(owner, lerp(a.s, b.s, hit.t));
          nearestHalf = isMedian ? 0 : Math.max(cs.roadLeft, cs.roadRight);
        }
      }
      if (!isMedian && nearestDist < nearestHalf - 0.1) {
        return;
      }
      resolvedY = nearestY + (style === 'bridge_parapet' ? 0.15 : 0.08);
      resolvedPoolY = nearestY + 0.12;
    }

    const spec = STREET_LIGHT_STYLE_CONFIG[style];
    const headY = spec.ceilingMounted ? resolvedY + spec.heightMeters - 0.15 : resolvedY + spec.heightMeters;
    const armHoriz = spec.ceilingMounted ? 0 : spec.armLengthMeters * 0.85;
    lights.push({
      id: `sl-${seq++}`,
      style,
      edgeId,
      x,
      y: resolvedY,
      z,
      yawRad,
      armDirX,
      armDirZ,
      headX: x + armDirX * armHoriz,
      headY,
      headZ: z + armDirZ * armHoriz,
      poolY: resolvedPoolY,
      staggerPhase: hashPhase(x, z),
      isMedian,
    });
    registerPt(x, z, style);
  };

  let ei = 0;
  let icIdx = 0;
  let promDone = false;

  const processEdge = (edge: RoadEdge) => {
    if (edge.tier === 'ramp') return;
    if (edge.roadClass === 'trail') return;
    if (edge.totalLength < 22) return;
    if (!edgeInScope(edge)) return;

    const baseStyle = computePrimaryEdgeStyle(edge, plan);
    const sBegin = Math.max(edge.trimStart + 14, 14);
    const sEnd = Math.min(edge.totalLength - edge.trimEnd - 14, edge.totalLength - 14);
    if (sEnd <= sBegin) return;

    let stepIdx = 0;
    let s = sBegin;
    while (s <= sEnd) {
      const sample = evalSampleAlongEdge(edge, s);
      if (Number.isFinite(scopeSq)) {
        const dx = sample.x - scopeX;
        const dz = sample.z - scopeZ;
        if (dx * dx + dz * dz > (scopeR + 24) * (scopeR + 24)) {
          stepIdx++;
          s += STREET_LIGHT_STYLE_CONFIG[baseStyle].spacingMeters;
          continue;
        }
      }
      const cs = evaluateEdgeCrossSectionAtS(edge, s);
      const yaw = Math.atan2(sample.tx, sample.tz);

      let activeStyle: StreetLightStyleId = baseStyle;
      if (sample.isTunnel) {
        activeStyle = 'tunnel_strip';
      } else if (sample.isBridge || sample.isViaduct || sample.isOverpass) {
        activeStyle = 'bridge_parapet';
      } else if (isInsideCityCore(sample.x, sample.z, plan) && edge.tier !== 'highway') {
        activeStyle = 'cbd_decorative';
      }

      const spec = STREET_LIGHT_STYLE_CONFIG[activeStyle];

      if (activeStyle === 'tunnel_strip') {
        if (!tooClose(sample.x, sample.z, 14, 'tunnel_strip')) {
          pushLight(
            'tunnel_strip',
            edge.id,
            sample.x,
            sample.y,
            sample.z,
            sample.nx,
            sample.nz,
            yaw,
            sample.y + 0.08,
            true
          );
        }
      } else if (activeStyle === 'freeway_double') {
        const inGoreOrMerge = isInMergeZoneOrTaper(edge, s, 10);
        if (!inGoreOrMerge && isClearOfOtherEdgesAndGores(sample.x, sample.z, edge.id, true, graph, gores)) {
          if (!tooClose(sample.x, sample.z, 30, 'freeway_double')) {
            pushLight(
              'freeway_double',
              edge.id,
              sample.x,
              sample.y + 0.08,
              sample.z,
              sample.nx,
              sample.nz,
              yaw,
              sample.y + 0.12,
              true
            );
          }
        } else {
          const preferSide = isInMergeZoneOrTaper(edge, s, 6) ? (edge.mergeZones[0]?.side === 1 ? -1 : 1) : 1;
          const off = (preferSide > 0 ? cs.roadRight : cs.roadLeft) + 0.85;
          const px = sample.x + sample.nx * preferSide * off;
          const pz = sample.z + sample.nz * preferSide * off;
          if (
            isClearOfOtherEdgesAndGores(px, pz, edge.id, false, graph, gores) &&
            !tooClose(px, pz, 28, 'freeway_double')
          ) {
            pushLight(
              'freeway_double',
              edge.id,
              px,
              sample.y,
              pz,
              -sample.nx * preferSide,
              -sample.nz * preferSide,
              yaw,
              sample.y + 0.12,
              false
            );
          }
        }
      } else if (activeStyle === 'bridge_parapet') {
        const sides = edge.tier === 'highway' ? [-1, 1] : [stepIdx % 2 === 0 ? 1 : -1];
        for (const side of sides) {
          const edgeBase = side > 0 ? cs.roadRight : cs.roadLeft;
          const off = edgeBase + (edge.sidewalkWidth > 0 ? edge.sidewalkWidth * 0.55 : 0.45);
          const px = sample.x + sample.nx * side * off;
          const pz = sample.z + sample.nz * side * off;
          if (
            isClearOfOtherEdgesAndGores(px, pz, edge.id, false, graph, gores) &&
            !tooClose(px, pz, 18, 'bridge_parapet')
          ) {
            pushLight(
              'bridge_parapet',
              edge.id,
              px,
              sample.y + 0.15,
              pz,
              -sample.nx * side,
              -sample.nz * side,
              yaw,
              sample.y + 0.15,
              false
            );
          }
        }
      } else {
        const side = stepIdx % 2 === 0 ? 1 : -1;
        const edgeBase = side > 0 ? cs.roadRight : cs.roadLeft;
        const sidewalkOffset = edge.sidewalkWidth > 0 ? Math.min(edge.sidewalkWidth * 0.36, 0.42) : 0.42;
        const off = edgeBase + sidewalkOffset;
        const px = sample.x + sample.nx * side * off;
        const pz = sample.z + sample.nz * side * off;
        if (
          isClearOfOtherEdgesAndGores(px, pz, edge.id, false, graph, gores) &&
          !tooClose(px, pz, Math.max(16, spec.spacingMeters * 0.62), activeStyle)
        ) {
          pushLight(
            activeStyle,
            edge.id,
            px,
            sample.y,
            pz,
            -sample.nx * side,
            -sample.nz * side,
            yaw,
            sample.y + 0.12,
            false
          );
        }
      }

      stepIdx++;
      s += spec.spacingMeters;
    }
  };

  const lightSpace = new WorldSpace(undefined, plan.worldSizeMeters);
  const minCIdx = lightSpace.minChunkIndex();
  const maxCIdx = lightSpace.maxChunkIndex();
  const bldgChunkCache = new Map<string, Array<{ wx: number; wz: number; hw: number; hd: number; cosY: number; sinY: number }>>();
  const isClearOfBuildings = (wx: number, wz: number, minClear: number): boolean => {
    const c = lightSpace.worldToChunk(wx, wz);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const ncx = c.cx + dx;
        const ncz = c.cz + dz;
        if (ncx < minCIdx || ncx > maxCIdx || ncz < minCIdx || ncz > maxCIdx) continue;
        const ck = lightSpace.chunkKey(ncx, ncz);
        let boxes = bldgChunkCache.get(ck);
        if (!boxes) {
          boxes = [];
          const origin = lightSpace.chunkToWorldOrigin(ncx, ncz);
          const payload = generateChunkPayload(plan, ncx, ncz, 2, 0, lightSpace, graph, false);
          for (let bi = 0; bi < payload.buildingSpecs.length; bi += PACKED_BUILDING_STRIDE) {
            const arch = Math.round(payload.buildingSpecs[bi + 7]) as BuildingArchetype;
            if (
              arch === BuildingArchetype.PARK_PLAZA ||
              arch === BuildingArchetype.URBAN_BLOCK_PAD ||
              arch === BuildingArchetype.AIRPORT_RUNWAY
            ) {
              continue;
            }
            const bYaw = payload.buildingSpecs[bi + 6];
            boxes.push({
              wx: origin.x + payload.buildingSpecs[bi],
              wz: origin.z + payload.buildingSpecs[bi + 2],
              hw: payload.buildingSpecs[bi + 3] * 0.5,
              hd: payload.buildingSpecs[bi + 4] * 0.5,
              cosY: Math.cos(-bYaw),
              sinY: Math.sin(-bYaw),
            });
          }
          bldgChunkCache.set(ck, boxes);
        }
        for (let i = 0; i < boxes.length; i++) {
          const b = boxes[i];
          const rx = wx - b.wx;
          const rz = wz - b.wz;
          const lx = rx * b.cosY - rz * b.sinY;
          const lz = rx * b.sinY + rz * b.cosY;
          const ddx = Math.max(0, Math.abs(lx) - b.hw);
          const ddz = Math.max(0, Math.abs(lz) - b.hd);
          if (Math.hypot(ddx, ddz) < minClear) return false;
        }
      }
    }
    return true;
  };

  const processInterchange = (ic: RoadGraph['interchanges'][number]) => {
    if (!inScope(ic.centerX, ic.centerZ, 160)) return;
    const candidates: Point2D[] = [];
    for (const poly of ic.infields) {
      if (poly.length < 3) continue;
      let sx = 0;
      let sz = 0;
      for (const p of poly) {
        sx += p.x;
        sz += p.z;
      }
      candidates.push({ x: sx / poly.length, z: sz / poly.length });
    }
    const baseOffsets = [45, 78, 108];
    for (const r of baseOffsets) {
      for (let q = 0; q < 4; q++) {
        const a = ic.angleRad + q * Math.PI * 0.5 + Math.PI * 0.25;
        candidates.push({
          x: ic.centerX + Math.cos(a) * r,
          z: ic.centerZ + Math.sin(a) * r,
        });
      }
    }

    let placedForIc = 0;
    const targetMasts = ic.kind === 'roundabout' ? 1 : ic.kind === 'diamond' ? 2 : 4;
    for (const pt of candidates) {
      if (placedForIc >= targetMasts) break;
      if (!inScope(pt.x, pt.z, 2)) continue;
      if (!isClearOfOtherEdgesAndGores(pt.x, pt.z, '', false, graph, gores, true)) continue;
      if (!isClearOfBuildings(pt.x, pt.z, JUNCTION_SOLVER_CONFIG.minHighMastBuildingClearanceMeters)) continue;
      if (tooClose(pt.x, pt.z, 75, 'high_mast')) continue;
      const groundY = Math.max(ic.baseElevation - 1, sampleTerrainHeight(pt.x, pt.z, plan));
      pushLight(
        'high_mast',
        ic.id,
        pt.x,
        groundY,
        pt.z,
        Math.cos(ic.angleRad),
        Math.sin(ic.angleRad),
        ic.angleRad,
        groundY + 0.18,
        false
      );
      placedForIc++;
    }
  };

  const processPromenades = () => {
    const promenadeLines: Array<{ id: string; pts: Point2D[]; normalOffset: number }> = [];
    if (plan.coastalCity && plan.coastalCity.promenadePoints.length >= 2) {
      promenadeLines.push({
        id: 'solisbay-promenade',
        pts: plan.coastalCity.promenadePoints,
        normalOffset: 5.2,
      });
    }
    const cbdRiverPts: Point2D[] = [];
    for (const pt of plan.river) {
      if (dist2D(pt.x, pt.z, plan.cbd.x, plan.cbd.z) < 1650) {
        cbdRiverPts.push({ x: pt.x, z: pt.z });
      }
    }
    if (cbdRiverPts.length >= 2) {
      promenadeLines.push({
        id: 'cbd-river-promenade',
        pts: cbdRiverPts,
        normalOffset: 24,
      });
    }

    for (const line of promenadeLines) {
      const spacing = STREET_LIGHT_STYLE_CONFIG.promenade.spacingMeters;
      for (let i = 0; i < line.pts.length - 1; i++) {
        const a = line.pts[i];
        const b = line.pts[i + 1];
        if (!inScope((a.x + b.x) * 0.5, (a.z + b.z) * 0.5, 80)) continue;
        const segLen = dist2D(a.x, a.z, b.x, b.z);
        if (segLen < 6) continue;
        const tx = (b.x - a.x) / segLen;
        const tz = (b.z - a.z) / segLen;
        const nx = -tz;
        const nz = tx;
        const count = Math.max(1, Math.floor(segLen / spacing));
        for (let k = 0; k < count; k++) {
          const t = (k + 0.5) / count;
          const mx = lerp(a.x, b.x, t) + nx * line.normalOffset;
          const mz = lerp(a.z, b.z, t) + nz * line.normalOffset;
          if (!inScope(mx, mz, 2)) continue;
          if (!isClearOfOtherEdgesAndGores(mx, mz, '', false, graph, gores)) continue;
          if (tooClose(mx, mz, 16, 'promenade')) continue;
          const gy = sampleTerrainHeight(mx, mz, plan);
          if (gy < 0.8) continue;
          pushLight(
            'promenade',
            line.id,
            mx,
            gy,
            mz,
            -nx,
            -nz,
            Math.atan2(tx, tz),
            gy + 0.14,
            false
          );
        }
      }
    }
  };

  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  const processChunk = (budgetMs: number): boolean => {
    const start = nowMs();
    const unlimited = !Number.isFinite(budgetMs);
    while (ei < graph.edges.length) {
      processEdge(graph.edges[ei++]);
      if (!unlimited && ei % 6 === 0 && nowMs() - start >= budgetMs) {
        return false;
      }
    }
    while (icIdx < graph.interchanges.length) {
      processInterchange(graph.interchanges[icIdx++]);
      if (!unlimited && nowMs() - start >= budgetMs) {
        return false;
      }
    }
    if (!promDone) {
      processPromenades();
      promDone = true;
    }
    return true;
  };

  return { lights, processChunk };
}

export function planStreetLights(
  graph: RoadGraph,
  plan: RegionPlan,
  options?: StreetLightPlanOptions
): PlannedStreetLight[] {
  const planner = initStreetLightPlanner(graph, plan, options);
  planner.processChunk(Infinity);
  return planner.lights;
}

export function createIncrementalStreetLightPlanner(
  graph: RoadGraph,
  plan: RegionPlan,
  budgetMs = 8
): IncrementalStreetLightState {
  const planner = initStreetLightPlanner(graph, plan);
  const state: IncrementalStreetLightState = {
    done: false,
    lights: planner.lights,
    step: () => {
      if (state.done) return true;
      state.done = planner.processChunk(budgetMs);
      return state.done;
    },
  };
  return state;
}

export function auditStreetLights(
  lights: PlannedStreetLight[],
  graph: RoadGraph
): StreetLightAuditSummary {
  const countsByStyle: Record<StreetLightStyleId, number> = {
    freeway_double: 0,
    arterial_single: 0,
    local_lantern: 0,
    cbd_decorative: 0,
    tunnel_strip: 0,
    bridge_parapet: 0,
    high_mast: 0,
    promenade: 0,
  };

  const edgeById = new Map<string, RoadEdge>();
  for (const e of graph.edges) edgeById.set(e.id, e);
  const gores = buildGoreList(graph);

  let insideLaneOrGoreViolations = 0;
  let floatingPoleViolations = 0;
  let spacingViolations = 0;

  // Spatial lookup per edge for min pole spacing sanity
  const lastByEdgeStyle = new Map<string, { x: number; z: number }>();

  for (let i = 0; i < lights.length; i++) {
    const l = lights[i];
    countsByStyle[l.style]++;

    // Check gore exclusion (except high_mast/tunnel)
    for (let g = 0; g < gores.length; g++) {
      const box = gores[g];
      if (l.x < box.minX || l.x > box.maxX || l.z < box.minZ || l.z > box.maxZ) continue;
      if (pointToTriangleDistSq(l.x, l.z, box.tri) < 2.25) {
        insideLaneOrGoreViolations++;
        break;
      }
    }

    const owner = edgeById.get(l.edgeId);
    if (owner && l.style !== 'tunnel_strip') {
      // Verify pole base sits close to the owner sample elevation (not floating in midair)
      let nearestDist = Infinity;
      let nearestY = l.y;
      let nearestHalf = owner.halfWidth;
      for (let j = 0; j < owner.samples.length - 1; j++) {
        const a = owner.samples[j];
        const b = owner.samples[j + 1];
        const hit = distToSegment2D(l.x, l.z, a.x, a.z, b.x, b.z);
        if (hit.dist < nearestDist) {
          nearestDist = hit.dist;
          nearestY = lerp(a.y, b.y, hit.t);
          const cs = evaluateEdgeCrossSectionAtS(owner, lerp(a.s, b.s, hit.t));
          nearestHalf = l.isMedian ? 0 : Math.max(cs.roadLeft, cs.roadRight);
        }
      }
      if (Math.abs(l.y - nearestY) > 0.65) {
        floatingPoleViolations++;
      }
      if (!l.isMedian && nearestDist < nearestHalf - 0.15) {
        insideLaneOrGoreViolations++;
      }
    }

    if (l.style !== 'high_mast') {
      const key = `${l.edgeId}:${l.style}`;
      const prev = lastByEdgeStyle.get(key);
      if (prev) {
        const d = dist2D(l.x, l.z, prev.x, prev.z);
        const minExpect = STREET_LIGHT_STYLE_CONFIG[l.style].spacingMeters * 0.4;
        if (d < Math.min(10, minExpect)) {
          spacingViolations++;
        }
      }
      lastByEdgeStyle.set(key, { x: l.x, z: l.z });
    }
  }

  const allStylesPresent = (Object.keys(countsByStyle) as StreetLightStyleId[]).every(
    (s) => countsByStyle[s] > 0
  );

  return {
    totalLights: lights.length,
    countsByStyle,
    insideLaneOrGoreViolations,
    floatingPoleViolations,
    spacingViolations,
    allStylesPresent,
  };
}
