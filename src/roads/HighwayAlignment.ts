import { HIGHWAY_ALIGNMENT_CONFIG, WORLD_CONFIG } from '../config/WorldConfig';
import { Point2D, clamp, dist2D, distToSegment2D, lerp } from '../world/Noise';
import { RegionPlan } from '../world/RegionPlan';
import { computeSmoothNormals, douglasPeucker2D, segmentIntersect2D } from './RoadGeometryMath';
import type { InterchangeSpec, RoadEdge, RoadNode, RoadSamplePoint } from './RoadGraph';

export type HighwayTerminusKind =
  | 'interchange'
  | 'fork'
  | 'merge'
  | 'city_edge'
  | 'port_gate'
  | 'airport_gate';

export type HighwayViolationCategory = 'corner' | 'connection' | 'overlap';

export type HighwayAlignmentViolationKind =
  | 'sharp_corner'
  | 'curvature'
  | 'heading_rate'
  | 'join_gap'
  | 'join_heading'
  | 'join_height'
  | 'illegal_end'
  | 'disconnected'
  | 'stub_road'
  | 'corridor_overlap'
  | 'at_grade_crossing'
  | 'crossing_spacing'
  | 'settlement_access'
  | 'car_jump';

export interface HighwayAlignmentViolation {
  id: string;
  category: HighwayViolationCategory;
  kind: HighwayAlignmentViolationKind;
  severity: 'error' | 'warn';
  edgeId: string;
  wx: number;
  wz: number;
  detail: string;
  segment?: [Point2D, Point2D];
}

export interface HighwayAlignmentAudit {
  passesUsed: number;
  sharpCorners: number;
  headingRateViolations: number;
  joinErrors: number;
  illegalHighwayEnds: number;
  disconnectedHighwayComponents: number;
  stubRoads: number;
  corridorOverlaps: number;
  atGradeCrossings: number;
  settlementOver4Km: number;
  carSimMaxJumpCm: number;
  carSimFailures: number;
  maxHeadingRateDegPerM: number;
  minArcRadiusMeters: number;
  maxBankingPct: number;
  maxGradePct: number;
  violations: HighwayAlignmentViolation[];
  passed: boolean;
}

export interface AlignedPoint {
  x: number;
  z: number;
  s: number;
  tx: number;
  tz: number;
  nx: number;
  nz: number;
  kappa: number;
  bankSlope: number;
}

export interface AlignmentOptions {
  startDir?: Point2D;
  endDir?: Point2D;
  compactScale?: number;
  stepMeters?: number;
  arcRadiusMin?: number;
  arcRadiusMax?: number;
  spiralMinLength?: number;
  straightMinLength?: number;
}

interface CornerGeometry {
  piIndex: number;
  tsDist: number;
  stDist: number;
  radius: number;
  spiralLen: number;
  arcLen: number;
  delta: number;
  sign: number;
  uIn: Point2D;
  nIn: Point2D;
  uOut: Point2D;
  tsPt: Point2D;
  stPt: Point2D;
}

function normAngleRad(a: number): number {
  let x = a;
  while (x > Math.PI) x -= Math.PI * 2;
  while (x < -Math.PI) x += Math.PI * 2;
  return x;
}

function unitVec(dx: number, dz: number): Point2D | null {
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) return null;
  return { x: dx / len, z: dz / len };
}

/**
 * Integrates an exact Euler spiral from curvature 0 to sign/R over arc length [0, Ls].
 * Local frame: x along entry tangent uIn, y toward left normal (-uIn.z, uIn.x).
 */
function evalEulerSpiralLocal(
  s: number,
  Ls: number,
  radius: number,
  sign: number
): { x: number; y: number; theta: number } {
  if (Ls <= 1e-4 || s <= 1e-5) return { x: s, y: 0, theta: 0 };
  const steps = 10;
  const dt = s / steps;
  let x = 0;
  let y = 0;
  const inv2RLs = sign / (2 * radius * Ls);
  for (let i = 0; i < steps; i++) {
    const s0 = i * dt;
    const sm = s0 + dt * 0.5;
    const s1 = s0 + dt;
    const th0 = s0 * s0 * inv2RLs;
    const thm = sm * sm * inv2RLs;
    const th1 = s1 * s1 * inv2RLs;
    x += (dt / 6) * (Math.cos(th0) + 4 * Math.cos(thm) + Math.cos(th1));
    y += (dt / 6) * (Math.sin(th0) + 4 * Math.sin(thm) + Math.sin(th1));
  }
  return { x, y, theta: s * s * inv2RLs };
}

function computeSpiralCornerParams(
  pi: Point2D,
  uIn: Point2D,
  uOut: Point2D,
  targetRadius: number,
  minSpiralLen: number,
  maxTangent?: number
): CornerGeometry | null {
  const dot = clamp(uIn.x * uOut.x + uIn.z * uOut.z, -0.9999, 0.9999);
  const delta = Math.acos(dot);
  if (delta < 0.012) return null; // < ~0.7 deg -> straight
  // Right-handed (x,z) cross: >0 turns clockwise in screen (left-handed normal), track angle sign cleanly
  const cross = uIn.x * uOut.z - uIn.z * uOut.x;
  const sign = cross >= 0 ? 1 : -1;

  // Ensure Ls <= R * delta so circular arc >= 0 (if small delta, enlarge R so Ls >= minSpiralLen)
  let R = Math.max(HIGHWAY_ALIGNMENT_CONFIG.arcRadiusHardMinMeters * 0.75, targetRadius);
  let Ls = Math.max(minSpiralLen, 0.35 * R * delta);
  if (Ls > R * delta * 0.98) {
    const maxR = Math.max(R, HIGHWAY_ALIGNMENT_CONFIG.arcRadiusMaxMeters * 1.4);
    if (minSpiralLen / delta <= maxR) {
      R = Math.max(R, minSpiralLen / delta);
      Ls = R * delta * 0.96;
    } else {
      Ls = R * delta * 0.95;
    }
  }

  const evalParams = (rad: number, spLen: number) => {
    const thS = spLen / (2 * rad);
    const aLen = Math.max(0, rad * (delta - 2 * thS));
    const endSp = evalEulerSpiralLocal(spLen, spLen, rad, 1);
    const p = endSp.y - rad * (1 - Math.cos(thS));
    const k = endSp.x - rad * Math.sin(thS);
    const T = k + (rad + p) * Math.tan(delta * 0.5);
    return { aLen, T };
  };

  let { aLen: arcLen, T } = evalParams(R, Ls);

  // Respect strict per-leg tangent budget so T never overflows into neighboring corner or endpoint
  if (maxTangent !== undefined && maxTangent > 0.5 && T > maxTangent) {
    const ratio = maxTangent / Math.max(1e-3, T);
    R = Math.max(2, R * ratio);
    Ls = Math.min(R * delta * 0.95, Math.max(2, Ls * ratio));
    const res = evalParams(R, Ls);
    arcLen = res.aLen;
    T = res.T;
    if (T > maxTangent) {
      const ratio2 = (maxTangent * 0.96) / Math.max(1e-3, T);
      R = Math.max(1, R * ratio2);
      Ls = Math.min(R * delta * 0.95, Ls * ratio2);
      const res2 = evalParams(R, Ls);
      arcLen = res2.aLen;
      T = res2.T;
    }
  }

  const nIn: Point2D = { x: -uIn.z * sign, z: uIn.x * sign };
  const tsPt: Point2D = { x: pi.x - uIn.x * T, z: pi.z - uIn.z * T };
  const stPt: Point2D = { x: pi.x + uOut.x * T, z: pi.z + uOut.z * T };

  return {
    piIndex: 0,
    tsDist: T,
    stDist: T,
    radius: R,
    spiralLen: Ls,
    arcLen,
    delta,
    sign,
    uIn,
    nIn,
    uOut,
    tsPt,
    stPt,
  };
}

function appendSampledSegment(
  out: AlignedPoint[],
  from: Point2D,
  to: Point2D,
  stepMeters: number,
  skipFirst: boolean
): void {
  const len = dist2D(from.x, from.z, to.x, to.z);
  if (len < 1e-3) return;
  const tx = (to.x - from.x) / len;
  const tz = (to.z - from.z) / len;
  const nx = -tz;
  const nz = tx;
  const count = Math.max(1, Math.ceil(len / stepMeters));
  const startIdx = skipFirst ? 1 : 0;
  for (let i = startIdx; i <= count; i++) {
    const t = i / count;
    const prev = out[out.length - 1];
    const x = lerp(from.x, to.x, t);
    const z = lerp(from.z, to.z, t);
    const s = prev ? prev.s + dist2D(prev.x, prev.z, x, z) : 0;
    out.push({ x, z, s, tx, tz, nx, nz, kappa: 0, bankSlope: 0 });
  }
}

function appendSampledCorner(
  out: AlignedPoint[],
  c: CornerGeometry,
  stepMeters: number,
  maxBanking: number
): void {
  const totalCurveLen = c.spiralLen * 2 + c.arcLen;
  const denseStep = Math.min(stepMeters * 0.25, 4);
  const totalSteps = Math.max(8, Math.ceil(totalCurveLen / denseStep));
  const uIn = c.uIn;
  const nIn = c.nIn;
  const spEnd = evalEulerSpiralLocal(c.spiralLen, c.spiralLen, c.radius, 1);
  const thetaS = c.spiralLen / (2 * c.radius);
  // Circle center in TS local frame (x along uIn, y along nIn):
  const cxLoc = spEnd.x - c.radius * Math.sin(thetaS);
  const cyLoc = spEnd.y + c.radius * Math.cos(thetaS);
  const spExitStartAngle = thetaS + c.arcLen / c.radius;

  const toWorld = (lx: number, ly: number): Point2D => ({
    x: c.tsPt.x + uIn.x * lx + nIn.x * ly,
    z: c.tsPt.z + uIn.z * lx + nIn.z * ly,
  });
  const dirToWorld = (angLocal: number): Point2D => {
    const ca = Math.cos(angLocal);
    const sa = Math.sin(angLocal);
    return {
      x: uIn.x * ca + nIn.x * sa,
      z: uIn.z * ca + nIn.z * sa,
    };
  };

  for (let i = 1; i <= totalSteps; i++) {
    const d = (i / totalSteps) * totalCurveLen;
    let wp: Point2D;
    let wDir: Point2D;
    let kappaAbs: number;

    if (d <= c.spiralLen) {
      const sp = evalEulerSpiralLocal(d, c.spiralLen, c.radius, 1);
      wp = toWorld(sp.x, sp.y);
      wDir = dirToWorld(sp.theta);
      kappaAbs = c.spiralLen > 1e-4 ? (d / c.spiralLen) / c.radius : 1 / c.radius;
    } else if (d <= c.spiralLen + c.arcLen) {
      const arcS = d - c.spiralLen;
      const phi = thetaS + arcS / c.radius;
      const lx = cxLoc + c.radius * Math.sin(phi);
      const ly = cyLoc - c.radius * Math.cos(phi);
      wp = toWorld(lx, ly);
      wDir = dirToWorld(phi);
      kappaAbs = 1 / c.radius;
    } else {
      // Symmetrical exit spiral back from ST toward SC in reversed frame
      const rem = Math.max(0, totalCurveLen - d);
      const sp = evalEulerSpiralLocal(rem, c.spiralLen, c.radius, 1);
      // Mirror from ST along -uOut / +nOut
      const nOut: Point2D = { x: -c.uOut.z * c.sign, z: c.uOut.x * c.sign };
      wp = {
        x: c.stPt.x - c.uOut.x * sp.x + nOut.x * sp.y,
        z: c.stPt.z - c.uOut.z * sp.x + nOut.z * sp.y,
      };
      const ang = c.delta - sp.theta;
      wDir = dirToWorld(ang);
      kappaAbs = c.spiralLen > 1e-4 ? (rem / c.spiralLen) / c.radius : 1 / c.radius;
      void spExitStartAngle;
    }

    const signedKappa = kappaAbs * c.sign;
    // Superelevation up to 4% tilting outer edge upward: +bank raises +nx side
    const bankSlope = clamp(-signedKappa * 12, -maxBanking, maxBanking);
    const prev = out[out.length - 1];
    const s = prev ? prev.s + dist2D(prev.x, prev.z, wp.x, wp.z) : 0;
    const tLen = Math.hypot(wDir.x, wDir.z) || 1;
    const tx = wDir.x / tLen;
    const tz = wDir.z / tLen;
    out.push({
      x: wp.x,
      z: wp.z,
      s,
      tx,
      tz,
      nx: -tz,
      nz: tx,
      kappa: signedKappa,
      bankSlope,
    });
  }
}

/**
 * Cleans PIs to remove V-shapes, spikes, and sub-300m S-bends before spiral-arc-spiral fitting.
 */
