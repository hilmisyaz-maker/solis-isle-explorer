import test from 'node:test';
import assert from 'node:assert/strict';
import { queryNearestRoadAt } from '../roads/RoadGraph';
import { getCompactTestFixture } from '../testing/TestWorldFixture';
import { generateChunkPayload } from '../world/ChunkData';
import { computeSettlementFootprintStats } from '../world/RegionPlan';
import { BuildingArchetype, PACKED_BUILDING_STRIDE } from './BuildingTypes';

test('Part 2 Real Suburbs: curved collectors, cul-de-sacs, street-aligned varied houses with zero overlaps', () => {
  const { space, plan, roadGraph } = getCompactTestFixture();

  assert.equal(roadGraph.audit.danglingEdges, 0, 'Expected 0 dangling edges');
  assert.equal(roadGraph.audit.overlappingUnconnectedRoads, 0, 'Expected 0 overlapping unconnected roads');

  const culDeSacNodes = Array.from(roadGraph.nodes.values()).filter((n) => n.kind === 'cul_de_sac');
  assert.ok(
    culDeSacNodes.length >= plan.suburbs.length,
    `Expected cul-de-sac nodes in suburbs, got ${culDeSacNodes.length}`
  );

  let houseCount = 0;
  let maxHouseRoadDist = 0;
  const houseStyles = new Set<number>();
  const roofColors = new Set<number>();
  let garageCount = 0;
  let urbanTreesInSuburb = 0;

  const sampleSuburbs = [...plan.suburbs.slice(0, 2), ...plan.neighborhoodSuburbs.slice(0, 2)];
  const visitedChunks = new Set<string>();
  for (const sub of sampleSuburbs) {
    const subChunk = space.worldToChunk(sub.x, sub.z);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const key = `${subChunk.cx + dx},${subChunk.cz + dz}`;
        if (visitedChunks.has(key)) continue;
        visitedChunks.add(key);

        const p = generateChunkPayload(plan, subChunk.cx + dx, subChunk.cz + dz, 16, 32, space, roadGraph);
        const origin = space.chunkToWorldOrigin(p.cx, p.cz);

        for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
          const arch = Math.round(p.buildingSpecs[i + 7]) as BuildingArchetype;
          if (arch !== BuildingArchetype.SUBURBAN_HOUSE) continue;

          const wx = origin.x + p.buildingSpecs[i];
          const wz = origin.z + p.buildingSpecs[i + 2];
          const flags = Math.round(p.buildingSpecs[i + 11]);

          houseCount++;
          houseStyles.add(flags & 3);
          roofColors.add((flags >> 2) & 7);
          if ((flags & 32) !== 0) garageCount++;

          const rHit = queryNearestRoadAt(wx, wz, roadGraph, undefined, 50);
          assert.ok(rHit !== null, `House at (${wx.toFixed(1)}, ${wz.toFixed(1)}) has no road`);
          assert.equal(rHit.insideRoad, false, 'ROADS ALWAYS WIN house overlaps road');
          if (rHit.dist > maxHouseRoadDist) maxHouseRoadDist = rHit.dist;
          assert.ok(rHit.dist <= 45, `House must align near a street (<= 45m), got ${rHit.dist.toFixed(1)}m`);
        }

        for (let i = 0; i < p.scatterInstances.length; i += 6) {
          if (Math.round(p.scatterInstances[i + 5]) === 5) urbanTreesInSuburb++;
        }
      }
    }
  }

  assert.ok(houseCount >= 12, `Expected >= 12 suburban houses, got ${houseCount}`);
  assert.ok(houseStyles.size >= 3, `Expected >= 3 distinct suburban house styles, got ${houseStyles.size}`);
  assert.ok(roofColors.size >= 3, `Expected >= 3 distinct suburban roof colors, got ${roofColors.size}`);
  assert.ok(garageCount >= 3, `Expected houses with garages, got ${garageCount}`);
  assert.ok(urbanTreesInSuburb >= 15, `Expected street/yard trees in suburbs, got ${urbanTreesInSuburb}`);
  assert.ok(maxHouseRoadDist <= 45, `Max house distance to road ${maxHouseRoadDist.toFixed(1)}m`);
});

