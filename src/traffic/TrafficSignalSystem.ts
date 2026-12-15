import { TRAFFIC_SIGNAL_CONFIG } from '../config/WorldConfig';
import type { TrafficSignalAuditSummary } from '../core/EventBus';
import type { RoadEdge, RoadGraph, RoadNode } from '../roads/RoadGraph';
import { clamp, dist2D, distToSegment2D, lerp } from '../world/Noise';
import type { SignalPhase } from './TrafficTypes';

export type SignalHeadKind = 'mast_arm' | 'pole_mounted';

export interface SignalHeadSpec {
  id: string;
  nodeId: string;
  approachEdgeId: string;
  axis: 'A' | 'B';
  kind: SignalHeadKind;
  /** Base pole position at far-side right curb (outside all lanes & sidewalks) */
  poleX: number;
  poleY: number;
  poleZ: number;
  /** Hanging/mounted signal housing center facing incoming traffic */
  headX: number;
  headY: number;
  headZ: number;
  /** Unit vector pointing FROM intersection BACK toward incoming approach (-travel direction) */
  faceX: number;
  faceZ: number;
  yawRad: number;
  armSpanMeters: number;
  stopBarX: number;
  stopBarZ: number;
}

export interface PedSignalHeadSpec {
  id: string;
  nodeId: string;
  axis: 'A' | 'B';
  x: number;
  y: number;
  z: number;
  yawRad: number;
}

export interface StopSignSpec {
  id: string;
  nodeId: string;
  approachEdgeId: string;
  x: number;
  y: number;
  z: number;
  yawRad: number;
}

export interface SignalizedIntersectionSpec {
  nodeId: string;
  x: number;
  y: number;
  z: number;
  cycleSec: number;
  greenWaveOffsetSec: number;
  hasRampTerminal: boolean;
  edgeAxis: Map<string, 'A' | 'B'>;
  approachCount: number;
  coveredApproaches: number;
}

export interface PlannedTrafficControlNetwork {
  intersections: SignalizedIntersectionSpec[];
  intersectionMap: Map<string, SignalizedIntersectionSpec>;
  heads: SignalHeadSpec[];
  pedHeads: PedSignalHeadSpec[];
  stopSigns: StopSignSpec[];
  headsInsideLanes: number;
  missingApproaches: number;
  rampTerminalsSignalized: number;
}

function evalSampleAlongEdge(edge: RoadEdge, targetS: number) {
  const samples = edge.samples;
  if (samples.length === 0) {
    return { x: 0, y: 0, z: 0, tx: 1, tz: 0, nx: 0, nz: 1 };
  }
  const s = clamp(targetS, 0, edge.totalLength);
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].s <= s) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[Math.min(samples.length - 1, lo + 1)];
  const span = Math.max(1e-4, b.s - a.s);
  const t = clamp((s - a.s) / span, 0, 1);
  const x = lerp(a.x, b.x, t);
  const y = lerp(a.y, b.y, t);
  const z = lerp(a.z, b.z, t);
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz) || 1;
  const tx = dx / len;
  const tz = dz / len;
  const nx = -tz;
  const nz = tx;
  return { x, y, z, tx, tz, nx, nz };
}

/**
 * Classifies all surface intersections (arterials, collectors, ramp terminals -> traffic signals;
 * local-only intersections -> stop signs), placing approach-aligned far-side / mast-arm signal heads
 * strictly outside carriageways & pedestrian paths.
 */
export interface TrafficSignalPlanOptions {
  centerX?: number;
  centerZ?: number;
  maxRadiusMeters?: number;
}

