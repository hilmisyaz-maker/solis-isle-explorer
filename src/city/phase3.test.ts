import test from 'node:test';
import assert from 'node:assert/strict';
import { ChunkOccupancyGrid, OccupancyCell } from '../core/OccupancyGrid';
import { queryNearestRoadAt } from '../roads/RoadGraph';
import { getCompactTestFixture } from '../testing/TestWorldFixture';
import { generateChunkPayload } from '../world/ChunkData';
import { sdOrientedBox2D } from '../world/Noise';
import { computeChunkBuildingColliders } from './BuildingGenerator';
import { BuildingArchetype, PACKED_BUILDING_STRIDE } from './BuildingTypes';
import { collectSkylineLandmarkSpecs } from './LotPlanner';
import { auditSettlementGapFill } from './SettlementGapFiller';

const cbdCache = new Map<string, ReturnType<typeof generateChunkPayload>>();

test('Phase 3 CBD builds dense skyscraper clusters without road overlap', () => {
  const { space, plan, roadGraph } = getCompactTestFixture();
  const cbdChunk = space.worldToChunk(plan.cbd.x, plan.cbd.z);

  let tallTowers = 0;
  let buildingCells = 0;
  const archKinds = new Set<BuildingArchetype>();

  for (let dz = -2; dz <= 2; dz++) {
    for (let dx = -2; dx <= 2; dx++) {
      const payload = generateChunkPayload(
        plan,
        cbdChunk.cx + dx,
        cbdChunk.cz + dz,
        16,
        16,
        space,
        roadGraph
      );
      if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1) {
        cbdCache.set(`${cbdChunk.cx + dx},${cbdChunk.cz + dz}`, payload);
      }
      const origin = space.chunkToWorldOrigin(payload.cx, payload.cz);
      const grid = ChunkOccupancyGrid.fromCompactBytes(
        payload.cx,
        payload.cz,
        payload.occupancyUniform,
        payload.occupancyData
      );
      for (let z = 0; z < 128; z++) {
        for (let x = 0; x < 128; x++) {
          if (grid.get(x, z) === OccupancyCell.BUILDING) buildingCells++;
        }
      }

      for (let i = 0; i < payload.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        const wx = origin.x + payload.buildingSpecs[i];
        const wz = origin.z + payload.buildingSpecs[i + 2];
        const arch = Math.round(payload.buildingSpecs[i + 7]) as BuildingArchetype;
        const floors = Math.round(payload.buildingSpecs[i + 10]);

        if (
          arch === BuildingArchetype.SKYSCRAPER_STEPPED ||
          arch === BuildingArchetype.SKYSCRAPER_TWIN ||
          arch === BuildingArchetype.SKYSCRAPER_TAPERED ||
          arch === BuildingArchetype.SKYSCRAPER_SLAB ||
          arch === BuildingArchetype.LANDMARK_SPIRE
        ) {
          archKinds.add(arch);
          if (floors >= 30 && floors <= 120) tallTowers++;
        }

        if (arch !== BuildingArchetype.PARK_PLAZA && arch !== BuildingArchetype.URBAN_BLOCK_PAD) {
          const rHit = queryNearestRoadAt(wx, wz, roadGraph);
          if (rHit) {
            assert.equal(rHit.insideRoad, false, 'ROADS ALWAYS WIN: CBD building must not overlap road');
          }
        }
      }
    }
  }

  assert.ok(archKinds.size >= 3, `Expected >= 3 skyscraper archetypes in CBD, got ${archKinds.size}`);
  assert.ok(tallTowers >= 8, `Expected >= 8 skyscrapers (30-120f) in CBD, got ${tallTowers}`);
  assert.ok(buildingCells > 300, `Expected substantial BUILDING occupancy cells in CBD, got ${buildingCells}`);
});

