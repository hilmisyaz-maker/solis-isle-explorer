import { FEATURE_FLAGS, TRAFFIC_SIGNAL_CONFIG } from '../config/WorldConfig';
import { RoadEdge, RoadGraph, RoadNode } from '../roads/RoadGraph';
import { clamp, dist2D, lerp, mulberry32 } from '../world/Noise';
import {
  PlannedTrafficControlNetwork,
  SignalizedIntersectionSpec,
  evaluateIntersectionSignalTiming,
  planTrafficSignalsAndSigns,
} from './TrafficSignalSystem';
import {
  PedestrianAgent,
  SignalPhase,
  TrafficAgent,
  TrafficStats,
  TrafficVehicleKind,
  VEHICLE_SPECS,
} from './TrafficTypes';

export interface SignalLightSpec {
  nodeId: string;
  wx: number;
  wy: number;
  wz: number;
  axis: 'A' | 'B';
}

interface LegacySignalNodeEntry {
  node: RoadNode;
  edgeAxis: Map<string, 'A' | 'B'>;
}

const LEGACY_CYCLE_HALF_SEC = 7.0;
const LEGACY_CYCLE_FULL_SEC = 14.0;
const LEGACY_GREEN_SEC = 5.2;
const LEGACY_AMBER_SEC = 1.4;

export function getEdgeLaneOffset(edge: RoadEdge, direction: 1 | -1, laneIndex: 0 | 1): number {
  let absOff = 0;
  switch (edge.tier) {
    case 'highway':
      absOff = laneIndex === 0 ? 3.5 : 7.0;
      break;
    case 'arterial':
      absOff = laneIndex === 0 ? 2.1 : 5.0;
      break;
    case 'collector':
      absOff = 2.5;
      break;
    case 'local':
      absOff = 1.9;
      break;
    case 'ramp':
      return 0;
  }
  return direction * absOff;
}

export function getEdgeSpeedLimit(edge: RoadEdge): number {
  switch (edge.tier) {
    case 'highway':
      return 29; // ~104 km/h
    case 'ramp':
      return 19; // ~68 km/h
    case 'arterial':
      return 17; // ~61 km/h
    case 'collector':
      return 13.5; // ~48 km/h
    case 'local':
      return 10.5; // ~38 km/h
  }
}

export function sampleEdgePoseAtS(
  edge: RoadEdge,
  s: number,
  lateralOffset: number,
  direction: 1 | -1,
  out: { wx: number; wy: number; wz: number; yawRad: number; pitchRad: number }
): void {
  const samples = edge.samples;
  if (samples.length === 0) return;
  if (samples.length === 1) {
    out.wx = samples[0].x;
    out.wy = samples[0].y;
    out.wz = samples[0].z;
    out.yawRad = 0;
    out.pitchRad = 0;
    return;
  }

  const clampedS = clamp(s, 0, edge.totalLength);
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].s <= clampedS) lo = mid;
    else hi = mid;
  }

  const a = samples[lo];
  const b = samples[hi];
  const span = Math.max(1e-4, b.s - a.s);
  const t = clamp((clampedS - a.s) / span, 0, 1);

  const cx = lerp(a.x, b.x, t);
  const cy = lerp(a.y, b.y, t);
  const cz = lerp(a.z, b.z, t);
  const nx = lerp(a.nx, b.nx, t);
  const nz = lerp(a.nz, b.nz, t);

  const dx = (b.x - a.x) * direction;
  const dz = (b.z - a.z) * direction;
  const dy = (b.y - a.y) * direction;
  const horiz = Math.hypot(dx, dz) || 1;

  out.wx = cx + nx * lateralOffset;
  out.wy = cy;
  out.wz = cz + nz * lateralOffset;
  out.yawRad = Math.atan2(dx / horiz, dz / horiz);
  out.pitchRad = -Math.atan2(dy, horiz);
}

