import test from 'node:test';
import assert from 'node:assert/strict';
import { QUALITY_PRESETS, TRAFFIC_SIGNAL_CONFIG, WORLD_CONFIG } from '../config/WorldConfig';
import { getCompactTestFixture } from '../testing/TestWorldFixture';
import { buildTrafficSignalAuditSummary } from './TrafficSignalSystem';
import {
  TrafficSimulation,
  getEdgeLaneOffset,
  getEdgeSpeedLimit,
  sampleEdgePoseAtS,
} from './TrafficSimulation';

test('Phase 4 right-hand lane math, opposite-direction separation, and one-way ramp enforcement', () => {
  const { roadGraph: graph } = getCompactTestFixture();

  const arterial = graph.edges.find((e) => e.tier === 'arterial' && !e.oneWay && e.totalLength > 80);
  const highway = graph.edges.find((e) => e.tier === 'highway' && !e.oneWay && e.totalLength > 80);
  const ramp = graph.edges.find((e) => e.tier === 'ramp' && e.oneWay && e.totalLength > 30);

  assert.ok(arterial, 'Expected two-way arterial edge');
  assert.ok(highway, 'Expected two-way highway edge');
  assert.ok(ramp, 'Expected one-way ramp edge');

  assert.ok(getEdgeLaneOffset(arterial, 1, 0) > 0);
  assert.ok(getEdgeLaneOffset(arterial, -1, 0) < 0);
  assert.equal(getEdgeLaneOffset(arterial, 1, 0), -getEdgeLaneOffset(arterial, -1, 0));

  assert.ok(getEdgeLaneOffset(highway, 1, 1) > getEdgeLaneOffset(highway, 1, 0));
  assert.ok(getEdgeSpeedLimit(highway) > getEdgeSpeedLimit(arterial));
  assert.equal(getEdgeLaneOffset(ramp, 1, 0), 0);

  const poseFwd = { wx: 0, wy: 0, wz: 0, yawRad: 0, pitchRad: 0 };
  const poseRev = { wx: 0, wy: 0, wz: 0, yawRad: 0, pitchRad: 0 };
  const midS = arterial.totalLength * 0.5;
  sampleEdgePoseAtS(arterial, midS, getEdgeLaneOffset(arterial, 1, 0), 1, poseFwd);
  sampleEdgePoseAtS(arterial, midS, getEdgeLaneOffset(arterial, -1, 0), -1, poseRev);

  const laneSep = Math.hypot(poseFwd.wx - poseRev.wx, poseFwd.wz - poseRev.wz);
  assert.ok(laneSep >= 4.0, `Expected >= 4m lane separation between opposing lanes, got ${laneSep}`);

  const yawDot =
    Math.sin(poseFwd.yawRad) * Math.sin(poseRev.yawRad) +
    Math.cos(poseFwd.yawRad) * Math.cos(poseRev.yawRad);
  assert.ok(yawDot < -0.95, `Expected opposite headings for opposing lanes, dot=${yawDot}`);

  const stack = graph.interchanges.find((ic) => ic.kind === 'stack')!;
  const sim = new TrafficSimulation(graph, 80, 30, WORLD_CONFIG.DEFAULT_SEED);
  for (let i = 0; i < 60; i++) {
    sim.step(0.05, stack.centerX, stack.centerZ);
  }
  for (const v of sim.getVehicles()) {
    if (!v.active) continue;
    const edge = graph.edges[v.edgeIndex];
    if (edge.oneWay) {
      assert.equal(v.direction, 1, `Vehicle ${v.id} violated oneWay direction on edge ${edge.id}`);
    }
  }
});

test('Phase 4 bridge and ramp spline pose tracks elevation and upward pitch sign cleanly', () => {
  const { roadGraph: graph } = getCompactTestFixture();

  const ascendingEdge = graph.edges.find((e) => {
    for (let i = 1; i < e.samples.length; i++) {
      if (e.samples[i].y - e.samples[i - 1].y > 0.35) return true;
    }
    return false;
  });
  assert.ok(ascendingEdge, 'Expected an ascending bridge or ramp edge in RoadGraph');

  let targetIdx = 1;
  for (let i = 1; i < ascendingEdge.samples.length; i++) {
    if (ascendingEdge.samples[i].y - ascendingEdge.samples[i - 1].y > 0.35) {
      targetIdx = i;
      break;
    }
  }
  const midS = 0.5 * (ascendingEdge.samples[targetIdx - 1].s + ascendingEdge.samples[targetIdx].s);
  const pose = { wx: 0, wy: 0, wz: 0, yawRad: 0, pitchRad: 0 };
  sampleEdgePoseAtS(ascendingEdge, midS, 0, 1, pose);

  assert.ok(pose.pitchRad < -0.01, `Expected negative pitchRad for upward climbing grade, got ${pose.pitchRad}`);
  const expectedY = 0.5 * (ascendingEdge.samples[targetIdx - 1].y + ascendingEdge.samples[targetIdx].y);
  assert.ok(Math.abs(pose.wy - expectedY) < 0.2);
});