test('Part 3 Varied Downtown & Inner-City: block pads, diverse skyscrapers, street-aligned midrises', () => {
  const { space, plan, roadGraph } = getCompactTestFixture();
  const cbdChunk = space.worldToChunk(plan.cbd.x, plan.cbd.z);

  const skyscraperArchs = new Set<BuildingArchetype>();
  const facadePalettes = new Set<number>();
  const crownStyles = new Set<number>();
  let blockPads = 0;
  let midriseCount = 0;
  let streetTrees = 0;
  let minTowerFloors = 999;
  let maxTowerFloors = 0;

  for (let dz = -3; dz <= 3; dz++) {
    for (let dx = -3; dx <= 3; dx++) {
      const p = generateChunkPayload(plan, cbdChunk.cx + dx, cbdChunk.cz + dz, 16, 32, space, roadGraph);
      const origin = space.chunkToWorldOrigin(p.cx, p.cz);

      for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        const wx = origin.x + p.buildingSpecs[i];
        const wz = origin.z + p.buildingSpecs[i + 2];
        const arch = Math.round(p.buildingSpecs[i + 7]) as BuildingArchetype;
        const colorIdx = Math.round(p.buildingSpecs[i + 9]);
        const floors = Math.round(p.buildingSpecs[i + 10]);
        const flags = Math.round(p.buildingSpecs[i + 11]);

        if (arch === BuildingArchetype.URBAN_BLOCK_PAD) {
          blockPads++;
          continue;
        }
        if (arch === BuildingArchetype.PARK_PLAZA) continue;

        const rHit = queryNearestRoadAt(wx, wz, roadGraph, undefined, 50);
        if (rHit) {
          assert.equal(rHit.insideRoad, false, 'ROADS ALWAYS WIN: downtown building must not overlap road');
          if (rHit.edge.tier === 'highway' || rHit.edge.tier === 'ramp') {
            assert.equal(rHit.insideEnvelope, false, 'Downtown building must respect highway clear envelope');
          }
        }

        if (
          arch === BuildingArchetype.SKYSCRAPER_STEPPED ||
          arch === BuildingArchetype.SKYSCRAPER_TWIN ||
          arch === BuildingArchetype.SKYSCRAPER_TAPERED ||
          arch === BuildingArchetype.SKYSCRAPER_SLAB ||
          arch === BuildingArchetype.LANDMARK_SPIRE
        ) {
          skyscraperArchs.add(arch);
          facadePalettes.add(colorIdx);
          crownStyles.add(flags & 3);
          if (floors < minTowerFloors) minTowerFloors = floors;
          if (floors > maxTowerFloors) maxTowerFloors = floors;
        } else if (arch === BuildingArchetype.MIDRISE_COMMERCIAL) {
          midriseCount++;
          const inMallLot = Math.hypot(wx - plan.mall.centerX, wz - plan.mall.centerZ) < 160;
          if (!inMallLot) {
            assert.ok(
              rHit && rHit.dist <= 50,
              `Inner-city midrise must align along a street (<= 50m), got ${rHit ? rHit.dist.toFixed(1) : 'none'}`
            );
          }
        }
      }

      for (let i = 0; i < p.scatterInstances.length; i += 6) {
        if (Math.round(p.scatterInstances[i + 5]) === 5) streetTrees++;
      }
    }
  }

  assert.ok(blockPads >= 8, `Expected >= 8 CBD URBAN_BLOCK_PAD aprons, got ${blockPads}`);
  assert.ok(skyscraperArchs.size >= 4, `Expected >= 4 distinct skyscraper archetypes, got ${skyscraperArchs.size}`);
  assert.ok(facadePalettes.size >= 4, `Expected >= 4 distinct facade palettes, got ${facadePalettes.size}`);
  assert.ok(crownStyles.size >= 3, `Expected >= 3 distinct crown silhouettes, got ${crownStyles.size}`);
  assert.ok(
    maxTowerFloors - minTowerFloors >= 40,
    `Expected wide skyscraper height spread (got ${minTowerFloors}..${maxTowerFloors} floors)`
  );
  assert.ok(midriseCount >= 5, `Expected >= 5 street-aligned inner-city midrises, got ${midriseCount}`);
  assert.ok(streetTrees >= 30, `Expected >= 30 boulevard street trees around CBD, got ${streetTrees}`);
});

