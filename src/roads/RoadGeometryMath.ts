import { Point2D, clamp, lerp } from '../world/Noise';
import type { RoadEdge, RoadSamplePoint } from './RoadGraph';

export type MergeZoneKind = 'on_ramp' | 'off_ramp';

export interface MergeZoneSpec {
  id: string;
  kind: MergeZoneKind;
  rampEdgeId: string;
  /** Direction of traffic along parent highway edge: +1 = start->end, -1 = end->start */
  dir: 1 | -1;
  /** Centerline arc distance along parent highway edge where merge/diverge zone begins (lower s) */
  sStart: number;
  /** Lower-s boundary of full constant-width auxiliary lane */
  sAuxStart: number;
  /** Higher-s boundary of full constant-width auxiliary lane */
  sAuxEnd: number;
  /** Higher-s boundary where zone ends */
  sEnd: number;
  /** +1 = right normal side (+n), -1 = left normal side (-n) */
  side: 1 | -1;
  /** Standard auxiliary lane width (3.7 m) + 1.1 m shoulder = 4.8 m */
  auxWidth: number;
  /** Lateral ramp throat total width at the gore nose */
  throatWidth: number;
  /** World-space chevron gore triangle vertices [noseTip, outerShoulder, innerMainline] */
  goreTriangle: [Point2D, Point2D, Point2D];
  /** World-space gore nose centerline coordinate along parent highway */
  noseS: number;
  /** Overhead green gantry placement distance along mainline (for off-ramps) */
  gantryS?: number;
  /** Exit sign code label */
  exitLabel?: string;
}

export interface SegmentIntersection2D {
  t: number;
  u: number;
  x: number;
  z: number;
}

/**
 * Computes exact 2D segment-segment intersection in XZ plane.
 * Returns null if parallel or disjoint.
 */
export function segmentIntersect2D(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
  eps = 1e-4
): SegmentIntersection2D | null {
  const rx = bx - ax;
  const rz = bz - az;
  const sx = dx - cx;
  const sz = dz - cz;
  const denom = rx * sz - rz * sx;
  if (Math.abs(denom) < 1e-8) return null;

  const qpx = cx - ax;
  const qpz = cz - az;
  const t = (qpx * sz - qpz * sx) / denom;
  const u = (qpx * rz - qpz * rx) / denom;

  if (t >= -eps && t <= 1 + eps && u >= -eps && u <= 1 + eps) {
    const tc = clamp(t, 0, 1);
    const uc = clamp(u, 0, 1);
    return {
      t: tc,
      u: uc,
      x: ax + rx * tc,
      z: az + rz * tc,
    };
  }
  return null;
}

export const ROAD_SMOOTHNESS_CONFIG = {
  maxDeviationMeters: 25,
  maxFreewayHeadingDegPer20m: 8,
  minFreewaySBendMeters: 300,
  duplicateMergeDistMeters: 30,
  maxAuditPasses: 5,
  maxSettlementDetourRatio: 1.4,
  minRadiusByTier: {
    highway: 150,
    arterial: 60,
    collector: 30,
    local: 15,
    ramp: 45,
  },
} as const;

export type RoadGeometryViolationKind =
  | 'sharp_corner'
  | 'zigzag'
  | 'curvature'
  | 's_bend'
  | 'duplicate'
  | 'detour'
  | 'non_highway_lifted'
  | 'non_highway_pier'
  | 'non_highway_spike';

export interface RoadGeometryViolation {
  id: string;
  kind: RoadGeometryViolationKind;
  severity: 'error' | 'warn';
  tier: string;
  edgeId: string;
  wx: number;
  wz: number;
  detail: string;
  segment?: [Point2D, Point2D];
}

export interface RoadGeometryAuditSummary {
  passesUsed: number;
  sharpCorners: number;
  zigzags: number;
  curvatureViolations: number;
  duplicateRoads: number;
  maxDetourRatio: number;
  violations: RoadGeometryViolation[];
}

/**
 * Removes sharp >45° spikes within 5m and self-intersection loops on non-junction interior vertices.
 * Endpoints (index 0 and length-1) are always preserved exact.
 */
