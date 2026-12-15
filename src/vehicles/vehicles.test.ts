import test from 'node:test';
import assert from 'node:assert/strict';
import { queryNearestRoadAt } from '../roads/RoadGraph';
import { getCompactTestFixture } from '../testing/TestWorldFixture';
import { sampleTerrainHeight } from '../world/TerrainGenerator';
import { DRIVEABLE_VEHICLE_CONFIG } from './DriveableVehicleConfig';
import {
  VehicleKinematicsState,
  clampToTunnelBoreWall,
  computeAirportRunwayPose,
  computeAlignedLaneAssistDelta,
  resolveDriveSurfaceY,
  resolveWaterCorridorStep,
  stepAircraftVertical,
  stepHorizontalKinematics,
} from './VehiclePhysics';

function makeState(overrides: Partial<VehicleKinematicsState> = {}): VehicleKinematicsState {
  return {
    wx: 0,
    wy: 10,
    wz: 0,
    yawRad: 0,
    pitchRad: 0,
    rollRad: 0,
    speedMps: 0,
    steerAngle: 0,
    airborne: false,
    ...overrides,
  };
}

test('car accelerates forward along heading, steers left/right, and reverses cleanly', () => {
  const cfg = DRIVEABLE_VEHICLE_CONFIG.car;
  const st = makeState({ yawRad: 0 });
  const dt = 1 / 60;

  // Accelerate forward (moveZ = -1) for 1 second
  for (let i = 0; i < 60; i++) {
    const step = stepHorizontalKinematics(st, cfg, { moveX: 0, moveZ: -1, jumpOrAscend: false, descend: false }, dt);
    st.wx = step.nextWx;
    st.wz = step.nextWz;
  }
  assert.ok(st.speedMps > 15, `expected speed > 15 m/s, got ${st.speedMps}`);
  assert.ok(st.wz > 8, `expected +Z forward travel, got wz=${st.wz}`);

  // Steer left (moveX = -1) for 0.5 seconds
  const yawBefore = st.yawRad;
  for (let i = 0; i < 30; i++) {
    const step = stepHorizontalKinematics(st, cfg, { moveX: -1, moveZ: -1, jumpOrAscend: false, descend: false }, dt);
    st.wx = step.nextWx;
    st.wz = step.nextWz;
  }
  assert.ok(st.yawRad > yawBefore + 0.2, `expected left turn +yawRad, got ${st.yawRad}`);
  assert.ok(st.wx > 0.5, `expected +X leftward displacement when yawRad > 0, got wx=${st.wx}`);

  // Brake and shift into reverse (moveZ = +1)
  for (let i = 0; i < 120; i++) {
    const step = stepHorizontalKinematics(st, cfg, { moveX: 0, moveZ: 1, jumpOrAscend: false, descend: false }, dt);
    st.wx = step.nextWx;
    st.wz = step.nextWz;
  }
  assert.ok(st.speedMps < -2, `expected negative reverse speed, got ${st.speedMps}`);
});

test('lane assist stays neutral when crossing road perpendicularly and settles smoothly without swirling', () => {
  const perpDelta = computeAlignedLaneAssistDelta(0, 100, Math.PI / 2, 0, 100, 0, 1);
  assert.equal(perpDelta, 0);

  const alignedDelta = computeAlignedLaneAssistDelta(0, 100, 0, 0, 100, 0, 1);
  assert.ok(alignedDelta < -0.1, `expected steer right (<0) toward right-hand lane, got ${alignedDelta}`);

  // High-speed car starting off-lane at 38 m/s with +4.5 deg heading error must converge smoothly without weaving
  const cfg = DRIVEABLE_VEHICLE_CONFIG.car;
  const st = makeState({ wx: 0, wz: 0, yawRad: 0.08, speedMps: 38 });
  const dt = 1 / 60;
  let maxCrossings = 0;
  let prevErr = 2.1;
  for (let i = 0; i < 240; i++) {
    const la = computeAlignedLaneAssistDelta(st.wx, st.wz, st.yawRad, 0, st.wz, 0, 1, st.speedMps);
    const step = stepHorizontalKinematics(st, cfg, { moveX: 0, moveZ: -1, jumpOrAscend: false, descend: false }, dt, la);
    st.wx = step.nextWx;
    st.wz = step.nextWz;
    const err = -2.1 - st.wx;
    if (i > 20 && err * prevErr < 0) maxCrossings++;
    prevErr = err;
  }
  assert.ok(Math.abs(st.wx - -2.1) < 0.45, `expected car to settle near -2.1m lane, got wx=${st.wx.toFixed(2)}`);
  assert.ok(Math.abs(st.yawRad) < 0.03, `expected heading to align near 0 rad, got yaw=${st.yawRad.toFixed(3)}`);
  assert.ok(maxCrossings <= 1, `expected zero swirling oscillation, got ${maxCrossings} lane-center crossings`);
});

test('tunnel and under-bridge surface height keeps vehicle on drivable deck instead of snapping to mountain or overhead deck', () => {
  const tunnelY = resolveDriveSurfaceY(65, 12.1, { insideRoad: true, y: 12, isTunnel: true });
  assert.ok(Math.abs(tunnelY - 12.04) < 0.01, `expected tunnel deck 12.04, got ${tunnelY}`);

  // Drifting onto tunnel shoulder while already inside still stays on bore deck instead of snapping up +50m
  const stickyShoulderY = resolveDriveSurfaceY(
    65,
    12.1,
    { insideRoad: false, dist: 10.2, surfaceHalf: 9.0, y: 12, isTunnel: true },
    true
  );
  assert.ok(Math.abs(stickyShoulderY - 12.04) < 0.01, `expected sticky tunnel deck 12.04, got ${stickyShoulderY}`);

  const underBridgeY = resolveDriveSurfaceY(8, 8.1, { insideRoad: true, y: 22, isOverpass: true });
  assert.equal(underBridgeY, 8);

  const onBridgeY = resolveDriveSurfaceY(8, 22.1, { insideRoad: true, y: 22, isBridge: true });
  assert.ok(Math.abs(onBridgeY - 22.04) < 0.01);
});

