import test from 'node:test';
import assert from 'node:assert/strict';
import { getCompactTestFixture } from '../testing/TestWorldFixture';
import { sampleBaseElevation } from '../world/TerrainGenerator';
import { buildSpiralArcSpiralAlignment } from './HighwayAlignment';
import { buildRoadGraph, runHighwayAlignmentRepairLoop } from './RoadGraph';

test('Spiral-arc-spiral alignment replaces sharp bends with smooth clothoid transitions and <=4% banking', () => {
  const waypoints = [
    { x: 0, z: 0 },
    { x: 950, z: 0 },
    { x: 1450, z: 720 },
    { x: 2400, z: 850 },
    { x: 3100, z: 1650 },
  ];
  const { samples, totalLength } = buildSpiralArcSpiralAlignment(waypoints, {
    stepMeters: 16,
    arcRadiusMin: 300,
    arcRadiusMax: 800,
    spiralMinLength: 80,
    straightMinLength: 150,
  });

  assert.ok(samples.length >= 40, `Expected >=40 uniform samples, got ${samples.length}`);
  assert.ok(totalLength > 2800, `Unexpected length ${totalLength}`);

  let maxRateDegPerM = 0;
  let maxBankPct = 0;
  let maxKappa = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    const ds = Math.max(0.5, Math.hypot(b.x - a.x, b.z - a.z));
    const dot = Math.max(-1, Math.min(1, a.tx * b.tx + a.tz * b.tz));
    const dHeadingDeg = (Math.acos(dot) * 180) / Math.PI;
    const rate = dHeadingDeg / ds;
    if (rate > maxRateDegPerM) maxRateDegPerM = rate;
    if (Math.abs(b.bankSlope) * 100 > maxBankPct) maxBankPct = Math.abs(b.bankSlope) * 100;
    if (Math.abs(b.kappa) > maxKappa) maxKappa = Math.abs(b.kappa);
  }

  assert.ok(maxRateDegPerM <= 0.5, `Heading rate ${maxRateDegPerM.toFixed(3)} deg/m > 0.5`);
  assert.ok(maxBankPct <= 4.01, `Banking ${maxBankPct.toFixed(2)}% > 4.0%`);
  assert.ok(maxKappa <= 1 / 195, `Curvature ${maxKappa.toFixed(5)} implies R < 195m`);
});

test('Compact 4km RoadGraph highwayAlignmentAudit passes with 0 sharp corners, 0 join errors, and 0 overlaps', () => {
  const fixture = getCompactTestFixture();
  const graph = fixture.roadGraph;
  const audit =
    graph.highwayAlignmentAudit ??
    runHighwayAlignmentRepairLoop(graph, fixture.plan, sampleBaseElevation, 4).audit;

  assert.ok(audit, 'Expected highwayAlignmentAudit');
  assert.equal(audit.sharpCorners, 0, `sharpCorners=${audit.sharpCorners}`);
  assert.equal(audit.headingRateViolations, 0, `headingRateViolations=${audit.headingRateViolations}`);
  assert.equal(audit.joinErrors, 0, `joinErrors=${audit.joinErrors}`);
  assert.equal(audit.illegalHighwayEnds, 0, `illegalHighwayEnds=${audit.illegalHighwayEnds}`);
  assert.equal(
    audit.disconnectedHighwayComponents,
    0,
    `disconnectedHighwayComponents=${audit.disconnectedHighwayComponents}`
  );
  assert.equal(audit.stubRoads, 0, `stubRoads=${audit.stubRoads}`);
  assert.equal(audit.corridorOverlaps, 0, `corridorOverlaps=${audit.corridorOverlaps}`);
  assert.equal(audit.atGradeCrossings, 0, `atGradeCrossings=${audit.atGradeCrossings}`);
  assert.equal(audit.carSimFailures, 0, `carSimFailures=${audit.carSimFailures}`);
  assert.ok(audit.maxBankingPct <= 4.05, `maxBankingPct=${audit.maxBankingPct}`);
  assert.ok(audit.maxGradePct <= 6.2, `maxGradePct=${audit.maxGradePct}`);
  assert.equal(audit.passed, true, `Violations: ${JSON.stringify(audit.violations.slice(0, 5))}`);
});

test('Legacy fallback mode builds valid connected road graph when useHighwayAlignment=false', () => {
  const fixture = getCompactTestFixture();
  const legacyGraph = buildRoadGraph(fixture.plan, sampleBaseElevation, {
    useHighwayAlignment: false,
  });
  assert.equal(legacyGraph.connectedComponents, 1, 'Legacy fallback should remain 1 component');
  assert.ok(legacyGraph.edges.some((e) => e.tier === 'highway'), 'Legacy graph has highways');
});