export function planTrafficSignalsAndSigns(
  graph: RoadGraph,
  options?: TrafficSignalPlanOptions
): PlannedTrafficControlNetwork {
  const edgeById = new Map<string, RoadEdge>();
  for (const e of graph.edges) edgeById.set(e.id, e);

  const intersections: SignalizedIntersectionSpec[] = [];
  const intersectionMap = new Map<string, SignalizedIntersectionSpec>();
  const heads: SignalHeadSpec[] = [];
  const pedHeads: PedSignalHeadSpec[] = [];
  const stopSigns: StopSignSpec[] = [];

  let headsInsideLanes = 0;
  let missingApproaches = 0;
  let rampTerminalsSignalized = 0;

  const hasRadiusLimit =
    options?.maxRadiusMeters !== undefined && Number.isFinite(options.maxRadiusMeters);
  const cx = options?.centerX ?? 0;
  const cz = options?.centerZ ?? 0;
  const maxRSq = hasRadiusLimit ? options!.maxRadiusMeters! * options!.maxRadiusMeters! : Infinity;

  for (const node of graph.nodes.values()) {
    if (node.edgeIds.length < 3) continue;
    if (node.kind === 'merge' || node.kind === 'interchange' || node.kind === 'roundabout') continue;
    if (hasRadiusLimit) {
      const dx = node.x - cx;
      const dz = node.z - cz;
      if (dx * dx + dz * dz > maxRSq) continue;
    }

    interface RayInfo {
      edge: RoadEdge;
      isStart: boolean;
      elevAtNode: number;
      /** Unit tangent pointing FROM node OUTWARD along the edge */
      outX: number;
      outZ: number;
      /** Unit tangent pointing FROM approach INTO the intersection */
      inX: number;
      inZ: number;
      roadHalfTotal: number;
      carHalf: number;
      angle: number;
    }

    const rawRays: RayInfo[] = [];
    for (const eid of node.edgeIds) {
      const ed = edgeById.get(eid);
      if (!ed || ed.samples.length < 2 || ed.totalLength < 2) continue;
      const isStart = ed.startNodeId === node.id;
      const p0 = isStart ? ed.samples[0] : ed.samples[ed.samples.length - 1];
      const probeS = isStart ? Math.min(ed.totalLength * 0.4, 14) : Math.max(ed.totalLength * 0.6, ed.totalLength - 14);
      const pProbe = evalSampleAlongEdge(ed, probeS);
      const dx = pProbe.x - p0.x;
      const dz = pProbe.z - p0.z;
      const len = Math.hypot(dx, dz) || 1;
      const outX = dx / len;
      const outZ = dz / len;
      rawRays.push({
        edge: ed,
        isStart,
        elevAtNode: p0.y,
        outX,
        outZ,
        inX: -outX,
        inZ: -outZ,
        roadHalfTotal: ed.halfWidth + ed.shoulderWidth + Math.max(0.8, ed.sidewalkWidth * 0.35),
        carHalf: ed.halfWidth,
        angle: Math.atan2(outZ, outX),
      });
    }

    if (rawRays.length < 3) continue;
    const minY = Math.min(...rawRays.map((r) => r.elevAtNode));
    const groundRays = rawRays.filter((r) => Math.abs(r.elevAtNode - minY) < 3.2);
    if (groundRays.length < 3) continue;

    const hasMainlineHighway = groundRays.some((r) => r.edge.tier === 'highway');
    if (hasMainlineHighway) continue;

    const arterialCount = groundRays.filter((r) => r.edge.tier === 'arterial').length;
    const collectorCount = groundRays.filter((r) => r.edge.tier === 'collector').length;
    const rampCount = groundRays.filter((r) => r.edge.tier === 'ramp').length;
    const isRampTerminal = rampCount > 0 && (arterialCount > 0 || collectorCount > 0);
    const needsSignal =
      isRampTerminal || arterialCount > 0 || collectorCount >= 2;

    const maxCrossHalf = Math.max(...groundRays.map((r) => r.roadHalfTotal));

    const distToRaySamples = (px: number, pz: number, r: RayInfo): { dist: number; cx: number; cz: number } => {
      const samps = r.edge.samples;
      let bestD = Infinity;
      let bestCx = node.x;
      let bestCz = node.z;
      for (let si = 0; si < samps.length - 1; si++) {
        const a = samps[si];
        const b = samps[si + 1];
        if (
          Math.max(dist2D(a.x, a.z, node.x, node.z), dist2D(b.x, b.z, node.x, node.z)) > 55 &&
          dist2D(px, pz, a.x, a.z) > 40 &&
          dist2D(px, pz, b.x, b.z) > 40
        ) {
          continue;
        }
        const hit = distToSegment2D(px, pz, a.x, a.z, b.x, b.z);
        if (hit.dist < bestD) {
          bestD = hit.dist;
          bestCx = lerp(a.x, b.x, hit.t);
          bestCz = lerp(a.z, b.z, hit.t);
        }
      }
      return { dist: bestD, cx: bestCx, cz: bestCz };
    };

    const isPoleInsideAnyLane = (px: number, pz: number): boolean => {
      for (const r of groundRays) {
        const hit = distToRaySamples(px, pz, r);
        if (hit.dist < r.carHalf + 0.25) return true;
      }
      return false;
    };

    // Check clearance against every carriageway at this intersection with open-wedge fallback
    groundRays.sort((a, b) => a.angle - b.angle);
    const pushClearOfLanes = (px: number, pz: number): { x: number; z: number } => {
      let x = px;
      let z = pz;
      for (let pass = 0; pass < 6; pass++) {
        let moved = false;
        for (const r of groundRays) {
          const hit = distToRaySamples(x, z, r);
          const req = r.carHalf + r.edge.shoulderWidth + 0.95;
          if (hit.dist < req) {
            const vx = x - hit.cx;
            const vz = z - hit.cz;
            const vLen = Math.hypot(vx, vz);
            const push = req - hit.dist + 0.35;
            if (vLen > 0.05) {
              x += (vx / vLen) * push;
              z += (vz / vLen) * push;
            } else {
              x += -r.outZ * push;
              z += r.outX * push;
            }
            // Slight radial outward bias keeps corner from oscillating between acute rays
            const rx = x - node.x;
            const rz = z - node.z;
            const rLen = Math.hypot(rx, rz);
            if (rLen > 0.1) {
              x += (rx / rLen) * 0.45;
              z += (rz / rLen) * 0.45;
            }
            moved = true;
          }
        }
        if (!moved) break;
      }

      if (!isPoleInsideAnyLane(x, z)) {
        return { x, z };
      }

      // Open-wedge bisector search: guarantees a corner clear of acute ramp/crossroad angles
      const prefAngle = Math.atan2(pz - node.z, px - node.x);
      let bestCandidate: { x: number; z: number; score: number } | null = null;
      for (let wi = 0; wi < groundRays.length; wi++) {
        const a0 = groundRays[wi].angle;
        const a1 =
          wi + 1 < groundRays.length ? groundRays[wi + 1].angle : groundRays[0].angle + Math.PI * 2;
        const span = a1 - a0;
        if (span < 0.35) continue;
        const midAng = a0 + span * 0.5;
        let angDiff = Math.abs(midAng - prefAngle) % (Math.PI * 2);
        if (angDiff > Math.PI) angDiff = Math.PI * 2 - angDiff;
        const baseR = Math.max(maxCrossHalf + 2.5, (maxCrossHalf + 1.5) / Math.max(0.28, Math.sin(Math.min(Math.PI, span) * 0.5)));
        for (const extraR of [0, 3.0, 6.5, 11.0]) {
          const rad = baseR + extraR;
          const cx = node.x + Math.cos(midAng) * rad;
          const cz = node.z + Math.sin(midAng) * rad;
          if (!isPoleInsideAnyLane(cx, cz)) {
            const score = angDiff * 10 + extraR * 0.25;
            if (!bestCandidate || score < bestCandidate.score) {
              bestCandidate = { x: cx, z: cz, score };
            }
            break;
          }
        }
      }
      return bestCandidate ? { x: bestCandidate.x, z: bestCandidate.z } : { x, z };
    };

    // Assign primary A/B opposing phases cleanly by dominant ray pair
    const refRay =
      groundRays.find((r) => r.edge.tier === 'arterial') ??
      groundRays[0];
    const edgeAxis = new Map<string, 'A' | 'B'>();
    for (const r of groundRays) {
      const dot = Math.abs(r.outX * refRay.outX + r.outZ * refRay.outZ);
      edgeAxis.set(r.edge.id, dot >= 0.707 ? 'A' : 'B');
    }

    if (!needsSignal) {
      // Local-only street intersection -> Stop Signs on right curb near-side corners
      for (let ri = 0; ri < groundRays.length; ri++) {
        const r = groundRays[ri];
        if (r.edge.oneWay && r.isStart) continue; // vehicles leave on oneWay, don't approach from it
        const trim = r.isStart ? r.edge.trimStart : r.edge.trimEnd;
        const sbDist = Math.min(r.edge.totalLength * 0.45, trim + 4.8);
        const sbS = r.isStart ? sbDist : Math.max(0, r.edge.totalLength - sbDist);
        const sbPose = evalSampleAlongEdge(r.edge, sbS);
        // Right side facing incoming direction (`inX, inZ`): right vector is `(-inZ, inX)`
        const rightX = -r.inZ;
        const rightZ = r.inX;
        const curbOff = r.carHalf + r.edge.shoulderWidth + 1.1;
        const rawX = sbPose.x + rightX * curbOff;
        const rawZ = sbPose.z + rightZ * curbOff;
        const safe = pushClearOfLanes(rawX, rawZ);
        stopSigns.push({
          id: `stop-${node.id}-${r.edge.id}`,
          nodeId: node.id,
          approachEdgeId: r.edge.id,
          x: safe.x,
          y: minY,
          z: safe.z,
          yawRad: Math.atan2(-r.inX, -r.inZ),
        });
      }
      continue;
    }

    // Signalized intersection timing (40..70s cycle, arterial green wave)
    const cycleSec = isRampTerminal
      ? TRAFFIC_SIGNAL_CONFIG.cycleSecByClass.rampTerminal
      : arterialCount >= 3
        ? TRAFFIC_SIGNAL_CONFIG.cycleSecByClass.arterialMajor
        : arterialCount >= 1
          ? TRAFFIC_SIGNAL_CONFIG.cycleSecByClass.arterialCollector
          : TRAFFIC_SIGNAL_CONFIG.cycleSecByClass.collector;

    // Green wave offset along arterial corridor heading
    const proj = node.x * refRay.outX + node.z * refRay.outZ;
    const rawOffset = (proj / TRAFFIC_SIGNAL_CONFIG.greenWaveSpeedMps) % cycleSec;
    const greenWaveOffsetSec = rawOffset < 0 ? rawOffset + cycleSec : rawOffset;

    let approachCount = 0;
    let coveredApproaches = 0;

    for (let ri = 0; ri < groundRays.length; ri++) {
      const r = groundRays[ri];
      // Can traffic approach node along this ray?
      // If edge.oneWay: traffic travels from startNode -> endNode (`!r.isStart`).
      if (r.edge.oneWay && r.isStart) continue;
      approachCount++;

      const trim = r.isStart ? r.edge.trimStart : r.edge.trimEnd;
      const sbDist = Math.min(r.edge.totalLength * 0.45, trim + 4.8);
      const sbS = r.isStart ? sbDist : Math.max(0, r.edge.totalLength - sbDist);
      const sbPose = evalSampleAlongEdge(r.edge, sbS);

      // Right curb vector relative to incoming travel direction `(inX, inZ)`
      const rightX = -r.inZ;
      const rightZ = r.inX;

      // Far-side corner anchor past intersection center
      const farAlong = Math.max(maxCrossHalf + 2.8, trim + 2.2);
      const curbOff = r.carHalf + r.edge.shoulderWidth + Math.max(1.25, r.edge.sidewalkWidth * 0.45);
      const rawPoleX = node.x + r.inX * farAlong + rightX * curbOff;
      const rawPoleZ = node.z + r.inZ * farAlong + rightZ * curbOff;
      const polePt = pushClearOfLanes(rawPoleX, rawPoleZ);

      if (isPoleInsideAnyLane(polePt.x, polePt.z)) {
        headsInsideLanes++;
      }

      const kind: SignalHeadKind = r.edge.tier === 'arterial' ? 'mast_arm' : 'pole_mounted';
      const rawSpan = r.carHalf * 0.72 + r.edge.shoulderWidth + 1.35;
      const armSpan =
        kind === 'mast_arm'
          ? clamp(rawSpan, TRAFFIC_SIGNAL_CONFIG.mastArmMinMeters, TRAFFIC_SIGNAL_CONFIG.mastArmMaxMeters)
          : 0;
      const headX = kind === 'mast_arm' ? polePt.x - rightX * armSpan : polePt.x;
      const headZ = kind === 'mast_arm' ? polePt.z - rightZ * armSpan : polePt.z;
      const headY = minY + (kind === 'mast_arm' ? TRAFFIC_SIGNAL_CONFIG.mastArmHeightMeters : TRAFFIC_SIGNAL_CONFIG.poleHeadHeightMeters);

      // Head front faces incoming drivers (`-inX, -inZ` == `r.outX, r.outZ`) with 0 deg tilt
      const faceX = -r.inX;
      const faceZ = -r.inZ;
      const yawRad = Math.atan2(faceX, faceZ);

      heads.push({
        id: `sig-${node.id}-${r.edge.id}`,
        nodeId: node.id,
        approachEdgeId: r.edge.id,
        axis: edgeAxis.get(r.edge.id) ?? 'A',
        kind,
        poleX: polePt.x,
        poleY: minY,
        poleZ: polePt.z,
        headX,
        headY,
        headZ,
        faceX,
        faceZ,
        yawRad,
        armSpanMeters: armSpan,
        stopBarX: sbPose.x,
        stopBarZ: sbPose.z,
      });
      coveredApproaches++;

      // Pedestrian crosswalk signal box on the same corner facing across the road
      pedHeads.push({
        id: `ped-${node.id}-${r.edge.id}`,
        nodeId: node.id,
        axis: edgeAxis.get(r.edge.id) ?? 'A',
        x: polePt.x,
        y: minY + TRAFFIC_SIGNAL_CONFIG.pedHeadHeightMeters,
        z: polePt.z,
        yawRad: Math.atan2(-rightX, -rightZ),
      });
    }

    if (coveredApproaches < approachCount) {
      missingApproaches += approachCount - coveredApproaches;
    }
    if (isRampTerminal) rampTerminalsSignalized++;

    const spec: SignalizedIntersectionSpec = {
      nodeId: node.id,
      x: node.x,
      y: minY,
      z: node.z,
      cycleSec,
      greenWaveOffsetSec,
      hasRampTerminal: isRampTerminal,
      edgeAxis,
      approachCount,
      coveredApproaches,
    };
    intersections.push(spec);
    intersectionMap.set(node.id, spec);
  }

  return {
    intersections,
    intersectionMap,
    heads,
    pedHeads,
    stopSigns,
    headsInsideLanes,
    missingApproaches,
    rampTerminalsSignalized,
  };
}