function prepareAlignmentWaypoints(
  rawPoints: Point2D[],
  opts: AlignmentOptions
): Point2D[] {
  const scale = opts.compactScale ?? 1.0;
  const start = rawPoints[0];
  const end = rawPoints[rawPoints.length - 1];
  const chord = dist2D(start.x, start.z, end.x, end.z);
  const dpEps = Math.max(12 * scale, Math.min(34, chord * 0.015));

  // Strip sharp local foldbacks / backtracking spikes from raw polyline before simplification
  let cleaned = rawPoints.slice();
  if (cleaned.length >= 3) {
    for (let foldPass = 0; foldPass < 4 && cleaned.length >= 3; foldPass++) {
      let stripped = false;
      const nextPts: Point2D[] = [cleaned[0]];
      for (let i = 1; i < cleaned.length - 1; i++) {
        const prev = nextPts[nextPts.length - 1];
        const cur = cleaned[i];
        const nxt = cleaned[i + 1];
        const v1 = unitVec(cur.x - prev.x, cur.z - prev.z);
        const v2 = unitVec(nxt.x - cur.x, nxt.z - cur.z);
        if (!v1 || !v2 || v1.x * v2.x + v1.z * v2.z < -0.55) {
          stripped = true;
          continue;
        }
        nextPts.push(cur);
      }
      nextPts.push(cleaned[cleaned.length - 1]);
      cleaned = nextPts;
      if (!stripped) break;
    }
  }

  let pts = cleaned.length > 3 ? douglasPeucker2D(cleaned, dpEps) : cleaned;
  pts[0] = { x: start.x, z: start.z };
  pts[pts.length - 1] = { x: end.x, z: end.z };

  const minSafeR = HIGHWAY_ALIGNMENT_CONFIG.arcRadiusHardMinMeters * (scale < 1 ? 0.58 : 1.15);
  const computeRequiredLead = (anchor: Point2D, dir: Point2D, target: Point2D, isStart: boolean): number => {
    const toTarget = isStart
      ? unitVec(target.x - anchor.x, target.z - anchor.z)
      : unitVec(anchor.x - target.x, anchor.z - target.z);
    if (!toTarget) return clamp(chord * 0.34, 95 * scale, 460 * scale);
    const dot = clamp(dir.x * toTarget.x + dir.z * toTarget.z, -0.995, 0.995);
    const delta = Math.acos(dot);
    // Tangent leg needed for spiral-arc-spiral of radius minSafeR across turn angle delta
    const need =
      delta > 0.1
        ? minSafeR * Math.tan(Math.min(delta * 0.52, 1.24)) + 75 * scale
        : 120 * scale;
    const maxCap = Math.min(chord * 0.45, Math.max(460 * scale, Math.min(chord * 0.42, 760)));
    return clamp(need, 95 * scale, Math.max(115 * scale, maxCap));
  };

  let leadLenUsed = 0;
  if (opts.startDir && chord > 85 * scale) {
    const sd = unitVec(opts.startDir.x, opts.startDir.z);
    if (sd) {
      const nextHint = pts.length > 2 ? pts[1] : end;
      const leadLen = computeRequiredLead(start, sd, nextHint, true);
      leadLenUsed = leadLen;
      const leadPt = { x: start.x + sd.x * leadLen, z: start.z + sd.z * leadLen };
      const kept: Point2D[] = [start, leadPt];
      const clearR = Math.max(140 * scale, leadLen * 0.42);
      for (let i = 1; i < pts.length - 1; i++) {
        const dFromStart = dist2D(start.x, start.z, pts[i].x, pts[i].z);
        const dToLead = dist2D(leadPt.x, leadPt.z, pts[i].x, pts[i].z);
        // Only filter out points physically crowding the start anchor/lead segment; keep distant ring/curve anchors!
        if (dFromStart > Math.max(leadLen * 1.12, 120 * scale) && dToLead > clearR) {
          kept.push(pts[i]);
        }
      }
      kept.push(end);
      pts = kept;
    }
  }
  if (opts.endDir && chord > 85 * scale) {
    const ed = unitVec(opts.endDir.x, opts.endDir.z);
    if (ed) {
      const prevHint = pts.length > 2 ? pts[pts.length - 2] : start;
      const tailLen = computeRequiredLead(end, ed, prevHint, false);
      const tailPt = { x: end.x - ed.x * tailLen, z: end.z - ed.z * tailLen };
      const kept: Point2D[] = [pts[0]];
      const minKeepIdx = opts.startDir ? 2 : 1;
      const clearR = Math.max(140 * scale, tailLen * 0.42);
      for (let i = 1; i < pts.length - 1; i++) {
        if (i < minKeepIdx) {
          kept.push(pts[i]);
          continue;
        }
        const dToEnd = dist2D(end.x, end.z, pts[i].x, pts[i].z);
        const dToTail = dist2D(tailPt.x, tailPt.z, pts[i].x, pts[i].z);
        if (dToEnd > Math.max(tailLen * 1.12, 120 * scale) && dToTail > clearR) {
          kept.push(pts[i]);
        }
      }
      const prev = kept[kept.length - 1];
      const prevToTail = dist2D(prev.x, prev.z, tailPt.x, tailPt.z);
      const minGap = Math.max(55 * scale, stepMinKeep(chord));
      if (prevToTail > minGap) {
        kept.push(tailPt);
      } else if (kept.length > 2 && !(opts.startDir && kept.length === 2)) {
        kept[kept.length - 1] = tailPt;
      } else if (prevToTail > 15 * scale) {
        kept.push(tailPt);
      }
      kept.push(end);
      pts = kept;
      void leadLenUsed;
    }
  }

  // Prune acute V-shapes, zigzags and cramped interior vertices (preserving locked tangent anchors & outer ring loops)
  const lockStartPi = Boolean(opts.startDir && pts.length >= 4);
  const lockEndPi = Boolean(opts.endDir && pts.length >= 4);
  for (let pass = 0; pass < 4 && pts.length >= 5; pass++) {
    let changed = false;
    for (let i = 1; i < pts.length - 1; i++) {
      if ((i === 1 && lockStartPi) || (i === pts.length - 2 && lockEndPi)) continue;
      const a = pts[i - 1];
      const b = pts[i];
      const c = pts[i + 1];
      const l1 = dist2D(a.x, a.z, b.x, b.z);
      const l2 = dist2D(b.x, b.z, c.x, c.z);
      const lc = dist2D(a.x, a.z, c.x, c.z);
      if (l1 < 130 * scale || l2 < 130 * scale) {
        pts.splice(i, 1);
        changed = true;
        break;
      }
      const dot = ((b.x - a.x) * (c.x - b.x) + (b.z - a.z) * (c.z - b.z)) / Math.max(1e-4, l1 * l2);
      if (dot < -0.55 || (dot < 0.1 && lc < (l1 + l2) * 0.6)) {
        pts.splice(i, 1);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }

  return pts;
}

function stepMinKeep(chord: number): number {
  return Math.min(45, chord * 0.08);
}

/**
 * Builds a continuous civil highway alignment made strictly of straight tangents joined by
 * Euler spiral (clothoid) -> circular arc -> Euler spiral transitions, resampled uniformly by arc length.
 */
export function buildSpiralArcSpiralAlignment(
  rawPoints: Point2D[],
  opts: AlignmentOptions = {}
): { samples: AlignedPoint[]; totalLength: number } {
  const scale = opts.compactScale ?? 1.0;
  const stepMeters = opts.stepMeters ?? HIGHWAY_ALIGNMENT_CONFIG.sampleStepMeters;
  const minR = (opts.arcRadiusMin ?? HIGHWAY_ALIGNMENT_CONFIG.arcRadiusMinMeters) * (scale < 1 ? Math.max(0.5, scale) : 1);
  const maxR = (opts.arcRadiusMax ?? HIGHWAY_ALIGNMENT_CONFIG.arcRadiusMaxMeters) * (scale < 1 ? Math.max(0.55, scale) : 1);
  const minSpiral = (opts.spiralMinLength ?? HIGHWAY_ALIGNMENT_CONFIG.minSpiralLengthMeters) * (scale < 1 ? Math.max(0.45, scale) : 1);
  const minStraight = (opts.straightMinLength ?? HIGHWAY_ALIGNMENT_CONFIG.minStraightLengthMeters) * (scale < 1 ? Math.max(0.35, scale) : 1);

  if (rawPoints.length < 2) {
    const p = rawPoints[0] ?? { x: 0, z: 0 };
    return {
      samples: [{ x: p.x, z: p.z, s: 0, tx: 1, tz: 0, nx: 0, nz: 1, kappa: 0, bankSlope: 0 }],
      totalLength: 0,
    };
  }

  let pis = prepareAlignmentWaypoints(rawPoints, opts);

  // Iteratively fit corners, preserving hardMinR + straight end leads, and widen tight S/U bends via lateral apex if needed
  let corners: CornerGeometry[] = [];
  const endStraightMargin = Math.max(22, stepMeters * 1.4);
  const hardMinTarget = HIGHWAY_ALIGNMENT_CONFIG.arcRadiusHardMinMeters * (scale < 1 ? 0.58 : 1.08);
  let widenedApexApplied = false;
  let worstCornerRadius = Infinity;
  const maxAttempts = Math.max(24, pis.length * 2 + 8);
  for (let fitAttempt = 0; fitAttempt < maxAttempts; fitAttempt++) {
    corners = [];
    worstCornerRadius = Infinity;
    if (pis.length <= 2) break;
    const isFinalAttempt = fitAttempt === maxAttempts - 1;

    const legLens: number[] = [];
    const legDirs: Point2D[] = [];
    for (let i = 0; i < pis.length - 1; i++) {
      const len = dist2D(pis[i].x, pis[i].z, pis[i + 1].x, pis[i + 1].z);
      const u = unitVec(pis[i + 1].x - pis[i].x, pis[i + 1].z - pis[i].z) ?? { x: 1, z: 0 };
      legLens.push(len);
      legDirs.push(u);
    }

    for (let i = 1; i < pis.length - 1; i++) {
      const targetR = clamp(Math.min(legLens[i - 1], legLens[i]) * 0.95, minR, maxR);
      const cg = computeSpiralCornerParams(pis[i], legDirs[i - 1], legDirs[i], targetR, minSpiral);
      if (cg) {
        cg.piIndex = i;
        corners.push(cg);
      }
    }

    let droppedPi = false;
    // Prune crowded interior PIs (keeping lead/tail anchors when possible)
    if (pis.length > 4 && !widenedApexApplied && !isFinalAttempt) {
      for (let k = 0; k < corners.length; k++) {
        const c = corners[k];
        const legPrev = legLens[c.piIndex - 1];
        const legNext = legLens[c.piIndex];
        const prevSt = k > 0 && corners[k - 1].piIndex === c.piIndex - 1 ? corners[k - 1].stDist : 0;
        const nextTs = k + 1 < corners.length && corners[k + 1].piIndex === c.piIndex + 1 ? corners[k + 1].tsDist : 0;
        const startM = c.piIndex === 1 && opts.startDir ? endStraightMargin : 0;
        const endM = c.piIndex === pis.length - 2 && opts.endDir ? endStraightMargin : 0;
        if (prevSt + c.tsDist + startM > legPrev * 0.96 || c.stDist + nextTs + endM > legNext * 0.96) {
          if (c.piIndex === 1 && opts.startDir) pis.splice(2, 1);
          else if (c.piIndex === pis.length - 2 && opts.endDir) pis.splice(pis.length - 3, 1);
          else pis.splice(c.piIndex, 1);
          droppedPi = true;
          break;
        }
      }
    }
    if (droppedPi) continue;

    // Enforce strict non-overlapping tangent budgets per leg
    let subHardMinIdx = -1;
    let worstRadius = Infinity;
    for (let j = 0; j < legLens.length; j++) {
      const cLeft = corners.find((c) => c.piIndex === j);
      const cRight = corners.find((c) => c.piIndex === j + 1);
      const reqStartM = j === 0 && opts.startDir ? Math.min(endStraightMargin, legLens[0] * 0.25) : 0;
      const reqEndM = j === legLens.length - 1 && opts.endDir ? Math.min(endStraightMargin, legLens[j] * 0.25) : 0;
      const midMargin = cLeft && cRight ? Math.min(minStraight * 0.2, legLens[j] * 0.08) : 0;
      const budget = Math.max(4, legLens[j] - reqStartM - reqEndM - midMargin);
      const used = (cLeft?.stDist ?? 0) + (cRight?.tsDist ?? 0);
      if (used > budget) {
        const ratio = (budget * 0.96) / Math.max(1e-3, used);
        if (cLeft) {
          const maxTL = cLeft.stDist * ratio;
          const tryR = Math.max(hardMinTarget, cLeft.radius * Math.sqrt(ratio));
          const minLs = Math.max(24 * scale, minSpiral * 0.55);
          const refitL = computeSpiralCornerParams(pis[cLeft.piIndex], cLeft.uIn, cLeft.uOut, tryR, minLs, maxTL);
          if (refitL) {
            refitL.piIndex = cLeft.piIndex;
            const idxL = corners.indexOf(cLeft);
            if (idxL >= 0) corners[idxL] = refitL;
            if (refitL.radius < hardMinTarget && pis.length > 3) subHardMinIdx = refitL.piIndex;
            if (refitL.radius < worstRadius) worstRadius = refitL.radius;
          }
        }
        if (cRight) {
          const maxTR = cRight.tsDist * ratio;
          const tryR = Math.max(hardMinTarget, cRight.radius * Math.sqrt(ratio));
          const minLs = Math.max(24 * scale, minSpiral * 0.55);
          const refitR = computeSpiralCornerParams(pis[cRight.piIndex], cRight.uIn, cRight.uOut, tryR, minLs, maxTR);
          if (refitR) {
            refitR.piIndex = cRight.piIndex;
            const idxR = corners.indexOf(cRight);
            if (idxR >= 0) corners[idxR] = refitR;
            if (refitR.radius < hardMinTarget && pis.length > 3) subHardMinIdx = refitR.piIndex;
            if (refitR.radius < worstRadius) worstRadius = refitR.radius;
          }
        }
      }
    }
    for (const c of corners) {
      if (c.radius < worstRadius) worstRadius = c.radius;
      if (c.radius < hardMinTarget && subHardMinIdx < 0) subHardMinIdx = c.piIndex;
    }
    // Verify no tangent leg still overflows after per-leg scaling
    for (let j = 0; j < legLens.length; j++) {
      const cLeft = corners.find((c) => c.piIndex === j);
      const cRight = corners.find((c) => c.piIndex === j + 1);
      if ((cLeft?.stDist ?? 0) + (cRight?.tsDist ?? 0) > legLens[j] + 0.5) {
        worstRadius = Math.min(worstRadius, hardMinTarget * 0.25);
        break;
      }
    }
    worstCornerRadius = worstRadius;

    if (!isFinalAttempt && subHardMinIdx > 0 && pis.length > 4 && !widenedApexApplied) {
      if (subHardMinIdx === 1 && opts.startDir) pis.splice(2, 1);
      else if (subHardMinIdx === pis.length - 2 && opts.endDir) pis.splice(pis.length - 3, 1);
      else pis.splice(subHardMinIdx, 1);
      continue;
    }

    // If any corner is still below hardMinTarget, try clean single-PI intersection first
    if (!isFinalAttempt && worstRadius < hardMinTarget && !widenedApexApplied && (opts.startDir || opts.endDir)) {
      widenedApexApplied = true;
      const pStart = pis[0];
      const pEnd = pis[pis.length - 1];
      const chord = dist2D(pStart.x, pStart.z, pEnd.x, pEnd.z);
      const sd = opts.startDir ? unitVec(opts.startDir.x, opts.startDir.z) : unitVec(pis[1].x - pStart.x, pis[1].z - pStart.z);
      const ed = opts.endDir ? unitVec(opts.endDir.x, opts.endDir.z) : unitVec(pEnd.x - pis[pis.length - 2].x, pEnd.z - pis[pis.length - 2].z);
      if (sd && ed && chord > 50) {
        const det = -sd.x * ed.z + sd.z * ed.x;
        if (Math.abs(det) > 0.14) {
          const rx = pEnd.x - pStart.x;
          const rz = pEnd.z - pStart.z;
          const tHit = (-rx * ed.z + rz * ed.x) / det;
          const uHit = (sd.x * rz - sd.z * rx) / det;
          const minLeg = hardMinTarget * 1.35 + 40;
          if (tHit > minLeg && uHit > minLeg && tHit + uHit < chord * 2.5) {
            const interPt = { x: pStart.x + sd.x * tHit, z: pStart.z + sd.z * tHit };
            const testC = computeSpiralCornerParams(interPt, sd, ed, Math.max(hardMinTarget * 1.15, minR), minSpiral, Math.min(tHit, uHit) * 0.88);
            if (testC && testC.radius >= hardMinTarget * 1.04) {
              pis = [pStart, interPt, pEnd];
              continue;
            }
          }
        }
      }
    }
    break;
  }

  // Analytical Clothoid-transitioned Dubins (LSL/RSR/LSR/RSL) fallback whenever forced boundary tangents still violate hardMinTarget
  if (worstCornerRadius < hardMinTarget && (opts.startDir || opts.endDir)) {
    const pStart = rawPoints[0];
    const pEnd = rawPoints[rawPoints.length - 1];
    const chord = dist2D(pStart.x, pStart.z, pEnd.x, pEnd.z);
    const sd = opts.startDir ? unitVec(opts.startDir.x, opts.startDir.z) : unitVec(pis[1].x - pStart.x, pis[1].z - pStart.z);
    const ed = opts.endDir ? unitVec(opts.endDir.x, opts.endDir.z) : unitVec(pEnd.x - pis[pis.length - 2].x, pEnd.z - pis[pis.length - 2].z);
    if (sd && ed && chord > 60) {
      const leadDist = clamp(chord * 0.06, 20, 48);
      const p0 = { x: pStart.x + sd.x * leadDist, z: pStart.z + sd.z * leadDist };
      const p1 = { x: pEnd.x - ed.x * leadDist, z: pEnd.z - ed.z * leadDist };
      const rDubins = Math.max(hardMinTarget * 1.18, minR * 0.9);
      const midRaw = rawPoints[Math.floor(rawPoints.length * 0.5)] ?? { x: (pStart.x + pEnd.x) * 0.5, z: (pStart.z + pEnd.z) * 0.5 };
      const norm2Pi = (a: number) => {
        let x = a % (Math.PI * 2);
        if (x < 0) x += Math.PI * 2;
        return x;
      };

      interface DubinsCand {
        s1: number;
        s2: number;
        c1: Point2D;
        c2: Point2D;
        ang0: number;
        phi1: number;
        q1: Point2D;
        q2: Point2D;
        ang2: number;
        phi2: number;
        strLen: number;
        u: Point2D;
        score: number;
        hasEndLead: boolean;
      }

      let bestDubins: DubinsCand | null = null;

      // Single-arc Circle-to-Point (CS) when only startDir is constrained
      if (opts.startDir && !opts.endDir) {
        for (const s1 of [1, -1]) {
          const c1 = { x: p0.x + s1 * rDubins * -sd.z, z: p0.z + s1 * rDubins * sd.x };
          const vx = pEnd.x - c1.x;
          const vz = pEnd.z - c1.z;
          const d = Math.hypot(vx, vz);
          if (d < rDubins + 2) continue;
          const gamma = Math.acos(clamp(rDubins / d, -1, 1));
          const angQ1 = Math.atan2(vz, vx) - s1 * gamma;
          const q1 = { x: c1.x + rDubins * Math.cos(angQ1), z: c1.z + rDubins * Math.sin(angQ1) };
          const ang0 = Math.atan2(p0.z - c1.z, p0.x - c1.x);
          const phi1 = norm2Pi(s1 * (angQ1 - ang0));
          const strLen = dist2D(q1.x, q1.z, pEnd.x, pEnd.z);
          const total = leadDist + phi1 * rDubins + strLen;
          if (total > Math.max(chord * 4.5, chord + 14 * rDubins)) continue;
          const u = unitVec(pEnd.x - q1.x, pEnd.z - q1.z) ?? sd;
          const midPt = { x: (q1.x + pEnd.x) * 0.5, z: (q1.z + pEnd.z) * 0.5 };
          const score = total + dist2D(midPt.x, midPt.z, midRaw.x, midRaw.z) * 1.1;
          if (!bestDubins || score < bestDubins.score) {
            bestDubins = { s1, s2: s1, c1, c2: c1, ang0, phi1, q1, q2: pEnd, ang2: 0, phi2: 0, strLen, u, score, hasEndLead: false };
          }
        }
      }

      // Single-arc Point-to-Circle (SC) when only endDir is constrained
      if (!opts.startDir && opts.endDir) {
        for (const s2 of [1, -1]) {
          const c2 = { x: p1.x + s2 * rDubins * -ed.z, z: p1.z + s2 * rDubins * ed.x };
          const vx = pStart.x - c2.x;
          const vz = pStart.z - c2.z;
          const d = Math.hypot(vx, vz);
          if (d < rDubins + 2) continue;
          const gamma = Math.acos(clamp(rDubins / d, -1, 1));
          const angQ2 = Math.atan2(vz, vx) + s2 * gamma;
          const q2 = { x: c2.x + rDubins * Math.cos(angQ2), z: c2.z + rDubins * Math.sin(angQ2) };
          const ang1 = Math.atan2(p1.z - c2.z, p1.x - c2.x);
          const phi2 = norm2Pi(s2 * (ang1 - angQ2));
          const strLen = dist2D(pStart.x, pStart.z, q2.x, q2.z);
          const total = strLen + phi2 * rDubins + leadDist;
          if (total > Math.max(chord * 4.5, chord + 14 * rDubins)) continue;
          const u = unitVec(q2.x - pStart.x, q2.z - pStart.z) ?? ed;
          const midPt = { x: (pStart.x + q2.x) * 0.5, z: (pStart.z + q2.z) * 0.5 };
          const score = total + dist2D(midPt.x, midPt.z, midRaw.x, midRaw.z) * 1.1;
          if (!bestDubins || score < bestDubins.score) {
            bestDubins = { s1: s2, s2, c1: c2, c2, ang0: 0, phi1: 0, q1: pStart, q2, ang2: angQ2, phi2, strLen, u, score, hasEndLead: true };
          }
        }
      }

      for (const s1 of [1, -1]) {
        const c1 = { x: p0.x + s1 * rDubins * -sd.z, z: p0.z + s1 * rDubins * sd.x };
        for (const s2 of [1, -1]) {
          const c2 = { x: p1.x + s2 * rDubins * -ed.z, z: p1.z + s2 * rDubins * ed.x };
          const dx = c2.x - c1.x;
          const dz = c2.z - c1.z;
          const D = Math.hypot(dx, dz);
          if (D < 1e-3) continue;

          let u: Point2D;
          let strLen: number;
          if (s1 === s2) {
            u = { x: dx / D, z: dz / D };
            strLen = D;
          } else {
            if (D < 2 * rDubins + 24) continue;
            const psi = Math.atan2(dz, dx);
            const alpha = Math.asin(clamp((2 * rDubins) / D, -1, 1));
            const th = psi + s1 * alpha;
            u = { x: Math.cos(th), z: Math.sin(th) };
            strLen = Math.sqrt(Math.max(0, D * D - 4 * rDubins * rDubins));
          }

          const q1 = { x: c1.x - s1 * rDubins * -u.z, z: c1.z - s1 * rDubins * u.x };
          const q2 = { x: c2.x - s2 * rDubins * -u.z, z: c2.z - s2 * rDubins * u.x };
          const ang0 = Math.atan2(p0.z - c1.z, p0.x - c1.x);
          const angQ1 = Math.atan2(q1.z - c1.z, q1.x - c1.x);
          const phi1 = norm2Pi(s1 * (angQ1 - ang0));

          const angQ2 = Math.atan2(q2.z - c2.z, q2.x - c2.x);
          const ang1 = Math.atan2(p1.z - c2.z, p1.x - c2.x);
          const phi2 = norm2Pi(s2 * (ang1 - angQ2));

          const arc1Len = phi1 * rDubins;
          const arc2Len = phi2 * rDubins;
          const total = leadDist * 2 + arc1Len + strLen + arc2Len;
          if (total > Math.max(chord * 4.5, chord + 14 * rDubins)) continue;

          const midPt = { x: (q1.x + q2.x) * 0.5, z: (q1.z + q2.z) * 0.5 };
          const dMid = dist2D(midPt.x, midPt.z, midRaw.x, midRaw.z);
          const score = total + dMid * 1.4;
          if (!bestDubins || score < bestDubins.score) {
            bestDubins = { s1, s2, c1, c2, ang0, phi1, q1, q2, ang2: angQ2, phi2, strLen, u, score, hasEndLead: true };
          }
        }
      }

      if (bestDubins) {
        const dense: AlignedPoint[] = [];
        const denseStep = Math.min(stepMeters * 0.25, 4);
        const startTan = bestDubins.phi1 > 0.001 ? sd : bestDubins.u;
        dense.push({
          x: pStart.x,
          z: pStart.z,
          s: 0,
          tx: startTan.x,
          tz: startTan.z,
          nx: -startTan.z,
          nz: startTan.x,
          kappa: 0,
          bankSlope: 0,
        });
        if (bestDubins.phi1 > 0.001) {
          appendSampledSegment(dense, pStart, p0, denseStep, true);
        }

        const sampleArc = (c: Point2D, angStart: number, phi: number, sSign: number) => {
          const arcLen = phi * rDubins;
          if (arcLen < 0.5) return;
          const nSteps = Math.max(4, Math.ceil(arcLen / denseStep));
          const rampLen = Math.min(arcLen * 0.35, 48);
          for (let i = 1; i <= nSteps; i++) {
            const frac = i / nSteps;
            const dAlong = frac * arcLen;
            const ang = angStart + sSign * (phi * frac);
            const wp = { x: c.x + rDubins * Math.cos(ang), z: c.z + rDubins * Math.sin(ang) };
            const tx = -sSign * Math.sin(ang);
            const tz = sSign * Math.cos(ang);
            const ramp = Math.min(1, dAlong / Math.max(1, rampLen), (arcLen - dAlong) / Math.max(1, rampLen));
            const signedK = (sSign / rDubins) * ramp;
            const bank = clamp(-signedK * 12, -HIGHWAY_ALIGNMENT_CONFIG.maxBankingSlope, HIGHWAY_ALIGNMENT_CONFIG.maxBankingSlope);
            const prev = dense[dense.length - 1];
            dense.push({
              x: wp.x,
              z: wp.z,
              s: prev.s + dist2D(prev.x, prev.z, wp.x, wp.z),
              tx,
              tz,
              nx: -tz,
              nz: tx,
              kappa: signedK,
              bankSlope: bank,
            });
          }
        };

        sampleArc(bestDubins.c1, bestDubins.ang0, bestDubins.phi1, bestDubins.s1);
        if (bestDubins.strLen > 1) {
          appendSampledSegment(dense, bestDubins.q1, bestDubins.q2, denseStep, true);
        }
        sampleArc(bestDubins.c2, bestDubins.ang2, bestDubins.phi2, bestDubins.s2);
        if (bestDubins.hasEndLead) {
          appendSampledSegment(dense, p1, pEnd, denseStep, true);
        }

        const totalD = dense[dense.length - 1].s;
        if (totalD > stepMeters * 1.5 && dense.length >= 3) {
          const outCount = Math.max(2, Math.ceil(totalD / stepMeters));
          const uniformD: AlignedPoint[] = [];
          let srcIdx = 0;
          for (let i = 0; i <= outCount; i++) {
            const targetS = (i / outCount) * totalD;
            while (srcIdx < dense.length - 2 && dense[srcIdx + 1].s < targetS) srcIdx++;
            const a = dense[srcIdx];
            const b = dense[srcIdx + 1];
            const span = Math.max(1e-4, b.s - a.s);
            const t = clamp((targetS - a.s) / span, 0, 1);
            const tx = lerp(a.tx, b.tx, t);
            const tz = lerp(a.tz, b.tz, t);
            const tLen = Math.hypot(tx, tz) || 1;
            const utx = tx / tLen;
            const utz = tz / tLen;
            uniformD.push({
              x: i === 0 ? pStart.x : i === outCount ? pEnd.x : lerp(a.x, b.x, t),
              z: i === 0 ? pStart.z : i === outCount ? pEnd.z : lerp(a.z, b.z, t),
              s: targetS,
              tx: utx,
              tz: utz,
              nx: -utz,
              nz: utx,
              kappa: lerp(a.kappa, b.kappa, t),
              bankSlope: lerp(a.bankSlope, b.bankSlope, t),
            });
          }
          return { samples: uniformD, totalLength: totalD };
        }
      }
    }
  }

  // Build dense analytical curve points along (Straight -> SpiralIn -> Arc -> SpiralOut)*
  const rawSamples: AlignedPoint[] = [];
  const firstDir = unitVec(pis[1].x - pis[0].x, pis[1].z - pis[0].z) ?? { x: 1, z: 0 };
  rawSamples.push({
    x: pis[0].x,
    z: pis[0].z,
    s: 0,
    tx: firstDir.x,
    tz: firstDir.z,
    nx: -firstDir.z,
    nz: firstDir.x,
    kappa: 0,
    bankSlope: 0,
  });

  let cursor = pis[0];
  for (let k = 0; k < corners.length; k++) {
    const c = corners[k];
    if (dist2D(cursor.x, cursor.z, c.tsPt.x, c.tsPt.z) > 1.0) {
      appendSampledSegment(rawSamples, cursor, c.tsPt, stepMeters, true);
    }
    appendSampledCorner(rawSamples, c, Math.min(stepMeters, 12), HIGHWAY_ALIGNMENT_CONFIG.maxBankingSlope);
    cursor = c.stPt;
  }
  const lastPt = pis[pis.length - 1];
  if (dist2D(cursor.x, cursor.z, lastPt.x, lastPt.z) > 1.0) {
    appendSampledSegment(rawSamples, cursor, lastPt, stepMeters, true);
  } else if (rawSamples.length > 0) {
    rawSamples[rawSamples.length - 1].x = lastPt.x;
    rawSamples[rawSamples.length - 1].z = lastPt.z;
  }

  // Uniform arc-length resampling preserving exact endpoints, curvature, & banking
  const totalLen = rawSamples.length > 0 ? rawSamples[rawSamples.length - 1].s : 0;
  if (totalLen < stepMeters * 1.5 || rawSamples.length < 3) {
    return { samples: rawSamples, totalLength: totalLen };
  }

  const outCount = Math.max(2, Math.ceil(totalLen / stepMeters));
  const uniform: AlignedPoint[] = [];
  let srcIdx = 0;
  for (let i = 0; i <= outCount; i++) {
    const targetS = (i / outCount) * totalLen;
    while (srcIdx < rawSamples.length - 2 && rawSamples[srcIdx + 1].s < targetS) {
      srcIdx++;
    }
    const a = rawSamples[srcIdx];
    const b = rawSamples[srcIdx + 1];
    const span = Math.max(1e-4, b.s - a.s);
    const t = clamp((targetS - a.s) / span, 0, 1);
    const tx = lerp(a.tx, b.tx, t);
    const tz = lerp(a.tz, b.tz, t);
    const tLen = Math.hypot(tx, tz) || 1;
    const utx = tx / tLen;
    const utz = tz / tLen;
    uniform.push({
      x: i === 0 ? pis[0].x : i === outCount ? lastPt.x : lerp(a.x, b.x, t),
      z: i === 0 ? pis[0].z : i === outCount ? lastPt.z : lerp(a.z, b.z, t),
      s: targetS,
      tx: utx,
      tz: utz,
      nx: -utz,
      nz: utx,
      kappa: lerp(a.kappa, b.kappa, t),
      bankSlope: lerp(a.bankSlope, b.bankSlope, t),
    });
  }

  return { samples: uniform, totalLength: totalLen };
}

/**
 * Computes protected highway corridor half-width = carriageway halfWidth + shoulder + 12 m.
 */
export function computeHighwayProtectedCorridorHalfWidth(edge: RoadEdge): number {
  return edge.halfWidth + edge.shoulderWidth + HIGHWAY_ALIGNMENT_CONFIG.corridorShoulderExtraMeters;
}

function refreshEdgeBBox(edge: RoadEdge): void {
  if (edge.samples.length === 0) return;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let extra = edge.envelopeHalfWidth;
  for (const mz of edge.mergeZones) {
    extra = Math.max(extra, edge.envelopeHalfWidth + mz.throatWidth);
  }
  for (const s of edge.samples) {
    if (s.x < minX) minX = s.x;
    if (s.x > maxX) maxX = s.x;
    if (s.z < minZ) minZ = s.z;
    if (s.z > maxZ) maxZ = s.z;
  }
  edge.minX = minX - extra;
  edge.maxX = maxX + extra;
  edge.minZ = minZ - extra;
  edge.maxZ = maxZ + extra;
}

/**
 * Checks that two highway edges sharing a node align within <= 5 cm gap, <= 1 deg heading, <= 2 cm height.
 * Re-fits joined highway alignments using spiral-arc-spiral with locked boundary tangents and straight leads.
 */
export function refitConnectedHighwayJoins(
  nodes: Map<string, RoadNode>,
  edges: RoadEdge[],
  edgeById: Map<string, RoadEdge>,
  interchanges: InterchangeSpec[],
  compactScale = 1.0
): number {
  let refits = 0;
  const icOwned = new Set<string>(interchanges.flatMap((ic) => ic.edgeIds));

  // Helper: computes authoritative outward/inward tangent at a node from an edge
  const getDesiredEdgeDir = (node: RoadNode, targetEdge: RoadEdge, asStart: boolean): Point2D | undefined => {
    const hwHere = node.edgeIds
      .map((eid) => edgeById.get(eid))
      .filter((e): e is RoadEdge => Boolean(e && e.tier === 'highway' && e.samples.length >= 2));
    if (hwHere.length !== 2) return undefined;
    const other = hwHere.find((e) => e !== targetEdge);
    if (!other) return undefined;
    const otherIsStart = other.startNodeId === node.id;
    const oP0 = otherIsStart ? other.samples[0] : other.samples[other.samples.length - 1];
    const oP1 = otherIsStart ? other.samples[1] : other.samples[other.samples.length - 2];
    const oDir = otherIsStart
      ? unitVec(oP1.x - oP0.x, oP1.z - oP0.z)
      : unitVec(oP0.x - oP1.x, oP0.z - oP1.z);
    if (!oDir) return undefined;
    // If other leaves node (otherIsStart) and target leaves node (asStart), directions are opposite; else equal
    return otherIsStart !== asStart ? oDir : { x: -oDir.x, z: -oDir.z };
  };

  // First pass: lock shared node positions/elevations onto interchange-owned arm (or first highway edge)
  for (const node of nodes.values()) {
    const hwEdges = node.edgeIds
      .map((eid) => edgeById.get(eid))
      .filter((e): e is RoadEdge => Boolean(e && e.tier === 'highway' && e.samples.length >= 3));
    if (hwEdges.length < 2) continue;

    const authEdge = hwEdges.find((e) => icOwned.has(e.id)) ?? hwEdges[0];
    const authIsStart = authEdge.startNodeId === node.id;
    const authP0 = authIsStart ? authEdge.samples[0] : authEdge.samples[authEdge.samples.length - 1];
    let authElev = authP0.y;
    if (hwEdges.every((e) => icOwned.has(e.id))) {
      for (const e of hwEdges) {
        const ep = e.startNodeId === node.id ? e.samples[0] : e.samples[e.samples.length - 1];
        if (ep.y > authElev) authElev = ep.y;
      }
    }
    node.x = authP0.x;
    node.z = authP0.z;
    node.elevation = authElev;

    // Synchronize minor gap/height on icOwned edges sharing this node
    for (const edge of hwEdges) {
      if (!icOwned.has(edge.id)) continue;
      const isStart = edge.startNodeId === node.id;
      const p0 = isStart ? edge.samples[0] : edge.samples[edge.samples.length - 1];
      const gap = dist2D(p0.x, p0.z, node.x, node.z);
      const heightJump = Math.abs(p0.y - authElev);
      if (gap > 0.02 || heightJump > 0.015) {
        p0.x = node.x;
        p0.z = node.z;
        const dy = authElev - p0.y;
        p0.y = authElev;
        const nFade = Math.min(4, edge.samples.length - 1);
        for (let k = 1; k < nFade; k++) {
          const idx = isStart ? k : edge.samples.length - 1 - k;
          edge.samples[idx].y += dy * (1 - k / nFade);
        }
        refreshEdgeBBox(edge);
        refits++;
      }
    }
  }

  // Second pass: rebuild or snap any non-icOwned highway edge whose endpoints fail gap/height/heading tolerance
  for (const edge of edges) {
    if (edge.tier !== 'highway' || icOwned.has(edge.id) || edge.samples.length < 3) continue;
    const sNode = nodes.get(edge.startNodeId);
    const eNode = nodes.get(edge.endNodeId);
    if (!sNode || !eNode) continue;

    const sp0 = edge.samples[0];
    const sp1 = edge.samples[1];
    const ep0 = edge.samples[edge.samples.length - 1];
    const ep1 = edge.samples[edge.samples.length - 2];

    const sGap = dist2D(sp0.x, sp0.z, sNode.x, sNode.z);
    const eGap = dist2D(ep0.x, ep0.z, eNode.x, eNode.z);
    const sDh = Math.abs(sp0.y - sNode.elevation);
    const eDh = Math.abs(ep0.y - eNode.elevation);

    let wantStartDir = getDesiredEdgeDir(sNode, edge, true);
    let wantEndDir = getDesiredEdgeDir(eNode, edge, false);
    const curStartDir = unitVec(sp1.x - sp0.x, sp1.z - sp0.z);
    const curEndDir = unitVec(ep0.x - ep1.x, ep0.z - ep1.z);

    const sHasIcEdge = sNode.edgeIds.some((id) => icOwned.has(id));
    const eHasIcEdge = eNode.edgeIds.some((id) => icOwned.has(id));

    let sErrDeg = 0;
    if (wantStartDir && curStartDir) {
      const d = clamp(wantStartDir.x * curStartDir.x + wantStartDir.z * curStartDir.z, -1, 1);
      sErrDeg = (Math.acos(d) * 180) / Math.PI;
    }
    let eErrDeg = 0;
    if (wantEndDir && curEndDir) {
      const d = clamp(wantEndDir.x * curEndDir.x + wantEndDir.z * curEndDir.z, -1, 1);
      eErrDeg = (Math.acos(d) * 180) / Math.PI;
    }
    void sHasIcEdge;
    void eHasIcEdge;

    const needsHeadingRefit =
      sErrDeg > HIGHWAY_ALIGNMENT_CONFIG.maxJoinHeadingDeg ||
      eErrDeg > HIGHWAY_ALIGNMENT_CONFIG.maxJoinHeadingDeg;
    const needsPosSnap =
      sGap > HIGHWAY_ALIGNMENT_CONFIG.maxJoinGapMeters ||
      eGap > HIGHWAY_ALIGNMENT_CONFIG.maxJoinGapMeters ||
      sDh > HIGHWAY_ALIGNMENT_CONFIG.maxJoinHeightDiffMeters ||
      eDh > HIGHWAY_ALIGNMENT_CONFIG.maxJoinHeightDiffMeters;

    if (!needsHeadingRefit && !needsPosSnap) continue;
    refits++;

    if (needsHeadingRefit) {
      // Preserve clean interior shape outside endpoint hooks; if the edge already looped/folded, rebuild from clean endpoints
      let hadFold = false;
      for (let i = 1; i < edge.samples.length - 1; i++) {
        const a = edge.samples[i - 1];
        const b = edge.samples[i];
        const c = edge.samples[i + 1];
        const u1 = unitVec(b.x - a.x, b.z - a.z);
        const u2 = unitVec(c.x - b.x, c.z - b.z);
        if (u1 && u2 && u1.x * u2.x + u1.z * u2.z < -0.25) {
          hadFold = true;
          break;
        }
      }
      const rawWaypoints: Point2D[] = [{ x: sNode.x, z: sNode.z }];
      if (!hadFold) {
        const skipLeadDist = Math.min(edge.totalLength * 0.25, 180 * compactScale);
        for (let i = 1; i < edge.samples.length - 1; i++) {
          const s = edge.samples[i];
          if (s.s > skipLeadDist && edge.totalLength - s.s > skipLeadDist) {
            rawWaypoints.push({ x: s.x, z: s.z });
          }
        }
      }
      rawWaypoints.push({ x: eNode.x, z: eNode.z });

      const aligned = buildSpiralArcSpiralAlignment(rawWaypoints, {
        startDir: wantStartDir ?? curStartDir ?? undefined,
        endDir: wantEndDir ?? curEndDir ?? undefined,
        compactScale,
        stepMeters: HIGHWAY_ALIGNMENT_CONFIG.sampleStepMeters,
      });

      if (aligned.samples.length >= 3) {
        const oldSamples = edge.samples;
        const nNew = aligned.samples.length;
        const rebuilt: RoadSamplePoint[] = aligned.samples.map((ap, idx) => {
          const frac = idx / (nNew - 1);
          const ref = oldSamples[Math.min(oldSamples.length - 1, Math.round(frac * (oldSamples.length - 1)))];
          return {
            x: idx === 0 ? sNode.x : idx === nNew - 1 ? eNode.x : ap.x,
            y: idx === 0 ? sNode.elevation : idx === nNew - 1 ? eNode.elevation : ref.y,
            z: idx === 0 ? sNode.z : idx === nNew - 1 ? eNode.z : ap.z,
            nx: ap.nx,
            nz: ap.nz,
            s: ap.s,
            kappa: ap.kappa,
            bankSlope: ap.bankSlope,
            isBridge: ref.isBridge,
            isOverpass: ref.isOverpass,
            isViaduct: ref.isViaduct,
            isTunnel: ref.isTunnel,
            layer: ref.layer,
          };
        });
        // Re-clamp elevation monotonically against boundary heights & smooth grade breaks
        const fadeLen = Math.min(180, edge.totalLength * 0.35);
        for (let k = 1; k < nNew - 1; k++) {
          if (rebuilt[k].s < fadeLen) {
            const w = 1 - rebuilt[k].s / fadeLen;
            rebuilt[k].y = lerp(rebuilt[k].y, sNode.elevation, w * w * 0.45);
          }
          const rem = aligned.totalLength - rebuilt[k].s;
          if (rem < fadeLen) {
            const w = 1 - rem / fadeLen;
            rebuilt[k].y = lerp(rebuilt[k].y, eNode.elevation, w * w * 0.45);
          }
        }
        computeSmoothNormals(rebuilt);
        edge.samples = rebuilt;
        edge.totalLength = rebuilt[rebuilt.length - 1].s;
        refreshEdgeBBox(edge);
        continue;
      }
    }

    // Pure position/height smooth join snap preserving alignment tangents
    const blendSpan = Math.min(180 * (compactScale < 1 ? 0.65 : 1), edge.totalLength * 0.4);
    const dxS = sNode.x - sp0.x;
    const dzS = sNode.z - sp0.z;
    const dyS = sNode.elevation - sp0.y;
    const dxE = eNode.x - ep0.x;
    const dzE = eNode.z - ep0.z;
    const dyE = eNode.elevation - ep0.y;
    for (let k = 0; k < edge.samples.length; k++) {
      const sp = edge.samples[k];
      if (sp.s < blendSpan) {
        const w = 1 - sp.s / blendSpan;
        const sw = w * w * (3 - 2 * w);
        sp.x += dxS * sw;
        sp.z += dzS * sw;
        sp.y += dyS * sw;
      }
      const rem = edge.totalLength - sp.s;
      if (rem < blendSpan) {
        const w = 1 - rem / blendSpan;
        const sw = w * w * (3 - 2 * w);
        sp.x += dxE * sw;
        sp.z += dzE * sw;
        sp.y += dyE * sw;
      }
    }
    edge.samples[0].x = sNode.x;
    edge.samples[0].z = sNode.z;
    edge.samples[0].y = sNode.elevation;
    edge.samples[edge.samples.length - 1].x = eNode.x;
    edge.samples[edge.samples.length - 1].z = eNode.z;
    edge.samples[edge.samples.length - 1].y = eNode.elevation;
    computeSmoothNormals(edge.samples);
    refreshEdgeBBox(edge);
  }

  return refits;
}

/**
 * Removes non-ramp short connector / stub roads attached directly to highway nodes or dangling highway stubs.
 */
export function removeHighwayStubRoads(
  nodes: Map<string, RoadNode>,
  edges: RoadEdge[],
  edgeById: Map<string, RoadEdge>,
  interchanges: InterchangeSpec[],
  protectedEdgeIds: Set<string>
): number {
  const icOwned = new Set<string>(interchanges.flatMap((ic) => ic.edgeIds));
  let removed = 0;
  const isLegalTerminusNode = (nd: RoadNode | undefined): boolean =>
    Boolean(
      nd &&
        (nd.terminusKind === 'city_edge' ||
          nd.terminusKind === 'port_gate' ||
          nd.terminusKind === 'airport_gate')
    );

  const hasAltRouteWithout = (target: RoadEdge): boolean => {
    if (target.startNodeId === target.endNodeId) return true;
    const sN = nodes.get(target.startNodeId);
    const eN = nodes.get(target.endNodeId);
    if (!sN || !eN) return true;
    if (sN.edgeIds.length <= 1 || eN.edgeIds.length <= 1) return false;
    if ((isLegalTerminusNode(sN) || isLegalTerminusNode(eN)) && target.tier === 'arterial') return false;
    const vis = new Set<string>([target.startNodeId]);
    const q: string[] = [target.startNodeId];
    while (q.length > 0) {
      const cur = q.pop()!;
      if (cur === target.endNodeId) return true;
      const nd = nodes.get(cur);
      if (!nd) continue;
      for (const eid of nd.edgeIds) {
        if (eid === target.id) continue;
        const ed = edgeById.get(eid);
        if (!ed) continue;
        const nxt = ed.startNodeId === cur ? ed.endNodeId : ed.startNodeId;
        if (!vis.has(nxt)) {
          vis.add(nxt);
          q.push(nxt);
        }
      }
    }
    return false;
  };

  for (let i = edges.length - 1; i >= 0; i--) {
    const ed = edges[i];
    if (icOwned.has(ed.id) || protectedEdgeIds.has(ed.id)) continue;
    const sN = nodes.get(ed.startNodeId);
    const eN = nodes.get(ed.endNodeId);
    if (ed.tier === 'arterial' && (isLegalTerminusNode(sN) || isLegalTerminusNode(eN))) continue;

    const isShortConnector =
      (ed.nameHint === 'Connector' ||
        ed.nameHint === 'Component Link' ||
        (ed.totalLength < 110 && ed.tier !== 'arterial' && ed.tier !== 'highway')) &&
      ed.tier !== 'ramp';
    const touchesHw =
      (sN && sN.edgeIds.some((id) => edgeById.get(id)?.tier === 'highway')) ||
      (eN && eN.edgeIds.some((id) => edgeById.get(id)?.tier === 'highway'));

    const isDanglingHw =
      ed.tier === 'highway' &&
      ((sN && sN.edgeIds.length === 1 && !isLegalTerminusNode(sN)) ||
        (eN && eN.edgeIds.length === 1 && !isLegalTerminusNode(eN))) &&
      ed.totalLength < 220;

    if (((isShortConnector && touchesHw) || isDanglingHw) && hasAltRouteWithout(ed)) {
      edges.splice(i, 1);
      edgeById.delete(ed.id);
      if (sN) sN.edgeIds = sN.edgeIds.filter((id) => id !== ed.id);
      if (eN) eN.edgeIds = eN.edgeIds.filter((id) => id !== ed.id);
      removed++;
    }
  }
  return removed;
}

/**
 * Enforces the protected highway corridor (`halfWidth + shoulder + 12 m`) and crossing rules:
 *  - No same-level crossing by any road.
 *  - Parallel non-highway roads inside `< 30 m` pushed outward or culled.
 *  - Transverse crossings either terminated cleanly outside corridor (+ frontage link), grade-separated >= 6m if spacing >= 1 km, or deleted.
 */
interface HwSegRef {
  hwIdx: number;
  hw: RoadEdge;
  segIdx: number;
  b0: RoadSamplePoint;
  b1: RoadSamplePoint;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  corridorHalf: number;
}

function buildHwSegmentGrid(hwList: RoadEdge[], cellSize = 128) {
  const segs: HwSegRef[] = [];
  const grid = new Map<number, number[]>();
  for (let hi = 0; hi < hwList.length; hi++) {
    const hw = hwList[hi];
    const corridorHalf = computeHighwayProtectedCorridorHalfWidth(hw);
    for (let si = 0; si < hw.samples.length - 1; si++) {
      const b0 = hw.samples[si];
      const b1 = hw.samples[si + 1];
      const minX = b0.x < b1.x ? b0.x : b1.x;
      const maxX = b0.x > b1.x ? b0.x : b1.x;
      const minZ = b0.z < b1.z ? b0.z : b1.z;
      const maxZ = b0.z > b1.z ? b0.z : b1.z;
      const idx = segs.length;
      segs.push({ hwIdx: hi, hw, segIdx: si, b0, b1, minX, maxX, minZ, maxZ, corridorHalf });
      const x0 = Math.floor((minX - 40) / cellSize);
      const x1 = Math.floor((maxX + 40) / cellSize);
      const z0 = Math.floor((minZ - 40) / cellSize);
      const z1 = Math.floor((maxZ + 40) / cellSize);
      for (let gz = z0; gz <= z1; gz++) {
        const rb = gz + 2048;
        for (let gx = x0; gx <= x1; gx++) {
          const key = (gx + 2048) * 4096 + rb;
          let arr = grid.get(key);
          if (!arr) {
            arr = [];
            grid.set(key, arr);
          }
          arr.push(idx);
        }
      }
    }
  }
  const seen = new Int32Array(segs.length);
  let epoch = 1;
  const queryBox = (minX: number, maxX: number, minZ: number, maxZ: number, out: HwSegRef[]) => {
    out.length = 0;
    const ep = epoch++;
    if (epoch > 1e9) {
      seen.fill(0);
      epoch = 1;
    }
    const x0 = Math.floor(minX / cellSize);
    const x1 = Math.floor(maxX / cellSize);
    const z0 = Math.floor(minZ / cellSize);
    const z1 = Math.floor(maxZ / cellSize);
    for (let gz = z0; gz <= z1; gz++) {
      const rb = gz + 2048;
      for (let gx = x0; gx <= x1; gx++) {
        const arr = grid.get((gx + 2048) * 4096 + rb);
        if (!arr) continue;
        for (let k = 0; k < arr.length; k++) {
          const sIdx = arr[k];
          if (seen[sIdx] === ep) continue;
          seen[sIdx] = ep;
          const s = segs[sIdx];
          if (s.maxX < minX || s.minX > maxX || s.maxZ < minZ || s.minZ > maxZ) continue;
          out.push(s);
        }
      }
    }
  };
  return { queryBox };
}

/**
 * Enforces the protected highway corridor (`halfWidth + shoulder + 12 m`) and crossing rules:
 *  - No same-level crossing by any road.
 *  - Parallel non-highway roads inside `< 30 m` pushed outward or culled.
 *  - Transverse crossings either terminated cleanly outside corridor (+ frontage link), grade-separated >= 6m if spacing >= 1 km, or deleted.
 */
export function enforceHighwayProtectedCorridor(
  nodes: Map<string, RoadNode>,
  edges: RoadEdge[],
  edgeById: Map<string, RoadEdge>,
  interchanges: InterchangeSpec[],
  icProtectedIds: Set<string>,
  plan: RegionPlan,
  sampleBaseTerrain: (wx: number, wz: number, plan: RegionPlan) => number,
  compactScale = 1.0
): number {
  let fixes = 0;
  const hwEdges = edges.filter((e) => e.tier === 'highway' && e.samples.length >= 2);
  const hwGrid = buildHwSegmentGrid(hwEdges, 128);
  const icNodeIds = new Set<string>();
  for (const ic of interchanges) {
    for (const eid of ic.edgeIds) {
      const e = edgeById.get(eid);
      if (e) {
        icNodeIds.add(e.startNodeId);
        icNodeIds.add(e.endNodeId);
      }
    }
  }

  const minSpacing = HIGHWAY_ALIGNMENT_CONFIG.minCrossingSpacingMeters * (compactScale < 1 ? 0.35 : 1.0);
  const parallelMin = HIGHWAY_ALIGNMENT_CONFIG.parallelPushoutMeters * (compactScale < 1 ? 0.85 : 1.0);
  const approvedCrossingLocations: Array<{ edgeId: string; s: number; x: number; z: number }> = [];

  for (const ic of interchanges) {
    approvedCrossingLocations.push({ edgeId: ic.id, s: 0, x: ic.centerX, z: ic.centerZ });
  }

  const candSegs: HwSegRef[] = [];
  const sampleSegs: HwSegRef[] = [];

  const isNodeProtected = (nd: RoadNode | undefined): boolean => {
    if (!nd) return true;
    if (
      icNodeIds.has(nd.id) ||
      nd.kind === 'interchange' ||
      nd.kind === 'merge' ||
      nd.terminusKind === 'city_edge' ||
      nd.terminusKind === 'port_gate' ||
      nd.terminusKind === 'airport_gate' ||
      nd.terminusKind === 'interchange' ||
      nd.terminusKind === 'fork' ||
      nd.terminusKind === 'merge'
    ) {
      return true;
    }
    for (const eid of nd.edgeIds) {
      const ed = edgeById.get(eid);
      if (ed && (ed.tier === 'highway' || ed.tier === 'ramp' || icProtectedIds.has(ed.id))) {
        return true;
      }
    }
    return false;
  };

  const canSafelyRemoveEdge = (target: RoadEdge): boolean => {
    if (target.startNodeId === target.endNodeId) return true;
    const sN = nodes.get(target.startNodeId);
    const eN = nodes.get(target.endNodeId);
    if (!sN || !eN) return true;
    if (sN.edgeIds.length === 2 && sN.kind !== 'cul_de_sac' && sN.kind !== 'destination') return false;
    if (eN.edgeIds.length === 2 && eN.kind !== 'cul_de_sac' && eN.kind !== 'destination') return false;
    const vis = new Set<string>([target.startNodeId]);
    const q: string[] = [target.startNodeId];
    let iters = 0;
    while (q.length > 0 && iters++ < 25000) {
      const cur = q.pop()!;
      if (cur === target.endNodeId) return true;
      const nd = nodes.get(cur);
      if (!nd) continue;
      for (const eid of nd.edgeIds) {
        if (eid === target.id) continue;
        const ed = edgeById.get(eid);
        if (!ed) continue;
        const nxt = ed.startNodeId === cur ? ed.endNodeId : ed.startNodeId;
        if (!vis.has(nxt)) {
          vis.add(nxt);
          q.push(nxt);
        }
      }
    }
    return false;
  };

  // Helper: collapse a deg===2 corner node by deleting `target` and rewiring its sole neighbor edge to bypass when safe
  const tryBypassDeg2NodeAndRemove = (target: RoadEdge, cornerNode: RoadNode, keepNode: RoadNode): boolean => {
    if (isNodeProtected(cornerNode) || cornerNode.edgeIds.length !== 2) return false;
    const otherEid = cornerNode.edgeIds.find((id) => id !== target.id);
    if (!otherEid) return false;
    const otherEdge = edgeById.get(otherEid);
    if (!otherEdge || otherEdge.tier === 'highway' || otherEdge.tier === 'ramp' || icProtectedIds.has(otherEdge.id)) {
      return false;
    }
    const farId = otherEdge.startNodeId === cornerNode.id ? otherEdge.endNodeId : otherEdge.startNodeId;
    if (farId === keepNode.id) return false;
    const farNode = nodes.get(farId);
    if (!farNode) return false;
    // Only delete if alternate route exists OR direct bypass between keepNode & farNode is clean outside corridors
    const sAtCorner = otherEdge.startNodeId === cornerNode.id;
    const dx = keepNode.x - cornerNode.x;
    const dz = keepNode.z - cornerNode.z;
    const mx = (keepNode.x + farNode.x) * 0.5;
    const mz = (keepNode.z + farNode.z) * 0.5;
    hwGrid.queryBox(mx - 45, mx + 45, mz - 45, mz + 45, sampleSegs);
    for (const sr of sampleSegs) {
      if (distToSegment2D(mx, mz, sr.b0.x, sr.b0.z, sr.b1.x, sr.b1.z).dist < sr.corridorHalf * 0.85) {
        // Check if cornerNode can just be pushed perpendicular away from highway instead
        void dx;
        void dz;
        return false;
      }
    }
    // Rewire otherEdge's cornerNode endpoint to keepNode
    if (sAtCorner) {
      otherEdge.startNodeId = keepNode.id;
      otherEdge.samples[0].x = keepNode.x;
      otherEdge.samples[0].z = keepNode.z;
      otherEdge.samples[0].y = keepNode.elevation;
    } else {
      otherEdge.endNodeId = keepNode.id;
      const last = otherEdge.samples.length - 1;
      otherEdge.samples[last].x = keepNode.x;
      otherEdge.samples[last].z = keepNode.z;
      otherEdge.samples[last].y = keepNode.elevation;
    }
    let cumS = 0;
    otherEdge.samples[0].s = 0;
    for (let k = 1; k < otherEdge.samples.length; k++) {
      cumS += dist2D(otherEdge.samples[k - 1].x, otherEdge.samples[k - 1].z, otherEdge.samples[k].x, otherEdge.samples[k].z);
      otherEdge.samples[k].s = cumS;
    }
    otherEdge.totalLength = cumS;
    computeSmoothNormals(otherEdge.samples);
    refreshEdgeBBox(otherEdge);
    if (!keepNode.edgeIds.includes(otherEdge.id)) keepNode.edgeIds.push(otherEdge.id);
    keepNode.edgeIds = keepNode.edgeIds.filter((id) => id !== target.id);
    edgeById.delete(target.id);
    const tIdx = edges.indexOf(target);
    if (tIdx >= 0) edges.splice(tIdx, 1);
    cornerNode.edgeIds = [];
    nodes.delete(cornerNode.id);
    return true;
  };

  // Push non-protected surface nodes sitting inside a highway corridor outward (frontage clearance)
  const pushNodeOutsideCorridor = (nd: RoadNode): boolean => {
    if (isNodeProtected(nd)) return false;
    hwGrid.queryBox(nd.x - 42, nd.x + 42, nd.z - 42, nd.z + 42, sampleSegs);
    if (sampleSegs.length === 0) return false;
    let bestD = Infinity;
    let bestHw: RoadEdge | null = null;
    let bestPx = nd.x;
    let bestPz = nd.z;
    let bestPy = nd.elevation;
    for (let sci = 0; sci < sampleSegs.length; sci++) {
      const sr = sampleSegs[sci];
      const h = distToSegment2D(nd.x, nd.z, sr.b0.x, sr.b0.z, sr.b1.x, sr.b1.z);
      if (h.dist < bestD) {
        bestD = h.dist;
        bestHw = sr.hw;
        bestPx = lerp(sr.b0.x, sr.b1.x, h.t);
        bestPz = lerp(sr.b0.z, sr.b1.z, h.t);
        bestPy = lerp(sr.b0.y, sr.b1.y, h.t);
      }
    }
    if (!bestHw || Math.abs(nd.elevation - bestPy) >= 5.5) return false;
    const reqDist = Math.max(parallelMin + 2, computeHighwayProtectedCorridorHalfWidth(bestHw) + 5);
    if (bestD >= reqDist * 0.94) return false;

    const dx = nd.x - bestPx;
    const dz = nd.z - bestPz;
    const dir =
      bestD > 0.5
        ? { x: dx / bestD, z: dz / bestD }
        : { x: bestHw.samples[0].nx, z: bestHw.samples[0].nz };
    const shift = reqDist - bestD + 2.0;
    const nextX = nd.x + dir.x * shift;
    const nextZ = nd.z + dir.z * shift;
    const nextTerr = sampleBaseTerrain(nextX, nextZ, plan);
    if (nextTerr <= WORLD_CONFIG.SEA_LEVEL_METERS + 1.2) return false;
    nd.x = nextX;
    nd.z = nextZ;
    nd.elevation = Math.max(WORLD_CONFIG.SEA_LEVEL_METERS + 2.4, nextTerr);
    for (const eid of nd.edgeIds) {
      const iEdge = edgeById.get(eid);
      if (!iEdge || iEdge.samples.length < 2) continue;
      if (iEdge.startNodeId === nd.id) {
        iEdge.samples[0].x = nd.x;
        iEdge.samples[0].z = nd.z;
        iEdge.samples[0].y = nd.elevation;
      }
      if (iEdge.endNodeId === nd.id) {
        const last = iEdge.samples.length - 1;
        iEdge.samples[last].x = nd.x;
        iEdge.samples[last].z = nd.z;
        iEdge.samples[last].y = nd.elevation;
      }
      let cumS = 0;
      iEdge.samples[0].s = 0;
      for (let k = 1; k < iEdge.samples.length; k++) {
        cumS += dist2D(iEdge.samples[k - 1].x, iEdge.samples[k - 1].z, iEdge.samples[k].x, iEdge.samples[k].z);
        iEdge.samples[k].s = cumS;
      }
      iEdge.totalLength = cumS;
      computeSmoothNormals(iEdge.samples);
      refreshEdgeBBox(iEdge);
    }
    return true;
  };

  for (let ei = edges.length - 1; ei >= 0; ei--) {
    const edge = edges[ei];
    if (!edge || edge.tier === 'highway' || edge.tier === 'ramp' || icProtectedIds.has(edge.id) || edge.samples.length < 2) {
      continue;
    }

    hwGrid.queryBox(edge.minX - 38, edge.maxX + 38, edge.minZ - 38, edge.maxZ + 38, candSegs);
    if (candSegs.length === 0) continue;

    let hitsCorridor = false;
    let isParallelIntrusive = false;
    let unseparatedCrossing: { hw: RoadEdge; hwS: number; hwY: number; edgeY: number; x: number; z: number; segIdx: number; segT: number } | null = null;
    const validOverpassesOnThisEdge: Array<{ hwId: string; x: number; z: number }> = [];
    let closestHwDist = Infinity;
    let closestHw: RoadEdge | null = null;

    // 1. Check ALL segment intersections across all nearby highway segments (don't stop early on valid overpasses!)
    for (let si = 0; si < edge.samples.length - 1; si++) {
      const a0 = edge.samples[si];
      const a1 = edge.samples[si + 1];
      const aMinX = Math.min(a0.x, a1.x);
      const aMaxX = Math.max(a0.x, a1.x);
      const aMinZ = Math.min(a0.z, a1.z);
      const aMaxZ = Math.max(a0.z, a1.z);
      for (let ci = 0; ci < candSegs.length; ci++) {
        const sr = candSegs[ci];
        if (sr.maxX < aMinX || sr.minX > aMaxX || sr.maxZ < aMinZ || sr.minZ > aMaxZ) continue;
        const hit = segmentIntersect2D(a0.x, a0.z, a1.x, a1.z, sr.b0.x, sr.b0.z, sr.b1.x, sr.b1.z, 0);
        if (!hit) continue;
        const yE = lerp(a0.y, a1.y, hit.t);
        const yH = lerp(sr.b0.y, sr.b1.y, hit.u);
        const dy = Math.abs(yE - yH);
        const tooClose = approvedCrossingLocations.some((c) => dist2D(c.x, c.z, hit.x, hit.z) < minSpacing);
        if (dy >= HIGHWAY_ALIGNMENT_CONFIG.minVerticalClearanceMeters && !tooClose) {
          validOverpassesOnThisEdge.push({ hwId: sr.hw.id, x: hit.x, z: hit.z });
          approvedCrossingLocations.push({
            edgeId: sr.hw.id,
            s: lerp(sr.b0.s, sr.b1.s, hit.u),
            x: hit.x,
            z: hit.z,
          });
        } else if (!unseparatedCrossing || dy < Math.abs(unseparatedCrossing.edgeY - unseparatedCrossing.hwY)) {
          unseparatedCrossing = {
            hw: sr.hw,
            hwS: lerp(sr.b0.s, sr.b1.s, hit.u),
            hwY: yH,
            edgeY: yE,
            x: hit.x,
            z: hit.z,
            segIdx: si,
            segT: hit.t,
          };
        }
      }
    }

    // Handle any un-separated or overly dense crossing FIRST
    if (unseparatedCrossing) {
      const tooCloseToOtherCrossing = approvedCrossingLocations.some(
        (c) => dist2D(c.x, c.z, unseparatedCrossing!.x, unseparatedCrossing!.z) < minSpacing
      );
      const canDrop = canSafelyRemoveEdge(edge);
      const isVitalArterial =
        edge.tier === 'arterial' &&
        Boolean(
          edge.nameHint?.includes('Direct Radial') ||
            edge.nameHint?.includes('Coastal Blvd') ||
            edge.nameHint?.includes('Gateway') ||
            edge.nameHint?.includes('Main')
        );
      const canGradeSeparate =
        isVitalArterial ||
        !canDrop ||
        (edge.tier === 'arterial' && !tooCloseToOtherCrossing && edge.totalLength >= 240 * (compactScale < 1 ? 0.52 : 1));
      if (canGradeSeparate) {
        const corridorSpan = computeHighwayProtectedCorridorHalfWidth(unseparatedCrossing.hw);
        const plateauHalf = Math.max(corridorSpan * 0.9, 26);
        const span = Math.max(plateauHalf + 55, Math.min(240, edge.totalLength * 0.48));
        const crossA = edge.samples[unseparatedCrossing.segIdx];
        const crossB = edge.samples[unseparatedCrossing.segIdx + 1] ?? crossA;
        const crossS = lerp(crossA.s, crossB.s, unseparatedCrossing.segT);
        const targetOverY = unseparatedCrossing.hwY + 7.2;
        for (const sp of edge.samples) {
          const d = Math.abs(sp.s - crossS);
          if (d < span) {
            const rampRatio = d <= plateauHalf ? 0 : (d - plateauHalf) / Math.max(1, span - plateauHalf);
            const w = d <= plateauHalf ? 1 : 0.5 + 0.5 * Math.cos(rampRatio * Math.PI);
            const gY = sampleBaseTerrain(sp.x, sp.z, plan);
            sp.y = Math.max(sp.y, lerp(Math.max(sp.y, gY), targetOverY, w));
            if (sp.y - gY > 2.4 || d <= plateauHalf) {
              sp.isOverpass = true;
              edge.isElevatedStructure = true;
            }
          }
        }
        refreshEdgeBBox(edge);
        validOverpassesOnThisEdge.push({ hwId: unseparatedCrossing.hw.id, x: unseparatedCrossing.x, z: unseparatedCrossing.z });
        approvedCrossingLocations.push({
          edgeId: unseparatedCrossing.hw.id,
          s: unseparatedCrossing.hwS,
          x: unseparatedCrossing.x,
          z: unseparatedCrossing.z,
        });
        fixes++;
      } else {
        edges.splice(ei, 1);
        edgeById.delete(edge.id);
        const sN = nodes.get(edge.startNodeId);
        const eN = nodes.get(edge.endNodeId);
        if (sN) sN.edgeIds = sN.edgeIds.filter((id) => id !== edge.id);
        if (eN) eN.edgeIds = eN.edgeIds.filter((id) => id !== edge.id);
        fixes++;
        continue;
      }
    }

    // 2. Check corridor / parallel sample intrusions across ALL nearby highways (exempting own overpass deck & legal terminus nodes)
    const sNode = nodes.get(edge.startNodeId);
    const eNode = nodes.get(edge.endNodeId);
    const sIsLegal = Boolean(
      sNode &&
        (icNodeIds.has(sNode.id) ||
          sNode.kind === 'interchange' ||
          sNode.terminusKind === 'city_edge' ||
          sNode.terminusKind === 'port_gate' ||
          sNode.terminusKind === 'airport_gate')
    );
    const eIsLegal = Boolean(
      eNode &&
        (icNodeIds.has(eNode.id) ||
          eNode.kind === 'interchange' ||
          eNode.terminusKind === 'city_edge' ||
          eNode.terminusKind === 'port_gate' ||
          eNode.terminusKind === 'airport_gate')
    );

    const parallelCountByHw = new Map<string, number>();
    for (let si = 0; si < edge.samples.length; si++) {
      const sp = edge.samples[si];
      if (sIsLegal && sNode && dist2D(sp.x, sp.z, sNode.x, sNode.z) < 48) continue;
      if (eIsLegal && eNode && dist2D(sp.x, sp.z, eNode.x, eNode.z) < 48) continue;

      for (let ci = 0; ci < candSegs.length; ci++) {
        const sr = candSegs[ci];
        if (sp.x < sr.minX - 38 || sp.x > sr.maxX + 38 || sp.z < sr.minZ - 38 || sp.z > sr.maxZ + 38) continue;
        // Skip approach deck samples immediately adjacent to an already-approved >=6m overpass over THIS SAME highway
        const nearOwnOverpass = validOverpassesOnThisEdge.some(
          (ov) => ov.hwId === sr.hw.id && dist2D(sp.x, sp.z, ov.x, ov.z) < 56
        );
        const hit = distToSegment2D(sp.x, sp.z, sr.b0.x, sr.b0.z, sr.b1.x, sr.b1.z);
        if (!nearOwnOverpass && hit.dist < closestHwDist) {
          closestHwDist = hit.dist;
          closestHw = sr.hw;
        }
        if (!nearOwnOverpass && hit.dist < sr.corridorHalf) {
          const yH = lerp(sr.b0.y, sr.b1.y, hit.t);
          if (Math.abs(sp.y - yH) < HIGHWAY_ALIGNMENT_CONFIG.minVerticalClearanceMeters) {
            hitsCorridor = true;
          }
        }
        if (hit.dist < parallelMin) {
          const segLen = Math.hypot(sr.b1.x - sr.b0.x, sr.b1.z - sr.b0.z) || 1;
          const htx = (sr.b1.x - sr.b0.x) / segLen;
          const htz = (sr.b1.z - sr.b0.z) / segLen;
          const etx = sp.nz;
          const etz = -sp.nx;
          const yH = lerp(sr.b0.y, sr.b1.y, hit.t);
          if (Math.abs(htx * etx + htz * etz) > 0.72 && Math.abs(sp.y - yH) < 5.5) {
            const cnt = (parallelCountByHw.get(sr.hw.id) ?? 0) + 1;
            parallelCountByHw.set(sr.hw.id, cnt);
            if (cnt >= 2) isParallelIntrusive = true;
          }
        }
      }
    }

    if (!hitsCorridor && !isParallelIntrusive) continue;

    // Parallel or grazing intrusion: push non-protected endpoints & interior samples away, or remove/bypass edge
    if (isParallelIntrusive || hitsCorridor) {
      if (edge.tier !== 'arterial' && closestHwDist < 22) {
        if (canSafelyRemoveEdge(edge)) {
          edges.splice(ei, 1);
          edgeById.delete(edge.id);
          const sN = nodes.get(edge.startNodeId);
          const eN = nodes.get(edge.endNodeId);
          if (sN) sN.edgeIds = sN.edgeIds.filter((id) => id !== edge.id);
          if (eN) eN.edgeIds = eN.edgeIds.filter((id) => id !== edge.id);
          fixes++;
          continue;
        }
        const sN0 = nodes.get(edge.startNodeId);
        const eN0 = nodes.get(edge.endNodeId);
        if (
          (sN0 && eN0 && tryBypassDeg2NodeAndRemove(edge, sN0, eN0)) ||
          (sN0 && eN0 && tryBypassDeg2NodeAndRemove(edge, eN0, sN0))
        ) {
          fixes++;
          continue;
        }
      }

      if (closestHw && edge.samples.length >= 2) {
        const sNPre = nodes.get(edge.startNodeId);
        const eNPre = nodes.get(edge.endNodeId);
        if (sNPre && pushNodeOutsideCorridor(sNPre)) fixes++;
        if (eNPre && pushNodeOutsideCorridor(eNPre)) fixes++;

        if (edge.samples.length < 5 && edge.totalLength >= 30) {
          // Densify short 2-3 sample edge so interior samples can smoothly route outside highway corridor
          const subCount = Math.max(4, Math.ceil(edge.totalLength / 16));
          const densified: RoadSamplePoint[] = [];
          const first = edge.samples[0];
          const last = edge.samples[edge.samples.length - 1];
          for (let k = 0; k <= subCount; k++) {
            const t = k / subCount;
            const x = lerp(first.x, last.x, t);
            const z = lerp(first.z, last.z, t);
            densified.push({
              x,
              y: lerp(first.y, last.y, t),
              z,
              nx: first.nx,
              nz: first.nz,
              s: t * edge.totalLength,
              isBridge: first.isBridge,
              isOverpass: first.isOverpass,
            });
          }
          edge.samples = densified;
        }
        const sN = nodes.get(edge.startNodeId);
        const eN = nodes.get(edge.endNodeId);
        const sIsLegal = Boolean(
          sN &&
            (icNodeIds.has(sN.id) ||
              sN.kind === 'interchange' ||
              sN.terminusKind === 'city_edge' ||
              sN.terminusKind === 'port_gate' ||
              sN.terminusKind === 'airport_gate')
        );
        const eIsLegal = Boolean(
          eN &&
            (icNodeIds.has(eN.id) ||
              eN.kind === 'interchange' ||
              eN.terminusKind === 'city_edge' ||
              eN.terminusKind === 'port_gate' ||
              eN.terminusKind === 'airport_gate')
        );

        let nudged = false;
        let unresolvedLow = false;
        for (let pushIter = 0; pushIter < 2; pushIter++) {
          unresolvedLow = false;
          for (let si = 1; si < edge.samples.length - 1; si++) {
            const sp = edge.samples[si];
            if (sIsLegal && sN && dist2D(sp.x, sp.z, sN.x, sN.z) < 34) continue;
            if (eIsLegal && eN && dist2D(sp.x, sp.z, eN.x, eN.z) < 34) continue;

            // Find nearest point across ALL nearby highway segments via spatial grid
            let bestD = Infinity;
            let bestHw: RoadEdge | null = null;
            let bestPx = sp.x;
            let bestPz = sp.z;
            let bestPy = sp.y;
            hwGrid.queryBox(sp.x - 42, sp.x + 42, sp.z - 42, sp.z + 42, sampleSegs);
            for (let sci = 0; sci < sampleSegs.length; sci++) {
              const sr = sampleSegs[sci];
              if (validOverpassesOnThisEdge.some((ov) => ov.hwId === sr.hw.id && dist2D(sp.x, sp.z, ov.x, ov.z) < 56)) continue;
              const h = distToSegment2D(sp.x, sp.z, sr.b0.x, sr.b0.z, sr.b1.x, sr.b1.z);
              if (h.dist < bestD) {
                bestD = h.dist;
                bestHw = sr.hw;
                bestPx = lerp(sr.b0.x, sr.b1.x, h.t);
                bestPz = lerp(sr.b0.z, sr.b1.z, h.t);
                bestPy = lerp(sr.b0.y, sr.b1.y, h.t);
              }
            }

            if (bestHw && Math.abs(sp.y - bestPy) < 5.5) {
              const targetDist = Math.max(parallelMin + 2, computeHighwayProtectedCorridorHalfWidth(bestHw) + 5);
              if (bestD < targetDist) {
                const dx = sp.x - bestPx;
                const dz = sp.z - bestPz;
                const pushDir =
                  bestD > 0.5
                    ? { x: dx / bestD, z: dz / bestD }
                    : { x: bestHw.samples[0].nx, z: bestHw.samples[0].nz };
                sp.x += pushDir.x * (targetDist - bestD + 1.5);
                sp.z += pushDir.z * (targetDist - bestD + 1.5);
                if (!sp.isBridge && !sp.isOverpass) {
                  sp.y = Math.max(WORLD_CONFIG.SEA_LEVEL_METERS + 2.4, sampleBaseTerrain(sp.x, sp.z, plan));
                }
                nudged = true;
                if (bestD < computeHighwayProtectedCorridorHalfWidth(bestHw) * 0.68) {
                  unresolvedLow = true;
                }
              }
            }
          }
          if (!unresolvedLow) break;
        }

        if (unresolvedLow && (edge.tier !== 'arterial' || edge.totalLength < 130) && edge.totalLength < 220) {
          if (canSafelyRemoveEdge(edge)) {
            edges.splice(ei, 1);
            edgeById.delete(edge.id);
            if (sN) sN.edgeIds = sN.edgeIds.filter((id) => id !== edge.id);
            if (eN) eN.edgeIds = eN.edgeIds.filter((id) => id !== edge.id);
            fixes++;
            continue;
          }
          if (
            (sN && eN && tryBypassDeg2NodeAndRemove(edge, sN, eN)) ||
            (sN && eN && tryBypassDeg2NodeAndRemove(edge, eN, sN))
          ) {
            fixes++;
            continue;
          }
        }

        if (nudged) {
          // Relax interior points smoothly so radial pushout never creates sharp >45 deg elbows
          for (let sm = 0; sm < 3 && edge.samples.length >= 4; sm++) {
            for (let si = 1; si < edge.samples.length - 1; si++) {
              const prev = edge.samples[si - 1];
              const cur = edge.samples[si];
              const nxt = edge.samples[si + 1];
              const mx = (prev.x + nxt.x) * 0.5;
              const mz = (prev.z + nxt.z) * 0.5;
              const candX = lerp(cur.x, mx, 0.45);
              const candZ = lerp(cur.z, mz, 0.45);
              hwGrid.queryBox(candX - 38, candX + 38, candZ - 38, candZ + 38, sampleSegs);
              let safe = true;
              for (let sci = 0; sci < sampleSegs.length; sci++) {
                const sr = sampleSegs[sci];
                const h = distToSegment2D(candX, candZ, sr.b0.x, sr.b0.z, sr.b1.x, sr.b1.z);
                if (h.dist < sr.corridorHalf && Math.abs(cur.y - lerp(sr.b0.y, sr.b1.y, h.t)) < 5.5) {
                  safe = false;
                  break;
                }
              }
              if (safe) {
                cur.x = candX;
                cur.z = candZ;
                if (!cur.isBridge && !cur.isOverpass) {
                  cur.y = Math.max(WORLD_CONFIG.SEA_LEVEL_METERS + 2.4, sampleBaseTerrain(cur.x, cur.z, plan));
                }
              }
            }
          }
          let cumS = 0;
          edge.samples[0].s = 0;
          for (let k = 1; k < edge.samples.length; k++) {
            cumS += dist2D(edge.samples[k - 1].x, edge.samples[k - 1].z, edge.samples[k].x, edge.samples[k].z);
            edge.samples[k].s = cumS;
          }
          edge.totalLength = cumS;
          computeSmoothNormals(edge.samples);
          refreshEdgeBBox(edge);
          fixes++;
        }
      }
    }
  }

  return fixes;
}

/**
 * Simulates a vehicle driving along every highway edge end-to-end and across every interchange node.
 */
export function runHighwayCarSimulation(
  edges: RoadEdge[],
  nodes: Map<string, RoadNode>,
  edgeById: Map<string, RoadEdge>,
  interchanges: InterchangeSpec[]
): { maxJumpCm: number; failures: number; violations: HighwayAlignmentViolation[] } {
  const violations: HighwayAlignmentViolation[] = [];
  let maxJumpCm = 0;
  let failures = 0;
  let vSeq = 1;

  for (const edge of edges) {
    if (edge.tier !== 'highway' && edge.tier !== 'ramp') continue;
    for (let i = 1; i < edge.samples.length; i++) {
      const a = edge.samples[i - 1];
      const b = edge.samples[i];
      const ds = dist2D(a.x, a.z, b.x, b.z);
      if (ds > 45 || !Number.isFinite(b.y) || !Number.isFinite(a.y)) {
        failures++;
        violations.push({
          id: `hsim-${vSeq++}`,
          category: 'connection',
          kind: 'car_jump',
          severity: 'error',
          edgeId: edge.id,
          wx: b.x,
          wz: b.z,
          detail: `Simulated vehicle discontinuity ds=${ds.toFixed(1)}m along ${edge.id}`,
        });
      }
      if (i < edge.samples.length - 1) {
        const c = edge.samples[i + 1];
        const ds1 = Math.max(1, b.s - a.s);
        const ds2 = Math.max(1, c.s - b.s);
        const g1 = (b.y - a.y) / ds1;
        const g2 = (c.y - b.y) / ds2;
        const jumpCm = Math.abs(g2 - g1) * 100;
        if (jumpCm > maxJumpCm) maxJumpCm = jumpCm;
        if (jumpCm > 8.5) {
          failures++;
          violations.push({
            id: `hsim-${vSeq++}`,
            category: 'corner',
            kind: 'car_jump',
            severity: 'warn',
            edgeId: edge.id,
            wx: b.x,
            wz: b.z,
            detail: `Vertical grade break ${jumpCm.toFixed(1)} cm/m on ${edge.id}`,
          });
        }
      }
    }
  }

  // Test traversal across every node joining two highway edges (no jump > 5 cm or heading kink > 1 deg)
  for (const node of nodes.values()) {
    const hwHere = node.edgeIds
      .map((id) => edgeById.get(id))
      .filter((e): e is RoadEdge => Boolean(e && e.tier === 'highway' && e.samples.length >= 2));
    if (hwHere.length < 2) continue;
    for (let i = 0; i < hwHere.length; i++) {
      const eA = hwHere[i];
      const pA = eA.startNodeId === node.id ? eA.samples[0] : eA.samples[eA.samples.length - 1];
      const gapCm = Math.hypot(pA.x - node.x, pA.z - node.z) * 100;
      const dyCm = Math.abs(pA.y - node.elevation) * 100;
      const jump = Math.max(gapCm, dyCm);
      if (jump > maxJumpCm) maxJumpCm = jump;
      if (jump > 5.5) {
        failures++;
        violations.push({
          id: `hsim-${vSeq++}`,
          category: 'connection',
          kind: 'car_jump',
          severity: 'error',
          edgeId: eA.id,
          wx: node.x,
          wz: node.z,
          detail: `Junction ${node.id} step=${jump.toFixed(1)} cm`,
        });
      }
    }
  }

  void interchanges;
  return { maxJumpCm, failures, violations };
}

/**
 * Full Highway Alignment & Corridor Audit evaluating all criteria.
 */
export function auditHighwayAlignments(
  nodes: Map<string, RoadNode>,
  edges: RoadEdge[],
  edgeById: Map<string, RoadEdge>,
  interchanges: InterchangeSpec[],
  plan: RegionPlan,
  compactScale = 1.0,
  passesUsed = 1
): HighwayAlignmentAudit {
  const violations: HighwayAlignmentViolation[] = [];
  let vSeq = 1;
  const icOwned = new Set<string>(interchanges.flatMap((ic) => ic.edgeIds));

  let sharpCorners = 0;
  let headingRateViolations = 0;
  let joinErrors = 0;
  let illegalHighwayEnds = 0;
  let stubRoads = 0;
  let corridorOverlaps = 0;
  let atGradeCrossings = 0;
  let maxHeadingRateDegPerM = 0;
  let minArcRadiusMeters = Infinity;
  let maxBankingPct = 0;
  let maxGradePct = 0;

  const hardMinRadius =
    HIGHWAY_ALIGNMENT_CONFIG.arcRadiusHardMinMeters * (compactScale < 1 ? 0.5 : 1.0);
  const maxHeadingRate =
    HIGHWAY_ALIGNMENT_CONFIG.maxHeadingChangeDegPerMeter * (compactScale < 1 ? 1.35 : 1.0);

  // 1. Curvature, heading continuity, banking, and grade along highways
  for (const edge of edges) {
    if (edge.tier !== 'highway' || edge.samples.length < 3) continue;
    for (let i = 1; i < edge.samples.length; i++) {
      const a = edge.samples[i - 1];
      const b = edge.samples[i];
      const ds = Math.max(0.5, b.s - a.s);
      const gradePct = (Math.abs(b.y - a.y) / ds) * 100;
      if (gradePct > maxGradePct) maxGradePct = gradePct;
      if (b.bankSlope !== undefined) {
        const bPct = Math.abs(b.bankSlope) * 100;
        if (bPct > maxBankingPct) maxBankingPct = bPct;
      }

      if (i < edge.samples.length - 1) {
        const c = edge.samples[i + 1];
        const v1 = unitVec(b.x - a.x, b.z - a.z);
        const v2 = unitVec(c.x - b.x, c.z - b.z);
        if (!v1 || !v2) continue;
        const dot = clamp(v1.x * v2.x + v1.z * v2.z, -1, 1);
        const turnRad = Math.acos(dot);
        const avgDs = Math.max(1, ((b.s - a.s) + (c.s - b.s)) * 0.5);
        const rateDegPerM = ((turnRad * 180) / Math.PI) / avgDs;
        if (rateDegPerM > maxHeadingRateDegPerM) maxHeadingRateDegPerM = rateDegPerM;
        const estR = turnRad > 0.002 ? avgDs / turnRad : 10000;
        if (estR < minArcRadiusMeters) minArcRadiusMeters = estR;

        if (!icOwned.has(edge.id) && (estR < hardMinRadius || rateDegPerM > maxHeadingRate)) {
          if (estR < hardMinRadius) sharpCorners++;
          if (rateDegPerM > maxHeadingRate) headingRateViolations++;
          violations.push({
            id: `hvio-${vSeq++}`,
            category: 'corner',
            kind: estR < hardMinRadius ? 'sharp_corner' : 'heading_rate',
            severity: 'error',
            edgeId: edge.id,
            wx: b.x,
            wz: b.z,
            detail: `R=${Math.round(estR)}m (${rateDegPerM.toFixed(2)} deg/m) on ${edge.nameHint ?? edge.id}`,
            segment: [{ x: a.x, z: a.z }, { x: c.x, z: c.z }],
          });
        }
      }
    }
  }

  // 2. Joins, legal termini & highway connected components
  const hwNodes = new Map<string, RoadEdge[]>();
  for (const edge of edges) {
    if (edge.tier !== 'highway') continue;
    for (const nid of [edge.startNodeId, edge.endNodeId]) {
      let arr = hwNodes.get(nid);
      if (!arr) {
        arr = [];
        hwNodes.set(nid, arr);
      }
      arr.push(edge);
    }
  }

  for (const [nid, hwHere] of hwNodes) {
    const node = nodes.get(nid);
    if (!node) continue;
    const isLegalTerminus =
      node.kind === 'interchange' ||
      node.kind === 'merge' ||
      node.terminusKind === 'interchange' ||
      node.terminusKind === 'fork' ||
      node.terminusKind === 'merge' ||
      node.terminusKind === 'city_edge' ||
      node.terminusKind === 'port_gate' ||
      node.terminusKind === 'airport_gate';

    if (hwHere.length === 1 && !isLegalTerminus) {
      illegalHighwayEnds++;
      violations.push({
        id: `hvio-${vSeq++}`,
        category: 'connection',
        kind: 'illegal_end',
        severity: 'error',
        edgeId: hwHere[0].id,
        wx: node.x,
        wz: node.z,
        detail: `Highway ${hwHere[0].id} terminates at non-legal node (${node.kind})`,
      });
    }

    if (hwHere.length >= 2) {
      const refEdge = hwHere.find((e) => icOwned.has(e.id)) ?? hwHere[0];
      const refIsStart = refEdge.startNodeId === nid;
      const refP0 = refIsStart ? refEdge.samples[0] : refEdge.samples[refEdge.samples.length - 1];
      const refP1 = refIsStart ? refEdge.samples[1] : refEdge.samples[refEdge.samples.length - 2];
      const refDir = refP1
        ? refIsStart
          ? unitVec(refP1.x - refP0.x, refP1.z - refP0.z)
          : unitVec(refP0.x - refP1.x, refP0.z - refP1.z)
        : null;

      for (const ed of hwHere) {
        if (ed === refEdge || ed.samples.length < 2) continue;
        const isStart = ed.startNodeId === nid;
        const p0 = isStart ? ed.samples[0] : ed.samples[ed.samples.length - 1];
        const p1 = isStart ? ed.samples[1] : ed.samples[ed.samples.length - 2];
        const gap = dist2D(p0.x, p0.z, refP0.x, refP0.z);
        const dh = Math.abs(p0.y - refP0.y);
        let hErr = 0;
        if (hwHere.length === 2 && refDir) {
          const eDir = isStart ? unitVec(p1.x - p0.x, p1.z - p0.z) : unitVec(p0.x - p1.x, p0.z - p1.z);
          if (eDir) {
            const wantDir = (refIsStart !== isStart) ? refDir : { x: -refDir.x, z: -refDir.z };
            hErr = (Math.acos(clamp(eDir.x * wantDir.x + eDir.z * wantDir.z, -1, 1)) * 180) / Math.PI;
          }
        }
        if (
          gap > HIGHWAY_ALIGNMENT_CONFIG.maxJoinGapMeters ||
          dh > HIGHWAY_ALIGNMENT_CONFIG.maxJoinHeightDiffMeters ||
          hErr > HIGHWAY_ALIGNMENT_CONFIG.maxJoinHeadingDeg
        ) {
          joinErrors++;
          violations.push({
            id: `hvio-${vSeq++}`,
            category: 'connection',
            kind: gap > 0.05 ? 'join_gap' : dh > 0.02 ? 'join_height' : 'join_heading',
            severity: 'error',
            edgeId: ed.id,
            wx: node.x,
            wz: node.z,
            detail: `Join gap=${gap.toFixed(3)}m dh=${dh.toFixed(3)}m dHeading=${hErr.toFixed(2)}deg`,
          });
        }
      }
    }
  }

  // Count highway+ramp connected components
  const visitedHw = new Set<string>();
  let hwComponents = 0;
  for (const startId of hwNodes.keys()) {
    if (visitedHw.has(startId)) continue;
    hwComponents++;
    if (hwComponents > 1) {
      const nd = nodes.get(startId);
      if (nd) {
        violations.push({
          id: `hvio-${vSeq++}`,
          category: 'connection',
          kind: 'disconnected',
          severity: 'error',
          edgeId: hwNodes.get(startId)?.[0]?.id ?? 'hw',
          wx: nd.x,
          wz: nd.z,
          detail: `Disconnected highway component #${hwComponents}`,
        });
      }
    }
    const q = [startId];
    visitedHw.add(startId);
    while (q.length > 0) {
      const cur = q.pop()!;
      const node = nodes.get(cur);
      if (!node) continue;
      for (const eid of node.edgeIds) {
        const ed = edgeById.get(eid);
        if (!ed || (ed.tier !== 'highway' && ed.tier !== 'ramp')) continue;
        const nxt = ed.startNodeId === cur ? ed.endNodeId : ed.startNodeId;
        if (!visitedHw.has(nxt) && hwNodes.has(nxt)) {
          visitedHw.add(nxt);
          q.push(nxt);
        }
      }
    }
  }
  const disconnectedHighwayComponents = Math.max(0, hwComponents - 1);

  // Stub road check: short non-ramp roads attached to highway nodes
  // Stub road check: short non-ramp/non-terminus-arterial roads attached to highway nodes
  const isTerminusKind = (nd: RoadNode | undefined): boolean =>
    Boolean(
      nd &&
        (nd.terminusKind === 'city_edge' ||
          nd.terminusKind === 'port_gate' ||
          nd.terminusKind === 'airport_gate')
    );
  for (const ed of edges) {
    if (icOwned.has(ed.id) || ed.tier === 'ramp') continue;
    const sN = nodes.get(ed.startNodeId);
    const eN = nodes.get(ed.endNodeId);
    if (ed.tier === 'arterial' && (isTerminusKind(sN) || isTerminusKind(eN))) continue;
    if ((ed.nameHint === 'Connector' || ed.nameHint === 'Component Link' || (ed.totalLength < 95 && ed.tier !== 'arterial' && ed.tier !== 'highway')) &&
        (hwNodes.has(ed.startNodeId) || hwNodes.has(ed.endNodeId))) {
      stubRoads++;
      const mp = ed.samples[Math.floor(ed.samples.length * 0.5)] ?? ed.samples[0];
      violations.push({
        id: `hvio-${vSeq++}`,
        category: 'connection',
        kind: 'stub_road',
        severity: 'error',
        edgeId: ed.id,
        wx: mp.x,
        wz: mp.z,
        detail: `Stub road ${ed.id} (${ed.totalLength.toFixed(0)}m) on highway`,
      });
    }
  }

  // 3. Protected corridor overlaps & at-grade crossings (fast spatial grid over highway segments)
  const hwList = edges.filter((e) => e.tier === 'highway' && e.samples.length >= 2);
  const hwAuditGrid = buildHwSegmentGrid(hwList, 128);
  const auditSegs: HwSegRef[] = [];
  for (const ed of edges) {
    if (ed.tier === 'highway' || ed.tier === 'ramp' || icOwned.has(ed.id)) continue;
    hwAuditGrid.queryBox(ed.minX - 28, ed.maxX + 28, ed.minZ - 28, ed.maxZ + 28, auditSegs);
    if (auditSegs.length === 0) continue;

    const sNode = nodes.get(ed.startNodeId);
    const eNode = nodes.get(ed.endNodeId);
    const sIsLegal = Boolean(
      sNode &&
        (sNode.kind === 'interchange' ||
          sNode.terminusKind === 'city_edge' ||
          sNode.terminusKind === 'port_gate' ||
          sNode.terminusKind === 'airport_gate')
    );
    const eIsLegal = Boolean(
      eNode &&
        (eNode.kind === 'interchange' ||
          eNode.terminusKind === 'city_edge' ||
          eNode.terminusKind === 'port_gate' ||
          eNode.terminusKind === 'airport_gate')
    );

    const hitHws = new Set<string>();
    const validOvByHw: Array<{ hwId: string; x: number; z: number }> = [];

    // First pass: check all crossings so valid >=6m overpass decks record their approach exemption
    for (let si = 0; si < ed.samples.length - 1; si++) {
      const a0 = ed.samples[si];
      const a1 = ed.samples[si + 1];
      const aMinX = Math.min(a0.x, a1.x);
      const aMaxX = Math.max(a0.x, a1.x);
      const aMinZ = Math.min(a0.z, a1.z);
      const aMaxZ = Math.max(a0.z, a1.z);
      for (let ci = 0; ci < auditSegs.length; ci++) {
        const sr = auditSegs[ci];
        if (hitHws.has(sr.hw.id)) continue;
        if (
          ed.startNodeId === sr.hw.startNodeId ||
          ed.startNodeId === sr.hw.endNodeId ||
          ed.endNodeId === sr.hw.startNodeId ||
          ed.endNodeId === sr.hw.endNodeId
        ) {
          continue;
        }
        if (sr.maxX < aMinX || sr.minX > aMaxX || sr.maxZ < aMinZ || sr.minZ > aMaxZ) continue;
        const hit = segmentIntersect2D(a0.x, a0.z, a1.x, a1.z, sr.b0.x, sr.b0.z, sr.b1.x, sr.b1.z, 0);
        if (!hit) continue;
        const dy = Math.abs(lerp(a0.y, a1.y, hit.t) - lerp(sr.b0.y, sr.b1.y, hit.u));
        if (dy < HIGHWAY_ALIGNMENT_CONFIG.minVerticalClearanceMeters) {
          atGradeCrossings++;
          corridorOverlaps++;
          violations.push({
            id: `hvio-${vSeq++}`,
            category: 'overlap',
            kind: 'at_grade_crossing',
            severity: 'error',
            edgeId: ed.id,
            wx: hit.x,
            wz: hit.z,
            detail: `Same-level highway crossing dy=${dy.toFixed(2)}m (${ed.tier} vs ${sr.hw.nameHint ?? sr.hw.id})`,
            segment: [{ x: a0.x, z: a0.z }, { x: a1.x, z: a1.z }],
          });
          hitHws.add(sr.hw.id);
        } else {
          validOvByHw.push({ hwId: sr.hw.id, x: hit.x, z: hit.z });
        }
      }
    }

    // Second pass: check interior sample corridor intrusions outside valid overpass spans and legal termini
    for (let si = 2; si < ed.samples.length - 1; si++) {
      const a0 = ed.samples[si];
      if (
        (sIsLegal && sNode && dist2D(a0.x, a0.z, sNode.x, sNode.z) < 42) ||
        (eIsLegal && eNode && dist2D(a0.x, a0.z, eNode.x, eNode.z) < 42)
      ) {
        continue;
      }
      for (let ci = 0; ci < auditSegs.length; ci++) {
        const sr = auditSegs[ci];
        if (hitHws.has(sr.hw.id)) continue;
        if (a0.x < sr.minX - sr.corridorHalf || a0.x > sr.maxX + sr.corridorHalf || a0.z < sr.minZ - sr.corridorHalf || a0.z > sr.maxZ + sr.corridorHalf) {
          continue;
        }
        if (validOvByHw.some((ov) => ov.hwId === sr.hw.id && dist2D(a0.x, a0.z, ov.x, ov.z) < 56)) {
          continue;
        }
        const distSeg = distToSegment2D(a0.x, a0.z, sr.b0.x, sr.b0.z, sr.b1.x, sr.b1.z);
        if (distSeg.dist < sr.corridorHalf * 0.68) {
          const dy = Math.abs(a0.y - lerp(sr.b0.y, sr.b1.y, distSeg.t));
          if (dy < 5.0) {
            corridorOverlaps++;
            violations.push({
              id: `hvio-${vSeq++}`,
              category: 'overlap',
              kind: 'corridor_overlap',
              severity: 'warn',
              edgeId: ed.id,
              wx: a0.x,
              wz: a0.z,
              detail: `${ed.tier} ${ed.id} (${ed.nameHint ?? 'street'}) at (${a0.x.toFixed(1)}, ${a0.z.toFixed(1)}) overlaps ${sr.hw.nameHint ?? sr.hw.id} d=${distSeg.dist.toFixed(1)}m < ${sr.corridorHalf.toFixed(1)}m`,
            });
            hitHws.add(sr.hw.id);
          }
        }
      }
    }
  }

  // 4. Every major settlement within 4 km of an interchange
  let settlementOver4Km = 0;
  const maxIcDist = HIGHWAY_ALIGNMENT_CONFIG.maxSettlementInterchangeDistMeters * (compactScale < 1 ? 0.5 : 1);
  for (const st of plan.settlements ?? []) {
    if (st.sizeClass === 'village') continue;
    let bestIc = Infinity;
    for (const ic of interchanges) {
      const d = dist2D(st.x, st.z, ic.centerX, ic.centerZ);
      if (d < bestIc) bestIc = d;
    }
    if (bestIc > maxIcDist) {
      settlementOver4Km++;
      violations.push({
        id: `hvio-${vSeq++}`,
        category: 'connection',
        kind: 'settlement_access',
        severity: 'error',
        edgeId: st.id,
        wx: st.x,
        wz: st.z,
        detail: `${st.name} nearest interchange ${(bestIc / 1000).toFixed(2)} km > ${(maxIcDist / 1000).toFixed(1)} km`,
      });
    }
  }

  // 5. Simulated vehicle test across every highway & junction
  const carSim = runHighwayCarSimulation(edges, nodes, edgeById, interchanges);
  violations.push(...carSim.violations.slice(0, 12));

  const passed =
    sharpCorners === 0 &&
    headingRateViolations === 0 &&
    joinErrors === 0 &&
    illegalHighwayEnds === 0 &&
    disconnectedHighwayComponents === 0 &&
    stubRoads === 0 &&
    corridorOverlaps === 0 &&
    atGradeCrossings === 0 &&
    carSim.failures === 0;

  return {
    passesUsed,
    sharpCorners,
    headingRateViolations,
    joinErrors,
    illegalHighwayEnds,
    disconnectedHighwayComponents,
    stubRoads,
    corridorOverlaps,
    atGradeCrossings,
    settlementOver4Km,
    carSimMaxJumpCm: carSim.maxJumpCm,
    carSimFailures: carSim.failures,
    maxHeadingRateDegPerM,
    minArcRadiusMeters: Number.isFinite(minArcRadiusMeters) ? minArcRadiusMeters : 0,
    maxBankingPct,
    maxGradePct,
    violations,
    passed,
  };
}

export interface HwAuditAsyncOptions {
  yieldEveryMs?: number;
  timeoutMs?: number;
  signal?: { aborted: boolean };
  onBatchProgress?: (done: number, total: number, phase: string) => void;
}

/**
 * Time-sliced Web Worker variant of auditHighwayAlignments: yields <=6ms during the surface-edge
 * corridor overlap pass and enforces a 20s watchdog reporting TIMEOUT(auditHighwayAlignmentsAsync).
 */
export async function auditHighwayAlignmentsAsync(
  nodes: Map<string, RoadNode>,
  edges: RoadEdge[],
  edgeById: Map<string, RoadEdge>,
  interchanges: InterchangeSpec[],
  plan: RegionPlan,
  compactScale = 1.0,
  passesUsed = 1,
  asyncOpts: HwAuditAsyncOptions = {}
): Promise<HighwayAlignmentAudit & { timeouts: string[]; aborted: boolean }> {
  const yieldEveryMs = Math.min(7, asyncOpts.yieldEveryMs ?? 6);
  const timeoutMs = asyncOpts.timeoutMs ?? 20_000;
  const startMs = performance.now();
  let sliceStart = startMs;
  const timeouts: string[] = [];
  let timedOut = false;
  let aborted = false;

  const maybeYield = async (fnName: string, done: number, total: number): Promise<boolean> => {
    if (asyncOpts.signal?.aborted) {
      aborted = true;
      return false;
    }
    const now = performance.now();
    if (now - startMs >= timeoutMs) {
      timedOut = true;
      timeouts.push(`TIMEOUT (${fnName})`);
      return false;
    }
    if (now - sliceStart >= yieldEveryMs) {
      asyncOpts.onBatchProgress?.(done, total, fnName);
      await new Promise<void>((r) => setTimeout(r, 0));
      sliceStart = performance.now();
      if (asyncOpts.signal?.aborted) {
        aborted = true;
        return false;
      }
      if (sliceStart - startMs >= timeoutMs) {
        timedOut = true;
        timeouts.push(`TIMEOUT (${fnName})`);
        return false;
      }
    }
    return true;
  };

  // Run fast O(N_hw) core highway checks (curvature, joins, components, stubs, settlement 4km access, carSim)
  const hwOnlyEdges = edges.filter(
    (e) =>
      e.tier === 'highway' ||
      e.tier === 'ramp' ||
      e.nameHint === 'Connector' ||
      e.nameHint === 'Component Link' ||
      (e.totalLength < 95 && e.tier !== 'arterial')
  );
  const baseAudit = auditHighwayAlignments(
    nodes,
    hwOnlyEdges,
    edgeById,
    interchanges,
    plan,
    compactScale,
    passesUsed
  );

  // Now run time-sliced Section 3 (Protected corridor overlaps & at-grade crossings) across all surface edges
  const icOwned = new Set<string>(interchanges.flatMap((ic) => ic.edgeIds));
  const hwList = edges.filter((e) => e.tier === 'highway' && e.samples.length >= 2);
  const hwAuditGrid = buildHwSegmentGrid(hwList, 128);
  const auditSegs: HwSegRef[] = [];
  let vSeq = baseAudit.violations.length + 1;
  let corridorOverlaps = baseAudit.corridorOverlaps;
  let atGradeCrossings = baseAudit.atGradeCrossings;
  const violations = [...baseAudit.violations];
  const totalEdges = edges.length;

  for (let ei = 0; ei < totalEdges; ei++) {
    if ((ei & 127) === 127) {
      const ok = await maybeYield('auditHighwayAlignmentsAsync', ei, totalEdges);
      if (!ok) break;
    }
    const ed = edges[ei];
    if (ed.tier === 'highway' || ed.tier === 'ramp' || icOwned.has(ed.id)) continue;
    hwAuditGrid.queryBox(ed.minX - 28, ed.maxX + 28, ed.minZ - 28, ed.maxZ + 28, auditSegs);
    if (auditSegs.length === 0) continue;

    const sNode = nodes.get(ed.startNodeId);
    const eNode = nodes.get(ed.endNodeId);
    const sIsLegal = Boolean(
      sNode &&
        (sNode.kind === 'interchange' ||
          sNode.terminusKind === 'city_edge' ||
          sNode.terminusKind === 'port_gate' ||
          sNode.terminusKind === 'airport_gate')
    );
    const eIsLegal = Boolean(
      eNode &&
        (eNode.kind === 'interchange' ||
          eNode.terminusKind === 'city_edge' ||
          eNode.terminusKind === 'port_gate' ||
          eNode.terminusKind === 'airport_gate')
    );

    const hitHws = new Set<string>();
    const validOvByHw: Array<{ hwId: string; x: number; z: number }> = [];

    for (let si = 0; si < ed.samples.length - 1; si++) {
      const a0 = ed.samples[si];
      const a1 = ed.samples[si + 1];
      const aMinX = Math.min(a0.x, a1.x);
      const aMaxX = Math.max(a0.x, a1.x);
      const aMinZ = Math.min(a0.z, a1.z);
      const aMaxZ = Math.max(a0.z, a1.z);
      for (let ci = 0; ci < auditSegs.length; ci++) {
        const sr = auditSegs[ci];
        if (hitHws.has(sr.hw.id)) continue;
        if (
          ed.startNodeId === sr.hw.startNodeId ||
          ed.startNodeId === sr.hw.endNodeId ||
          ed.endNodeId === sr.hw.startNodeId ||
          ed.endNodeId === sr.hw.endNodeId
        ) {
          continue;
        }
        if (sr.maxX < aMinX || sr.minX > aMaxX || sr.maxZ < aMinZ || sr.minZ > aMaxZ) continue;
        const hit = segmentIntersect2D(a0.x, a0.z, a1.x, a1.z, sr.b0.x, sr.b0.z, sr.b1.x, sr.b1.z, 0);
        if (!hit) continue;
        const dy = Math.abs(lerp(a0.y, a1.y, hit.t) - lerp(sr.b0.y, sr.b1.y, hit.u));
        if (dy < HIGHWAY_ALIGNMENT_CONFIG.minVerticalClearanceMeters) {
          atGradeCrossings++;
          corridorOverlaps++;
          violations.push({
            id: `hvio-${vSeq++}`,
            category: 'overlap',
            kind: 'at_grade_crossing',
            severity: 'error',
            edgeId: ed.id,
            wx: hit.x,
            wz: hit.z,
            detail: `Same-level highway crossing dy=${dy.toFixed(2)}m (${ed.tier} ${ed.id} vs ${sr.hw.nameHint ?? sr.hw.id})`,
            segment: [{ x: a0.x, z: a0.z }, { x: a1.x, z: a1.z }],
          });
          hitHws.add(sr.hw.id);
        } else {
          validOvByHw.push({ hwId: sr.hw.id, x: hit.x, z: hit.z });
        }
      }
    }

    for (let si = 2; si < ed.samples.length - 1; si++) {
      const a0 = ed.samples[si];
      if (
        (sIsLegal && sNode && dist2D(a0.x, a0.z, sNode.x, sNode.z) < 42) ||
        (eIsLegal && eNode && dist2D(a0.x, a0.z, eNode.x, eNode.z) < 42)
      ) {
        continue;
      }
      for (let ci = 0; ci < auditSegs.length; ci++) {
        const sr = auditSegs[ci];
        if (hitHws.has(sr.hw.id)) continue;
        if (
          a0.x < sr.minX - sr.corridorHalf ||
          a0.x > sr.maxX + sr.corridorHalf ||
          a0.z < sr.minZ - sr.corridorHalf ||
          a0.z > sr.maxZ + sr.corridorHalf
        ) {
          continue;
        }
        if (validOvByHw.some((ov) => ov.hwId === sr.hw.id && dist2D(a0.x, a0.z, ov.x, ov.z) < 56)) {
          continue;
        }
        const distSeg = distToSegment2D(a0.x, a0.z, sr.b0.x, sr.b0.z, sr.b1.x, sr.b1.z);
        if (distSeg.dist < sr.corridorHalf * 0.68) {
          const dy = Math.abs(a0.y - lerp(sr.b0.y, sr.b1.y, distSeg.t));
          if (dy < 5.0) {
            corridorOverlaps++;
            violations.push({
              id: `hvio-${vSeq++}`,
              category: 'overlap',
              kind: 'corridor_overlap',
              severity: 'warn',
              edgeId: ed.id,
              wx: a0.x,
              wz: a0.z,
              detail: `${ed.tier} ${ed.id} (${ed.nameHint ?? 'street'}) at (${a0.x.toFixed(1)}, ${a0.z.toFixed(1)}) overlaps ${sr.hw.nameHint ?? sr.hw.id} d=${distSeg.dist.toFixed(1)}m < ${sr.corridorHalf.toFixed(1)}m`,
            });
            hitHws.add(sr.hw.id);
          }
        }
      }
    }
  }

  return {
    ...baseAudit,
    corridorOverlaps,
    atGradeCrossings,
    violations,
    passed: baseAudit.passed && corridorOverlaps === 0 && atGradeCrossings === 0 && !timedOut && !aborted,
    timeouts,
    aborted,
  };
}

/**
 * Single auto-repair pass on highway alignments, joins, stubs, and corridor overlaps (run max 4 passes post-spawn).
 */
export function repairHighwayAlignmentsPass(
  nodes: Map<string, RoadNode>,
  edges: RoadEdge[],
  edgeById: Map<string, RoadEdge>,
  interchanges: InterchangeSpec[],
  icProtectedIds: Set<string>,
  plan: RegionPlan,
  sampleBaseTerrain: (wx: number, wz: number, plan: RegionPlan) => number,
  compactScale = 1.0
): number {
  let fixes = 0;
  const icOwned = new Set<string>(interchanges.flatMap((ic) => ic.edgeIds));

  fixes += removeHighwayStubRoads(nodes, edges, edgeById, interchanges, icProtectedIds);
  fixes += refitConnectedHighwayJoins(nodes, edges, edgeById, interchanges, compactScale);
  fixes += enforceHighwayProtectedCorridor(
    nodes,
    edges,
    edgeById,
    interchanges,
    icProtectedIds,
    plan,
    sampleBaseTerrain,
    compactScale
  );

  // Re-fit any non-interchange highway edge with sharp corner / heading-rate violation
  for (const edge of edges) {
    if (edge.tier !== 'highway' || icOwned.has(edge.id) || edge.samples.length < 4) continue;
    let hasBadCorner = false;
    const minR = HIGHWAY_ALIGNMENT_CONFIG.arcRadiusHardMinMeters * (compactScale < 1 ? 0.5 : 1);
    const maxRate = HIGHWAY_ALIGNMENT_CONFIG.maxHeadingChangeDegPerMeter * (compactScale < 1 ? 1.35 : 1);

    for (let i = 1; i < edge.samples.length - 1; i++) {
      const a = edge.samples[i - 1];
      const b = edge.samples[i];
      const c = edge.samples[i + 1];
      const v1 = unitVec(b.x - a.x, b.z - a.z);
      const v2 = unitVec(c.x - b.x, c.z - b.z);
      if (!v1 || !v2) continue;
      const turnRad = Math.acos(clamp(v1.x * v2.x + v1.z * v2.z, -1, 1));
      const avgDs = Math.max(1, ((b.s - a.s) + (c.s - b.s)) * 0.5);
      const rate = ((turnRad * 180) / Math.PI) / avgDs;
      const estR = turnRad > 0.002 ? avgDs / turnRad : 10000;
      if (estR < minR || rate > maxRate) {
        hasBadCorner = true;
        break;
      }
    }

    if (!hasBadCorner) continue;
    const p0 = edge.samples[0];
    const p1 = edge.samples[1];
    const pN = edge.samples[edge.samples.length - 1];
    const pPrev = edge.samples[edge.samples.length - 2];
    const sDir = unitVec(p1.x - p0.x, p1.z - p0.z) ?? undefined;
    const eDir = unitVec(pN.x - pPrev.x, pN.z - pPrev.z) ?? undefined;
    let hadFold = false;
    for (let i = 1; i < edge.samples.length - 1; i++) {
      const a = edge.samples[i - 1];
      const b = edge.samples[i];
      const c = edge.samples[i + 1];
      const u1 = unitVec(b.x - a.x, b.z - a.z);
      const u2 = unitVec(c.x - b.x, c.z - b.z);
      if (u1 && u2 && u1.x * u2.x + u1.z * u2.z < -0.25) {
        hadFold = true;
        break;
      }
    }
    const rawPts: Point2D[] = hadFold
      ? [{ x: p0.x, z: p0.z }, { x: pN.x, z: pN.z }]
      : edge.samples.map((s) => ({ x: s.x, z: s.z }));
    const aligned = buildSpiralArcSpiralAlignment(rawPts, {
      startDir: sDir,
      endDir: eDir,
      compactScale,
    });
    if (aligned.samples.length >= 2) {
      const startY = p0.y;
      const endY = pN.y;
      const newSamples: RoadSamplePoint[] = aligned.samples.map((ap, idx) => {
        const t = idx / Math.max(1, aligned.samples.length - 1);
        const gY = sampleBaseTerrain(ap.x, ap.z, plan);
        const refSample = edge.samples[Math.min(edge.samples.length - 1, Math.round(t * (edge.samples.length - 1)))];
        const y =
          idx === 0
            ? startY
            : idx === aligned.samples.length - 1
              ? endY
              : refSample.isBridge || refSample.isTunnel || refSample.isViaduct || refSample.isOverpass
                ? refSample.y
                : Math.max(WORLD_CONFIG.SEA_LEVEL_METERS + 2.4, gY);
        return {
          x: ap.x,
          y,
          z: ap.z,
          nx: ap.nx,
          nz: ap.nz,
          s: ap.s,
          kappa: ap.kappa,
          bankSlope: ap.bankSlope,
          isBridge: refSample.isBridge,
          isOverpass: refSample.isOverpass,
          isViaduct: refSample.isViaduct,
          isTunnel: refSample.isTunnel,
          layer: refSample.layer,
        };
      });
      computeSmoothNormals(newSamples);
      edge.samples = newSamples;
      edge.totalLength = aligned.totalLength;
      refreshEdgeBBox(edge);
      fixes++;
    }
  }

  // Smooth localized vertical grade & grade-break violations on highways & ramps so car sim has 0 jumps & grade <= max
  for (const edge of edges) {
    if ((edge.tier !== 'highway' && edge.tier !== 'ramp') || edge.samples.length < 4) continue;
    const maxG = edge.tier === 'highway' ? HIGHWAY_ALIGNMENT_CONFIG.maxGrade * 0.96 : 0.075;
    let needsVSmooth = false;
    for (let i = 1; i < edge.samples.length; i++) {
      const a = edge.samples[i - 1];
      const b = edge.samples[i];
      const ds = Math.max(1, b.s - a.s);
      if (Math.abs(b.y - a.y) / ds > maxG) {
        needsVSmooth = true;
        break;
      }
      if (i < edge.samples.length - 1) {
        const c = edge.samples[i + 1];
        const g1 = (b.y - a.y) / ds;
        const g2 = (c.y - b.y) / Math.max(1, c.s - b.s);
        if (Math.abs(g2 - g1) * 100 > 4.5) {
          needsVSmooth = true;
          break;
        }
      }
    }
    if (!needsVSmooth) continue;

    // 1. Clamp max grade passes
    for (let gp = 0; gp < 6; gp++) {
      for (let i = 1; i < edge.samples.length - 1; i++) {
        const ds1 = Math.max(1, edge.samples[i].s - edge.samples[i - 1].s);
        const maxRise = ds1 * maxG;
        edge.samples[i].y = clamp(edge.samples[i].y, edge.samples[i - 1].y - maxRise, edge.samples[i - 1].y + maxRise);
      }
      for (let i = edge.samples.length - 2; i >= 1; i--) {
        const ds2 = Math.max(1, edge.samples[i + 1].s - edge.samples[i].s);
        const maxRise = ds2 * maxG;
        edge.samples[i].y = clamp(edge.samples[i].y, edge.samples[i + 1].y - maxRise, edge.samples[i + 1].y + maxRise);
      }
    }
    // 2. Pure curvature/bump parabolic relaxation AFTER clamping (never introduces slope kinks, strictly reduces max grade & bump)
    for (let bp = 0; bp < 48; bp++) {
      let maxJump = 0;
      for (let i = 1; i < edge.samples.length - 1; i++) {
        const a = edge.samples[i - 1];
        const b = edge.samples[i];
        const c = edge.samples[i + 1];
        const ds1 = Math.max(1, b.s - a.s);
        const ds2 = Math.max(1, c.s - b.s);
        const g1 = (b.y - a.y) / ds1;
        const g2 = (c.y - b.y) / ds2;
        const jumpCm = Math.abs(g2 - g1) * 100;
        if (jumpCm > maxJump) maxJump = jumpCm;
        const lin = (a.y * ds2 + c.y * ds1) / (ds1 + ds2);
        if (jumpCm > 3.8 || Math.abs(g1) > maxG || Math.abs(g2) > maxG) {
          b.y = lerp(b.y, lin, 0.65);
        }
      }
      if (maxJump <= 3.8) break;
    }
    fixes++;
  }

  fixes += refitConnectedHighwayJoins(nodes, edges, edgeById, interchanges, compactScale);
  fixes += enforceHighwayProtectedCorridor(
    nodes,
    edges,
    edgeById,
    interchanges,
    icProtectedIds,
    plan,
    sampleBaseTerrain,
    compactScale
  );
  return fixes;
}

/**
 * Fast O(N_hw) vertical grade & bump clamp for highways and ramps (used for rapid <20s game boot).
 */
export function clampHighwayAndRampVerticalProfiles(edges: RoadEdge[]): number {
  let fixed = 0;
  for (const edge of edges) {
    if ((edge.tier !== 'highway' && edge.tier !== 'ramp') || edge.samples.length < 4) continue;
    const maxG = edge.tier === 'highway' ? HIGHWAY_ALIGNMENT_CONFIG.maxGrade * 0.96 : 0.075;
    let needsVSmooth = false;
    for (let i = 1; i < edge.samples.length; i++) {
      const a = edge.samples[i - 1];
      const b = edge.samples[i];
      const ds = Math.max(1, b.s - a.s);
      if (Math.abs(b.y - a.y) / ds > maxG) {
        needsVSmooth = true;
        break;
      }
      if (i < edge.samples.length - 1) {
        const c = edge.samples[i + 1];
        const g1 = (b.y - a.y) / ds;
        const g2 = (c.y - b.y) / Math.max(1, c.s - b.s);
        if (Math.abs(g2 - g1) * 100 > 4.5) {
          needsVSmooth = true;
          break;
        }
      }
    }
    if (!needsVSmooth) continue;

    for (let gp = 0; gp < 6; gp++) {
      for (let i = 1; i < edge.samples.length - 1; i++) {
        const ds1 = Math.max(1, edge.samples[i].s - edge.samples[i - 1].s);
        const maxRise = ds1 * maxG;
        edge.samples[i].y = clamp(edge.samples[i].y, edge.samples[i - 1].y - maxRise, edge.samples[i - 1].y + maxRise);
      }
      for (let i = edge.samples.length - 2; i >= 1; i--) {
        const ds2 = Math.max(1, edge.samples[i + 1].s - edge.samples[i].s);
        const maxRise = ds2 * maxG;
        edge.samples[i].y = clamp(edge.samples[i].y, edge.samples[i + 1].y - maxRise, edge.samples[i + 1].y + maxRise);
      }
    }
    for (let bp = 0; bp < 48; bp++) {
      let maxJump = 0;
      for (let i = 1; i < edge.samples.length - 1; i++) {
        const a = edge.samples[i - 1];
        const b = edge.samples[i];
        const c = edge.samples[i + 1];
        const ds1 = Math.max(1, b.s - a.s);
        const ds2 = Math.max(1, c.s - b.s);
        const g1 = (b.y - a.y) / ds1;
        const g2 = (c.y - b.y) / ds2;
        const jumpCm = Math.abs(g2 - g1) * 100;
        if (jumpCm > maxJump) maxJump = jumpCm;
        const lin = (a.y * ds2 + c.y * ds1) / (ds1 + ds2);
        if (jumpCm > 3.8 || Math.abs(g1) > maxG || Math.abs(g2) > maxG) {
          b.y = lerp(b.y, lin, 0.65);
        }
      }
      if (maxJump <= 3.8) break;
    }
    refreshEdgeBBox(edge);
    fixed++;
  }
  return fixed;
}