test('Multi-region Neighborhood Suburbs: placed sensibly around settlements with connected roads & houses', () => {
  const { space, plan, validation, roadGraph } = getCompactTestFixture();
  assert.equal(validation.valid, true, `Validation failed (${validation.issues.join(', ')})`);
  assert.ok(
    plan.neighborhoodSuburbs.length >= 12,
    `Expected >= 12 neighborhoodSuburbs across island, got ${plan.neighborhoodSuburbs.length}`
  );

  assert.ok(plan.neighborhoodSuburbs.some((n) => n.parentId === plan.cbd.id), 'Expected outer neighborhoods around Metropolis');
  assert.ok(
    plan.neighborhoodSuburbs.some((n) => n.parentId === 'city-solisbay' || n.parentId === 'city-westcrest' || n.parentId === 'port'),
    'Expected residential neighborhoods around coastal/port cities'
  );
  assert.ok(plan.neighborhoodSuburbs.some((n) => n.parentId === plan.satelliteCity.id), 'Expected suburbs around Satellite City');

  assert.equal(roadGraph.connectedComponents, 1, 'Road graph must stay 1 connected component');
  assert.equal(roadGraph.audit.danglingEdges, 0, 'Expected 0 dangling edges');
  assert.equal(roadGraph.audit.overlappingUnconnectedRoads, 0, 'Expected 0 overlapping unconnected roads');
  assert.equal(roadGraph.audit.waterOrCliffDeadEnds, 0, 'Expected 0 water/cliff dead ends');

  const sampleNode =
    plan.neighborhoodSuburbs.find((n) => n.parentId === plan.satelliteCity.id) ??
    plan.neighborhoodSuburbs[0];
  const ch = space.worldToChunk(sampleNode.x, sampleNode.z);
  let houses = 0;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const p = generateChunkPayload(plan, ch.cx + dx, ch.cz + dz, 16, 32, space, roadGraph);
      const origin = space.chunkToWorldOrigin(p.cx, p.cz);
      for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        const arch = Math.round(p.buildingSpecs[i + 7]) as BuildingArchetype;
        if (arch !== BuildingArchetype.SUBURBAN_HOUSE) continue;
        houses++;
        const wx = origin.x + p.buildingSpecs[i];
        const wz = origin.z + p.buildingSpecs[i + 2];
        const rHit = queryNearestRoadAt(wx, wz, roadGraph, undefined, 50);
        assert.ok(rHit !== null, `House in ${sampleNode.name} has no street`);
        assert.equal(rHit.insideRoad, false, `House in ${sampleNode.name} overlaps road`);
        assert.ok(rHit.dist <= 45, `House in ${sampleNode.name} dist ${rHit.dist.toFixed(1)}m > 45m`);
      }
    }
  }
  assert.ok(houses >= 4, `Expected >= 4 suburban houses in ${sampleNode.name}, got ${houses}`);
});

test('Part C & D Settlement Belts: realistic Core->Suburb hierarchy, 0 isolated suburbs, <=150m gaps, distinct neighbor patterns', () => {
  const { plan } = getCompactTestFixture();
  const stats = computeSettlementFootprintStats(plan);
  assert.ok(stats.length >= 6, `Expected >= 6 settlements in footprint audit, got ${stats.length}`);

  for (const st of stats) {
    assert.equal(st.isolatedSuburbCount, 0, `${st.name} has ${st.isolatedSuburbCount} isolated suburbs`);
    assert.equal(st.gapsOver150Count, 0, `${st.name} has ${st.gapsOver150Count} gaps > 150m (max=${st.maxGapMeters}m)`);
  }

  const metro = stats.find((s) => s.sizeClass === 'metropolis');
  assert.ok(metro, 'Missing metropolis');
  assert.ok(metro.suburbCount >= 10, `Metropolis needs >= 10 suburbs on compact world, got ${metro.suburbCount}`);
  assert.ok(metro.beltToCoreRatio >= 3.5, `Metropolis belt/core ratio ${metro.beltToCoreRatio}x < 3.5x`);

  const cities = stats.filter((s) => s.sizeClass === 'city');
  assert.ok(cities.length >= 2, 'Expected >= 2 mid-size cities');
  for (const ct of cities) {
    assert.ok(ct.suburbCount >= 2, `City ${ct.name} needs >= 2 suburbs on compact world, got ${ct.suburbCount}`);
    assert.ok(ct.beltToCoreRatio >= 2.0, `City ${ct.name} belt/core ratio ${ct.beltToCoreRatio}x < 2x`);
  }

  const distinctPatterns = new Set(plan.suburbClusters.map((c) => c.patternId));
  assert.ok(distinctPatterns.size >= 5, `Expected >= 5 distinct patterns, got ${distinctPatterns.size}`);

  for (let i = 0; i < plan.suburbClusters.length; i++) {
    const a = plan.suburbClusters[i];
    for (let j = i + 1; j < plan.suburbClusters.length; j++) {
      const b = plan.suburbClusters[j];
      if (a.parentId !== b.parentId) continue;
      const d = Math.hypot(a.x - b.x, a.z - b.z);
      if (d < a.radius + b.radius + 90) {
        assert.notEqual(a.patternId, b.patternId, `Adjacent clusters ${a.id} & ${b.id} share pattern ${a.patternId}`);
      }
    }
  }
});