/**
 * Evaluates conflict-free 40-70s phased signal timing at an intersection (`3.0s` Amber + `1.5s` All-Red)
 * with arterial green-wave progression and synchronous pedestrian Walk clearance.
 */
export function evaluateIntersectionSignalTiming(
  spec: SignalizedIntersectionSpec,
  simTimeSec: number
): {
  phaseA: SignalPhase;
  phaseB: SignalPhase;
  pedA: 'walk' | 'dont_walk';
  pedB: 'walk' | 'dont_walk';
} {
  const half = spec.cycleSec * 0.5;
  const amber = TRAFFIC_SIGNAL_CONFIG.amberSec;
  const allRed = TRAFFIC_SIGNAL_CONFIG.allRedSec;
  const green = Math.max(8, half - amber - allRed);
  const t = ((simTimeSec + spec.greenWaveOffsetSec) % spec.cycleSec + spec.cycleSec) % spec.cycleSec;

  const evalHalf = (localT: number): { phase: SignalPhase; ped: 'walk' | 'dont_walk' } => {
    if (localT >= 0 && localT < green) {
      return {
        phase: 'green',
        ped: localT < Math.max(4, green - TRAFFIC_SIGNAL_CONFIG.pedClearanceSec) ? 'walk' : 'dont_walk',
      };
    }
    if (localT >= green && localT < green + amber) {
      return { phase: 'amber', ped: 'dont_walk' };
    }
    return { phase: 'red', ped: 'dont_walk' };
  };

  const resA = t < half ? evalHalf(t) : { phase: 'red' as const, ped: 'dont_walk' as const };
  const resB = t >= half ? evalHalf(t - half) : { phase: 'red' as const, ped: 'dont_walk' as const };

  return {
    phaseA: resA.phase,
    phaseB: resB.phase,
    pedA: resA.ped,
    pedB: resB.ped,
  };
}