test('boat steers at low speed and slides smoothly along coastline without trapping/oscillating', () => {
  const cfg = DRIVEABLE_VEHICLE_CONFIG.boat;
  const st = makeState({ speedMps: 0 });
  const step = stepHorizontalKinematics(st, cfg, { moveX: -1, moveZ: -1, jumpOrAscend: false, descend: false }, 1 / 60);
  assert.ok(step.speedFactor >= 0.35, 'boat retains bow-thruster steering factor at low speed');

  const slide = resolveWaterCorridorStep(5, 9.8, 7, 10.3, 12, (_x, z) => z < 10);
  assert.equal(slide.wx, 7);
  assert.equal(slide.wz, 9.8);
  assert.ok(slide.speedMps > 0, 'boat slides forward along coastline rather than reversing sign');
});

test('aircraft spawns aligned with runway axis and climbs with nose-up pitch and inward bank', () => {
  const pose = computeAirportRunwayPose(1000, -500, 0.37, -260, 0);
  const dirX = Math.sin(pose.yawRad);
  const dirZ = Math.cos(pose.yawRad);
  assert.ok(Math.abs(dirX - Math.cos(0.37)) < 1e-6);
  assert.ok(Math.abs(dirZ - Math.sin(0.37)) < 1e-6);

  const st = makeState({ wy: 9.05, speedMps: 24, steerAngle: 0.4, airborne: false });
  for (let i = 0; i < 30; i++) {
    stepAircraftVertical(st, { moveX: -1, moveZ: -1, jumpOrAscend: true, descend: false }, 9.0, 1 / 60);
  }
  assert.equal(st.airborne, true);
  assert.ok(st.wy > 15, `expected aircraft to climb, wy=${st.wy}`);
  assert.ok(st.pitchRad < -0.05, `expected nose-up pitch (<0 around +X), got ${st.pitchRad}`);
  assert.ok(st.rollRad < -0.05, `expected left bank (<0 around +Z) when turning left, got ${st.rollRad}`);
});

test('real tunnel portal & interior allow smooth vehicle and player traversal without snapping onto mountain crest', () => {
  const { plan, roadGraph } = getCompactTestFixture(482917);
  assert.ok(roadGraph.tunnels.length > 0, 'expected compact world to contain at least one tunnel');

  // Pick a deep tunnel whose mountain ridge rises >= 15 m above midY and both portals meet surface roadbed
  const deepTunnel =
    roadGraph.tunnels.find((tun) => {
      const midTerr = sampleTerrainHeight(tun.midX, tun.midZ, plan, roadGraph);
      return midTerr - tun.midY > 15 && tun.samples.length >= 6;
    }) ?? roadGraph.tunnels[0];

  const tmpChunk = { cx: 0, cz: 0 };
  let curY = deepTunnel.startY;
  let wasInTunnel = false;
  let visitedDeepInterior = false;

  // Walk / drive through all samples along the tunnel plus an off-center wall-scrape offset inside the bore
  for (let i = 0; i < deepTunnel.samples.length; i++) {
    const s = deepTunnel.samples[i];
    const hit = queryNearestRoadAt(s.x, s.z, roadGraph, tmpChunk, 18, curY);
    assert.ok(hit, `expected road hit at tunnel sample ${i}`);
    const terrY = sampleTerrainHeight(s.x, s.z, plan, roadGraph);
    const groundY = resolveDriveSurfaceY(terrY, curY, hit, wasInTunnel);
    assert.ok(
      Math.abs(groundY - s.y) < 1.5,
      `entity snapped off tunnel deck at sample ${i}: groundY=${groundY.toFixed(2)} vs roadY=${s.y.toFixed(2)} (terr=${terrY.toFixed(2)})`
    );
    if (terrY - s.y > 12) visitedDeepInterior = true;

    if (hit.isTunnel && i > 0 && i < deepTunnel.samples.length - 1) {
      const nxt = deepTunnel.samples[i + 1];
      const prv = deepTunnel.samples[i - 1];
      const tx = nxt.x - prv.x;
      const tz = nxt.z - prv.z;
      const tLen = Math.max(1e-4, Math.hypot(tx, tz));
      const nx = -tz / tLen;
      const nz = tx / tLen;
      const driftedX = s.x + nx * (hit.surfaceHalf + 2.2);
      const driftedZ = s.z + nz * (hit.surfaceHalf + 2.2);
      const clamped = clampToTunnelBoreWall(driftedX, driftedZ, hit, 1.0);
      assert.equal(clamped.hitWall, true, `expected bore wall clamp at sample ${i}`);
      const wallHit = queryNearestRoadAt(clamped.wx, clamped.wz, roadGraph, tmpChunk, 18, curY);
      const wallTerrY = sampleTerrainHeight(clamped.wx, clamped.wz, plan, roadGraph);
      const clampedGroundY = resolveDriveSurfaceY(wallTerrY, curY, wallHit, true);
      assert.ok(
        Math.abs(clampedGroundY - s.y) < 1.8,
        `wall-clamped entity snapped to roof at sample ${i}: clampedGroundY=${clampedGroundY.toFixed(2)} vs roadY=${s.y.toFixed(2)}`
      );
    }

    curY = groundY;
    wasInTunnel = Boolean(hit.isTunnel);
  }
  assert.ok(visitedDeepInterior, 'expected test tunnel to pass under deep mountain terrain cover');
});