/**
 * Pure, deterministic traffic & pedestrian simulation decoupled from Three.js.
 * Supports full phased 40-70s arterial green-wave traffic lights, crosswalk phases, and ramp terminals.
 */
export class TrafficSimulation {
  private graph: RoadGraph;
  private edgeIndexById = new Map<string, number>();
  private edgeMidpoints: Array<{ x: number; z: number; len: number }> = [];
  private controlNetwork: PlannedTrafficControlNetwork = {
    intersections: [],
    intersectionMap: new Map(),
    heads: [],
    pedHeads: [],
    stopSigns: [],
    headsInsideLanes: 0,
    missingApproaches: 0,
    rampTerminalsSignalized: 0,
  };
  private legacySignalNodes = new Map<string, LegacySignalNodeEntry>();
  private signalLights: SignalLightSpec[] = [];
  private primaryCycleRef: SignalizedIntersectionSpec | null = null;

  private vehicles: TrafficAgent[] = [];
  private pedestrians: PedestrianAgent[] = [];
  private maxVehicles: number;
  private maxPedestrians: number;
  private simTimeSec = 0;
  private redLightViolations = 0;
  private rng: () => number;

  private candidateVehicleEdges: number[] = [];
  private candidatePedEdges: number[] = [];
  private lastFilterX = Infinity;
  private lastFilterZ = Infinity;
  private spawnScope: { centerX: number; centerZ: number; maxRadiusMeters: number } | null = null;

  private readonly tmpPose = { wx: 0, wy: 0, wz: 0, yawRad: 0, pitchRad: 0 };

  constructor(
    graph: RoadGraph,
    maxVehicles: number,
    maxPedestrians: number,
    seed: number,
    spawnScope: { centerX: number; centerZ: number; maxRadiusMeters: number } | null = null
  ) {
    this.graph = graph;
    this.maxVehicles = maxVehicles;
    this.maxPedestrians = maxPedestrians;
    this.spawnScope = spawnScope;
    this.rng = mulberry32(seed + 8821);
    this.rebuildGraphIndices();
    this.allocatePools();
  }

  setSpawnScope(scope: { centerX: number; centerZ: number; maxRadiusMeters: number } | null): void {
    this.spawnScope = scope;
    this.lastFilterX = Infinity;
    this.lastFilterZ = Infinity;
    this.rebuildGraphIndices();
  }

  setGraph(graph: RoadGraph, seed: number): void {
    this.graph = graph;
    this.rng = mulberry32(seed + 8821);
    this.lastFilterX = Infinity;
    this.lastFilterZ = Infinity;
    this.redLightViolations = 0;
    this.rebuildGraphIndices();
    this.resetAllAgents();
  }

  setCaps(maxVehicles: number, maxPedestrians: number): void {
    if (this.maxVehicles === maxVehicles && this.maxPedestrians === maxPedestrians) return;
    this.maxVehicles = maxVehicles;
    this.maxPedestrians = maxPedestrians;
    this.allocatePools();
    this.lastFilterX = Infinity;
  }

