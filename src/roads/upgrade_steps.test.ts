import test from 'node:test';
import assert from 'node:assert/strict';
import { BuildingArchetype, PACKED_BUILDING_STRIDE } from '../city/BuildingTypes';
import { getCompactTestFixture } from '../testing/TestWorldFixture';
import { generateChunkPayload } from '../world/ChunkData';
import { computeSettlementFootprintStats } from '../world/RegionPlan';
import { buildRoadGraph } from './RoadGraph';
import { StreetLightStyleId } from './StreetLightPlanner';

function countEdgeDisjointPaths(
  graph: ReturnType<typeof buildRoadGraph>,
  startX: number,
  startZ: number,
  goalX: number,
  goalZ: number
): number {
  const nearestNode = (wx: number, wz: number) => {
    let bestId = '';
    let bestD = Infinity;
    for (const nd of graph.nodes.values()) {
      if (nd.edgeIds.length === 0) continue;
      const d = Math.hypot(nd.x - wx, nd.z - wz);
      if (d < bestD) {
        bestD = d;
        bestId = nd.id;
      }
    }
    return bestId;
  };

  const sId = nearestNode(startX, startZ);
  const tId = nearestNode(goalX, goalZ);
  const edgeById = new Map(graph.edges.map((e) => [e.id, e]));

  const findPathEdges = (blockedEdges: Set<string>): string[] | null => {
    const q: string[] = [sId];
    const prevNode = new Map<string, { from: string; edgeId: string }>();
    const vis = new Set<string>([sId]);
    while (q.length > 0) {
      const cur = q.shift()!;
      if (cur === tId) {
        const path: string[] = [];
        let c = tId;
        while (c !== sId) {
          const info = prevNode.get(c)!;
          path.push(info.edgeId);
          c = info.from;
        }
        return path;
      }
      const nd = graph.nodes.get(cur);
      if (!nd) continue;
      for (const eid of nd.edgeIds) {
        if (blockedEdges.has(eid)) continue;
        const ed = edgeById.get(eid);
        if (!ed) continue;
        const nxt = ed.startNodeId === cur ? ed.endNodeId : ed.startNodeId;
        if (!vis.has(nxt)) {
          vis.add(nxt);
          prevNode.set(nxt, { from: cur, edgeId: eid });
          q.push(nxt);
        }
      }
    }
    return null;
  };

  const p1 = findPathEdges(new Set());
  if (!p1) return 0;
  const blocked = new Set<string>(p1.slice(2, Math.max(2, p1.length - 2)));
  const p2 = findPathEdges(blocked);
  return p2 ? 2 : 1;
}

