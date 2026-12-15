export type DriveableVehicleClass =
  | 'car'
  | 'taxi'
  | 'motorbike'
  | 'bus'
  | 'boat'
  | 'aircraft';

export interface DriveableVehicleClassConfig {
  id: DriveableVehicleClass;
  label: string;
  domain: 'land' | 'water' | 'air';
  maxForwardMps: number;
  maxReverseMps: number;
  accelMps2: number;
  brakeMps2: number;
  turnRateRadPerSec: number;
  speedSteerFalloff: number;
  collisionRadius: number;
  chaseDistance: number;
  chaseHeight: number;
  seatOffsetY: number;
  hornHzA: number;
  hornHzB: number;
  colors: readonly string[];
}

export const DRIVEABLE_VEHICLE_CONFIG: Record<
  DriveableVehicleClass,
  DriveableVehicleClassConfig
> = {
  car: {
    id: 'car',
    label: 'Coastal Coupe',
    domain: 'land',
    maxForwardMps: 38,
    maxReverseMps: 11,
    accelMps2: 18,
    brakeMps2: 28,
    turnRateRadPerSec: 2.15,
    speedSteerFalloff: 0.068,
    collisionRadius: 2.05,
    chaseDistance: 10.5,
    chaseHeight: 3.4,
    seatOffsetY: 0.08,
    hornHzA: 410,
    hornHzB: 515,
    colors: ['#ef4444', '#2563eb', '#e2e8f0', '#0d9488', '#334155'],
  },
  taxi: {
    id: 'taxi',
    label: 'Solis Metro Taxi',
    domain: 'land',
    maxForwardMps: 36,
    maxReverseMps: 11,
    accelMps2: 17,
    brakeMps2: 28,
    turnRateRadPerSec: 2.2,
    speedSteerFalloff: 0.068,
    collisionRadius: 2.05,
    chaseDistance: 10.5,
    chaseHeight: 3.4,
    seatOffsetY: 0.08,
    hornHzA: 390,
    hornHzB: 490,
    colors: ['#facc15'],
  },
  motorbike: {
    id: 'motorbike',
    label: 'Street Sportbike',
    domain: 'land',
    maxForwardMps: 42,
    maxReverseMps: 5,
    accelMps2: 24,
    brakeMps2: 32,
    turnRateRadPerSec: 2.55,
    speedSteerFalloff: 0.058,
    collisionRadius: 1.15,
    chaseDistance: 7.8,
    chaseHeight: 2.6,
    seatOffsetY: 0.04,
    hornHzA: 640,
    hornHzB: 720,
    colors: ['#dc2626', '#0ea5e9', '#f97316', '#e2e8f0'],
  },
  bus: {
    id: 'bus',
    label: 'Island Transit Bus',
    domain: 'land',
    maxForwardMps: 27,
    maxReverseMps: 8,
    accelMps2: 11,
    brakeMps2: 21,
    turnRateRadPerSec: 1.55,
    speedSteerFalloff: 0.075,
    collisionRadius: 2.75,
    chaseDistance: 15.5,
    chaseHeight: 5.0,
    seatOffsetY: 0.1,
    hornHzA: 185,
    hornHzB: 233,
    colors: ['#0284c7', '#16a34a', '#ea580c'],
  },
  boat: {
    id: 'boat',
    label: 'Marina Speedboat',
    domain: 'water',
    maxForwardMps: 32,
    maxReverseMps: 8,
    accelMps2: 13,
    brakeMps2: 14,
    turnRateRadPerSec: 1.85,
    speedSteerFalloff: 0.026,
    collisionRadius: 2.6,
    chaseDistance: 14.0,
    chaseHeight: 4.4,
    seatOffsetY: 0.15,
    hornHzA: 150,
    hornHzB: 190,
    colors: ['#f8fafc', '#0ea5e9', '#ef4444'],
  },
  aircraft: {
    id: 'aircraft',
    label: 'Solis Twin Prop',
    domain: 'air',
    maxForwardMps: 68,
    maxReverseMps: 6,
    accelMps2: 20,
    brakeMps2: 18,
    turnRateRadPerSec: 1.4,
    speedSteerFalloff: 0.012,
    collisionRadius: 4.5,
    chaseDistance: 19.0,
    chaseHeight: 5.6,
    seatOffsetY: 0.25,
    hornHzA: 520,
    hornHzB: 780,
    colors: ['#f8fafc', '#38bdf8'],
  },
};
