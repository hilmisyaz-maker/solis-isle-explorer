import { JUNCTION_SOLVER_CONFIG } from '../config/WorldConfig';
import { Point2D, clamp, dist2D, distToSegment2D, lerp } from '../world/Noise';
import type { JunctionCrosswalkSpec, JunctionPatchSpec, RoadEdge, RoadNode } from './RoadGraph';

export interface SolverIncidentRay {
  edge: RoadEdge;
  isStart: boolean;
  dirX: number;
  dirZ: number;
  angle: number;
  halfWidth: number;
  halfTotalWidth: number;
  elevAtNode: number;
}

export interface SolvedJunctionMarking {
  cx: number;
  cz: number;
  y?: number;
  tx: number;
  tz: number;
  nx: number;
  nz: number;
  halfLen: number;
  halfWidth: number;
  kind: 'centerline_end' | 'turn_dash' | 'lane_arrow';
}

export type EvalEdgeAtSFn = (
  edge: RoadEdge,
  targetS: number
) => { x: number; y: number; z: number; tx: number; tz: number; nx: number; nz: number };

function signedAreaXZ(poly: Point2D[]): number {
  let s = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    s += a.x * b.z - b.x * a.z;
  }
  return s * 0.5;
}

function orient2DXZ(a: Point2D, b: Point2D, c: Point2D): number {
  return (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
}

function pointInTri2DXZ(p: Point2D, a: Point2D, b: Point2D, c: Point2D): boolean {
  const eps = -1e-5;
  const o1 = orient2DXZ(a, b, p);
  const o2 = orient2DXZ(b, c, p);
  const o3 = orient2DXZ(c, a, p);
  return o1 >= eps && o2 >= eps && o3 >= eps;
}

function segsProperlyIntersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D): boolean {
  const o1 = orient2DXZ(a, b, c);
  const o2 = orient2DXZ(a, b, d);
  const o3 = orient2DXZ(c, d, a);
  const o4 = orient2DXZ(c, d, b);
  return ((o1 > 1e-4 && o2 < -1e-4) || (o1 < -1e-4 && o2 > 1e-4)) &&
    ((o3 > 1e-4 && o4 < -1e-4) || (o3 < -1e-4 && o4 > 1e-4));
}

