import { DriveableVehicleClassConfig } from './DriveableVehicleConfig';

export interface VehicleKinematicsState {
  wx: number;
  wy: number;
  wz: number;
  yawRad: number;
  pitchRad: number;
  rollRad: number;
  speedMps: number;
  steerAngle: number;
  airborne: boolean;
}

export interface VehicleControlInput {
  moveX: number;
  moveZ: number;
  jumpOrAscend: boolean;
  descend: boolean;
}

export interface RoadSurfaceHitLike {
  insideRoad: boolean;
  y: number;
  dist?: number;
  surfaceHalf?: number;
  closestX?: number;
  closestZ?: number;
  isTunnel?: boolean;
  isBridge?: boolean;
  isOverpass?: boolean;
  isViaduct?: boolean;
}

export function clampVal(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function resolveDriveSurfaceY(
  terrainY: number,
  currentWy: number,
  hit: RoadSurfaceHitLike | null,
  wasInTunnel = false
): number {
  if (!hit) return terrainY;
  const nearTunnel =
    Boolean(hit.isTunnel) &&
    Math.abs(currentWy - hit.y) < 10.5 &&
    (hit.insideRoad || (wasInTunnel && (hit.dist ?? Infinity) <= (hit.surfaceHalf ?? 10) + 3.5));
  if (nearTunnel) {
    return hit.y + 0.04;
  }
  if (!hit.insideRoad) return terrainY;
  if (
    (hit.isBridge || hit.isOverpass || hit.isViaduct) &&
    hit.y - currentWy > 2.8 &&
    terrainY < hit.y - 2.5
  ) {
    return terrainY;
  }
  return Math.max(terrainY, hit.y + 0.04);
}

export function clampToTunnelBoreWall(
  wx: number,
  wz: number,
  hit: RoadSurfaceHitLike,
  bodyHalfWidth: number
): { wx: number; wz: number; hitWall: boolean } {
  if (!hit.isTunnel || typeof hit.closestX !== 'number' || typeof hit.closestZ !== 'number') {
    return { wx, wz, hitWall: false };
  }
  const wallInnerHalf = Math.max(2.5, (hit.surfaceHalf ?? 8) + 0.4 - bodyHalfWidth);
  const dx = wx - hit.closestX;
  const dz = wz - hit.closestZ;
  const latDist = Math.hypot(dx, dz);
  if (latDist <= wallInnerHalf || latDist < 1e-4) {
    return { wx, wz, hitWall: false };
  }
  const scale = wallInnerHalf / latDist;
  return {
    wx: hit.closestX + dx * scale,
    wz: hit.closestZ + dz * scale,
    hitWall: true,
  };
}

export function computeAirportRunwayPose(
  centerX: number,
  centerZ: number,
  angleRad: number,
  alongOffsetMeters: number,
  lateralOffsetMeters = 0
): { x: number; z: number; yawRad: number } {
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  return {
    x: centerX + alongOffsetMeters * cosA - lateralOffsetMeters * sinA,
    z: centerZ + alongOffsetMeters * sinA + lateralOffsetMeters * cosA,
    yawRad: Math.atan2(cosA, sinA),
  };
}

export function computeAlignedLaneAssistDelta(
  wx: number,
  wz: number,
  yawRad: number,
  closestX: number,
  closestZ: number,
  tangentX: number,
  tangentZ: number,
  speedMps = 18
): number {
  const tLen = Math.hypot(tangentX, tangentZ);
  if (tLen < 1e-4) return 0;
  const ntx = tangentX / tLen;
  const ntz = tangentZ / tLen;
  const dirX = Math.sin(yawRad);
  const dirZ = Math.cos(yawRad);
  const dot = dirX * ntx + dirZ * ntz;
  // Ignore lane assist when crossing or perpendicular to a road
  if (Math.abs(dot) < 0.78) return 0;

  const sign = dot >= 0 ? 1 : -1;
  const travelX = ntx * sign;
  const travelZ = ntz * sign;
  // Right-hand side of travel direction in Three.js (+Z forward, +X left => right = -tz, tx)
  const laneRightX = -travelZ;
  const laneRightZ = travelX;
  const targetX = closestX + laneRightX * 2.1;
  const targetZ = closestZ + laneRightZ * 2.1;

  // Critically damped Stanley PD law: heading damping + speed-scaled cross-track error prevents swirling oscillation
  const roadRightErr = (targetX - wx) * laneRightX + (targetZ - wz) * laneRightZ;
  const headingErr = Math.atan2(dirX * travelZ - dirZ * travelX, dirX * travelX + dirZ * travelZ);
  const effSpeed = Math.max(8, Math.abs(speedMps));
  const steerYawRate = -2.2 * clampVal(headingErr, -0.45, 0.45) - 1.2 * Math.atan2(roadRightErr, effSpeed);
  return clampVal(steerYawRate, -0.25, 0.25);
}

export function stepHorizontalKinematics(
  state: VehicleKinematicsState,
  cfg: DriveableVehicleClassConfig,
  input: VehicleControlInput,
  dt: number,
  laneAssistDelta = 0
): { nextWx: number; nextWz: number; dirX: number; dirZ: number; speedFactor: number } {
  const throttleInput = clampVal(-input.moveZ, -1, 1);
  const steerInput = clampVal(-input.moveX, -1, 1);
  const handbrake = input.jumpOrAscend && cfg.domain === 'land';

  if (throttleInput > 0.05) {
    const accel = state.speedMps < -0.5 ? cfg.brakeMps2 : cfg.accelMps2;
    state.speedMps += accel * throttleInput * dt;
    if (state.speedMps > cfg.maxForwardMps) state.speedMps = cfg.maxForwardMps;
  } else if (throttleInput < -0.05) {
    const decel = state.speedMps > 0.5 ? cfg.brakeMps2 : cfg.accelMps2 * 0.72;
    state.speedMps += decel * throttleInput * dt;
    if (state.speedMps < -cfg.maxReverseMps) state.speedMps = -cfg.maxReverseMps;
  } else {
    const drag = cfg.domain === 'air' ? 0.35 : cfg.domain === 'water' ? 1.4 : 3.2;
    state.speedMps *= Math.exp(-drag * dt);
    if (Math.abs(state.speedMps) < 0.05) state.speedMps = 0;
  }

  if (handbrake) {
    state.speedMps *= Math.exp(-3.8 * dt);
  }

  const speedFactor =
    cfg.domain === 'water'
      ? Math.max(0.35, Math.min(1, Math.abs(state.speedMps) / 2.8))
      : Math.min(1, Math.abs(state.speedMps) / 2.2);
  const revSign = state.speedMps >= -0.2 ? 1 : -1;

  let targetSteer =
    steerInput * (cfg.turnRateRadPerSec / (1 + Math.abs(state.speedMps) * cfg.speedSteerFalloff));
  if (handbrake) targetSteer *= 1.35;
  if (Math.abs(steerInput) < 0.08) {
    targetSteer += laneAssistDelta;
  }

  const steerBlendRate = Math.abs(steerInput) >= 0.08 ? 7.5 : 12.0;
  state.steerAngle += (targetSteer - state.steerAngle) * Math.min(1, steerBlendRate * dt);
  state.yawRad += state.steerAngle * speedFactor * revSign * dt;

  const dirX = Math.sin(state.yawRad);
  const dirZ = Math.cos(state.yawRad);
  return {
    nextWx: state.wx + dirX * state.speedMps * dt,
    nextWz: state.wz + dirZ * state.speedMps * dt,
    dirX,
    dirZ,
    speedFactor,
  };
}

export function stepAircraftVertical(
  state: VehicleKinematicsState,
  input: VehicleControlInput,
  groundY: number,
  dt: number
): void {
  const canFly = state.speedMps >= 18;
  let climbRate = 0;
  if (canFly && input.jumpOrAscend) climbRate = 18;
  else if (state.airborne && input.descend) climbRate = -18;
  else if (state.airborne && state.speedMps < 14) climbRate = -12;

  if (canFly && climbRate > 0) state.airborne = true;
  if (state.airborne) {
    state.wy += climbRate * dt;
    if (state.wy <= groundY + 0.15) {
      state.wy = groundY + 0.15;
      state.airborne = false;
    } else if (state.wy > 750) {
      state.wy = 750;
    }
  } else {
    state.wy = groundY + 0.05;
  }

  // Negative X rotation pitches +Z nose UP; negative Z rotation banks LEFT into left turns
  const targetPitch = state.airborne
    ? climbRate > 0
      ? -0.18
      : climbRate < 0
        ? 0.16
        : -0.02
    : 0;
  const targetRoll = state.airborne ? -state.steerAngle * 0.35 : 0;
  state.pitchRad += (targetPitch - state.pitchRad) * Math.min(1, 6 * dt);
  state.rollRad += (targetRoll - state.rollRad) * Math.min(1, 6 * dt);
}

export function resolveWaterCorridorStep(
  prevWx: number,
  prevWz: number,
  nextWx: number,
  nextWz: number,
  speedMps: number,
  isNavigableWater: (wx: number, wz: number) => boolean
): { wx: number; wz: number; speedMps: number; grounded: boolean } {
  if (isNavigableWater(nextWx, nextWz)) {
    return { wx: nextWx, wz: nextWz, speedMps, grounded: false };
  }
  if (isNavigableWater(nextWx, prevWz)) {
    return { wx: nextWx, wz: prevWz, speedMps: speedMps * 0.72, grounded: true };
  }
  if (isNavigableWater(prevWx, nextWz)) {
    return { wx: prevWx, wz: nextWz, speedMps: speedMps * 0.72, grounded: true };
  }
  return { wx: prevWx, wz: prevWz, speedMps: 0, grounded: true };
}