export function stripSharpSpikesAndSelfOverlaps2D(
  points: Point2D[],
  minSegMeters = 5.0,
  maxSpikeDeg = 45.0,
  protectSwitchbacks = false
): Point2D[] {
  if (points.length <= 2) return points.slice();
  let cur = points.slice();

  for (let pass = 0; pass < 3; pass++) {
    let changed = false;

    // 1. Strip >maxSpikeDeg spikes occurring within minSegMeters (unless switchback hairpin)
    if (!protectSwitchbacks && cur.length >= 3) {
      const filtered: Point2D[] = [cur[0]];
      for (let i = 1; i < cur.length - 1; i++) {
        const a = filtered[filtered.length - 1];
        const b = cur[i];
        const c = cur[i + 1];
        const v1x = b.x - a.x;
        const v1z = b.z - a.z;
        const v2x = c.x - b.x;
        const v2z = c.z - b.z;
        const l1 = Math.hypot(v1x, v1z);
        const l2 = Math.hypot(v2x, v2z);
        if (l1 < 0.75 || l2 < 0.75) {
          changed = true;
          continue;
        }
        const dot = clamp((v1x * v2x + v1z * v2z) / (l1 * l2), -1, 1);
        const turnDeg = (Math.acos(dot) * 180) / Math.PI;
        if (Math.min(l1, l2) <= minSegMeters && turnDeg > maxSpikeDeg) {
          changed = true;
          continue;
        }
        filtered.push(b);
      }
      filtered.push(cur[cur.length - 1]);
      cur = filtered;
    }

    // 2. Excise self-overlapping loops inside the polyline
    if (cur.length >= 4) {
      let cutLoop = false;
      for (let i = 0; i < cur.length - 3 && !cutLoop; i++) {
        const a = cur[i];
        const b = cur[i + 1];
        for (let j = i + 2; j < cur.length - 1; j++) {
          if (i === 0 && j === cur.length - 2) continue;
          const c = cur[j];
          const d = cur[j + 1];
          const hit = segmentIntersect2D(a.x, a.z, b.x, b.z, c.x, c.z, d.x, d.z, -0.001);
          if (hit) {
            cur = [
              ...cur.slice(0, i + 1),
              { x: hit.x, z: hit.z },
              ...cur.slice(j + 1),
            ];
            cutLoop = true;
            changed = true;
            break;
          }
        }
      }
    }

    if (!changed || cur.length <= 2) break;
  }

  return cur;
}

/**
 * Douglas-Peucker polyline simplification in XZ plane, keeping exact endpoints.
 */
export function douglasPeucker2D(points: Point2D[], epsilon: number): Point2D[] {
  if (points.length <= 2) return points.slice();
  const n = points.length;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: Array<[number, number]> = [[0, n - 1]];

  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;
    const ax = points[start].x;
    const az = points[start].z;
    const bx = points[end].x;
    const bz = points[end].z;
    const dx = bx - ax;
    const dz = bz - az;
    const lenSq = dx * dx + dz * dz;

    let maxD = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const px = points[i].x;
      const pz = points[i].z;
      let d: number;
      if (lenSq < 1e-6) {
        d = Math.hypot(px - ax, pz - az);
      } else {
        const t = clamp(((px - ax) * dx + (pz - az) * dz) / lenSq, 0, 1);
        d = Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
      }
      if (d > maxD) {
        maxD = d;
        maxIdx = i;
      }
    }
    if (maxD > epsilon && maxIdx > start && maxIdx < end) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out: Point2D[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push(points[i]);
  }
  return out;
}

/**
 * Removes sharp V-shapes, backtracks, and redundant triangular detours whose removal shifts the path <= maxDev.
 */