export function polygonSelfIntersectsXZ(poly: Point2D[]): boolean {
  const n = poly.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = poly[j];
      const d = poly[(j + 1) % n];
      if (segsProperlyIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

export function convexHullXZ(pts: Point2D[]): Point2D[] {
  if (pts.length <= 3) return pts.slice();
  const sorted = pts
    .slice()
    .sort((a, b) => (a.x !== b.x ? a.x - b.x : a.z - b.z));
  const lower: Point2D[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && orient2DXZ(lower[lower.length - 2], lower[lower.length - 1], p) <= 1e-5) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Point2D[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && orient2DXZ(upper[upper.length - 2], upper[upper.length - 1], p) <= 1e-5) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function dedupePolygonXZ(pts: Point2D[], minStep = 0.25): Point2D[] {
  const out: Point2D[] = [];
  for (const p of pts) {
    if (out.length === 0 || dist2D(out[out.length - 1].x, out[out.length - 1].z, p.x, p.z) >= minStep) {
      out.push(p);
    }
  }
  while (out.length > 3 && dist2D(out[0].x, out[0].z, out[out.length - 1].x, out[out.length - 1].z) < minStep) {
    out.pop();
  }
  return out;
}

function simplifyCollinearXZ(pts: Point2D[], tol = 0.35): Point2D[] {
  if (pts.length <= 3) return pts.slice();
  let cur = pts.slice();
  let changed = true;
  let guard = 8;
  while (changed && cur.length > 3 && guard-- > 0) {
    changed = false;
    const nextPts: Point2D[] = [];
    const n = cur.length;
    for (let i = 0; i < n; i++) {
      const a = cur[(i - 1 + n) % n];
      const b = cur[i];
      const c = cur[(i + 1) % n];
      const dot = (b.x - a.x) * (c.x - b.x) + (b.z - a.z) * (c.z - b.z);
      const d = distToSegment2D(b.x, b.z, a.x, a.z, c.x, c.z).dist;
      if (dot > 0 && d < tol && cur.length - (i + 1 - nextPts.length) >= 3 && n - 1 >= 3) {
        changed = true;
        continue;
      }
      nextPts.push(b);
    }
    if (nextPts.length >= 3) cur = nextPts;
    else break;
  }
  return cur;
}

function pointInPolygonXZ(px: number, pz: number, poly: Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const zi = poly[i].z;
    const xj = poly[j].x;
    const zj = poly[j].z;
    const intersect = zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function minDistToPolyBoundaryXZ(px: number, pz: number, poly: Point2D[]): number {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const d = distToSegment2D(px, pz, a.x, a.z, b.x, b.z).dist;
    if (d < best) best = d;
  }
  return best;
}

function minTriAngleDeg(a: Point2D, b: Point2D, c: Point2D): number {
  const abx = b.x - a.x;
  const abz = b.z - a.z;
  const bcx = c.x - b.x;
  const bcz = c.z - b.z;
  const cax = a.x - c.x;
  const caz = a.z - c.z;
  const la = Math.hypot(abx, abz);
  const lb = Math.hypot(bcx, bcz);
  const lc = Math.hypot(cax, caz);
  if (la < 1e-4 || lb < 1e-4 || lc < 1e-4) return 0;
  const a1 = Math.acos(clamp((-(abx * cax + abz * caz)) / (la * lc), -1, 1));
  const a2 = Math.acos(clamp((-(bcx * abx + bcz * abz)) / (lb * la), -1, 1));
  const a3 = Math.PI - a1 - a2;
  return (Math.min(a1, a2, a3) * 180) / Math.PI;
}

function runLawsonFlipsXZ(
  verts: Point2D[],
  tris: number[],
  minAreaReq: number,
  maxIter = 48
): void {
  const edgeKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  for (let iter = 0; iter < maxIter; iter++) {
    const edgeAdj = new Map<string, number[]>();
    const numTris = tris.length / 3;
    for (let t = 0; t < numTris; t++) {
      const i0 = tris[t * 3];
      const i1 = tris[t * 3 + 1];
      const i2 = tris[t * 3 + 2];
      for (const [u, v] of [
        [i0, i1],
        [i1, i2],
        [i2, i0],
      ]) {
        const k = edgeKey(u, v);
        let arr = edgeAdj.get(k);
        if (!arr) {
          arr = [];
          edgeAdj.set(k, arr);
        }
        arr.push(t);
      }
    }

    let flipped = false;
    for (const [, adj] of edgeAdj) {
      if (adj.length !== 2) continue;
      const t1 = adj[0];
      const t2 = adj[1];
      const aTri = [tris[t1 * 3], tris[t1 * 3 + 1], tris[t1 * 3 + 2]];
      const bTri = [tris[t2 * 3], tris[t2 * 3 + 1], tris[t2 * 3 + 2]];

      let sharedPos = -1;
      for (let p = 0; p < 3; p++) {
        const u = aTri[p];
        const v = aTri[(p + 1) % 3];
        if (bTri.includes(u) && bTri.includes(v)) {
          sharedPos = p;
          break;
        }
      }
      if (sharedPos < 0) continue;
      const u = aTri[sharedPos];
      const v = aTri[(sharedPos + 1) % 3];
      const oppA = aTri[(sharedPos + 2) % 3];
      const oppB = bTri.find((idx) => idx !== u && idx !== v);
      if (oppB === undefined || oppA === oppB) continue;

      const pU = verts[u];
      const pV = verts[v];
      const pA = verts[oppA];
      const pB = verts[oppB];
      const c1 = orient2DXZ(pA, pB, pU);
      const c2 = orient2DXZ(pA, pB, pV);
      if (c1 * c2 >= -1e-4) continue;
      const d1 = orient2DXZ(pU, pV, pA);
      const d2 = orient2DXZ(pU, pV, pB);
      if (d1 * d2 >= -1e-4) continue;

      const oldMinAng = Math.min(minTriAngleDeg(pU, pV, pA), minTriAngleDeg(pV, pU, pB));
      const area1 = Math.abs(orient2DXZ(pA, pB, pU)) * 0.5;
      const area2 = Math.abs(orient2DXZ(pA, pB, pV)) * 0.5;
      if (area1 < minAreaReq || area2 < minAreaReq) continue;
      const newMinAng = Math.min(minTriAngleDeg(pA, pB, pU), minTriAngleDeg(pA, pB, pV));
      if (newMinAng <= oldMinAng + 0.15) continue;

      if (orient2DXZ(pA, pB, pU) > 0) {
        tris[t1 * 3] = oppA;
        tris[t1 * 3 + 1] = oppB;
        tris[t1 * 3 + 2] = u;
        tris[t2 * 3] = oppB;
        tris[t2 * 3 + 1] = oppA;
        tris[t2 * 3 + 2] = v;
      } else {
        tris[t1 * 3] = oppB;
        tris[t1 * 3 + 1] = oppA;
        tris[t1 * 3 + 2] = u;
        tris[t2 * 3] = oppA;
        tris[t2 * 3 + 1] = oppB;
        tris[t2 * 3 + 2] = v;
      }
      flipped = true;
      break;
    }
    if (!flipped) break;
  }
}

/**
 * Bowyer-Watson Delaunay triangulation on subdivided boundary + hexagonal interior Steiner lattice
 * for elongated or irregular simple polygons where direct boundary ear-clipping cannot reach >= 20 deg.
 */
function triangulateQualitySteinerDelaunayXZ(
  poly: Point2D[],
  minAreaReq: number,
  minAngleReq: number
): { patchVertices: Point2D[]; triangles: number[]; minAreaSqM: number; minAngleDeg: number; valid: boolean } | null {
  const n = poly.length;
  if (n < 3) return null;

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let minEdge = Infinity;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    if (a.x < minX) minX = a.x;
    if (a.x > maxX) maxX = a.x;
    if (a.z < minZ) minZ = a.z;
    if (a.z > maxZ) maxZ = a.z;
    const el = dist2D(a.x, a.z, b.x, b.z);
    if (el > 0.5 && el < minEdge) minEdge = el;
  }
  const polyArea = Math.abs(signedAreaXZ(poly));
  if (polyArea < 1.0) return null;

  const span = Math.max(maxX - minX, maxZ - minZ);
  const stepOptions = [
    clamp(minEdge * 0.95, 2.6, 8.5),
    clamp(span / 6, 3.0, 6.5),
    clamp(minEdge * 0.72, 1.8, 4.5),
  ];

  for (const h of stepOptions) {
    const verts: Point2D[] = [];
    const boundaryCountList: number[] = [];
    for (let i = 0; i < n; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % n];
      const len = dist2D(a.x, a.z, b.x, b.z);
      const segs = Math.max(1, Math.round(len / h));
      boundaryCountList.push(segs);
      for (let s = 0; s < segs; s++) {
        const t = s / segs;
        verts.push({ x: lerp(a.x, b.x, t), z: lerp(a.z, b.z, t) });
      }
    }
    const nBoundary = verts.length;

    // Hexagonal interior Steiner lattice with strict boundary clearance >= 0.48 * h
    const dzRow = h * 0.8660254;
    const minClr = h * 0.48;
    let rowIdx = 0;
    for (let wz = minZ + minClr; wz <= maxZ - minClr; wz += dzRow) {
      const xShift = (rowIdx++ & 1) * (h * 0.5);
      for (let wx = minX + minClr + xShift; wx <= maxX - minClr; wx += h) {
        if (pointInPolygonXZ(wx, wz, poly) && minDistToPolyBoundaryXZ(wx, wz, poly) >= minClr) {
          verts.push({ x: wx, z: wz });
        }
      }
    }

    // Super-triangle containing all points
    const margin = Math.max(100, span * 4);
    const midX = (minX + maxX) * 0.5;
    const midZ = (minZ + maxZ) * 0.5;
    const st0 = verts.length;
    const st1 = st0 + 1;
    const st2 = st0 + 2;
    const allPts = verts.concat([
      { x: midX - margin * 2, z: midZ - margin },
      { x: midX + margin * 2, z: midZ - margin },
      { x: midX, z: midZ + margin * 2.5 },
    ]);

    let dtTris: Array<[number, number, number]> = [[st0, st1, st2]];
    const circumContains = (a: Point2D, b: Point2D, c: Point2D, p: Point2D): boolean => {
      const ax = a.x - p.x;
      const az = a.z - p.z;
      const bx = b.x - p.x;
      const bz = b.z - p.z;
      const cx = c.x - p.x;
      const cz = c.z - p.z;
      const det =
        (ax * ax + az * az) * (bx * cz - cx * bz) -
        (bx * bx + bz * bz) * (ax * cz - cx * az) +
        (cx * cx + cz * cz) * (ax * bz - bx * az);
      return orient2DXZ(a, b, c) > 0 ? det > 1e-8 : det < -1e-8;
    };

    for (let pi = 0; pi < verts.length; pi++) {
      const p = allPts[pi];
      const bad: number[] = [];
      for (let ti = 0; ti < dtTris.length; ti++) {
        const [i0, i1, i2] = dtTris[ti];
        if (circumContains(allPts[i0], allPts[i1], allPts[i2], p)) {
          bad.push(ti);
        }
      }
      const edgeCounts = new Map<string, { u: number; v: number; count: number }>();
      const badSet = new Set(bad);
      for (const bi of bad) {
        const [i0, i1, i2] = dtTris[bi];
        for (const [u, v] of [
          [i0, i1],
          [i1, i2],
          [i2, i0],
        ]) {
          const k = u < v ? `${u}:${v}` : `${v}:${u}`;
          const cur = edgeCounts.get(k);
          if (cur) cur.count++;
          else edgeCounts.set(k, { u, v, count: 1 });
        }
      }
      dtTris = dtTris.filter((_, idx) => !badSet.has(idx));
      for (const e of edgeCounts.values()) {
        if (e.count === 1) {
          if (orient2DXZ(allPts[e.u], allPts[e.v], p) > 0) {
            dtTris.push([e.u, e.v, pi]);
          } else {
            dtTris.push([e.v, e.u, pi]);
          }
        }
      }
    }

    // Filter out super-triangle & outside-polygon triangles
    const keptTris: number[] = [];
    let keptAreaSum = 0;
    const hasEdgeSet = new Set<string>();
    for (const [i0, i1, i2] of dtTris) {
      if (i0 >= st0 || i1 >= st0 || i2 >= st0) continue;
      const a = verts[i0];
      const b = verts[i1];
      const c = verts[i2];
      const cxT = (a.x + b.x + c.x) / 3;
      const czT = (a.z + b.z + c.z) / 3;
      if (!pointInPolygonXZ(cxT, czT, poly)) continue;
      const cr = orient2DXZ(a, b, c);
      if (Math.abs(cr) * 0.5 < minAreaReq) continue;
      keptAreaSum += Math.abs(cr) * 0.5;
      if (cr > 0) keptTris.push(i0, i1, i2);
      else keptTris.push(i0, i2, i1);
      for (const [u, v] of [
        [i0, i1],
        [i1, i2],
        [i2, i0],
      ]) {
        hasEdgeSet.add(u < v ? `${u}:${v}` : `${v}:${u}`);
      }
    }

    // Verify all constrained boundary segments are intact & area coverage is exact
    let boundaryIntact = Math.abs(keptAreaSum - polyArea) <= Math.max(0.8, polyArea * 0.015);
    if (boundaryIntact) {
      for (let bi = 0; bi < nBoundary; bi++) {
        const bj = (bi + 1) % nBoundary;
        const bk = bi < bj ? `${bi}:${bj}` : `${bj}:${bi}`;
        if (!hasEdgeSet.has(bk)) {
          boundaryIntact = false;
          break;
        }
      }
    }
    if (!boundaryIntact || keptTris.length < 3) continue;

    runLawsonFlipsXZ(verts, keptTris, minAreaReq, 32);

    let minArea = Infinity;
    let minAngle = 180;
    for (let ti = 0; ti + 2 < keptTris.length; ti += 3) {
      const p0 = verts[keptTris[ti]];
      const p1 = verts[keptTris[ti + 1]];
      const p2 = verts[keptTris[ti + 2]];
      const area = Math.abs(orient2DXZ(p0, p1, p2)) * 0.5;
      const ang = minTriAngleDeg(p0, p1, p2);
      if (area < minArea) minArea = area;
      if (ang < minAngle) minAngle = ang;
    }

    if (minArea >= minAreaReq && minAngle >= minAngleReq) {
      return {
        patchVertices: verts,
        triangles: keptTris,
        minAreaSqM: minArea,
        minAngleDeg: minAngle,
        valid: true,
      };
    }
  }
  return null;
}

/**
 * Ear-clipping triangulation for a simple polygon in XZ with Steiner CDT + Lawson edge-flip refinement.
 * Guarantees outward +Y triangles (CCW in XZ), >= minTriAreaSqM area, and >= minTriAngleDeg angles.
 */
export function triangulatePolygonEarClipXZ(rawPoly: Point2D[]): {
  polygon: Point2D[];
  patchVertices: Point2D[];
  triangles: number[];
  minAreaSqM: number;
  minAngleDeg: number;
  valid: boolean;
} {
  let poly = simplifyCollinearXZ(dedupePolygonXZ(rawPoly, 0.35), 0.35);
  if (poly.length < 3) {
    return { polygon: poly, patchVertices: poly, triangles: [], minAreaSqM: 0, minAngleDeg: 0, valid: false };
  }
  if (signedAreaXZ(poly) < 0) {
    poly = poly.slice().reverse();
  }

  const n = poly.length;
  // Prefer clean star-centroid triangulation when strictly inside simple boundary with fat triangles (>= 20 deg, >= 0.1 m2)
  let cx = 0;
  let cz = 0;
  for (let i = 0; i < n; i++) {
    cx += poly[i].x;
    cz += poly[i].z;
  }
  const centroid: Point2D = { x: cx / n, z: cz / n };
  let starOk = n >= 3 && !polygonSelfIntersectsXZ(poly);
  let starMinArea = Infinity;
  let starMinAngle = 180;
  if (starOk) {
    for (let i = 0; i < n; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % n];
      const cr = orient2DXZ(centroid, a, b);
      const area = cr * 0.5;
      if (cr <= 0.15 || area < JUNCTION_SOLVER_CONFIG.minTriAreaSqM) {
        starOk = false;
        break;
      }
      const ang = minTriAngleDeg(centroid, a, b);
      if (ang < starMinAngle) starMinAngle = ang;
      if (area < starMinArea) starMinArea = area;
    }
  }
  if (starOk && starMinAngle >= JUNCTION_SOLVER_CONFIG.minTriAngleDeg) {
    const patchVertices = [centroid, ...poly];
    const tris: number[] = [];
    for (let i = 0; i < n; i++) {
      tris.push(0, i + 1, ((i + 1) % n) + 1);
    }
    return {
      polygon: poly,
      patchVertices,
      triangles: tris,
      minAreaSqM: starMinArea,
      minAngleDeg: starMinAngle,
      valid: true,
    };
  }

  // Try quality Constrained Bowyer-Watson Delaunay mesh with boundary subdivision + interior Steiner lattice
  if (!polygonSelfIntersectsXZ(poly)) {
    const cdt = triangulateQualitySteinerDelaunayXZ(
      poly,
      JUNCTION_SOLVER_CONFIG.minTriAreaSqM,
      JUNCTION_SOLVER_CONFIG.minTriAngleDeg
    );
    if (cdt) {
      return {
        polygon: poly,
        patchVertices: cdt.patchVertices,
        triangles: cdt.triangles,
        minAreaSqM: cdt.minAreaSqM,
        minAngleDeg: cdt.minAngleDeg,
        valid: true,
      };
    }
  }

  // Max-min-angle ear clipping fallback + Lawson edge-flips
  const idxList: number[] = [];
  for (let i = 0; i < n; i++) idxList.push(i);

  const triangles: number[] = [];
  let guard = n * n + 16;

  while (idxList.length > 3 && guard-- > 0) {
    const m = idxList.length;
    let bestPos = -1;
    let bestAngle = -1;
    let bestArea = 0;

    for (let i = 0; i < m; i++) {
      const i0 = idxList[(i - 1 + m) % m];
      const i1 = idxList[i];
      const i2 = idxList[(i + 1) % m];
      const a = poly[i0];
      const b = poly[i1];
      const c = poly[i2];
      const cross = orient2DXZ(a, b, c);
      if (cross <= 1e-4) continue;

      let containsOther = false;
      for (let k = 0; k < m; k++) {
        const ik = idxList[k];
        if (ik === i0 || ik === i1 || ik === i2) continue;
        if (pointInTri2DXZ(poly[ik], a, b, c)) {
          containsOther = true;
          break;
        }
      }
      if (containsOther) continue;

      const area = cross * 0.5;
      const ang = area >= JUNCTION_SOLVER_CONFIG.minTriAreaSqM ? minTriAngleDeg(a, b, c) : -1;
      if (ang > bestAngle) {
        bestAngle = ang;
        bestPos = i;
        bestArea = area;
      }
    }

    if (bestPos < 0) break;
    const i0 = idxList[(bestPos - 1 + m) % m];
    const i1 = idxList[bestPos];
    const i2 = idxList[(bestPos + 1) % m];
    if (bestArea >= JUNCTION_SOLVER_CONFIG.minTriAreaSqM) {
      triangles.push(i0, i1, i2);
    }
    idxList.splice(bestPos, 1);
  }

  if (idxList.length === 3) {
    const [i0, i1, i2] = idxList;
    const cr = orient2DXZ(poly[i0], poly[i1], poly[i2]);
    if (Math.abs(cr) * 0.5 >= JUNCTION_SOLVER_CONFIG.minTriAreaSqM) {
      if (cr > 0) triangles.push(i0, i1, i2);
      else triangles.push(i0, i2, i1);
    }
  }

  const patchVertices = poly.slice();
  if (triangles.length >= 3 && idxList.length === 3 && !polygonSelfIntersectsXZ(poly)) {
    runLawsonFlipsXZ(patchVertices, triangles, JUNCTION_SOLVER_CONFIG.minTriAreaSqM, 48);
  }

  let minArea = Infinity;
  let minAngle = 180;
  for (let ti = 0; ti + 2 < triangles.length; ti += 3) {
    const p0 = patchVertices[triangles[ti]];
    const p1 = patchVertices[triangles[ti + 1]];
    const p2 = patchVertices[triangles[ti + 2]];
    const area = Math.abs(orient2DXZ(p0, p1, p2)) * 0.5;
    const ang = minTriAngleDeg(p0, p1, p2);
    if (area < minArea) minArea = area;
    if (ang < minAngle) minAngle = ang;
  }

  const valid =
    triangles.length >= 3 &&
    idxList.length === 3 &&
    minArea >= JUNCTION_SOLVER_CONFIG.minTriAreaSqM &&
    minAngle >= JUNCTION_SOLVER_CONFIG.minTriAngleDeg &&
    !polygonSelfIntersectsXZ(poly);

  return {
    polygon: poly,
    patchVertices,
    triangles,
    minAreaSqM: minArea === Infinity ? 0 : minArea,
    minAngleDeg: minAngle === 180 ? 0 : minAngle,
    valid,
  };
}

