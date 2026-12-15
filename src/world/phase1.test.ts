import test from 'node:test';
import assert from 'node:assert/strict';
import { WORLD_CONFIG } from '../config/WorldConfig';
import { EventBus } from '../core/EventBus';
import { ChunkOccupancyGrid, OccupancyCell } from '../core/OccupancyGrid';
import { WorldSpace } from '../core/WorldSpace';
import { queryNearestRoadAt } from '../roads/RoadGraph';
import { getCompactTestFixture } from '../testing/TestWorldFixture';
import { generateChunkPayload } from './ChunkData';
import { classifyLandUseZone } from './DensityAndZoning';
import { buildOverviewMapRaster } from './OverviewMapData';
import { evaluateCoastSignedDist } from './RegionPlan';
import { sampleRiverAt, sampleTerrainHeight } from './TerrainGenerator';
import { measureChunkSeamMaxDelta } from './ValidationReport';

test('WorldSpace owns coordinate conversions and preserves floating-origin invariance', () => {
  const bus = new EventBus();
  const space = new WorldSpace(bus, WORLD_CONFIG.WORLD_SIZE_METERS);

  const chunk = space.worldToChunk(512.5, -256.1);
  assert.equal(chunk.cx, 4);
  assert.equal(chunk.cz, -3);

  const origin = space.chunkToWorldOrigin(chunk.cx, chunk.cz);
  assert.equal(origin.x, 512);
  assert.equal(origin.z, -384);

  const cell = space.worldToOccupancyCell(512.5, -383.2);
  assert.equal(cell.cx, 4);
  assert.equal(cell.cz, -3);
  assert.equal(cell.cellX, 0);
  assert.equal(cell.cellZ, 0);

  let eventsFired = 0;
  bus.on('originRecentered', () => {
    eventsFired++;
  });
  const didRecenter = space.maybeRecenterOrigin(6420, 18, -5180);
  assert.equal(didRecenter, true);
  assert.equal(eventsFired, 1);

  const render = space.worldToRender(6420, 18, -5180);
  assert.ok(Math.abs(render.x) <= space.chunkSize);
  assert.ok(Math.abs(render.z) <= space.chunkSize);

  const roundTrip = space.renderToWorld(render.x, render.y, render.z);
  assert.ok(Math.abs(roundTrip.x - 6420) < 1e-6);
  assert.ok(Math.abs(roundTrip.y - 18) < 1e-6);
  assert.ok(Math.abs(roundTrip.z - -5180) < 1e-6);

  const uv = space.worldToMapUv(1234, -4321);
  const back = space.mapUvToWorld(uv.u, uv.v);
  assert.ok(Math.abs(back.x - 1234) < 1e-6);
  assert.ok(Math.abs(back.z - -4321) < 1e-6);
});

test('OccupancyGrid enforces strict generation order and ROADS ALWAYS WIN', () => {
  const grid = new ChunkOccupancyGrid(0, 0);
  assert.equal(grid.isFree(10, 10), true);

  assert.equal(grid.writeCell(10, 10, OccupancyCell.BUILDING), true);
  assert.equal(grid.writeCell(10, 10, OccupancyCell.VEGETATION), false);
  assert.equal(grid.get(10, 10), OccupancyCell.BUILDING);

  assert.equal(grid.writeCell(10, 10, OccupancyCell.ROAD), true);
  assert.equal(grid.get(10, 10), OccupancyCell.ROAD);

  assert.equal(grid.writeCell(20, 20, OccupancyCell.WATER), true);
  assert.equal(grid.writeCell(20, 20, OccupancyCell.BUILDING), false);
  assert.equal(grid.writeCell(20, 20, OccupancyCell.HIGHWAY_ENVELOPE), false);
  assert.equal(grid.get(20, 20), OccupancyCell.WATER);
});

test('RegionPlan deterministically builds required regions on compact 4km world', () => {
  const { plan, validation, space } = getCompactTestFixture();
  const cs = space.worldSize / 16000;
  assert.equal(validation.valid, true, `Validation failed: ${validation.issues.join(', ')}`);
  assert.ok(plan.suburbs.length >= 4 && plan.suburbs.length <= 6);
  assert.ok(plan.villages.length >= 3);
  assert.ok(plan.plannedHighways.length >= 4);

  const cbdHeight = sampleTerrainHeight(plan.cbd.x, plan.cbd.z, plan);
  assert.ok(cbdHeight >= 4 && cbdHeight <= 14, `Unexpected CBD height ${cbdHeight}`);
  assert.ok(evaluateCoastSignedDist(plan.cbd.x, plan.cbd.z, plan) < -300 * cs);

  const airCenterH = sampleTerrainHeight(plan.airport.centerX, plan.airport.centerZ, plan);
  assert.ok(Math.abs(airCenterH - plan.airport.elevation) < 0.5);

  assert.equal(classifyLandUseZone(plan.cbd.x, plan.cbd.z, plan).zone, 'cbd');
  assert.equal(classifyLandUseZone(plan.airport.centerX, plan.airport.centerZ, plan).zone, 'airport');
  assert.equal(
    classifyLandUseZone(plan.port.containerZone.x, plan.port.containerZone.z, plan).zone,
    'port'
  );
});