export function pruneDetoursAndVShapes2D(points: Point2D[], maxDev = 25): Point2D[] {
  if (points.length <= 2) return points.slice();
  let cur = points.slice();

  for (let pass = 0; pass < 5; pass++) {
    let changed = false;
    const next: Point2D[] = [cur[0]];
    for (let i = 1; i < cur.length - 1; i++) {
      const a = next[next.length - 1];
      const b = cur[i];
      const c = cur[i + 1];
      const l1 = Math.hypot(b.x - a.x, b.z - a.z);
      const l2 = Math.hypot(c.x - b.x, c.z - b.z);
      const lc = Math.hypot(c.x - a.x, c.z - a.z);
      if (l1 < 6 || l2 < 6) {
        changed = true;
        continue;
      }
      const dot = clamp(((b.x - a.x) * (c.x - b.x) + (b.z - a.z) * (c.z - b.z)) / (l1 * l2), -1, 1);
      // Perpendicular distance of B to chord AC
      const tProj = lc > 1e-4 ? clamp(((b.x - a.x) * (c.x - a.x) + (b.z - a.z) * (c.z - a.z)) / (lc * lc), 0, 1) : 0;
      const dev = Math.hypot(b.x - (a.x + (c.x - a.x) * tProj), b.z - (a.z + (c.z - a.z) * tProj));

      // Collapse acute V-turns / 180-deg foldback spikes or tiny detours staying within maxDev
      const isFoldback = dot < -0.55 && Math.min(l1, l2) < 620 && l1 + l2 > lc * 1.38;
      if (isFoldback || (dot < -0.2 && Math.min(l1, l2) < 160) || dev <= Math.min(maxDev * 0.72, 16)) {
        changed = true;
        continue;
      }
      next.push(b);
    }
    next.push(cur[cur.length - 1]);
    cur = next;
    if (!changed || cur.length <= 2) break;
  }
  return cur;
}

/**
 * Fits a continuous clothoid-like polyline respecting minimum curve radius, freeway 8 deg / 20 m heading-rate
 * & 300 m minimum S-bend separation, and maximum lateral deviation <= maxDev meters from the routed path.
 */