/**
 * Merges closely spaced surface intersection nodes (< 12 m) prior to junction polygon synthesis,
 * protecting highway, ramp, interchange, merge, roundabout, and lab fixture nodes.
 */
export function mergeCloseSurfaceNodes(
  nodes: Map<string, RoadNode>,
  edges: RoadEdge[],
  edgeById: Map<string, RoadEdge>,
  protectedNodeIds: Set<string>,
  recomputeEdgeBounds: (ed: RoadEdge) => void,
  minDist = JUNCTION_SOLVER_CONFIG.mergeNodeDistMeters
): number {
  let mergedCount = 0;
  const cellSize = Math.max(16, minDist * 2);
  const grid = new Map<number, RoadNode[]>();
  const key = (gx: number, gz: number) => (gx + 2048) * 4096 + (gz + 2048);

  const isMergeable = (n: RoadNode): boolean => {
    if (protectedNodeIds.has(n.id)) return false;
    if (n.kind === 'interchange' || n.kind === 'merge' || n.kind === 'roundabout') return false;
    if (n.edgeIds.length < 2) return false;
    for (const eid of n.edgeIds) {
      const ed = edgeById.get(eid);
      if (ed && (ed.tier === 'highway' || ed.tier === 'ramp' || ed.totalLength < 22)) return false;
    }
    return true;
  };

  for (const n of nodes.values()) {
    if (!isMergeable(n)) continue;
    const k = key(Math.floor(n.x / cellSize), Math.floor(n.z / cellSize));
    let b = grid.get(k);
    if (!b) {
      b = [];
      grid.set(k, b);
    }
    b.push(n);
  }

  const removed = new Set<string>();
  for (const keep of nodes.values()) {
    if (removed.has(keep.id) || !isMergeable(keep)) continue;
    const gx = Math.floor(keep.x / cellSize);
    const gz = Math.floor(keep.z / cellSize);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const bucket = grid.get(key(gx + dx, gz + dz));
        if (!bucket) continue;
        for (const drop of bucket) {
          if (drop.id === keep.id || removed.has(drop.id) || !isMergeable(drop)) continue;
          if (Math.abs(keep.elevation - drop.elevation) > 2.2) continue;
          const d = dist2D(keep.x, keep.z, drop.x, drop.z);
          if (d >= minDist) continue;
          // Do not merge nodes connected by a single short direct edge unless safe to collapse
          const sharedDirect = keep.edgeIds.filter((eid) => drop.edgeIds.includes(eid));
          if (sharedDirect.some((eid) => (edgeById.get(eid)?.totalLength ?? 0) > minDist * 1.4)) continue;

          removed.add(drop.id);
          mergedCount++;
          for (const eid of [...drop.edgeIds]) {
            const ed = edgeById.get(eid);
            if (!ed) continue;
            if (sharedDirect.includes(eid)) {
              const eIdx = edges.indexOf(ed);
              if (eIdx >= 0) edges.splice(eIdx, 1);
              edgeById.delete(eid);
              keep.edgeIds = keep.edgeIds.filter((x) => x !== eid);
              continue;
            }
            if (ed.startNodeId === drop.id) {
              ed.startNodeId = keep.id;
              ed.samples[0].x = keep.x;
              ed.samples[0].z = keep.z;
              ed.samples[0].y = keep.elevation;
            }
            if (ed.endNodeId === drop.id) {
              ed.endNodeId = keep.id;
              const last = ed.samples.length - 1;
              ed.samples[last].x = keep.x;
              ed.samples[last].z = keep.z;
              ed.samples[last].y = keep.elevation;
            }
            if (ed.startNodeId === ed.endNodeId) {
              const eIdx = edges.indexOf(ed);
              if (eIdx >= 0) edges.splice(eIdx, 1);
              edgeById.delete(eid);
              continue;
            }
            if (!keep.edgeIds.includes(eid)) keep.edgeIds.push(eid);
            recomputeEdgeBounds(ed);
          }
          drop.edgeIds = [];
          nodes.delete(drop.id);
        }
      }
    }
  }
  return mergedCount;
}