test('Steps 1-4: Coastal City Solis Bay, Smooth Roads, Junction Builder, and 8-Class Street Lights pass cleanly', () => {
  const fixture = getCompactTestFixture();
  const { space, plan, roadGraph: graph, lightAudit } = fixture;

  const cc = plan.coastalCity;
  assert.ok(cc, 'Expected coastalCity in RegionPlan');
  assert.ok(cc.areaKm2 >= 0.35, `Expected compact cluster >= 0.35 km2, got ${cc.areaKm2}`);
  assert.ok(cc.coastDistM <= 1500, `coastDistM ${cc.coastDistM} > 1500`);
  assert.ok(cc.maxSlopePct < 5.0, `maxSlopePct ${cc.maxSlopePct} >= 5%`);
  assert.ok(cc.nearestSettlementDistM >= 750, `nearestSettlementDistM ${cc.nearestSettlementDistM} < 750`);

  const footprints = computeSettlementFootprintStats(plan);
  const solisStat = footprints.find((f) => f.settlementId === cc.id);
  assert.ok(solisStat, `Missing settlement footprint stats for ${cc.name}`);
  assert.ok(solisStat.suburbCount >= 2, `Expected >= 2 suburbs for compact ${cc.name}, got ${solisStat.suburbCount}`);
  assert.equal(solisStat.isolatedSuburbCount, 0, '0 isolated suburbs required');
  assert.ok(plan.emptyLandAudit, 'emptyLandAudit missing');
  assert.ok(plan.emptyLandAudit.coastalCityAreaKm2 >= 0.35, 'emptyLandAudit should count coastal city area as used');

  const independentRoutes = countEdgeDisjointPaths(graph, cc.x, cc.z, plan.cbd.x, plan.cbd.z);
  assert.ok(independentRoutes >= 2, `Expected >= 2 independent routes from ${cc.name} to CBD, got ${independentRoutes}`);

  const landmarksFound = new Set<BuildingArchetype>();
  for (const pt of [cc.lighthousePt, cc.ferryPt, cc.beachHotelCenter]) {
    const ch = space.worldToChunk(pt.x, pt.z);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const p = generateChunkPayload(plan, ch.cx + dx, ch.cz + dz, 16, 0, space, graph);
        for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
          landmarksFound.add(Math.round(p.buildingSpecs[i + 7]) as BuildingArchetype);
        }
      }
    }
  }
  assert.ok(landmarksFound.has(BuildingArchetype.LIGHTHOUSE), 'Solis Bay Lighthouse missing');
  assert.ok(landmarksFound.has(BuildingArchetype.FERRY_TERMINAL), 'Solis Bay Ferry Terminal missing');
  assert.ok(landmarksFound.has(BuildingArchetype.BEACH_HOTEL), 'Solis Bay Beach Hotel missing');

  const ga = graph.geometryAudit;
  assert.ok(ga, 'geometryAudit missing');
  assert.equal(ga.sharpCorners, 0, `sharpCorners=${ga.sharpCorners}`);
  assert.equal(ga.zigzags, 0, `zigzags=${ga.zigzags}`);
  assert.equal(ga.curvatureViolations, 0, `curvatureViolations=${ga.curvatureViolations}`);
  assert.equal(ga.duplicateRoads, 0, `duplicateRoads=${ga.duplicateRoads}`);
  assert.ok(ga.maxDetourRatio < 1.4, `maxDetourRatio=${ga.maxDetourRatio} >= 1.4`);

  const a = graph.audit;
  assert.equal(a.danglingEdges, 0, `danglingEdges=${a.danglingEdges}`);
  assert.equal(a.overlappingUnconnectedRoads, 0, `overlaps=${a.overlappingUnconnectedRoads}`);
  assert.equal(a.junctionsWithPatch, a.junctionCount, 'patches mismatch');
  assert.equal(a.singleSurfaceMerges, a.mergeZoneCount, 'merges mismatch');
  assert.equal(a.endCapViolations, 0, `endCapViolations=${a.endCapViolations}`);
  assert.equal(a.continuityViolations, 0, `continuityViolations=${a.continuityViolations}`);
  assert.equal(a.coplanarDeckViolations, 0, `coplanarDeckViolations=${a.coplanarDeckViolations}`);
  assert.equal(a.floatingDeckViolations, 0, `floatingDeckViolations=${a.floatingDeckViolations}`);
  assert.equal(a.urbanStreetsOnStilts, 0, `urbanStreetsOnStilts=${a.urbanStreetsOnStilts}`);
  assert.equal(a.interchangeMovementRatePct, 100, `movements=${a.interchangeMovementRatePct}%`);
  assert.ok(
    graph.interchanges.some((ic) => ic.id === 'ic-trumpet-solisbay' && ic.status === 'complete'),
    'Expected complete ic-trumpet-solisbay interchange'
  );

  assert.equal(
    lightAudit.allStylesPresent,
    true,
    `Missing street light styles: ${JSON.stringify(lightAudit.countsByStyle)}`
  );
  assert.equal(lightAudit.insideLaneOrGoreViolations, 0, `gore/lane violations=${lightAudit.insideLaneOrGoreViolations}`);
  assert.equal(lightAudit.floatingPoleViolations, 0, `floating pole violations=${lightAudit.floatingPoleViolations}`);
  assert.equal(lightAudit.spacingViolations, 0, `spacing violations=${lightAudit.spacingViolations}`);

  const val = fixture.getValidationReport();
  assert.equal(
    val.report.passed,
    true,
    `Validation failed checks=${JSON.stringify(val.report.checks.filter((c) => !c.passed))}`
  );

  const styleSummary = (Object.keys(lightAudit.countsByStyle) as StreetLightStyleId[])
    .map((k) => `${k}=${lightAudit.countsByStyle[k]}`)
    .join(', ');
  console.log(
    `[4KM SEED ${fixture.seed}] CoastalCity=${cc.name}, area=${cc.areaKm2.toFixed(2)}km2, routes=${independentRoutes}, styles=${styleSummary}`
  );
});