  private allocatePools(): void {
    while (this.vehicles.length < this.maxVehicles) {
      const id = this.vehicles.length;
      const kindRoll = this.rng();
      const kind: TrafficVehicleKind =
        kindRoll < 0.38
          ? TrafficVehicleKind.SEDAN
          : kindRoll < 0.62
            ? TrafficVehicleKind.SUV
            : kindRoll < 0.78
              ? TrafficVehicleKind.COMPACT
              : kindRoll < 0.88
                ? TrafficVehicleKind.TRUCK
                : kindRoll < 0.94
                  ? TrafficVehicleKind.BUS
                  : TrafficVehicleKind.SPORTS;

      this.vehicles.push({
        id,
        active: false,
        kind,
        colorIdx: Math.floor(this.rng() * 10),
        edgeIndex: 0,
        direction: 1,
        laneIndex: 0,
        s: 0,
        speed: 0,
        targetSpeed: 12,
        wx: 0,
        wy: 0,
        wz: 0,
        yawRad: 0,
        pitchRad: 0,
        stoppedAtSignal: false,
      });
    }
    if (this.vehicles.length > this.maxVehicles) {
      this.vehicles.length = this.maxVehicles;
    }

    while (this.pedestrians.length < this.maxPedestrians) {
      const id = this.pedestrians.length;
      this.pedestrians.push({
        id,
        active: false,
        colorIdx: Math.floor(this.rng() * 8),
        edgeIndex: 0,
        direction: 1,
        sideSign: 1,
        s: 0,
        speed: 1.35 + this.rng() * 0.5,
        stridePhase: this.rng() * Math.PI * 2,
        wx: 0,
        wy: 0,
        wz: 0,
        yawRad: 0,
      });
    }
    if (this.pedestrians.length > this.maxPedestrians) {
      this.pedestrians.length = this.maxPedestrians;
    }
  }

  private resetAllAgents(): void {
    for (let i = 0; i < this.vehicles.length; i++) this.vehicles[i].active = false;
    for (let i = 0; i < this.pedestrians.length; i++) this.pedestrians[i].active = false;
  }

  private rebuildGraphIndices(): void {
    this.edgeIndexById.clear();
    this.edgeMidpoints = [];
    this.legacySignalNodes.clear();
    this.signalLights = [];
    this.primaryCycleRef = null;

    for (let i = 0; i < this.graph.edges.length; i++) {
      const e = this.graph.edges[i];
      this.edgeIndexById.set(e.id, i);
      const mid = e.samples[Math.floor(e.samples.length * 0.5)] ?? { x: 0, z: 0 };
      this.edgeMidpoints.push({ x: mid.x, z: mid.z, len: e.totalLength });
    }

    if (FEATURE_FLAGS.trafficLights) {
      try {
        this.controlNetwork = planTrafficSignalsAndSigns(this.graph, this.spawnScope ?? undefined);
        this.primaryCycleRef = this.controlNetwork.intersections[0] ?? null;
        for (const h of this.controlNetwork.heads) {
          this.signalLights.push({
            nodeId: h.nodeId,
            wx: h.headX,
            wy: h.headY,
            wz: h.headZ,
            axis: h.axis,
          });
        }
        if (this.controlNetwork.intersections.length > 0 || this.spawnScope !== null) {
          return;
        }
      } catch (err) {
        console.warn('[TrafficSimulation] TrafficSignalSystem failed, using legacy signals:', err);
      }
    }

    // Legacy fallback if trafficLights feature flag is off
    for (const node of this.graph.nodes.values()) {
      if (node.edgeIds.length < 3) continue;
      if (this.spawnScope) {
        const dx = node.x - this.spawnScope.centerX;
        const dz = node.z - this.spawnScope.centerZ;
        if (dx * dx + dz * dz > this.spawnScope.maxRadiusMeters * this.spawnScope.maxRadiusMeters) continue;
      }
      let hasFreeway = false;
      let urbanCount = 0;
      const axisMap = new Map<string, 'A' | 'B'>();

      for (const eId of node.edgeIds) {
        const ei = this.edgeIndexById.get(eId);
        if (ei === undefined) continue;
        const edge = this.graph.edges[ei];
        if (edge.tier === 'highway' || edge.tier === 'ramp') {
          hasFreeway = true;
          break;
        }
        if (edge.tier === 'arterial' || edge.tier === 'collector') urbanCount++;

        const s0 = edge.samples[0];
        const s1 = edge.samples[edge.samples.length - 1];
        const dx = Math.abs(s1.x - s0.x);
        const dz = Math.abs(s1.z - s0.z);
        axisMap.set(eId, dz >= dx ? 'A' : 'B');
      }

      if (!hasFreeway && urbanCount >= 2) {
        this.legacySignalNodes.set(node.id, { node, edgeAxis: axisMap });
        this.signalLights.push(
          { nodeId: node.id, wx: node.x + 8.5, wy: node.elevation + 5.1, wz: node.z + 8.5, axis: 'A' },
          { nodeId: node.id, wx: node.x - 8.5, wy: node.elevation + 5.1, wz: node.z - 8.5, axis: 'B' }
        );
      }
    }
  }