export function fitClothoidSpline2D(
  points: Point2D[],
  minRadius: number,
  maxDev: number = ROAD_SMOOTHNESS_CONFIG.maxDeviationMeters,
  isFreeway = false
): Point2D[] {
  if (points.length <= 2) return points.slice();

  let working = pruneDetoursAndVShapes2D(points, maxDev);
  if (working.length <= 2) return working;

  // Trim cramped near-endpoint staircase points that would prevent smooth entry/exit fillets
  if (working.length >= 4) {
    const minEndLeg = isFreeway ? 110 : 42;
    while (working.length >= 4 && Math.hypot(working[1].x - working[0].x, working[1].z - working[0].z) < minEndLeg) {
      working.splice(1, 1);
    }
    while (
      working.length >= 4 &&
      Math.hypot(
        working[working.length - 1].x - working[working.length - 2].x,
        working[working.length - 1].z - working[working.length - 2].z
      ) < minEndLeg
    ) {
      working.splice(working.length - 2, 1);
    }
  }

  // On freeways, suppress short S-bend reversals (< 300 m) when lateral offset fits safely inside maxDev
  if (isFreeway && working.length >= 4) {
    const filtered: Point2D[] = [working[0]];
    let i = 1;
    while (i < working.length - 2) {
      const p0 = filtered[filtered.length - 1];
      const p1 = working[i];
      const p2 = working[i + 1];
      const p3 = working[i + 2];
      const c1 = (p1.x - p0.x) * (p2.z - p1.z) - (p1.z - p0.z) * (p2.x - p1.x);
      const c2 = (p2.x - p1.x) * (p3.z - p2.z) - (p2.z - p1.z) * (p3.x - p2.x);
      const span = Math.hypot(p3.x - p0.x, p3.z - p0.z);
      if (c1 * c2 < 0 && span < ROAD_SMOOTHNESS_CONFIG.minFreewaySBendMeters) {
        const dx = p3.x - p0.x;
        const dz = p3.z - p0.z;
        const lSq = Math.max(1e-4, dx * dx + dz * dz);
        const t1 = clamp(((p1.x - p0.x) * dx + (p1.z - p0.z) * dz) / lSq, 0, 1);
        const t2 = clamp(((p2.x - p0.x) * dx + (p2.z - p0.z) * dz) / lSq, 0, 1);
        const d1 = Math.hypot(p1.x - (p0.x + dx * t1), p1.z - (p0.z + dz * t1));
        const d2 = Math.hypot(p2.x - (p0.x + dx * t2), p2.z - (p0.z + dz * t2));
        if (Math.max(d1, d2) <= maxDev * 1.15) {
          i += 2;
          continue;
        }
      }
      filtered.push(p1);
      i++;
    }
    while (i < working.length) {
      filtered.push(working[i]);
      i++;
    }
    working = filtered;
  }

  // Merge consecutive close same-sign vertices on freeways/arterials so adjacent corners don't starve arc length
  const mergeSpan = isFreeway ? Math.max(150, minRadius * 0.95) : minRadius * 0.85;
  if (working.length >= 4) {
    const merged: Point2D[] = [working[0]];
    for (let i = 1; i < working.length - 1; i++) {
      const prev = merged[merged.length - 1];
      const cur = working[i];
      const nxt = working[i + 1];
      const dPrev = Math.hypot(cur.x - prev.x, cur.z - prev.z);
      const dNxt = Math.hypot(nxt.x - cur.x, nxt.z - cur.z);
      if (i > 1 && i < working.length - 2 && dPrev < mergeSpan && dNxt < mergeSpan * 1.4) {
        const dChord = Math.hypot(nxt.x - prev.x, nxt.z - prev.z);
        const tP = dChord > 1 ? clamp(((cur.x - prev.x) * (nxt.x - prev.x) + (cur.z - prev.z) * (nxt.z - prev.z)) / (dChord * dChord), 0, 1) : 0.5;
        const dev = Math.hypot(cur.x - (prev.x + (nxt.x - prev.x) * tP), cur.z - (prev.z + (nxt.z - prev.z) * tP));
        if (dev <= maxDev * (isFreeway ? 1.5 : 1.15)) {
          continue;
        }
      }
      merged.push(cur);
    }
    merged.push(working[working.length - 1]);
    working = merged;
  }

  // Fit smooth tangent-continuous circular corner arcs honoring minRadius & maxDev
  const filleted: Point2D[] = [working[0]];
  for (let i = 1; i < working.length - 1; i++) {
    const a = filleted[filleted.length - 1];
    const b = working[i];
    const c = working[i + 1];
    const v1x = a.x - b.x;
    const v1z = a.z - b.z;
    const v2x = c.x - b.x;
    const v2z = c.z - b.z;
    const l1 = Math.hypot(v1x, v1z);
    const l2 = Math.hypot(v2x, v2z);
    if (l1 < 5 || l2 < 5) continue;

    const u1x = v1x / l1;
    const u1z = v1z / l1;
    const u2x = v2x / l2;
    const u2z = v2z / l2;
    const dot = clamp(u1x * u2x + u1z * u2z, -0.9995, 0.9995);
    const interiorAngle = Math.acos(dot);
    const deflAngle = Math.PI - interiorAngle;

    if (deflAngle < 0.05) {
      filleted.push(b);
      continue;
    }

    const halfInterior = interiorAngle * 0.5;
    const tanHalf = Math.max(0.14, Math.tan(halfInterior));
    const desiredTrim = minRadius / tanHalf;
    const cosHalfInt = Math.max(0.08, Math.cos(halfInterior));
    const apexFactor = Math.max(0.06, (1 - Math.sin(halfInterior)) / cosHalfInt);
    const trimDevLimit = (maxDev * (isFreeway ? 1.85 : 1.4)) / apexFactor;
    // `a` is already the fixed tOut of the previous corner, so up to 92% of l1 is available;
    // reserve half of l2 only if another interior corner follows.
    const maxL1 = l1 * 0.92;
    const maxL2 = i === working.length - 2 ? l2 * 0.92 : l2 * 0.49;
    const trim = Math.min(desiredTrim, maxL1, maxL2, Math.max(isFreeway ? 34 : 16, trimDevLimit));
    if (trim < 5) {
      filleted.push(b);
      continue;
    }

    const tIn = { x: b.x + u1x * trim, z: b.z + u1z * trim };
    const tOut = { x: b.x + u2x * trim, z: b.z + u2z * trim };
    const bisX = u1x + u2x;
    const bisZ = u1z + u2z;
    const bisLen = Math.hypot(bisX, bisZ);
    const rArc = trim * tanHalf;
    const cDist = trim / cosHalfInt;

    const arcLen = Math.max(trim * 1.2, deflAngle * rArc);
    const targetStep = isFreeway ? 14 : 11;
    const maxSegs = isFreeway
      ? Math.max(4, Math.ceil((deflAngle * 180) / Math.PI / 3.4))
      : Math.max(3, Math.ceil((deflAngle * 180) / Math.PI / 7.0));
    const segs = clamp(Math.max(maxSegs, Math.ceil(arcLen / targetStep)), 2, 32);

    if (bisLen > 1e-4) {
      const cx = b.x + (bisX / bisLen) * cDist;
      const cz = b.z + (bisZ / bisLen) * cDist;
      const ang0 = Math.atan2(tIn.z - cz, tIn.x - cx);
      const ang1 = Math.atan2(tOut.z - cz, tOut.x - cx);
      let dAng = ang1 - ang0;
      while (dAng > Math.PI) dAng -= Math.PI * 2;
      while (dAng < -Math.PI) dAng += Math.PI * 2;
      for (let s = 0; s <= segs; s++) {
        const theta = ang0 + dAng * (s / segs);
        filleted.push({
          x: cx + Math.cos(theta) * rArc,
          z: cz + Math.sin(theta) * rArc,
        });
      }
    } else {
      filleted.push(b);
    }
  }
  filleted.push(working[working.length - 1]);

  const minSpacing = isFreeway ? 10.5 : 8.5;
  const clean: Point2D[] = [filleted[0]];
  for (let i = 1; i < filleted.length - 1; i++) {
    const prev = clean[clean.length - 1];
    const dPrev = Math.hypot(filleted[i].x - prev.x, filleted[i].z - prev.z);
    const dLast = Math.hypot(filleted[i].x - filleted[filleted.length - 1].x, filleted[i].z - filleted[filleted.length - 1].z);
    if (dPrev >= minSpacing && dLast >= (isFreeway ? 11 : 8)) {
      clean.push(filleted[i]);
    }
  }
  clean.push(filleted[filleted.length - 1]);

  // Bounded corner relaxation: eliminate any remaining tight radii/heading rates while bounding deviation
  const anchors = clean.map((p) => ({ x: p.x, z: p.z }));
  const maxTurnRad = isFreeway ? (ROAD_SMOOTHNESS_CONFIG.maxFreewayHeadingDegPer20m * 1.12 * Math.PI) / 180 : 0.62;
  for (let pass = 0; pass < 36 && clean.length >= 3; pass++) {
    let adjusted = false;
    for (let i = 1; i < clean.length - 1; i++) {
      const p0 = clean[i - 1];
      const p1 = clean[i];
      const p2 = clean[i + 1];
      const ax = p1.x - p0.x;
      const az = p1.z - p0.z;
      const bx = p2.x - p1.x;
      const bz = p2.z - p1.z;
      const la = Math.hypot(ax, az);
      const lb = Math.hypot(bx, bz);
      const lc = Math.hypot(p2.x - p0.x, p2.z - p0.z);
      if (la < 2 || lb < 2 || lc < 2) continue;
      const dot = clamp((ax * bx + az * bz) / (la * lb), -1, 1);
      const turnRad = Math.acos(dot);
      const segRateRad = (turnRad / Math.max(8, (la + lb) * 0.5)) * 20;
      const cross = Math.abs(ax * bz - az * bx);
      const rEst = cross > 1e-4 ? (la * lb * lc) / (2 * cross) : Infinity;

      if (rEst < minRadius * 0.96 || (isFreeway && segRateRad > maxTurnRad) || turnRad > (isFreeway ? 0.36 : 0.7)) {
        const mx = (p0.x + p2.x) * 0.5;
        const mz = (p0.z + p2.z) * 0.5;
        const candX = p1.x * 0.35 + mx * 0.65;
        const candZ = p1.z * 0.35 + mz * 0.65;
        const dxA = candX - anchors[i].x;
        const dzA = candZ - anchors[i].z;
        const dev = Math.hypot(dxA, dzA);
        const cap =
          rEst < minRadius * 0.85 || (isFreeway && segRateRad > maxTurnRad)
            ? maxDev * (isFreeway ? 2.4 : 1.5)
            : maxDev * 1.15;
        if (dev <= cap) {
          clean[i] = { x: candX, z: candZ };
        } else {
          const s = cap / dev;
          clean[i] = { x: anchors[i].x + dxA * s, z: anchors[i].z + dzA * s };
        }
        adjusted = true;
      }
    }
    if (!adjusted) break;
  }
  return clean;
}