test('Terrain chunks have 0.000 m seam delta across adjacent 128 m boundaries and pass validation', () => {
  const fixture = getCompactTestFixture();
  const { plan, space } = fixture;

  const cbdChunk = space.worldToChunk(plan.cbd.x, plan.cbd.z);
  const cbdSeam = measureChunkSeamMaxDelta(plan, cbdChunk.cx, cbdChunk.cz, 32, space);
  assert.equal(cbdSeam, 0, `Expected 0m seam delta at CBD, got ${cbdSeam}`);

  const mtnChunk = space.worldToChunk(plan.mountains.spine[2].x, plan.mountains.spine[2].z);
  const mtnSeam = measureChunkSeamMaxDelta(plan, mtnChunk.cx, mtnChunk.cz, 32, space);
  assert.equal(mtnSeam, 0, `Expected 0m seam delta in mountains, got ${mtnSeam}`);

  const p1 = generateChunkPayload(plan, cbdChunk.cx, cbdChunk.cz, 32, 24, space);
  const p2 = generateChunkPayload(plan, cbdChunk.cx, cbdChunk.cz, 32, 24, space);
  assert.deepEqual(p1.heights, p2.heights);
  assert.deepEqual(p1.zoneIds, p2.zoneIds);

  const val = fixture.getValidationReport();
  assert.equal(val.report.passed, true);
  assert.equal(val.report.stats.maxSeamDeltaMeters, 0);
});

test('OverviewMapData raster captures water, land, and distinct zones cleanly', () => {
  const { plan } = getCompactTestFixture();
  const img = buildOverviewMapRaster(plan, 128);
  assert.equal(img.size, 128);
  assert.equal(img.rgba.length, 128 * 128 * 4);

  const cornerR = img.rgba[0];
  const cornerG = img.rgba[1];
  const cornerB = img.rgba[2];
  assert.ok(cornerB > cornerR, 'Ocean corner should be blue-dominant');
  assert.ok(cornerG >= cornerR);
});

test('Phase 2 RoadGraph builds 1 connected component, Stack & Diamond interchanges, and river bridges', () => {
  const { plan, roadGraph: graph, space } = getCompactTestFixture();

  assert.equal(graph.connectedComponents, 1, 'Entire island road network must be 1 connected component');
  assert.ok(graph.edges.length >= 60, `Expected >= 60 road edges, got ${graph.edges.length}`);
  assert.ok(graph.bridgeCount >= 1, 'Expected at least 1 elevated river bridge');

  const stacks = graph.interchanges.filter((ic) => ic.kind === 'stack');
  const diamonds = graph.interchanges.filter((ic) => ic.kind === 'diamond');
  assert.ok(stacks.length >= 1, `Expected at least 1 four-level stack interchange, got ${stacks.length}`);
  assert.ok(diamonds.length >= 2, `Expected >= 2 diamond interchanges, got ${diamonds.length}`);
  assert.equal(stacks[0].gores.length, 4, 'Stack interchange must include 4 ramp gore triangles');
  assert.equal(stacks[0].infields.length, 4, 'Stack interchange must include 4 grass infields');
  for (const d of diamonds) {
    assert.equal(d.gores.length, 4);
    assert.equal(d.infields.length, 4);
  }

  const riverBridgeEdge = graph.edges.find((e) =>
    e.samples.some((s) => s.isBridge && sampleRiverAt(s.x, s.z, plan).dist < sampleRiverAt(s.x, s.z, plan).width)
  );
  if (riverBridgeEdge) {
    for (const s of riverBridgeEdge.samples) {
      if (!s.isBridge) continue;
      const river = sampleRiverAt(s.x, s.z, plan);
      if (river.dist < river.width) {
        assert.ok(s.y > river.waterElevation + 2.5, `Bridge sample y=${s.y} should clear river ${river.waterElevation}`);
      }
    }
  }

  const stackChunk = space.worldToChunk(stacks[0].centerX, stacks[0].centerZ);
  const stackSeam = measureChunkSeamMaxDelta(plan, stackChunk.cx, stackChunk.cz, 32, space, graph);
  assert.equal(stackSeam, 0, `Expected 0m seam delta around Stack IC, got ${stackSeam}`);

  const cbdChunk = space.worldToChunk(plan.cbd.x, plan.cbd.z);
  const cbdPayload = generateChunkPayload(plan, cbdChunk.cx, cbdChunk.cz, 32, 32, space, graph);
  const cbdGrid = ChunkOccupancyGrid.fromCompactBytes(
    cbdChunk.cx,
    cbdChunk.cz,
    cbdPayload.occupancyUniform,
    cbdPayload.occupancyData
  );
  let roadCells = 0;
  for (let z = 0; z < 128; z++) {
    for (let x = 0; x < 128; x++) {
      if (cbdGrid.get(x, z) === OccupancyCell.ROAD) roadCells++;
    }
  }
  assert.ok(roadCells > 100, `Expected CBD chunk to write ROAD occupancy cells, got ${roadCells}`);

  const hwChunk = space.worldToChunk(stacks[0].centerX, stacks[0].centerZ);
  const hwPayload = generateChunkPayload(plan, hwChunk.cx, hwChunk.cz, 32, 48, space, graph);
  const origin = space.chunkToWorldOrigin(hwChunk.cx, hwChunk.cz);
  for (let i = 0; i < hwPayload.scatterInstances.length; i += 6) {
    const wx = origin.x + hwPayload.scatterInstances[i];
    const wz = origin.z + hwPayload.scatterInstances[i + 2];
    const hit = queryNearestRoadAt(wx, wz, graph);
    if (hit) {
      assert.equal(hit.insideRoad, false, 'Vegetation scatter must never land inside a ROAD cell');
      if (hit.edge.tier === 'highway' || hit.edge.tier === 'ramp') {
        assert.equal(hit.insideEnvelope, false, 'Vegetation scatter must respect HIGHWAY_ENVELOPE');
      }
    }
  }
});