  getControlNetwork(): PlannedTrafficControlNetwork {
    return this.controlNetwork;
  }

  getRedLightViolations(): number {
    return this.redLightViolations;
  }

  getSimTimeSec(): number {
    return this.simTimeSec;
  }

  getSignalPhaseAtNode(nodeId: string, edgeId: string): SignalPhase {
    if (FEATURE_FLAGS.trafficLights && this.controlNetwork.intersectionMap.size > 0) {
      const spec = this.controlNetwork.intersectionMap.get(nodeId);
      if (!spec) return 'green';
      const timing = evaluateIntersectionSignalTiming(spec, this.simTimeSec);
      const axis = spec.edgeAxis.get(edgeId) ?? 'A';
      return axis === 'A' ? timing.phaseA : timing.phaseB;
    }

    const entry = this.legacySignalNodes.get(nodeId);
    if (!entry) return 'green';
    const axis = entry.edgeAxis.get(edgeId) ?? 'A';
    return this.getAxisPhase(axis);
  }

  getPedestrianPhaseAtNode(nodeId: string, edgeId: string): 'walk' | 'dont_walk' {
    const spec = this.controlNetwork.intersectionMap.get(nodeId);
    if (!spec) return 'walk';
    const timing = evaluateIntersectionSignalTiming(spec, this.simTimeSec);
    const axis = spec.edgeAxis.get(edgeId) ?? 'A';
    return axis === 'A' ? timing.pedA : timing.pedB;
  }

  getAxisPhase(axis: 'A' | 'B'): SignalPhase {
    if (FEATURE_FLAGS.trafficLights && this.primaryCycleRef) {
      const timing = evaluateIntersectionSignalTiming(this.primaryCycleRef, this.simTimeSec);
      return axis === 'A' ? timing.phaseA : timing.phaseB;
    }
    if (FEATURE_FLAGS.trafficLights) {
      const cycle = TRAFFIC_SIGNAL_CONFIG.cycleSecByClass.arterialCollector;
      const half = cycle * 0.5;
      const green = half - TRAFFIC_SIGNAL_CONFIG.amberSec - TRAFFIC_SIGNAL_CONFIG.allRedSec;
      const t = this.simTimeSec % cycle;
      if (axis === 'A') {
        if (t < green) return 'green';
        if (t < green + TRAFFIC_SIGNAL_CONFIG.amberSec) return 'amber';
        return 'red';
      }
      const tb = t - half;
      if (tb >= 0 && tb < green) return 'green';
      if (tb >= green && tb < green + TRAFFIC_SIGNAL_CONFIG.amberSec) return 'amber';
      return 'red';
    }
    const t = this.simTimeSec % LEGACY_CYCLE_FULL_SEC;
    if (axis === 'A') {
      if (t < LEGACY_GREEN_SEC) return 'green';
      if (t < LEGACY_GREEN_SEC + LEGACY_AMBER_SEC) return 'amber';
      return 'red';
    }
    const tb = t - LEGACY_CYCLE_HALF_SEC;
    if (tb >= 0 && tb < LEGACY_GREEN_SEC) return 'green';
    if (tb >= LEGACY_GREEN_SEC && tb < LEGACY_GREEN_SEC + LEGACY_AMBER_SEC) return 'amber';
    return 'red';
  }

  getSignalLights(): readonly SignalLightSpec[] {
    return this.signalLights;
  }

  getVehicles(): readonly TrafficAgent[] {
    return this.vehicles;
  }