/**
 * Estimates minimum turning radius (meters) along a sampled XZ polyline.
 */
export function estimateMinTurningRadius(points: Point2D[]): number {
  if (points.length < 3) return Infinity;
  let minR = Infinity;
  for (let i = 1; i < points.length - 1; i++) {
    const p0 = points[i - 1];
    const p1 = points[i];
    const p2 = points[i + 1];
    const ax = p1.x - p0.x;
    const az = p1.z - p0.z;
    const bx = p2.x - p1.x;
    const bz = p2.z - p1.z;
    const la = Math.hypot(ax, az);
    const lb = Math.hypot(bx, bz);
    const lc = Math.hypot(p2.x - p0.x, p2.z - p0.z);
    if (la < 0.5 || lb < 0.5 || lc < 0.5) continue;

    const cross = Math.abs(ax * bz - az * bx);
    if (cross < 1e-4) continue;
    const r = (la * lb * lc) / (2 * cross);
    if (r < minR) minR = r;
  }
  return minR;
}

/**
 * Smooths lateral normals along a sample list and guards against inverted twists on tight bends.
 */
export function computeSmoothNormals(samples: RoadSamplePoint[]): void {
  const n = samples.length;
  if (n < 2) return;

  const rawNx = new Float64Array(n);
  const rawNz = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const prev = samples[Math.max(0, i - 1)];
    const next = samples[Math.min(n - 1, i + 1)];
    const tx = next.x - prev.x;
    const tz = next.z - prev.z;
    const len = Math.hypot(tx, tz) || 1;
    rawNx[i] = -tz / len;
    rawNz[i] = tx / len;
  }

  for (let i = 0; i < n; i++) {
    if (i === 0 || i === n - 1) {
      samples[i].nx = rawNx[i];
      samples[i].nz = rawNz[i];
    } else {
      const mx = rawNx[i - 1] * 0.25 + rawNx[i] * 0.5 + rawNx[i + 1] * 0.25;
      const mz = rawNz[i - 1] * 0.25 + rawNz[i] * 0.5 + rawNz[i + 1] * 0.25;
      const len = Math.hypot(mx, mz) || 1;
      samples[i].nx = mx / len;
      samples[i].nz = mz / len;
    }
  }
}