test('Phase 4 orthogonal intersection signals never conflict and vehicles yield on red', () => {
  const { plan, roadGraph: graph } = getCompactTestFixture();
  const sim = new TrafficSimulation(graph, 75, 45, WORLD_CONFIG.DEFAULT_SEED);

  const net = sim.getControlNetwork();
  assert.ok(sim.getSignalLights().length >= 8, 'Expected visual signal beacons in CBD');
  assert.equal(net.headsInsideLanes, 0, 'Expected zero signal poles inside carriageway lanes');
  assert.equal(net.missingApproaches, 0, 'Expected every approach covered by a signal head');
  assert.ok(net.rampTerminalsSignalized >= 1, 'Expected at least 1 signalized ramp terminal on cross road');

  let sawAmber = false;
  let sawAllRed = false;
  let sawStoppedAtRed = false;

  const totalSteps = Math.ceil((TRAFFIC_SIGNAL_CONFIG.maxCycleSec + 4) / 0.05);
  for (let step = 0; step < totalSteps; step++) {
    sim.step(0.05, plan.cbd.x, plan.cbd.z);
    const a = sim.getAxisPhase('A');
    const b = sim.getAxisPhase('B');
    assert.ok(!(a === 'green' && b === 'green'), 'Orthogonal axes must never be green simultaneously');
    assert.ok(!(a === 'amber' && b === 'green'), 'Amber on axis A must not overlap green on axis B');
    assert.ok(!(b === 'amber' && a === 'green'), 'Amber on axis B must not overlap green on axis A');
    if (a === 'amber' || b === 'amber') sawAmber = true;
    if (a === 'red' && b === 'red') sawAllRed = true;
    if (sim.getStats().stoppedAtRedCount > 0) sawStoppedAtRed = true;
  }

  const audit = buildTrafficSignalAuditSummary(net, sim.getRedLightViolations(), 3);
  assert.equal(sawAmber, true, 'Expected amber phase during full signal cycle sweep');
  assert.equal(sawAllRed, true, 'Expected all-red clearance interval between phases');
  assert.equal(sawStoppedAtRed, true, 'Expected vehicles to stop at red CBD traffic lights');
  assert.equal(audit.redLightViolations, 0, 'Expected zero red light violations');
  assert.equal(audit.amberSec, 3.0);
  assert.equal(audit.allRedSec, 1.5);
  assert.ok(audit.cycleMinSec >= 40 && audit.cycleMaxSec <= 70, `Cycle ${audit.cycleMinSec}-${audit.cycleMaxSec}s must be in 40..70s`);
  assert.equal(audit.passed, true, 'Expected TrafficSignalAuditSummary to pass');
});

test('Phase 4 car-following separation prevents vehicle overlap and honors preset caps & sidewalks', () => {
  const fixture = getCompactTestFixture();
  const { plan, roadGraph: graph } = fixture;

  const sim = new TrafficSimulation(
    graph,
    QUALITY_PRESETS.low.maxTrafficVehicles,
    QUALITY_PRESETS.low.maxPedestrians,
    WORLD_CONFIG.DEFAULT_SEED
  );
  for (let i = 0; i < 40; i++) sim.step(0.05, plan.cbd.x, plan.cbd.z);
  const lowStats = sim.getStats();
  assert.ok(lowStats.activeVehicles <= QUALITY_PRESETS.low.maxTrafficVehicles);
  assert.ok(lowStats.activePedestrians <= QUALITY_PRESETS.low.maxPedestrians);

  sim.setCaps(QUALITY_PRESETS.high.maxTrafficVehicles, QUALITY_PRESETS.high.maxPedestrians);
  for (let i = 0; i < 100; i++) sim.step(0.05, plan.cbd.x, plan.cbd.z);
  const highStats = sim.getStats();
  assert.ok(highStats.activeVehicles <= QUALITY_PRESETS.high.maxTrafficVehicles);
  assert.ok(highStats.activePedestrians <= QUALITY_PRESETS.high.maxPedestrians);
  assert.ok(highStats.activeVehicles >= 60, `Expected high preset vehicles >= 60, got ${highStats.activeVehicles}`);
  assert.ok(highStats.activePedestrians >= 30, `Expected high preset peds >= 30, got ${highStats.activePedestrians}`);

  const activeVehs = sim.getVehicles().filter((v) => v.active);
  for (let i = 0; i < activeVehs.length; i++) {
    const a = activeVehs[i];
    assert.ok(Number.isFinite(a.wx) && Number.isFinite(a.wy) && Number.isFinite(a.wz));
    for (let j = i + 1; j < activeVehs.length; j++) {
      const b = activeVehs[j];
      if (a.edgeIndex === b.edgeIndex && a.direction === b.direction && a.laneIndex === b.laneIndex) {
        const sep = Math.abs(a.s - b.s);
        assert.ok(sep >= 2.0, `Same-lane vehicles ${a.id} & ${b.id} overlapped (sep=${sep.toFixed(2)}m)`);
      }
    }
  }

  for (const p of sim.getPedestrians()) {
    if (!p.active) continue;
    assert.ok(Number.isFinite(p.wx) && Number.isFinite(p.wy) && Number.isFinite(p.wz));
    assert.ok(graph.edges[p.edgeIndex].sidewalkWidth > 0, 'Pedestrians must only walk on sidewalk edges');
  }

  const val = fixture.getValidationReport();
  assert.ok(val.report.checks.length >= 12, 'Expected 12 validation checks');
  assert.equal(
    val.report.passed,
    true,
    `Validation failed: ${val.report.checks
      .filter((c) => !c.passed)
      .map((c) => `${c.label}: ${c.detail}`)
      .join(' | ')}`
  );
});