test('Phase 3 Regional Mall, Port Cranes/Containers, Airport Terminal/Runway, and Suburbs generate cleanly', () => {
  const { space, plan, roadGraph } = getCompactTestFixture();

  const mallChunk = space.worldToChunk(plan.mall.centerX, plan.mall.centerZ);
  let mallAnchorFound = false;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const p = generateChunkPayload(plan, mallChunk.cx + dx, mallChunk.cz + dz, 8, 8, space, roadGraph);
      for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        if (Math.round(p.buildingSpecs[i + 7]) === BuildingArchetype.SHOPPING_MALL) {
          mallAnchorFound = true;
        }
      }
    }
  }
  assert.equal(mallAnchorFound, true, 'Expected anchor SHOPPING_MALL in Mall District');

  const portChunk = space.worldToChunk(plan.port.centerX, plan.port.centerZ);
  let cranesOrContainers = 0;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const p = generateChunkPayload(plan, portChunk.cx + dx, portChunk.cz + dz, 8, 8, space, roadGraph);
      for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        const arch = Math.round(p.buildingSpecs[i + 7]) as BuildingArchetype;
        if (
          arch === BuildingArchetype.PORT_CRANE ||
          arch === BuildingArchetype.CONTAINER_STACK ||
          arch === BuildingArchetype.WAREHOUSE_INDUSTRIAL
        ) {
          cranesOrContainers++;
        }
      }
    }
  }
  assert.ok(cranesOrContainers >= 5, `Expected port cranes/containers/warehouses, got ${cranesOrContainers}`);

  const airChunk = space.worldToChunk(plan.airport.centerX, plan.airport.centerZ);
  let terminalFound = false;
  let hangarCount = 0;
  let runwayStrips = 0;
  for (let dz = -2; dz <= 2; dz++) {
    for (let dx = -2; dx <= 2; dx++) {
      const p = generateChunkPayload(plan, airChunk.cx + dx, airChunk.cz + dz, 4, 4, space, roadGraph);
      const origin = space.chunkToWorldOrigin(p.cx, p.cz);
      for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        const arch = Math.round(p.buildingSpecs[i + 7]) as BuildingArchetype;
        if (arch === BuildingArchetype.AIRPORT_TERMINAL) terminalFound = true;
        if (arch === BuildingArchetype.AIRPORT_HANGAR) hangarCount++;
        if (arch === BuildingArchetype.AIRPORT_RUNWAY) {
          runwayStrips++;
          continue;
        }
        const wx = origin.x + p.buildingSpecs[i];
        const wz = origin.z + p.buildingSpecs[i + 2];
        const sd = sdOrientedBox2D(
          wx,
          wz,
          plan.airport.centerX,
          plan.airport.centerZ,
          plan.airport.angleRad,
          plan.airport.runwayLength * 0.48,
          28
        );
        assert.ok(sd >= 0, 'Active airport runway strip must remain free of buildings');
      }
    }
  }
  assert.equal(terminalFound, true, 'Expected Airport Terminal concourse');
  assert.ok(hangarCount >= 1, `Expected >= 1 Airport hangar, got ${hangarCount}`);
  assert.ok(runwayStrips >= 1, `Expected Airport runway markings, got ${runwayStrips}`);

  const subChunk = space.worldToChunk(plan.suburbs[0].x, plan.suburbs[0].z);
  let subHouses = 0;
  for (let dz = -2; dz <= 2; dz++) {
    for (let dx = -2; dx <= 2; dx++) {
      const p = generateChunkPayload(plan, subChunk.cx + dx, subChunk.cz + dz, 4, 4, space, roadGraph);
      for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        if (Math.round(p.buildingSpecs[i + 7]) === BuildingArchetype.SUBURBAN_HOUSE) subHouses++;
      }
    }
  }
  assert.ok(subHouses >= 3, `Expected suburban houses in ${plan.suburbs[0].name}, got ${subHouses}`);
});

test('Phase 3 SkylineImpostors, deterministic building colliders, and 12/12 ValidationReport pass', () => {
  const fixture = getCompactTestFixture();
  const { space, plan, roadGraph } = fixture;

  const specs = collectSkylineLandmarkSpecs(plan, roadGraph, space);
  assert.ok(specs.length >= 60, `Expected >= 60 skyline impostors, got ${specs.length}`);
  assert.ok(specs.some((s) => s.archetype === BuildingArchetype.LANDMARK_SPIRE && s.height >= 350));
  assert.ok(specs.some((s) => s.archetype === BuildingArchetype.SHOPPING_MALL));
  assert.ok(specs.some((s) => s.archetype === BuildingArchetype.AIRPORT_TOWER));

  const cbdChunk = space.worldToChunk(plan.cbd.x, plan.cbd.z);
  const colliders: ReturnType<typeof computeChunkBuildingColliders> = [];
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const cx = cbdChunk.cx + dx;
      const cz = cbdChunk.cz + dz;
      const pA =
        cbdCache.get(`${cx},${cz}`) ??
        generateChunkPayload(plan, cx, cz, 16, 16, space, roadGraph);
      if (dx === 0 && dz === 0) {
        const pB = generateChunkPayload(plan, cx, cz, 16, 16, space, roadGraph);
        assert.deepEqual(pA.buildingSpecs, pB.buildingSpecs, 'Building generation must be deterministic');
      }
      colliders.push(...computeChunkBuildingColliders(cx, cz, pA.buildingSpecs, space));
    }
  }
  assert.ok(colliders.length >= 1, 'Expected CBD chunk building colliders');

  const val = fixture.getValidationReport();
  assert.ok(val.report.checks.length >= 12, `Expected 12 validation checks, got ${val.report.checks.length}`);
  assert.equal(
    val.report.passed,
    true,
    `Validation failed: ${val.report.checks
      .filter((c) => !c.passed)
      .map((c) => `${c.label}: ${c.detail}`)
      .join(' | ')}`
  );

  const gf = auditSettlementGapFill(plan, roadGraph, roadGraph.gapFillStreetsAdded ?? 0);
  assert.ok(gf.settlements.length >= 5, 'Expected per-settlement gap-fill stats');
  assert.ok(gf.minCoveragePct >= 92, `Expected >= 92% coverage across settlements, got ${gf.minCoveragePct}%`);
  assert.equal(gf.totalEmptyGapCount, 0, `Expected 0 empty gap clusters, got ${gf.totalEmptyGapCount}`);
  assert.equal(gf.unroadedBuildings, 0);
  assert.equal(gf.corridorOverlaps, 0);
  assert.equal(gf.passed, true);
});