  getPedestrians(): readonly PedestrianAgent[] {
    return this.pedestrians;
  }

  private hasSignalAtNode(nodeId: string): boolean {
    if (FEATURE_FLAGS.trafficLights && this.controlNetwork.intersectionMap.size > 0) {
      return this.controlNetwork.intersectionMap.has(nodeId);
    }
    return this.legacySignalNodes.has(nodeId);
  }

  private refreshCandidateEdges(playerX: number, playerZ: number): void {
    if (dist2D(playerX, playerZ, this.lastFilterX, this.lastFilterZ) < 95 && this.candidateVehicleEdges.length > 0) {
      return;
    }
    this.lastFilterX = playerX;
    this.lastFilterZ = playerZ;
    this.candidateVehicleEdges.length = 0;
    this.candidatePedEdges.length = 0;

    const vehRadius = this.spawnScope ? Math.min(920, this.spawnScope.maxRadiusMeters) : 920;
    const pedRadius = this.spawnScope ? Math.min(420, this.spawnScope.maxRadiusMeters) : 420;
    const refX = this.spawnScope ? this.spawnScope.centerX : playerX;
    const refZ = this.spawnScope ? this.spawnScope.centerZ : playerZ;

    for (let i = 0; i < this.graph.edges.length; i++) {
      const e = this.graph.edges[i];
      if (e.totalLength < 22 || e.samples.length < 2) continue;
      const mid = this.edgeMidpoints[i];
      const d = dist2D(refX, refZ, mid.x, mid.z) - e.totalLength * 0.45;
      if (d <= vehRadius) {
        this.candidateVehicleEdges.push(i);
      }
      if (d <= pedRadius && e.sidewalkWidth > 0) {
        this.candidatePedEdges.push(i);
      }
    }

    if (this.candidateVehicleEdges.length === 0) {
      for (let i = 0; i < this.graph.edges.length; i++) {
        if (this.graph.edges[i].totalLength >= 24) this.candidateVehicleEdges.push(i);
      }
    }
  }