/**
 * Checks whether a polyline self-intersects in XZ plane (skipping adjacent segments).
 */
export function polylineSelfIntersects(points: Point2D[]): boolean {
  if (points.length < 4) return false;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    for (let j = i + 2; j < points.length - 1; j++) {
      if (i === 0 && j === points.length - 2) continue;
      const c = points[j];
      const d = points[j + 1];
      const hit = segmentIntersect2D(a.x, a.z, b.x, b.z, c.x, c.z, d.x, d.z, -0.001);
      if (hit) return true;
    }
  }
  return false;
}

/**
 * Evaluates extra continuous auxiliary-lane widths (+right / -left) at arc length `s` along an edge.
 * Smoothstep tapering creates true single-surface acceleration and deceleration lanes with zero overlapping wedges.
 */
export function evaluateEdgeMergeExtrasAtS(
  edge: Pick<RoadEdge, 'mergeZones'>,
  s: number
): { leftExtra: number; rightExtra: number } {
  if (!edge.mergeZones || edge.mergeZones.length === 0) {
    return { leftExtra: 0, rightExtra: 0 };
  }

  let leftExtra = 0;
  let rightExtra = 0;

  for (let i = 0; i < edge.mergeZones.length; i++) {
    const mz = edge.mergeZones[i];
    if (s < mz.sStart - 1e-4 || s > mz.sEnd + 1e-4) continue;

    // Throat sits at low-s (`sStart`) when:
    //  - on_ramp with dir = 1 (ramp enters at sStart and tapers down toward sEnd)
    //  - off_ramp with dir = -1 (traffic travels sEnd -> sStart, widening to throat at sStart)
    const throatAtLowS = (mz.kind === 'on_ramp' && mz.dir === 1) || (mz.kind === 'off_ramp' && mz.dir === -1);

    let extra = 0;
    if (s <= mz.sAuxStart) {
      const u = mz.sAuxStart > mz.sStart ? clamp((s - mz.sStart) / (mz.sAuxStart - mz.sStart), 0, 1) : 1;
      const smooth = u * u * (3 - 2 * u);
      extra = throatAtLowS ? lerp(mz.throatWidth, mz.auxWidth, smooth) : mz.auxWidth * smooth;
    } else if (s <= mz.sAuxEnd) {
      extra = mz.auxWidth;
    } else {
      const u = mz.sEnd > mz.sAuxEnd ? clamp((s - mz.sAuxEnd) / (mz.sEnd - mz.sAuxEnd), 0, 1) : 1;
      const smooth = u * u * (3 - 2 * u);
      extra = throatAtLowS ? mz.auxWidth * (1 - smooth) : lerp(mz.auxWidth, mz.throatWidth, smooth);
    }

    if (mz.side === 1) rightExtra = Math.max(rightExtra, extra);
    else leftExtra = Math.max(leftExtra, extra);
  }

  return { leftExtra, rightExtra };
}

