export enum TrafficVehicleKind {
  SEDAN = 0,
  SUV = 1,
  COMPACT = 2,
  TRUCK = 3,
  BUS = 4,
  SPORTS = 5,
}

export type SignalPhase = 'green' | 'amber' | 'red';

export interface TrafficVehicleSpec {
  kind: TrafficVehicleKind;
  length: number;
  width: number;
  height: number;
  maxSpeedMps: number;
}

export const VEHICLE_SPECS: Record<TrafficVehicleKind, TrafficVehicleSpec> = {
  [TrafficVehicleKind.SEDAN]: {
    kind: TrafficVehicleKind.SEDAN,
    length: 4.5,
    width: 1.9,
    height: 1.5,
    maxSpeedMps: 24,
  },
  [TrafficVehicleKind.SUV]: {
    kind: TrafficVehicleKind.SUV,
    length: 4.8,
    width: 2.05,
    height: 1.82,
    maxSpeedMps: 22,
  },
  [TrafficVehicleKind.COMPACT]: {
    kind: TrafficVehicleKind.COMPACT,
    length: 3.9,
    width: 1.8,
    height: 1.46,
    maxSpeedMps: 21,
  },
  [TrafficVehicleKind.TRUCK]: {
    kind: TrafficVehicleKind.TRUCK,
    length: 7.4,
    width: 2.35,
    height: 3.05,
    maxSpeedMps: 18,
  },
  [TrafficVehicleKind.BUS]: {
    kind: TrafficVehicleKind.BUS,
    length: 8.8,
    width: 2.4,
    height: 3.15,
    maxSpeedMps: 17,
  },
  [TrafficVehicleKind.SPORTS]: {
    kind: TrafficVehicleKind.SPORTS,
    length: 4.4,
    width: 1.95,
    height: 1.32,
    maxSpeedMps: 29,
  },
};

export const TRAFFIC_PAINT_HEX = [
  '#e2e8f0', // pearl white
  '#94a3b8', // metallic silver
  '#334155', // charcoal slate
  '#dc2626', // crimson red
  '#2563eb', // cobalt blue
  '#eab308', // city cab yellow
  '#0d9488', // coastal teal
  '#ea580c', // sunset orange
  '#15803d', // forest green
  '#7c3aed', // deep violet
] as const;

export const PEDESTRIAN_COAT_HEX = [
  '#ef4444',
  '#3b82f6',
  '#10b981',
  '#f59e0b',
  '#ec4899',
  '#8b5cf6',
  '#e2e8f0',
  '#475569',
] as const;

export interface TrafficAgent {
  id: number;
  active: boolean;
  kind: TrafficVehicleKind;
  colorIdx: number;
  edgeIndex: number;
  /** +1 = startNode -> endNode, -1 = endNode -> startNode */
  direction: 1 | -1;
  /** 0 = inner lane (faster), 1 = outer lane (slower) */
  laneIndex: 0 | 1;
  /** Distance traveled from edge start (0..edge.totalLength) */
  s: number;
  speed: number;
  targetSpeed: number;
  wx: number;
  wy: number;
  wz: number;
  yawRad: number;
  pitchRad: number;
  stoppedAtSignal: boolean;
}

export interface PedestrianAgent {
  id: number;
  active: boolean;
  colorIdx: number;
  edgeIndex: number;
  direction: 1 | -1;
  sideSign: 1 | -1;
  s: number;
  speed: number;
  stridePhase: number;
  wx: number;
  wy: number;
  wz: number;
  yawRad: number;
}

export interface TrafficStats {
  activeVehicles: number;
  activePedestrians: number;
  signalizedIntersections: number;
  stoppedAtRedCount: number;
}