  private spawnVehicle(agent: TrafficAgent, playerX: number, playerZ: number): void {
    this.refreshCandidateEdges(playerX, playerZ);
    if (this.candidateVehicleEdges.length === 0) return;

    for (let attempt = 0; attempt < 14; attempt++) {
      const ei =
        this.candidateVehicleEdges[Math.floor(this.rng() * this.candidateVehicleEdges.length)];
      const edge = this.graph.edges[ei];
      const direction: 1 | -1 = edge.oneWay ? 1 : this.rng() > 0.5 ? 1 : -1;
      const laneIndex: 0 | 1 = edge.lanes >= 4 && this.rng() > 0.45 ? 1 : 0;
      const s = (0.12 + this.rng() * 0.76) * edge.totalLength;

      let blocked = false;
      for (let k = 0; k < this.vehicles.length; k++) {
        const other = this.vehicles[k];
        if (!other.active || other.id === agent.id) continue;
        if (
          other.edgeIndex === ei &&
          other.direction === direction &&
          other.laneIndex === laneIndex &&
          Math.abs(other.s - s) < 18
        ) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      agent.active = true;
      agent.edgeIndex = ei;
      agent.direction = direction;
      agent.laneIndex = laneIndex;
      agent.s = s;
      const speedCap = Math.min(getEdgeSpeedLimit(edge), VEHICLE_SPECS[agent.kind].maxSpeedMps);
      agent.speed = speedCap * (0.55 + this.rng() * 0.3);
      agent.targetSpeed = speedCap;
      agent.stoppedAtSignal = false;

      const lat = getEdgeLaneOffset(edge, direction, laneIndex);
      sampleEdgePoseAtS(edge, s, lat, direction, this.tmpPose);
      agent.wx = this.tmpPose.wx;
      agent.wy = this.tmpPose.wy;
      agent.wz = this.tmpPose.wz;
      agent.yawRad = this.tmpPose.yawRad;
      agent.pitchRad = this.tmpPose.pitchRad;
      return;
    }
  }

  private spawnPedestrian(ped: PedestrianAgent, playerX: number, playerZ: number): void {
    this.refreshCandidateEdges(playerX, playerZ);
    if (this.candidatePedEdges.length === 0) {
      ped.active = false;
      return;
    }

    const ei = this.candidatePedEdges[Math.floor(this.rng() * this.candidatePedEdges.length)];
    const edge = this.graph.edges[ei];
    ped.active = true;
    ped.edgeIndex = ei;
    ped.direction = this.rng() > 0.5 ? 1 : -1;
    ped.sideSign = this.rng() > 0.5 ? 1 : -1;
    ped.s = (0.1 + this.rng() * 0.8) * edge.totalLength;

    const sideOff = ped.sideSign * (edge.halfWidth + edge.shoulderWidth + edge.sidewalkWidth * 0.5);
    sampleEdgePoseAtS(edge, ped.s, sideOff, ped.direction, this.tmpPose);
    ped.wx = this.tmpPose.wx;
    ped.wy = this.tmpPose.wy + 0.14;
    ped.wz = this.tmpPose.wz;
    ped.yawRad = this.tmpPose.yawRad;
  }

  private pickNextEdgeForVehicle(
    currEdge: RoadEdge,
    arrivalNodeId: string
  ): { edgeIndex: number; direction: 1 | -1 } | null {
    const node = this.graph.nodes.get(arrivalNodeId);
    if (!node || node.edgeIds.length === 0) return null;

    const choices: Array<{ ei: number; dir: 1 | -1 }> = [];
    for (let i = 0; i < node.edgeIds.length; i++) {
      const eId = node.edgeIds[i];
      if (eId === currEdge.id && node.edgeIds.length > 1) continue;
      const ei = this.edgeIndexById.get(eId);
      if (ei === undefined) continue;
      const cand = this.graph.edges[ei];
      if (cand.totalLength < 10) continue;

      if (cand.startNodeId === arrivalNodeId) {
        choices.push({ ei, dir: 1 });
      } else if (cand.endNodeId === arrivalNodeId && !cand.oneWay) {
        choices.push({ ei, dir: -1 });
      }
    }

    if (choices.length === 0) return null;
    const picked = choices[Math.floor(this.rng() * choices.length)];
    return { edgeIndex: picked.ei, direction: picked.dir };
  }

  /**
   * Advances simulation by `dt` seconds with zero heap allocations.
   */
  step(dt: number, playerX: number, playerZ: number): void {
    const clampedDt = Math.min(0.05, Math.max(0.001, dt));
    this.simTimeSec += clampedDt;
    this.refreshCandidateEdges(playerX, playerZ);

    const maxDespawnDist = 1150;
    const maxPedDist = 480;

    // 1. Update vehicles
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (!v.active || dist2D(v.wx, v.wz, playerX, playerZ) > maxDespawnDist) {
        this.spawnVehicle(v, playerX, playerZ);
        continue;
      }

      const edge = this.graph.edges[v.edgeIndex];
      const spec = VEHICLE_SPECS[v.kind];
      let desiredSpeed = Math.min(getEdgeSpeedLimit(edge), spec.maxSpeedMps);
      if (v.laneIndex === 1) desiredSpeed *= 0.88;

      const remainingS = v.direction === 1 ? edge.totalLength - v.s : v.s;
      const targetNodeId = v.direction === 1 ? edge.endNodeId : edge.startNodeId;
      v.stoppedAtSignal = false;

      const targetNode = this.graph.nodes.get(targetNodeId);
      const stopLineDist = (v.direction === 1 ? edge.trimEnd : edge.trimStart) + 4.8;
      const isSignalizedAhead = this.hasSignalAtNode(targetNodeId);
      const aheadPhase = isSignalizedAhead ? this.getSignalPhaseAtNode(targetNodeId, edge.id) : 'green';

      if (targetNode && targetNode.kind === 'cul_de_sac' && remainingS < 18) {
        desiredSpeed = Math.min(desiredSpeed, Math.max(3.0, remainingS * 0.5));
      } else if (
        isSignalizedAhead &&
        remainingS >= stopLineDist - 1.5 &&
        remainingS < stopLineDist + 24.0
      ) {
        if (aheadPhase === 'red' || (aheadPhase === 'amber' && remainingS > stopLineDist + 2.5)) {
          desiredSpeed = 0;
          v.stoppedAtSignal = true;
        }
      }

      // Car-following headway check against nearest vehicle ahead on same edge/direction/lane
      let minGap = Infinity;
      let leadSpeed = desiredSpeed;
      for (let j = 0; j < this.vehicles.length; j++) {
        if (i === j) continue;
        const other = this.vehicles[j];
        if (!other.active) continue;
        if (
          other.edgeIndex === v.edgeIndex &&
          other.direction === v.direction &&
          other.laneIndex === v.laneIndex
        ) {
          const deltaS = (other.s - v.s) * v.direction;
          if (deltaS > 0 && deltaS < minGap) {
            minGap = deltaS;
            leadSpeed = other.speed;
          }
        }
      }

      const safeDist = 7.5 + v.speed * 0.7;
      if (minGap < 5.8) {
        desiredSpeed = 0;
      } else if (minGap < safeDist) {
        const ratio = clamp((minGap - 5.8) / Math.max(1, safeDist - 5.8), 0, 1);
        desiredSpeed = Math.min(desiredSpeed, leadSpeed * ratio);
      }

      v.targetSpeed = desiredSpeed;
      const accelRate = desiredSpeed > v.speed ? 6.2 : 12.5;
      v.speed += (desiredSpeed - v.speed) * (1 - Math.exp(-accelRate * clampedDt));
      if (v.speed < 0.08 && desiredSpeed === 0) v.speed = 0;

      // Hard red-light stop-bar guard so AI cars never cross stop line on red
      let nextS = v.s + v.speed * v.direction * clampedDt;
      if (isSignalizedAhead && aheadPhase === 'red') {
        const prevRem = v.direction === 1 ? edge.totalLength - v.s : v.s;
        const nextRem = v.direction === 1 ? edge.totalLength - nextS : nextS;
        if (prevRem >= stopLineDist - 0.6 && nextRem < stopLineDist) {
          nextS = v.direction === 1 ? edge.totalLength - stopLineDist : stopLineDist;
          v.speed = 0;
          v.stoppedAtSignal = true;
        } else if (prevRem >= stopLineDist + 0.1 && nextRem < stopLineDist - 0.8) {
          this.redLightViolations++;
        }
      }
      v.s = nextS;

      // Transition across nodes only if signal permits & nextEdge entrance has clearance
      if (v.s >= edge.totalLength || v.s <= 0) {
        if (isSignalizedAhead && aheadPhase === 'red') {
          v.s = clamp(v.s, 0.5, Math.max(0.5, edge.totalLength - 0.5));
          v.speed = 0;
          v.stoppedAtSignal = true;
        } else {
          const next = this.pickNextEdgeForVehicle(edge, targetNodeId);
          if (!next) {
            this.spawnVehicle(v, playerX, playerZ);
            continue;
          }
          const nextEdge = this.graph.edges[next.edgeIndex];
          const nextLane: 0 | 1 = nextEdge.lanes >= 4 ? v.laneIndex : 0;
          const entryS = next.direction === 1 ? 0.5 : Math.max(0.5, nextEdge.totalLength - 0.5);
          let entryBlocked = false;
          for (let k = 0; k < this.vehicles.length; k++) {
            const other = this.vehicles[k];
            if (!other.active || other.id === v.id) continue;
            if (
              other.edgeIndex === next.edgeIndex &&
              other.direction === next.direction &&
              other.laneIndex === nextLane &&
              Math.abs(other.s - entryS) < 8.5
            ) {
              entryBlocked = true;
              break;
            }
          }
          if (entryBlocked) {
            v.s = clamp(v.s, 0.5, Math.max(0.5, edge.totalLength - 0.5));
            v.speed = 0;
          } else {
            v.edgeIndex = next.edgeIndex;
            v.direction = next.direction;
            v.laneIndex = nextLane;
            v.s = entryS;
          }
        }
      }

      const activeEdge = this.graph.edges[v.edgeIndex];
      const lat = getEdgeLaneOffset(activeEdge, v.direction, v.laneIndex);
      sampleEdgePoseAtS(activeEdge, v.s, lat, v.direction, this.tmpPose);
      v.wx = this.tmpPose.wx;
      v.wy = this.tmpPose.wy;
      v.wz = this.tmpPose.wz;
      v.yawRad = this.tmpPose.yawRad;
      v.pitchRad = this.tmpPose.pitchRad;
    }

    // 2. Update sidewalk pedestrians with crosswalk signal walk phase
    for (let i = 0; i < this.pedestrians.length; i++) {
      const p = this.pedestrians[i];
      if (!p.active || dist2D(p.wx, p.wz, playerX, playerZ) > maxPedDist) {
        this.spawnPedestrian(p, playerX, playerZ);
        continue;
      }

      const edge = this.graph.edges[p.edgeIndex];
      if (edge.sidewalkWidth <= 0) {
        this.spawnPedestrian(p, playerX, playerZ);
        continue;
      }

      const targetNodeId = p.direction === 1 ? edge.endNodeId : edge.startNodeId;
      const trim = p.direction === 1 ? edge.trimEnd : edge.trimStart;
      const rem = p.direction === 1 ? edge.totalLength - p.s : p.s;
      const nearCrosswalk = rem < trim + 3.2;

      let pedCanWalk = true;
      if (nearCrosswalk && this.hasSignalAtNode(targetNodeId)) {
        pedCanWalk = this.getPedestrianPhaseAtNode(targetNodeId, edge.id) === 'walk';
      }

      if (pedCanWalk) {
        p.s += p.speed * p.direction * clampedDt;
        p.stridePhase += p.speed * clampedDt * 4.2;
      }

      if (p.s >= edge.totalLength || p.s <= 0) {
        p.direction = p.direction === 1 ? -1 : 1;
        p.s = clamp(p.s, 0.5, Math.max(0.5, edge.totalLength - 0.5));
      }

      const sideOff = p.sideSign * (edge.halfWidth + edge.shoulderWidth + edge.sidewalkWidth * 0.5);
      sampleEdgePoseAtS(edge, p.s, sideOff, p.direction, this.tmpPose);
      p.wx = this.tmpPose.wx;
      p.wy = this.tmpPose.wy + 0.14;
      p.wz = this.tmpPose.wz;
      p.yawRad = this.tmpPose.yawRad;
    }
  }

  getStats(): TrafficStats {
    let activeVehicles = 0;
    let stoppedAtRedCount = 0;
    for (let i = 0; i < this.vehicles.length; i++) {
      if (this.vehicles[i].active) {
        activeVehicles++;
        if (this.vehicles[i].stoppedAtSignal) stoppedAtRedCount++;
      }
    }
    let activePedestrians = 0;
    for (let i = 0; i < this.pedestrians.length; i++) {
      if (this.pedestrians[i].active) activePedestrians++;
    }
    const signalCount =
      FEATURE_FLAGS.trafficLights && this.controlNetwork.intersections.length > 0
        ? this.controlNetwork.intersections.length
        : this.legacySignalNodes.size;
    return {
      activeVehicles,
      activePedestrians,
      signalizedIntersections: signalCount,
      stoppedAtRedCount,
    };
  }
}