/**
 * Computes signed lateral offsets from road centerline at arc distance `s`,
 * accounting for half-width, shoulder, sidewalk, and active merge/diverge aux lanes.
 */
export function evaluateEdgeCrossSectionAtS(
  edge: Pick<RoadEdge, 'halfWidth' | 'shoulderWidth' | 'sidewalkWidth' | 'mergeZones'>,
  s: number
): {
  roadLeft: number;
  roadRight: number;
  outerLeft: number;
  outerRight: number;
  leftExtra: number;
  rightExtra: number;
} {
  const baseRoadHalf = edge.halfWidth + edge.shoulderWidth;
  const { leftExtra, rightExtra } = evaluateEdgeMergeExtrasAtS(edge, s);
  const roadLeft = baseRoadHalf + leftExtra;
  const roadRight = baseRoadHalf + rightExtra;
  return {
    roadLeft,
    roadRight,
    outerLeft: roadLeft + edge.sidewalkWidth,
    outerRight: roadRight + edge.sidewalkWidth,
    leftExtra,
    rightExtra,
  };
}

/**
 * Checks a generated triangle mesh buffer for degenerate, NaN, or inverted-upward top triangles.
 */
export function countMeshGeometryIssues(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  normals?: ArrayLike<number>
): number {
  let issues = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;
    const ax = positions[ia];
    const ay = positions[ia + 1];
    const az = positions[ia + 2];
    const bx = positions[ib];
    const by = positions[ib + 1];
    const bz = positions[ib + 2];
    const cx = positions[ic];
    const cy = positions[ic + 1];
    const cz = positions[ic + 2];

    if (
      !Number.isFinite(ax) ||
      !Number.isFinite(ay) ||
      !Number.isFinite(az) ||
      !Number.isFinite(bx) ||
      !Number.isFinite(by) ||
      !Number.isFinite(bz) ||
      !Number.isFinite(cx) ||
      !Number.isFinite(cy) ||
      !Number.isFinite(cz)
    ) {
      issues++;
      continue;
    }

    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;

    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const area2 = Math.hypot(nx, ny, nz);
    if (area2 < 1e-5) {
      issues++;
      continue;
    }

    if (normals) {
      const dot = nx * normals[ia] + ny * normals[ia + 1] + nz * normals[ia + 2];
      if (dot < -1e-4) {
        issues++;
      }
    }
  }
  return issues;
}