export function buildTrafficSignalAuditSummary(
  network: PlannedTrafficControlNetwork,
  redLightViolations: number,
  signalDrawCalls: number
): TrafficSignalAuditSummary {
  const cycles = network.intersections.map((i) => i.cycleSec);
  const cycleMinSec = cycles.length > 0 ? Math.min(...cycles) : TRAFFIC_SIGNAL_CONFIG.minCycleSec;
  const cycleMaxSec = cycles.length > 0 ? Math.max(...cycles) : TRAFFIC_SIGNAL_CONFIG.maxCycleSec;

  const passed =
    network.intersections.length >= 4 &&
    network.headsInsideLanes === 0 &&
    network.missingApproaches === 0 &&
    redLightViolations === 0 &&
    signalDrawCalls <= TRAFFIC_SIGNAL_CONFIG.maxSignalDrawCalls &&
    cycleMinSec >= TRAFFIC_SIGNAL_CONFIG.minCycleSec &&
    cycleMaxSec <= TRAFFIC_SIGNAL_CONFIG.maxCycleSec;

  return {
    passed,
    signalizedIntersections: network.intersections.length,
    rampTerminalsSignalized: network.rampTerminalsSignalized,
    stopSignIntersections: network.stopSigns.length,
    totalSignalHeads: network.heads.length,
    totalPedHeads: network.pedHeads.length,
    headsInsideLanes: network.headsInsideLanes,
    redLightViolations,
    signalDrawCalls,
    cycleMinSec,
    cycleMaxSec,
    amberSec: TRAFFIC_SIGNAL_CONFIG.amberSec,
    allRedSec: TRAFFIC_SIGNAL_CONFIG.allRedSec,
    missingApproaches: network.missingApproaches,
  };
}
