import test from 'node:test';
import assert from 'node:assert/strict';
import { getCompactTestFixture } from '../testing/TestWorldFixture';
import { sampleBaseElevation } from '../world/TerrainGenerator';
import { measureChunkSeamMaxDelta } from '../world/ValidationReport';
import { evaluateEdgeCrossSectionAtS } from './RoadGeometryMath';
import { evaluateEdgeAtS } from './RoadGraph';
import {
  buildGlobalCorridorSpecs,
  measureChunkRoadMeshIssues,
  measureGlobalRoadMeshIssues,
} from './RoadMeshBuilder';

test('Part 1 road network invariants pass with zero dangling ends or overlaps', () => {
  const { roadGraph: graph } = getCompactTestFixture();
  const audit = graph.audit;

  assert.equal(graph.connectedComponents, 1, 'Expected 1 connected component');
  assert.equal(
    audit.danglingEdges,
    0,
    `Expected 0 dangling edges, problems=${JSON.stringify(audit.problems)}`
  );
  assert.equal(
    audit.overlappingUnconnectedRoads,
    0,
    `Expected 0 unconnected crossings, problems=${JSON.stringify(audit.problems)}`
  );
  assert.ok(audit.junctionCount > 0, 'Expected junctions');
  assert.equal(
    audit.junctionsWithPatch,
    audit.junctionCount,
    'Expected 100% junction patches'
  );
  assert.ok(audit.mergeZoneCount >= 4, `Expected merge zones across interchanges, got ${audit.mergeZoneCount}`);
  assert.equal(
    audit.singleSurfaceMerges,
    audit.mergeZoneCount,
    'Expected 100% single-surface merges'
  );
  assert.equal(audit.waterOrCliffDeadEnds, 0, 'Expected 0 water/cliff dead ends');
  assert.equal(audit.carTraversalPassed, true, 'Expected full car traversal');
});

test('Part 1 continuous merge cross-sections taper cleanly and ramp gores stay off mainline', () => {
  const { roadGraph: graph } = getCompactTestFixture();

  const mergedEdges = graph.edges.filter((e) => e.mergeZones.length > 0);
  assert.ok(mergedEdges.length >= 2, `Expected highway edges with MergeZoneSpec, got ${mergedEdges.length}`);

  for (const edge of mergedEdges) {
    const baseHalf = edge.halfWidth + edge.shoulderWidth;
    for (const mz of edge.mergeZones) {
      const atNose = evaluateEdgeCrossSectionAtS(edge, mz.noseS);
      const extraAtNose = mz.side === 1 ? atNose.rightExtra : atNose.leftExtra;

      assert.ok(
        extraAtNose >= mz.auxWidth * 0.9,
        `Expected aux width expansion >= ${(mz.auxWidth * 0.9).toFixed(2)}m at nose, got ${extraAtNose.toFixed(2)}m`
      );
      assert.ok(
        atNose.outerRight >= baseHalf || atNose.outerLeft >= baseHalf,
        'Cross section must never shrink below core carriageway'
      );

      const outsideCandidates = [0, mz.sStart - 5, mz.sEnd + 5, edge.totalLength].filter(
        (sVal) =>
          sVal >= 0 &&
          sVal <= edge.totalLength &&
          edge.mergeZones.every((other) => sVal < other.sStart - 1 || sVal > other.sEnd + 1)
      );
      if (outsideCandidates.length > 0) {
        const outside = evaluateEdgeCrossSectionAtS(edge, outsideCandidates[0]);
        assert.equal(
          mz.side === 1 ? outside.rightExtra : outside.leftExtra,
          0,
          'Aux lane must return to 0 outside merge zone'
        );
      }

      const pose = evaluateEdgeAtS(edge, mz.noseS);
      assert.ok(
        Number.isFinite(pose.x) && Number.isFinite(pose.y) && Number.isFinite(pose.z),
        'Gore nose pose must be finite'
      );
    }
  }
});