/**
 * Solves ONE non-overlapping intersection polygon with rounded corner fillets,
 * spike guard (< 25 deg -> Y with curbed median island, > 5 legs -> roundabout),
 * ear-clipping triangulation, outward-normal sidewalk ribbons, and lane-graph markings.
 */
export function solveJunctionPatchV2(
  node: RoadNode,
  groundRays: SolverIncidentRay[],
  minRayY: number,
  evaluateEdgeAtS: EvalEdgeAtSFn,
  hasSignal: boolean
): JunctionPatchSpec {
  groundRays.sort((a, b) => a.angle - b.angle);
  const nRays = groundRays.length;
  const maxRoadHalf = Math.max(...groundRays.map((r) => r.halfTotalWidth));
  const hasArterial = groundRays.some((r) => r.edge.tier === 'arterial' || r.edge.tier === 'ramp');
  const hasSidewalkAny = groundRays.some((r) => r.edge.sidewalkWidth > 0);
  const cornerRadius = hasArterial
    ? clamp(16.5 + Math.max(0, maxRoadHalf - 9) * 0.6, JUNCTION_SOLVER_CONFIG.arterialFilletRadiusMeters[0], JUNCTION_SOLVER_CONFIG.arterialFilletRadiusMeters[1])
    : clamp(7.5 + Math.max(0, maxRoadHalf - 5.5) * 0.4, JUNCTION_SOLVER_CONFIG.townFilletRadiusMeters[0], JUNCTION_SOLVER_CONFIG.townFilletRadiusMeters[1]);

  // Roundabout conversion for > 5 ground approaches (or existing roundabout node)
  const isRoundabout =
    node.kind === 'roundabout' || nRays >= JUNCTION_SOLVER_CONFIG.roundaboutMinApproaches;

  const angleGaps: number[] = [];
  for (let i = 0; i < nRays; i++) {
    const a0 = groundRays[i].angle;
    const a1 = i + 1 < nRays ? groundRays[i + 1].angle : groundRays[0].angle + Math.PI * 2;
    angleGaps.push(Math.max(0.05, a1 - a0));
  }
  const minInteriorGapDeg = (Math.min(...angleGaps) * 180) / Math.PI;

  const trims = new Map<SolverIncidentRay, number>();
  if (isRoundabout) {
    const rOuter = clamp(maxRoadHalf * 2.15, 19.0, 29.0);
    for (let i = 0; i < nRays; i++) {
      const r = groundRays[i];
      const trim = clamp(rOuter + 2.5, 12.0, r.edge.totalLength * 0.36);
      trims.set(r, trim);
      if (r.isStart) r.edge.trimStart = Math.max(r.edge.trimStart, trim);
      else r.edge.trimEnd = Math.max(r.edge.trimEnd, trim);
    }
  } else {
    for (let i = 0; i < nRays; i++) {
      const r = groundRays[i];
      const prev = groundRays[(i - 1 + nRays) % nRays];
      const next = groundRays[(i + 1) % nRays];
      const gapPrev = angleGaps[(i - 1 + nRays) % nRays];
      const gapNext = angleGaps[i];
      const minGap = Math.min(gapPrev, gapNext);

      const sinHalf = Math.max(0.24, Math.sin(Math.min(Math.PI * 0.85, minGap) * 0.5));
      const reqPrev =
        (r.halfTotalWidth + prev.halfTotalWidth + 1.8) /
        Math.max(0.24, Math.sin(Math.min(Math.PI * 0.85, gapPrev) * 0.5));
      const reqNext =
        (r.halfTotalWidth + next.halfTotalWidth + 1.8) /
        Math.max(0.24, Math.sin(Math.min(Math.PI * 0.85, gapNext) * 0.5));
      const miterSetback = Math.max(reqPrev, reqNext, (maxRoadHalf + cornerRadius * 0.55) / Math.max(0.45, sinHalf));
      const desiredTrim = clamp(
        Math.max(maxRoadHalf + cornerRadius * 0.62, Math.min(miterSetback, maxRoadHalf * 2.8 + cornerRadius)),
        8.5,
        r.edge.totalLength * 0.36
      );
      trims.set(r, desiredTrim);
      if (r.isStart) r.edge.trimStart = Math.max(r.edge.trimStart, desiredTrim);
      else r.edge.trimEnd = Math.max(r.edge.trimEnd, desiredTrim);
    }
  }

  const rawPolygon: Point2D[] = [];
  const sidewalkRibbons: Array<{ inner: Point2D[]; outer: Point2D[] }> = [];
  const curbCorners: Point2D[][] = [];
  const medianIslands: Point2D[][] = [];
  const crosswalks: JunctionCrosswalkSpec[] = [];
  const stopBars: JunctionCrosswalkSpec[] = [];
  const laneMarkings: SolvedJunctionMarking[] = [];

  const isInsideAnyCarriageway = (px: number, pz: number): boolean => {
    for (let k = 0; k < nRays; k++) {
      const r = groundRays[k];
      const trim = trims.get(r) ?? 10;
      const samps = r.edge.samples;
      for (let si = 0; si < samps.length - 1; si++) {
        const sa = samps[si];
        const sb = samps[si + 1];
        const sMid = (sa.s + sb.s) * 0.5;
        if (r.isStart ? sMid < trim - 0.35 : sMid > r.edge.totalLength - trim + 0.35) continue;
        if (distToSegment2D(px, pz, sa.x, sa.z, sb.x, sb.z).dist < r.halfWidth + 0.18) {
          return true;
        }
      }
    }
    return false;
  };

  let skipNextRightOut = false;
  for (let i = 0; i < nRays; i++) {
    const rA = groundRays[i];
    const rB = groundRays[(i + 1) % nRays];
    const gap = angleGaps[i];
    const gapDeg = (gap * 180) / Math.PI;

    const trimA = trims.get(rA)!;
    const trimB = trims.get(rB)!;
    const sA = rA.isStart ? trimA : Math.max(0, rA.edge.totalLength - trimA);
    const sB = rB.isStart ? trimB : Math.max(0, rB.edge.totalLength - trimB);
    const poseA = evaluateEdgeAtS(rA.edge, sA);
    const poseB = evaluateEdgeAtS(rB.edge, sB);

    // Along outward rA.dir = (dirX, dirZ):
    //   rightOutA (at -theta) = (+dirZ, -dirX)
    //   leftOutA  (at +theta) = (-dirZ, +dirX)
    const rightOutA: Point2D = {
      x: poseA.x + rA.dirZ * rA.halfTotalWidth,
      z: poseA.z - rA.dirX * rA.halfTotalWidth,
    };
    const leftOutA: Point2D = {
      x: poseA.x - rA.dirZ * rA.halfTotalWidth,
      z: poseA.z + rA.dirX * rA.halfTotalWidth,
    };
    const rightOutB: Point2D = {
      x: poseB.x + rB.dirZ * rB.halfTotalWidth,
      z: poseB.z - rB.dirX * rB.halfTotalWidth,
    };

    const isOverlapCrotch = gapDeg < 55 && orient2DXZ(node, leftOutA, rightOutB) <= 0.25;
    if (!skipNextRightOut) {
      rawPolygon.push(rightOutA);
    }
    rawPolygon.push(leftOutA);
    skipNextRightOut = isOverlapCrotch;

    // Corner fillet between leftOutA (on rA) and rightOutB (on rB)
    const dAB = dist2D(leftOutA.x, leftOutA.z, rightOutB.x, rightOutB.z);
    if (dAB > 0.6 && !isOverlapCrotch) {
      const midX = (leftOutA.x + rightOutB.x) * 0.5;
      const midZ = (leftOutA.z + rightOutB.z) * 0.5;
      const isStraightSide = gapDeg >= 158;
      let ctrlX = midX;
      let ctrlZ = midZ;
      if (!isStraightSide) {
        const denom = rA.dirX * rB.dirZ - rA.dirZ * rB.dirX;
        if (Math.abs(denom) > 0.18 && gapDeg >= 30) {
          const dx = rightOutB.x - leftOutA.x;
          const dz = rightOutB.z - leftOutA.z;
          const tRay = (dx * rB.dirZ - dz * rB.dirX) / denom;
          const candX = leftOutA.x + rA.dirX * tRay;
          const candZ = leftOutA.z + rA.dirZ * tRay;
          if (dist2D(candX, candZ, midX, midZ) < cornerRadius * 1.15) {
            ctrlX = lerp(midX, candX, 0.72);
            ctrlZ = lerp(midZ, candZ, 0.72);
          } else {
            ctrlX = lerp(midX, node.x, gapDeg > 110 ? 0.12 : 0.24);
            ctrlZ = lerp(midZ, node.z, gapDeg > 110 ? 0.12 : 0.24);
          }
        } else {
          ctrlX = lerp(midX, node.x, gapDeg < 35 ? 0.1 : 0.18);
          ctrlZ = lerp(midZ, node.z, gapDeg < 35 ? 0.1 : 0.18);
        }
      }

      const filletArc: Point2D[] = [];
      const arcSteps = isStraightSide ? 1 : 4;
      for (let st = 0; st <= arcSteps; st++) {
        const t = st / arcSteps;
        const omt = 1 - t;
        const fx = omt * omt * leftOutA.x + 2 * omt * t * ctrlX + t * t * rightOutB.x;
        const fz = omt * omt * leftOutA.z + 2 * omt * t * ctrlZ + t * t * rightOutB.z;
        const pt = { x: fx, z: fz };
        filletArc.push(pt);
      }
      // Only push fillet midpoint onto asphalt perimeter when sagitta is substantial (>= 18% of chord)
      if (!isStraightSide && filletArc.length === 5) {
        const sagitta = distToSegment2D(
          filletArc[2].x,
          filletArc[2].z,
          leftOutA.x,
          leftOutA.z,
          rightOutB.x,
          rightOutB.z
        ).dist;
        if (sagitta >= Math.max(1.5, dAB * 0.18)) {
          rawPolygon.push(filletArc[2]);
        }
      }
      curbCorners.push(filletArc);

      // Outward-normal sidewalk/curb offset (NEVER inward / overlapping any roadway lane!)
      if (gapDeg >= 28 && (rA.edge.sidewalkWidth > 0 || rB.edge.sidewalkWidth > 0) && filletArc.length >= 2) {
        const swWidth = clamp(Math.max(rA.edge.sidewalkWidth, rB.edge.sidewalkWidth, 1.8), 1.6, 3.0);
        const outerPts: Point2D[] = [];
        let cleanRibbon = true;
        for (let k = 0; k < filletArc.length; k++) {
          const prev = filletArc[Math.max(0, k - 1)];
          const next = filletArc[Math.min(filletArc.length - 1, k + 1)];
          const tx = next.x - prev.x;
          const tz = next.z - prev.z;
          const tl = Math.hypot(tx, tz) || 1;
          let onx = tz / tl;
          let onz = -tx / tl;
          const toCenterX = node.x - filletArc[k].x;
          const toCenterZ = node.z - filletArc[k].z;
          if (onx * toCenterX + onz * toCenterZ > 0) {
            onx = -onx;
            onz = -onz;
          }
          const ox = filletArc[k].x + onx * swWidth;
          const oz = filletArc[k].z + onz * swWidth;
          if (isInsideAnyCarriageway(filletArc[k].x, filletArc[k].z) || isInsideAnyCarriageway(ox, oz)) {
            cleanRibbon = false;
            break;
          }
          if (k > 0) {
            const mxIn = (filletArc[k - 1].x + filletArc[k].x) * 0.5;
            const mzIn = (filletArc[k - 1].z + filletArc[k].z) * 0.5;
            const mxOut = (outerPts[k - 1].x + ox) * 0.5;
            const mzOut = (outerPts[k - 1].z + oz) * 0.5;
            if (isInsideAnyCarriageway(mxIn, mzIn) || isInsideAnyCarriageway(mxOut, mzOut)) {
              cleanRibbon = false;
              break;
            }
          }
          outerPts.push({ x: ox, z: oz });
        }
        if (cleanRibbon && outerPts.length === filletArc.length) {
          sidewalkRibbons.push({ inner: filletArc, outer: outerPts });
        }
      }
    }

    // Spike guard: acute Y-fork (< 25 deg or Y median case) -> designed curbed median splitter island
    if (!isRoundabout && gapDeg < JUNCTION_SOLVER_CONFIG.minInteriorAngleDeg + 4) {
      const bisAng = rA.angle + gap * 0.5;
      const bCos = Math.cos(bisAng);
      const bSin = Math.sin(bisAng);
      const isoTipDist = Math.max(trimA, trimB) * 0.72;
      const isoBaseDist = Math.max(trimA, trimB) + 8.5;
      const spread = Math.max(2.0, Math.sin(gap * 0.5) * isoBaseDist * 0.5);
      const tip: Point2D = { x: node.x + bCos * isoTipDist, z: node.z + bSin * isoTipDist };
      const sideA: Point2D = {
        x: node.x + bCos * isoBaseDist + bSin * spread,
        z: node.z + bSin * isoBaseDist - bCos * spread,
      };
      const sideB: Point2D = {
        x: node.x + bCos * isoBaseDist - bSin * spread,
        z: node.z + bSin * isoBaseDist + bCos * spread,
      };
      if (Math.abs(orient2DXZ(tip, sideA, sideB)) * 0.5 > 1.2) {
        medianIslands.push([tip, sideA, sideB]);
      }
    }

    const otherTrim = rA.isStart ? rA.edge.trimEnd : rA.edge.trimStart;
    // Lane-graph Crosswalk & Stop Bar on approach rA (1.8 m & >= 3.8 m outside trimA)
    const allowPed = !isRoundabout
      ? (rA.edge.sidewalkWidth > 0 || (hasSidewalkAny && rA.edge.tier !== 'highway' && rA.edge.tier !== 'ramp'))
      : (rA.edge.tier !== 'highway' && rA.edge.tier !== 'ramp');
    const cwDist = trimA + 1.8;
    if (allowPed && rA.edge.totalLength > cwDist + otherTrim + 2.5) {
      const sCw = rA.isStart ? cwDist : Math.max(0, rA.edge.totalLength - cwDist);
      const cwPose = evaluateEdgeAtS(rA.edge, sCw);
      const rawTx = rA.isStart ? cwPose.tx : -cwPose.tx;
      const rawTz = rA.isStart ? cwPose.tz : -cwPose.tz;
      const tLen = Math.hypot(rawTx, rawTz) || 1;
      const outTx = rawTx / tLen;
      const outTz = rawTz / tLen;
      const cwHalf = Math.max(2.4, rA.halfTotalWidth - 0.65);
      crosswalks.push({
        cx: cwPose.x,
        cz: cwPose.z,
        y: cwPose.y,
        nx: -outTz,
        nz: outTx,
        tx: outTx,
        tz: outTz,
        halfWidth: cwHalf,
      });
    }

    // Stop Bar ONLY on approaches where traffic actually arrives at node: !(oneWay && isStart)
    const isIncomingApproach = !(rA.edge.oneWay && rA.isStart);
    const sbDist = trimA + (allowPed ? 1.8 + JUNCTION_SOLVER_CONFIG.stopBarBeforeCrosswalkMeters : 2.2);
    if (isIncomingApproach && rA.edge.tier !== 'highway' && rA.edge.totalLength > sbDist + otherTrim + 2.0) {
      const sSb = rA.isStart ? sbDist : Math.max(0, rA.edge.totalLength - sbDist);
      const sbPose = evaluateEdgeAtS(rA.edge, sSb);
      const rawTx = rA.isStart ? sbPose.tx : -sbPose.tx;
      const rawTz = rA.isStart ? sbPose.tz : -sbPose.tz;
      const tLen = Math.hypot(rawTx, rawTz) || 1;
      const outTx = rawTx / tLen;
      const outTz = rawTz / tLen;
      // Incoming driver travels along -outT; right-hand lane is (+outTz, -outTx)
      const inRightX = outTz;
      const inRightZ = -outTx;
      const boxNx = -outTz;
      const boxNz = outTx;
      const fullHalf = Math.max(2.2, rA.halfWidth - 0.35);
      if (rA.edge.oneWay) {
        stopBars.push({
          cx: sbPose.x,
          cz: sbPose.z,
          y: sbPose.y,
          nx: boxNx,
          nz: boxNz,
          tx: outTx,
          tz: outTz,
          halfWidth: fullHalf,
        });
      } else {
        const laneHalf = Math.max(1.25, (fullHalf - 0.35) * 0.5);
        const laneCenterOff = laneHalf + 0.3;
        stopBars.push({
          cx: sbPose.x + inRightX * laneCenterOff,
          cz: sbPose.z + inRightZ * laneCenterOff,
          y: sbPose.y,
          nx: boxNx,
          nz: boxNz,
          tx: outTx,
          tz: outTz,
          halfWidth: laneHalf,
        });

        // Clean solid stop-line approach dash 4.2m back from stop bar (zero canvas text decals!)
        if (rA.edge.tier === 'arterial' && rA.edge.totalLength > sbDist + otherTrim + 6.0) {
          const sArrow = rA.isStart ? sbDist + 4.2 : Math.max(0, rA.edge.totalLength - sbDist - 4.2);
          const aPose = evaluateEdgeAtS(rA.edge, sArrow);
          const aRawTx = rA.isStart ? aPose.tx : -aPose.tx;
          const aRawTz = rA.isStart ? aPose.tz : -aPose.tz;
          const aLen = Math.hypot(aRawTx, aRawTz) || 1;
          const aOutTx = aRawTx / aLen;
          const aOutTz = aRawTz / aLen;
          laneMarkings.push({
            cx: aPose.x + aOutTz * laneCenterOff,
            cz: aPose.z - aOutTx * laneCenterOff,
            y: aPose.y,
            tx: aOutTx,
            tz: aOutTz,
            nx: -aOutTz,
            nz: aOutTx,
            halfLen: 1.35,
            halfWidth: 0.16,
            kind: 'lane_arrow',
          });
        }
      }
    }
  }

  // Roundabout central island (green / curbed ring)
  let roundaboutInnerR: number | undefined;
  let roundaboutOuterR: number | undefined;
  if (isRoundabout) {
    roundaboutOuterR = clamp(maxRoadHalf * 2.15, 19.0, 29.0);
    roundaboutInnerR = clamp(roundaboutOuterR - 8.5, 7.5, roundaboutOuterR - 6.0);
    const islandPoly: Point2D[] = [];
    const segs = 18;
    for (let k = 0; k < segs; k++) {
      const a = (k / segs) * Math.PI * 2;
      islandPoly.push({
        x: node.x + Math.cos(a) * roundaboutInnerR,
        z: node.z + Math.sin(a) * roundaboutInnerR,
      });
    }
    medianIslands.push(islandPoly);
  }

  // Validate boundary & ear-clip; fallback to convex hull if self-intersecting
  let polyClean = dedupePolygonXZ(rawPolygon, 0.25);
  if (polygonSelfIntersectsXZ(polyClean)) {
    polyClean = convexHullXZ(polyClean);
  }
  let ear = triangulatePolygonEarClipXZ(polyClean);
  if (!ear.valid && polyClean.length >= 3) {
    const hull = convexHullXZ(polyClean);
    const hullEar = triangulatePolygonEarClipXZ(hull);
    if (hullEar.triangles.length > 0) {
      ear = hullEar;
    }
  }

  const patchValid =
    ear.valid &&
    ear.minAngleDeg >= 12 &&
    ear.minAreaSqM >= JUNCTION_SOLVER_CONFIG.minTriAreaSqM;

  return {
    nodeId: node.id,
    x: node.x,
    z: node.z,
    y: minRayY,
    radius: isRoundabout ? roundaboutOuterR! : maxRoadHalf + cornerRadius * 0.65,
    polygon: ear.polygon,
    patchVertices: ear.patchVertices,
    curbCorners,
    crosswalks,
    stopBars,
    hasSignal,
    triangles: ear.triangles,
    sidewalkRibbons,
    medianIslands,
    laneMarkings,
    patchValid,
    patchReason: patchValid ? 'ok' : `ear-clip fallback (minAng=${ear.minAngleDeg.toFixed(1)}°, minArea=${ear.minAreaSqM.toFixed(2)})`,
    isRoundabout,
    roundaboutInnerR,
    roundaboutOuterR,
    minInteriorAngleDeg: minInteriorGapDeg,
  };
}