test('Part 1 road meshes produce zero degenerate/flipped triangles and chunk seams stay 0.000m', () => {
  const fixture = getCompactTestFixture();
  const { space, plan, roadGraph: graph } = fixture;
  const sampleGround = (wx: number, wz: number) => sampleBaseElevation(wx, wz, plan);

  const checkLocations = [
    plan.cbd,
    plan.spawnPoint,
    { x: plan.port.centerX, z: plan.port.centerZ },
    { x: plan.mall.centerX, z: plan.mall.centerZ },
    { x: plan.suburbs[0].x, z: plan.suburbs[0].z },
    ...graph.interchanges.map((ic) => ({ x: ic.centerX, z: ic.centerZ })),
  ];

  for (const loc of checkLocations) {
    const c = space.worldToChunk(loc.x, loc.z);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const issues = measureChunkRoadMeshIssues(c.cx + dx, c.cz + dz, graph, space, sampleGround);
        assert.equal(
          issues,
          0,
          `Expected 0 road mesh geometry issues at chunk (${c.cx + dx}, ${c.cz + dz})`
        );
      }
    }
  }

  const cbdChunk = space.worldToChunk(plan.cbd.x, plan.cbd.z);
  const seamDelta = measureChunkSeamMaxDelta(plan, cbdChunk.cx, cbdChunk.cz, 32, space, graph);
  assert.ok(seamDelta <= 0.001, `Expected terrain seam <= 0.001m, got ${seamDelta}`);

  const val = fixture.getValidationReport();
  assert.equal(val.report.passed, true, 'Full validation report must pass');
  assert.equal(val.report.roadAudit.meshIssues, 0);
  assert.equal(val.report.roadAudit.envelopeViolations, 0);
  assert.equal(val.report.problems.length, 0);
});

test('Part 0 Highway & Ramp Rebuild: zero end-caps/continuity/coplanar/floating/stilts violations, <=6% highway/ramp grades, 100% IC movements', () => {
  const { plan, roadGraph: graph } = getCompactTestFixture();
  const sampleGround = (wx: number, wz: number) => sampleBaseElevation(wx, wz, plan);
  const audit = graph.audit;

  assert.equal(audit.endCapViolations, 0, 'Expected 0 highway/ramp end-cap violations');
  assert.equal(audit.continuityViolations, 0, 'Expected 0 continuity violations');
  assert.equal(audit.coplanarDeckViolations, 0, 'Expected 0 coplanar deck violations');
  assert.equal(audit.floatingDeckViolations, 0, 'Expected 0 floating deck violations');
  assert.equal(audit.urbanStreetsOnStilts, 0, 'Expected 0 urban streets on stilts');
  assert.equal(audit.liftedNonHighwayRoads, 0, 'Expected 0 lifted non-highway roads');
  assert.equal(audit.nonHighwayPiers, 0, 'Expected 0 non-highway viaduct piers');
  assert.equal(audit.partialInterchanges, 0, 'Expected 0 partial interchanges');
  assert.equal(audit.interchangeMovementRatePct, 100, 'Expected 100% movement verification');

  assert.ok(
    (audit.maxGradesByTier.highway ?? 0) <= 0.06,
    `Highway grade ${(audit.maxGradesByTier.highway * 100).toFixed(2)}% > 6%`
  );
  assert.ok(
    (audit.maxGradesByTier.ramp ?? 0) <= 0.06,
    `Ramp grade ${(audit.maxGradesByTier.ramp * 100).toFixed(2)}% > 6%`
  );
  assert.ok(
    (audit.maxGradesByTier.arterial ?? 0) <= 0.08,
    `Arterial grade ${(audit.maxGradesByTier.arterial * 100).toFixed(2)}% > 8%`
  );

  const globalSpecs = buildGlobalCorridorSpecs(graph, sampleGround);
  assert.ok(globalSpecs.length >= 10, `Expected global corridor specs >= 10, got ${globalSpecs.length}`);
  assert.equal(
    measureGlobalRoadMeshIssues(graph, sampleGround),
    0,
    'Expected 0 global corridor mesh issues'
  );

  const expectedKinds = ['stack', 'parclo', 'diamond', 'trumpet'] as const;
  for (const kind of expectedKinds) {
    const ic = graph.interchanges.find((item) => item.kind === kind);
    assert.ok(ic, `Missing ${kind} interchange on test world`);
    assert.equal(
      ic.verifiedMovements,
      ic.totalMovements,
      `${ic.id} expected 100% verified movements`
    );
    assert.ok(
      (ic.verifiedMovements ?? 0) >= 6,
      `${ic.id} expected >= 6 movements, got ${ic.verifiedMovements}`
    );
  }
});
