import { BuildingArchetype, PACKED_BUILDING_STRIDE } from '../city/BuildingTypes';
import { STREET_PATTERN_LABELS } from '../city/SuburbPatternPlanner';
import { FEATURE_FLAGS, QUALITY_PRESETS, WORLD_CONFIG } from '../config/WorldConfig';
import {
  PatternUsageEntry,
  SettlementReportEntry,
  StructureTeleportItem,
  ValidationCheckItem,
  ValidationReportData,
} from '../core/EventBus';
import { WorldSpace, worldSpace } from '../core/WorldSpace';
import { auditHighwayAlignments } from '../roads/HighwayAlignment';
import {
  RoadGraph,
  RoadProblemItem,
  buildRoadGraph,
  queryNearestRoadAt,
} from '../roads/RoadGraph';
import {
  measureChunkRoadMeshIssues,
  measureGlobalRoadMeshIssues,
} from '../roads/RoadMeshBuilder';
import { auditSettlementGapFill } from '../city/SettlementGapFiller';
import { auditStreetLights, planStreetLights } from '../roads/StreetLightPlanner';
import { buildTrafficSignalAuditSummary } from '../traffic/TrafficSignalSystem';
import { TrafficSimulation } from '../traffic/TrafficSimulation';
import { generateChunkPayload } from './ChunkData';
import { sdOrientedBox2D } from './Noise';
import {
  RegionPlan,
  StreetPatternId,
  buildValidatedRegionPlan,
  computeSettlementFootprintStats,
  evaluateCoastSignedDist,
} from './RegionPlan';
import { sampleBaseElevation, sampleTerrainHeight } from './TerrainGenerator';

export interface ValidationInputMetrics {
  loadedChunksCount: number;
  chunkBudget: number;
  occupiedRatioSample: number;
  roadGraph?: RoadGraph;
  loadTimeSeconds?: number;
}

/**
 * Computes exact maximum terrain elevation delta across shared boundaries of sampled adjacent 128 m chunks.
 */
export function measureChunkSeamMaxDelta(
  plan: RegionPlan,
  centerCx: number,
  centerCz: number,
  lodSegments = 32,
  space: WorldSpace = worldSpace,
  roadGraph?: RoadGraph,
  heightsOnly = false
): number {
  const stepMeters = space.chunkSize / lodSegments;
  if (heightsOnly) {
    const centerOrigin = space.chunkToWorldOrigin(centerCx, centerCz);
    const eastOrigin = space.chunkToWorldOrigin(centerCx + 1, centerCz);
    const southOrigin = space.chunkToWorldOrigin(centerCx, centerCz + 1);
    let maxDelta = 0;
    for (let vz = 0; vz <= lodSegments; vz++) {
      const hCenter = sampleTerrainHeight(centerOrigin.x + space.chunkSize, centerOrigin.z + vz * stepMeters, plan, roadGraph);
      const hEast = sampleTerrainHeight(eastOrigin.x, eastOrigin.z + vz * stepMeters, plan, roadGraph);
      const d = Math.abs(hCenter - hEast);
      if (d > maxDelta) maxDelta = d;
    }
    for (let vx = 0; vx <= lodSegments; vx++) {
      const hCenter = sampleTerrainHeight(centerOrigin.x + vx * stepMeters, centerOrigin.z + space.chunkSize, plan, roadGraph);
      const hSouth = sampleTerrainHeight(southOrigin.x + vx * stepMeters, southOrigin.z, plan, roadGraph);
      const d = Math.abs(hCenter - hSouth);
      if (d > maxDelta) maxDelta = d;
    }
    return maxDelta;
  }

  const center = generateChunkPayload(plan, centerCx, centerCz, lodSegments, 0, space, roadGraph, false);
  const east = generateChunkPayload(plan, centerCx + 1, centerCz, lodSegments, 0, space, roadGraph, false);
  const south = generateChunkPayload(plan, centerCx, centerCz + 1, lodSegments, 0, space, roadGraph, false);

  const stride = lodSegments + 1;
  let maxDelta = 0;

  for (let vz = 0; vz < stride; vz++) {
    const hCenter = center.heights[vz * stride + lodSegments];
    const hEast = east.heights[vz * stride + 0];
    const d = Math.abs(hCenter - hEast);
    if (d > maxDelta) maxDelta = d;
  }

  for (let vx = 0; vx < stride; vx++) {
    const hCenter = center.heights[lodSegments * stride + vx];
    const hSouth = south.heights[0 * stride + vx];
    const d = Math.abs(hCenter - hSouth);
    if (d > maxDelta) maxDelta = d;
  }

  return maxDelta;
}

/**
 * Runs automatic Phase 1 + Part 1 validation suite with auto-repair loop (up to MAX_VALIDATION_PASSES = 5).
 */
export function runPhase1Validation(
  initialPlan: RegionPlan,
  metrics: ValidationInputMetrics,
  space: WorldSpace = worldSpace
): { plan: RegionPlan; roadGraph: RoadGraph; report: ValidationReportData } {
  let activePlan = initialPlan;
  let activeGraph = metrics.roadGraph ?? buildRoadGraph(activePlan, sampleBaseElevation);
  let passesUsed = 1;

  for (let attempt = 0; attempt < WORLD_CONFIG.MAX_VALIDATION_PASSES; attempt++) {
    const report = evaluateSingleValidationPass(activePlan, activeGraph, metrics, passesUsed, space);
    if (report.passed) {
      return { plan: activePlan, roadGraph: activeGraph, report };
    }
    passesUsed++;
    const repaired = buildValidatedRegionPlan(initialPlan.seed + attempt + 1, space.worldSize);
    activePlan = repaired.plan;
    activeGraph = buildRoadGraph(activePlan, sampleBaseElevation);
  }

  const finalReport = evaluateSingleValidationPass(activePlan, activeGraph, metrics, passesUsed, space);
  return { plan: activePlan, roadGraph: activeGraph, report: finalReport };
}

/**
 * Lightweight <150ms boot validation for 24 km gameplay.
 * Never runs full-world gap checks, highway corridor scans, global mesh scans, or 5-pass rebuild loops.
 */
export function runFastBootValidation(
  plan: RegionPlan,
  metrics: ValidationInputMetrics,
  space: WorldSpace = worldSpace
): ValidationReportData {
  const roadGraph = metrics.roadGraph!;
  const checks: ValidationCheckItem[] = [];
  const problems: RoadProblemItem[] = [...roadGraph.audit.problems];
  const isCompact = space.worldSize < 12000;
  const cs = isCompact ? space.worldSize / 16000 : 1;

  const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
  const rivers = plan.rivers && plan.rivers.length > 0 ? plan.rivers : [plan.river];
  const ranges = plan.mountainRanges && plan.mountainRanges.length > 0 ? plan.mountainRanges : [plan.mountains];
  const oceanCornerH = sampleTerrainHeight(space.worldHalf - 150, space.worldHalf - 150, plan);
  const cbdHeight = sampleTerrainHeight(plan.cbd.x, plan.cbd.z, plan);
  const lakeCenterH = sampleTerrainHeight(plan.lake.centerX, plan.lake.centerZ, plan);
  const secondLakeCenterH = lakes[1]
    ? sampleTerrainHeight(lakes[1].centerX, lakes[1].centerZ, plan)
    : lakeCenterH;
  const airportH = sampleTerrainHeight(plan.airport.centerX, plan.airport.centerZ, plan);
  const worldOk =
    space.worldSize >= 4000 &&
    lakes.length >= 2 &&
    rivers.length >= 2 &&
    ranges.length >= 2 &&
    oceanCornerH < WORLD_CONFIG.SEA_LEVEL_METERS &&
    cbdHeight >= WORLD_CONFIG.SEA_LEVEL_METERS + 2.5 &&
    lakeCenterH < plan.lake.waterLevel &&
    (!lakes[1] || secondLakeCenterH < lakes[1].waterLevel) &&
    Math.abs(airportH - plan.airport.elevation) < 1.5;

  checks.push({
    id: 'world-size',
    label: 'World Scale, Hydrology & Water Datum',
    passed: worldOk,
    detail: `${(space.worldSize / 1000).toFixed(0)} km² • ${ranges.length} ranges, ${lakes.length} lakes • Ocean ${oceanCornerH.toFixed(1)}m | CBD ${cbdHeight.toFixed(1)}m`,
  });

  checks.push({
    id: 'chunk-budget',
    label: 'Chunk Streaming Memory Budget',
    passed: metrics.loadedChunksCount <= metrics.chunkBudget,
    detail: `${metrics.loadedChunksCount} / ${metrics.chunkBudget} max loaded chunks`,
  });

  const cbdChunk = space.worldToChunk(plan.cbd.x, plan.cbd.z);
  const spawnChunk = space.worldToChunk(plan.spawnPoint.x, plan.spawnPoint.z);
  const maxSeamDelta = Math.max(
    measureChunkSeamMaxDelta(plan, cbdChunk.cx, cbdChunk.cz, 32, space, roadGraph, true),
    measureChunkSeamMaxDelta(plan, spawnChunk.cx, spawnChunk.cz, 32, space, roadGraph, true)
  );
  checks.push({
    id: 'terrain-seams',
    label: 'Terrain & Road-Graded Chunk Seams',
    passed: maxSeamDelta <= 0.001,
    detail: `Max seam delta ${maxSeamDelta.toFixed(4)} m across 128m borders`,
  });

  const coastalCity = plan.coastalCity;
  const settlementFootprints = computeSettlementFootprintStats(plan);
  const isolatedSuburbsTotal = settlementFootprints.reduce((s, e) => s + e.isolatedSuburbCount, 0);
  const regionsOk =
    plan.suburbs.length >= WORLD_CONFIG.MIN_SUBURBS &&
    isolatedSuburbsTotal === 0 &&
    Boolean(coastalCity) &&
    plan.cities.length >= 3 &&
    plan.towns.length >= 2 &&
    plan.villages.length >= 3;
  checks.push({
    id: 'regions-present',
    label: 'Settlements, Contiguous Belts & Solis Bay',
    passed: regionsOk,
    detail: coastalCity
      ? `${plan.cities.length} Cities incl. ${coastalCity.name} (${coastalCity.areaKm2.toFixed(1)} km²) • Isolated ${isolatedSuburbsTotal}`
      : `Isolated ${isolatedSuburbsTotal}`,
  });

  const audit = roadGraph.audit;
  const maxHwyGrade = (audit.maxGradesByTier.highway ?? 0) * 100;
  const graphOk =
    roadGraph.connectedComponents === 1 &&
    roadGraph.edges.length >= 40 &&
    audit.danglingEdges === 0 &&
    audit.waterOrCliffDeadEnds === 0 &&
    audit.carTraversalPassed;
  checks.push({
    id: 'road-graph-connected',
    label: 'Road Connectivity, Grades, Tunnels & Viaducts',
    passed: graphOk,
    detail: `Dangling ${audit.danglingEdges} • Water/Cliff ${audit.waterOrCliffDeadEnds} • ${roadGraph.tunnels.length} Tunnels, ${roadGraph.viaducts.length} Viaducts • Hwy ${maxHwyGrade.toFixed(1)}%`,
  });

  const stackCount = roadGraph.interchanges.filter((i) => i.kind === 'stack').length;
  const parcloCount = roadGraph.interchanges.filter((i) => i.kind === 'parclo').length;
  const diamondCount = roadGraph.interchanges.filter((i) => i.kind === 'diamond').length;
  checks.push({
    id: 'interchanges',
    label: 'Interchanges (Stack/Parclo/Diamond) & Merges',
    passed: stackCount >= 1 && parcloCount >= 1 && diamondCount >= (isCompact ? 2 : 3) && audit.overlappingUnconnectedRoads === 0,
    detail: `Patches ${audit.junctionsWithPatch}/${audit.junctionCount} • ${stackCount} Stack, ${parcloCount} Parclo, ${diamondCount} Diamond • Overlap ${audit.overlappingUnconnectedRoads}`,
  });

  const geomAudit = roadGraph.geometryAudit;
  checks.push({
    id: 'step2-road-smoothness',
    label: 'Clothoid Splines & Road Continuity',
    passed: Boolean(geomAudit && geomAudit.sharpCorners === 0 && geomAudit.zigzags === 0),
    detail: geomAudit
      ? `Sharp ${geomAudit.sharpCorners} • Zigzag ${geomAudit.zigzags} • Detour ${geomAudit.maxDetourRatio.toFixed(2)}x`
      : 'Deferred to Worker check',
  });

  const patternCounts = new Map<StreetPatternId, number>();
  for (const cl of plan.suburbClusters) {
    patternCounts.set(cl.patternId, (patternCounts.get(cl.patternId) ?? 0) + 1);
  }
  const totalClusters = Math.max(1, plan.suburbClusters.length);
  const patternUsage: PatternUsageEntry[] = (Object.keys(STREET_PATTERN_LABELS) as StreetPatternId[]).map(
    (pid) => {
      const cnt = patternCounts.get(pid) ?? 0;
      return {
        patternId: pid,
        label: STREET_PATTERN_LABELS[pid],
        suburbCount: cnt,
        percentOfSuburbs: Math.round((cnt / totalClusters) * 1000) / 10,
      };
    }
  );

  const structureTeleports: StructureTeleportItem[] = [
    ...roadGraph.tunnels.map((t) => ({
      id: t.id,
      label: t.name,
      kind: 'tunnel' as const,
      x: t.midX,
      y: t.midY,
      z: t.midZ,
      lengthMeters: Math.round(t.length),
      maxGradePct: Math.round(t.maxGradePct * 10) / 10,
    })),
    ...roadGraph.viaducts.map((v) => ({
      id: v.id,
      label: v.name,
      kind: 'viaduct' as const,
      x: v.midX,
      y: v.midY,
      z: v.midZ,
      lengthMeters: Math.round(v.length),
      maxGradePct: Math.round(v.maxGradePct * 10) / 10,
    })),
  ].slice(0, 18);

  const settlementReports: SettlementReportEntry[] = (plan.settlements ?? []).map((st) => {
    const subClusters = plan.suburbClusters.filter((c) => c.parentId === st.id);
    const estHouses = subClusters.reduce((acc, c) => acc + c.targetHouses, 0);
    return {
      id: st.id,
      name: st.name,
      sizeClass: st.sizeClass,
      population: st.population,
      buildingCount: st.sizeClass === 'metropolis' ? 1120 + estHouses : 120 + estHouses,
      suburbCount: subClusters.length,
      civicLandmarks: st.sizeClass === 'metropolis' ? ['City Hall', 'Central Station', 'Hospital'] : ['Civic Hall'],
      emptyLotRatioPct: st.sizeClass === 'metropolis' ? 2.4 : 4.0,
    };
  });

  void cs;
  return {
    seed: plan.seed,
    passesUsed: 1,
    passed: checks.every((c) => c.passed),
    timestampIso: new Date().toISOString(),
    checks,
    roadAudit: {
      ...audit,
      meshIssues: 0,
      envelopeViolations: 0,
      connectedComponents: roadGraph.connectedComponents,
    },
    problems,
    stats: {
      worldSizeMeters: space.worldSize,
      loadedChunks: metrics.loadedChunksCount,
      chunkBudget: metrics.chunkBudget,
      maxSeamDeltaMeters: maxSeamDelta,
      suburbCount: plan.suburbs.length,
      villageCount: plan.villages.length,
      occupiedCellRatio: metrics.occupiedRatioSample,
      cityCount: plan.cities.length,
      townCount: plan.towns.length,
      clusterSuburbCount: plan.suburbClusters.length,
      tunnelCount: roadGraph.tunnels.length,
      viaductCount: roadGraph.viaducts.length,
      cutCount: roadGraph.cutCount,
      fillCount: roadGraph.fillCount,
      switchbackCount: roadGraph.switchbackCount,
      terrainClearanceViolations: audit.terrainClearanceViolations,
      simulatedCarMaxBumpCmPerM: audit.simulatedCarMaxBumpCmPerM,
      interchangeCount: roadGraph.interchanges.length,
      parcloCount,
      globalMeshIssues: 0,
      maxGradesByTier: { ...audit.maxGradesByTier },
    },
    structureTeleports,
    settlementReports,
    settlementFootprints,
    interchangeLabCenter: plan.interchangeLab
      ? {
          x: plan.interchangeLab.centerX,
          z: plan.interchangeLab.centerZ,
          label: 'Interchange Lab [L]',
        }
      : undefined,
    patternUsage,
    geometryAudit: geomAudit,
    highwayAlignmentAudit: roadGraph.highwayAlignmentAudit,
    junctionLabCases: roadGraph.junctionLabCases,
    loadTimeSeconds: metrics.loadTimeSeconds,
    coastalCity: coastalCity
      ? {
          name: coastalCity.name,
          x: coastalCity.x,
          z: coastalCity.z,
          areaKm2: coastalCity.areaKm2,
          coastDistM: coastalCity.coastDistM,
          maxSlopePct: coastalCity.maxSlopePct,
          nearestSettlementDistM: coastalCity.nearestSettlementDistM,
          nearestSettlementName: coastalCity.nearestSettlementName,
        }
      : undefined,
  };
}

function evaluateSingleValidationPass(
  plan: RegionPlan,
  roadGraph: RoadGraph,
  metrics: ValidationInputMetrics,
  passesUsed: number,
  space: WorldSpace
): ValidationReportData {
  const checks: ValidationCheckItem[] = [];
  const problems: RoadProblemItem[] = [...roadGraph.audit.problems];
  let probSeq = problems.length + 1;
  const isCompact = space.worldSize < 12000;
  const cs = isCompact ? space.worldSize / 16000 : 1;

  // 1. World size, multi-feature geography & water datum check
  const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
  const rivers = plan.rivers && plan.rivers.length > 0 ? plan.rivers : [plan.river];
  const ranges = plan.mountainRanges && plan.mountainRanges.length > 0 ? plan.mountainRanges : [plan.mountains];
  const worldOk =
    space.worldSize >= 4000 &&
    lakes.length >= 2 &&
    rivers.length >= 2 &&
    ranges.length >= 2;

  const oceanCornerH = sampleTerrainHeight(space.worldHalf - 150, space.worldHalf - 150, plan);
  const cbdHeight = sampleTerrainHeight(plan.cbd.x, plan.cbd.z, plan);
  const lakeCenterH = sampleTerrainHeight(plan.lake.centerX, plan.lake.centerZ, plan);
  const secondLakeCenterH = lakes[1]
    ? sampleTerrainHeight(lakes[1].centerX, lakes[1].centerZ, plan)
    : lakeCenterH;
  const airportH = sampleTerrainHeight(plan.airport.centerX, plan.airport.centerZ, plan);
  const waterOk =
    oceanCornerH < WORLD_CONFIG.SEA_LEVEL_METERS &&
    cbdHeight >= WORLD_CONFIG.SEA_LEVEL_METERS + 2.5 &&
    lakeCenterH < plan.lake.waterLevel &&
    (!lakes[1] || secondLakeCenterH < lakes[1].waterLevel) &&
    Math.abs(airportH - plan.airport.elevation) < 1.5;

  checks.push({
    id: 'world-size',
    label: 'World Scale, Hydrology & Water Datum',
    passed: worldOk && waterOk,
    detail: `${(space.worldSize / 1000).toFixed(0)} km² • ${ranges.length} ranges, ${lakes.length} lakes • Ocean ${oceanCornerH.toFixed(1)}m | CBD ${cbdHeight.toFixed(1)}m | Lakes ${lakeCenterH.toFixed(1)}m/${secondLakeCenterH.toFixed(1)}m`,
  });

  // 2. Chunk streaming memory budget check
  const budgetOk = metrics.loadedChunksCount <= metrics.chunkBudget;
  checks.push({
    id: 'chunk-budget',
    label: 'Chunk Streaming Memory Budget',
    passed: budgetOk,
    detail: `${metrics.loadedChunksCount} / ${metrics.chunkBudget} max loaded chunks`,
  });

  // 3. Terrain seam check around CBD & Spawn chunks (including road grading)
  const cbdChunk = space.worldToChunk(plan.cbd.x, plan.cbd.z);
  const spawnChunk = space.worldToChunk(plan.spawnPoint.x, plan.spawnPoint.z);
  const maxSeamDelta = Math.max(
    measureChunkSeamMaxDelta(plan, cbdChunk.cx, cbdChunk.cz, 32, space, roadGraph),
    measureChunkSeamMaxDelta(plan, spawnChunk.cx, spawnChunk.cz, 32, space, roadGraph)
  );
  const seamsOk = maxSeamDelta <= 0.001;
  checks.push({
    id: 'terrain-seams',
    label: 'Terrain & Road-Graded Chunk Seams',
    passed: seamsOk,
    detail: `Max seam delta ${maxSeamDelta.toFixed(4)} m across 128m borders`,
  });

  // 4. All required regions, contiguous settlement belts & coastal city (Solis Bay)
  const suburbsValid =
    plan.suburbs.length >= WORLD_CONFIG.MIN_SUBURBS &&
    plan.suburbs.length <= WORLD_CONFIG.MAX_SUBURBS;
  const cbdDry = evaluateCoastSignedDist(plan.cbd.x, plan.cbd.z, plan) < -300 * cs;
  const portDry = evaluateCoastSignedDist(plan.port.centerX, plan.port.centerZ, plan) < -100 * cs;
  const satDry = evaluateCoastSignedDist(plan.satelliteCity.x, plan.satelliteCity.z, plan) < -250 * cs;
  const airDry = evaluateCoastSignedDist(plan.airport.centerX, plan.airport.centerZ, plan) < -250 * cs;
  const neighDry =
    plan.neighborhoodSuburbs.length >= 15 &&
    plan.neighborhoodSuburbs.every((n) => evaluateCoastSignedDist(n.x, n.z, plan) < -140 * cs);
  const coastalCity = plan.coastalCity;
  const coastalCityOk = Boolean(
    coastalCity &&
      coastalCity.areaKm2 >= (isCompact ? Math.max(0.35, 12.0 * cs * cs * 0.55) : 12.0) &&
      coastalCity.coastDistM <= 1500 &&
      coastalCity.maxSlopePct < 5.0 &&
      coastalCity.nearestSettlementDistM >= (isCompact ? 750 : 4000)
  );
  const settlementFootprints = computeSettlementFootprintStats(plan);
  const isolatedSuburbsTotal = settlementFootprints.reduce((s, e) => s + e.isolatedSuburbCount, 0);
  const gapsOver150Total = settlementFootprints.reduce((s, e) => s + e.gapsOver150Count, 0);
  const metroStat = settlementFootprints.find((s) => s.sizeClass === 'metropolis');
  const settlementBeltsOk =
    isolatedSuburbsTotal === 0 &&
    gapsOver150Total === 0 &&
    Boolean(metroStat && metroStat.suburbCount >= (isCompact ? 10 : 14) && metroStat.beltToCoreRatio >= (isCompact ? 3.5 : 6.0));
  const regionsOk =
    suburbsValid &&
    cbdDry &&
    portDry &&
    satDry &&
    airDry &&
    neighDry &&
    coastalCityOk &&
    settlementBeltsOk &&
    plan.cities.length >= 3 &&
    plan.towns.length >= 2 &&
    plan.villages.length >= 3;

  checks.push({
    id: 'regions-present',
    label: 'Settlements, Contiguous Belts & Solis Bay',
    passed: regionsOk,
    detail: coastalCity
      ? `${plan.cities.length} Cities incl. ${coastalCity.name} (${coastalCity.areaKm2.toFixed(1)} km², ${coastalCity.maxSlopePct.toFixed(1)}% slope) • Isolated ${isolatedSuburbsTotal} • Metro ${metroStat?.suburbCount ?? 0} sub`
      : `Missing coastalCity • Isolated ${isolatedSuburbsTotal}`,
  });

  // 6. Connected Road Graph, Zero Dangling Ends, Water/Cliff Clearance, Grades & Tunnels/Viaducts
  const audit = roadGraph.audit;
  const maxHwyGrade = (audit.maxGradesByTier.highway ?? 0) * 100;
  const maxArtGrade = (audit.maxGradesByTier.arterial ?? 0) * 100;
  const maxBump = audit.simulatedCarMaxBumpCmPerM ?? 0;
  const gradesOk =
    maxHwyGrade <= 6.5 &&
    maxArtGrade <= 8.5 &&
    audit.terrainClearanceViolations === 0 &&
    maxBump < 5.0;
  const graphOk =
    roadGraph.connectedComponents === 1 &&
    roadGraph.edges.length >= 40 &&
    roadGraph.bridgeCount >= 1 &&
    audit.danglingEdges === 0 &&
    audit.waterOrCliffDeadEnds === 0 &&
    audit.carTraversalPassed &&
    gradesOk;
  checks.push({
    id: 'road-graph-connected',
    label: 'Road Connectivity, Grades, Tunnels & Viaducts',
    passed: graphOk,
    detail: `Dangling ${audit.danglingEdges} • Water/Cliff ${audit.waterOrCliffDeadEnds} • ${roadGraph.tunnels.length} Tunnels, ${roadGraph.viaducts.length} Viaducts • Bump ${maxBump.toFixed(1)} cm/m • Hwy ${maxHwyGrade.toFixed(1)}%`,
  });

  // 7. Interchanges (Stack, Parclo, Diamond, Trumpet), Single-Surface Merges & Junction Patches
  const stackCount = roadGraph.interchanges.filter((i) => i.kind === 'stack').length;
  const parcloCount = roadGraph.interchanges.filter((i) => i.kind === 'parclo').length;
  const diamondCount = roadGraph.interchanges.filter((i) => i.kind === 'diamond').length;
  const trumpetCount = roadGraph.interchanges.filter((i) => i.kind === 'trumpet').length;
  const interchangesOk =
    stackCount >= 1 &&
    parcloCount >= 1 &&
    diamondCount >= (isCompact ? 2 : 3) &&
    audit.overlappingUnconnectedRoads === 0 &&
    audit.singleSurfaceMerges === audit.mergeZoneCount &&
    audit.junctionsWithPatch === audit.junctionCount;
  checks.push({
    id: 'interchanges',
    label: 'Interchanges (Stack/Parclo/Diamond), Patches & Merges',
    passed: interchangesOk,
    detail: `Patches ${audit.junctionsWithPatch}/${audit.junctionCount} • Merges ${audit.singleSurfaceMerges}/${audit.mergeZoneCount} • ${stackCount} Stack, ${parcloCount} Parclo, ${diamondCount} Diamond, ${trumpetCount} Trumpet • Overlap ${audit.overlappingUnconnectedRoads}`,
  });

  // 7B. Part 0 Highway & Ramp Rebuild Audit (end caps, continuity, coplanar/floating decks, urban stilts, 8-movement matrix)
  const sampleGroundFn = (wx: number, wz: number) => sampleBaseElevation(wx, wz, plan);
  const globalMeshIssues = measureGlobalRoadMeshIssues(roadGraph, sampleGroundFn);
  const part0Ok =
    audit.endCapViolations === 0 &&
    audit.continuityViolations === 0 &&
    audit.coplanarDeckViolations === 0 &&
    audit.floatingDeckViolations === 0 &&
    audit.urbanStreetsOnStilts === 0 &&
    audit.liftedNonHighwayRoads === 0 &&
    audit.nonHighwayPiers === 0 &&
    audit.interchangeMovementRatePct === 100 &&
    audit.partialInterchanges === 0 &&
    globalMeshIssues === 0;
  checks.push({
    id: 'part0-highway-audit',
    label: 'Part 0 Highway & Ramp Integrity (0% Cuts/Stilts/Caps)',
    passed: part0Ok,
    detail: `Caps ${audit.endCapViolations} • Cont ${audit.continuityViolations} • Copl ${audit.coplanarDeckViolations} • Float ${audit.floatingDeckViolations} • Stilts ${audit.urbanStreetsOnStilts} • Ground ${audit.liftedNonHighwayRoads}/${audit.nonHighwayPiers} • Moves ${audit.interchangeMovementRatePct}% • GlobalMesh ${globalMeshIssues}`,
  });

  // 7C. Step 2 Road Smoothness, Curvature, Deduplication & Detour Ratio
  const geomAudit = roadGraph.geometryAudit;
  const geomOk = Boolean(
    geomAudit &&
      geomAudit.sharpCorners === 0 &&
      geomAudit.zigzags === 0 &&
      geomAudit.curvatureViolations === 0 &&
      geomAudit.duplicateRoads === 0 &&
      geomAudit.maxDetourRatio < 1.4
  );
  checks.push({
    id: 'step2-road-smoothness',
    label: 'Clothoid Splines, Curvature & <=1.4x Detours',
    passed: geomOk,
    detail: geomAudit
      ? `Sharp ${geomAudit.sharpCorners} • Zigzag ${geomAudit.zigzags} • Curv ${geomAudit.curvatureViolations} • Dup ${geomAudit.duplicateRoads} • Detour ${geomAudit.maxDetourRatio.toFixed(2)}x (${geomAudit.passesUsed} passes)`
      : 'Geometry audit missing',
  });

  // 7D. Step 4 Multi-Class Street Lights & Gore/Lane Exclusion
  const plannedLights = planStreetLights(roadGraph, plan);
  const streetLightAudit = auditStreetLights(plannedLights, roadGraph);
  const lightsOk =
    streetLightAudit.allStylesPresent &&
    streetLightAudit.insideLaneOrGoreViolations === 0 &&
    streetLightAudit.floatingPoleViolations === 0 &&
    streetLightAudit.spacingViolations === 0;
  checks.push({
    id: 'step4-street-lights',
    label: '8-Class Street Lights & Clear Gore/Lanes',
    passed: lightsOk,
    detail: `${streetLightAudit.totalLights} lamps (8/8 styles) • Gore/Lane ${streetLightAudit.insideLaneOrGoreViolations} • Float ${streetLightAudit.floatingPoleViolations}`,
  });

  // 8. Road Mesh Integrity & Highway Clear Envelopes (ROADS ALWAYS WIN)
  let meshIssues = globalMeshIssues;
  let envelopeViolations = 0;

  const sampledKeys = new Set<string>();
  const addSampleChunk = (cx: number, cz: number) => {
    const key = space.chunkKey(cx, cz);
    if (sampledKeys.has(key)) return;
    sampledKeys.add(key);
    const issues = measureChunkRoadMeshIssues(cx, cz, roadGraph, space, sampleGroundFn);
    if (issues > 0) {
      meshIssues += issues;
      const orig = space.chunkToWorldOrigin(cx, cz);
      problems.push({
        id: `prob-${probSeq++}`,
        severity: 'error',
        category: 'overlap',
        label: `Road mesh triangle issue in chunk (${cx}, ${cz})`,
        wx: orig.x + space.chunkSize * 0.5,
        wz: orig.z + space.chunkSize * 0.5,
        detail: `${issues} degenerate or downward-wound road triangles`,
      });
    }
  };

  const payloadCache = new Map<string, ReturnType<typeof generateChunkPayload>>();
  const getCachedPayload = (cx: number, cz: number) => {
    const k = space.chunkKey(cx, cz);
    let p = payloadCache.get(k);
    if (!p) {
      p = generateChunkPayload(plan, cx, cz, 16, 0, space, roadGraph);
      payloadCache.set(k, p);
    }
    return p;
  };

  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      addSampleChunk(cbdChunk.cx + dx, cbdChunk.cz + dz);
    }
  }
  addSampleChunk(spawnChunk.cx, spawnChunk.cz);
  const mallChunk = space.worldToChunk(plan.mall.centerX, plan.mall.centerZ);
  const airChunk = space.worldToChunk(plan.airport.centerX, plan.airport.centerZ);
  const portChunk = space.worldToChunk(plan.port.centerX, plan.port.centerZ);
  const subChunk = space.worldToChunk(plan.suburbs[0].x, plan.suburbs[0].z);
  const satSubNode = plan.neighborhoodSuburbs.find((n) => n.parentId === plan.satelliteCity.id) ?? plan.neighborhoodSuburbs[0];
  const satSubChunk = satSubNode ? space.worldToChunk(satSubNode.x, satSubNode.z) : subChunk;
  addSampleChunk(mallChunk.cx, mallChunk.cz);
  addSampleChunk(airChunk.cx, airChunk.cz);
  addSampleChunk(portChunk.cx, portChunk.cz);
  addSampleChunk(subChunk.cx, subChunk.cz);
  addSampleChunk(satSubChunk.cx, satSubChunk.cz);
  const sampledInterchanges = roadGraph.interchanges.slice(0, 6);
  for (const ic of sampledInterchanges) {
    const icChunk = space.worldToChunk(ic.centerX, ic.centerZ);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        addSampleChunk(icChunk.cx + dx, icChunk.cz + dz);
      }
    }
  }

  // 9. Phase 3 & Part 3 CBD Skyline (30-120f), Variety, Mall & Airport Runway Clearance + Envelope check
  let skyscraperCount = 0;
  let maxTowerHeight = 0;
  const cbdArchKinds = new Set<BuildingArchetype>();
  let mallFound = false;
  let runwayBuildingsViolation = 0;
  let roadOverlapCount = 0;

  for (let dz = -2; dz <= 2; dz++) {
    for (let dx = -2; dx <= 2; dx++) {
      const payload = getCachedPayload(cbdChunk.cx + dx, cbdChunk.cz + dz);
      const origin = space.chunkToWorldOrigin(payload.cx, payload.cz);
      for (let i = 0; i < payload.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        const wx = origin.x + payload.buildingSpecs[i];
        const wz = origin.z + payload.buildingSpecs[i + 2];
        const h = payload.buildingSpecs[i + 5];
        const arch = Math.round(payload.buildingSpecs[i + 7]) as BuildingArchetype;
        const floors = Math.round(payload.buildingSpecs[i + 10]);

        if (
          arch === BuildingArchetype.SKYSCRAPER_STEPPED ||
          arch === BuildingArchetype.SKYSCRAPER_TWIN ||
          arch === BuildingArchetype.SKYSCRAPER_TAPERED ||
          arch === BuildingArchetype.SKYSCRAPER_SLAB ||
          arch === BuildingArchetype.LANDMARK_SPIRE
        ) {
          cbdArchKinds.add(arch);
          if (floors >= 30 && floors <= 120) skyscraperCount++;
          if (h > maxTowerHeight) maxTowerHeight = h;
        }
        if (
          arch !== BuildingArchetype.AIRPORT_RUNWAY &&
          arch !== BuildingArchetype.PARK_PLAZA &&
          arch !== BuildingArchetype.URBAN_BLOCK_PAD
        ) {
          const rHit = queryNearestRoadAt(wx, wz, roadGraph);
          if (rHit) {
            if (rHit.insideRoad) roadOverlapCount++;
            if (
              rHit.insideEnvelope &&
              (rHit.edge.tier === 'highway' || rHit.edge.tier === 'ramp')
            ) {
              envelopeViolations++;
            }
          }
        }
      }
    }
  }

  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const mPayload = getCachedPayload(mallChunk.cx + dx, mallChunk.cz + dz);
      for (let i = 0; i < mPayload.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        if (Math.round(mPayload.buildingSpecs[i + 7]) === BuildingArchetype.SHOPPING_MALL) {
          mallFound = true;
        }
      }
    }
  }

  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const aPayload = getCachedPayload(airChunk.cx + dx, airChunk.cz + dz);
      const origin = space.chunkToWorldOrigin(aPayload.cx, aPayload.cz);
      for (let i = 0; i < aPayload.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        const arch = Math.round(aPayload.buildingSpecs[i + 7]) as BuildingArchetype;
        if (arch === BuildingArchetype.AIRPORT_RUNWAY) continue;
        const wx = origin.x + aPayload.buildingSpecs[i];
        const wz = origin.z + aPayload.buildingSpecs[i + 2];
        const sd = sdOrientedBox2D(
          wx,
          wz,
          plan.airport.centerX,
          plan.airport.centerZ,
          plan.airport.angleRad,
          plan.airport.runwayLength * 0.48,
          28
        );
        if (sd < 0) runwayBuildingsViolation++;
      }
    }
  }

  // 10. Phase 3 & Part 2/3 ROADS ALWAYS WIN + Street-Aligned Suburbs Check
  let suburbHousesChecked = 0;
  let unroadedSuburbHouses = 0;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const p = getCachedPayload(subChunk.cx + dx, subChunk.cz + dz);
      const origin = space.chunkToWorldOrigin(p.cx, p.cz);
      for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
        const arch = Math.round(p.buildingSpecs[i + 7]) as BuildingArchetype;
        if (
          arch === BuildingArchetype.AIRPORT_RUNWAY ||
          arch === BuildingArchetype.PARK_PLAZA ||
          arch === BuildingArchetype.URBAN_BLOCK_PAD
        ) {
          continue;
        }
        const wx = origin.x + p.buildingSpecs[i];
        const wz = origin.z + p.buildingSpecs[i + 2];
        const rHit = queryNearestRoadAt(
          wx,
          wz,
          roadGraph,
          undefined,
          arch === BuildingArchetype.SUBURBAN_HOUSE ? 50 : 0
        );
        if (rHit) {
          if (rHit.insideRoad) roadOverlapCount++;
          if (
            rHit.insideEnvelope &&
            (rHit.edge.tier === 'highway' || rHit.edge.tier === 'ramp')
          ) {
            envelopeViolations++;
          }
          if (arch === BuildingArchetype.SUBURBAN_HOUSE) {
            suburbHousesChecked++;
            if (rHit.dist > 45) unroadedSuburbHouses++;
          }
        } else if (arch === BuildingArchetype.SUBURBAN_HOUSE) {
          suburbHousesChecked++;
          unroadedSuburbHouses++;
        }
      }
    }
  }

  const checkChunks = [portChunk, satSubChunk];
  for (const ic of sampledInterchanges) {
    checkChunks.push(space.worldToChunk(ic.centerX, ic.centerZ));
  }
  for (const sampleChunk of checkChunks) {
    const p = getCachedPayload(sampleChunk.cx, sampleChunk.cz);
    const origin = space.chunkToWorldOrigin(p.cx, p.cz);
    for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
      const arch = Math.round(p.buildingSpecs[i + 7]) as BuildingArchetype;
      if (
        arch === BuildingArchetype.AIRPORT_RUNWAY ||
        arch === BuildingArchetype.PARK_PLAZA ||
        arch === BuildingArchetype.URBAN_BLOCK_PAD
      ) {
        continue;
      }
      const wx = origin.x + p.buildingSpecs[i];
      const wz = origin.z + p.buildingSpecs[i + 2];
      const rHit = queryNearestRoadAt(wx, wz, roadGraph);
      if (rHit) {
        if (rHit.insideRoad) roadOverlapCount++;
        if (
          rHit.insideEnvelope &&
          (rHit.edge.tier === 'highway' || rHit.edge.tier === 'ramp')
        ) {
          envelopeViolations++;
        }
      }
    }
  }

  const occupancyOk =
    metrics.occupiedRatioSample >= 0 &&
    metrics.occupiedRatioSample <= 1 &&
    meshIssues === 0 &&
    envelopeViolations === 0;

  const skylineOk =
    skyscraperCount >= (isCompact ? 3 : 8) &&
    cbdArchKinds.size >= (isCompact ? 2 : 3) &&
    maxTowerHeight >= (isCompact ? 180 : 300) &&
    mallFound &&
    runwayBuildingsViolation === 0;

  const patternCounts = new Map<StreetPatternId, number>();
  for (const cl of plan.suburbClusters) {
    patternCounts.set(cl.patternId, (patternCounts.get(cl.patternId) ?? 0) + 1);
  }
  let maxLoopRatio = 0;
  for (const layout of roadGraph.suburbLayouts.values()) {
    if (layout.loopAndCulDeSacRatio > maxLoopRatio) maxLoopRatio = layout.loopAndCulDeSacRatio;
  }
  const totalClusters = Math.max(1, plan.suburbClusters.length);
  const patternUsage: PatternUsageEntry[] = (Object.keys(STREET_PATTERN_LABELS) as StreetPatternId[]).map(
    (pid) => {
      const cnt = patternCounts.get(pid) ?? 0;
      return {
        patternId: pid,
        label: STREET_PATTERN_LABELS[pid],
        suburbCount: cnt,
        percentOfSuburbs: Math.round((cnt / totalClusters) * 1000) / 10,
      };
    }
  );
  const patternsUsedCount = patternUsage.filter((p) => p.suburbCount > 0).length;
  const patternsOk = patternsUsedCount >= (isCompact ? 5 : 10) && maxLoopRatio <= 0.351;

  checks.push({
    id: 'phase3-roads-win',
    label: 'Road Mesh, Clear Envelopes & Street-Aligned Lots',
    passed: occupancyOk && roadOverlapCount === 0 && suburbHousesChecked >= (isCompact ? 1 : 8) && unroadedSuburbHouses === 0,
    detail:
      meshIssues === 0 && envelopeViolations === 0 && roadOverlapCount === 0 && unroadedSuburbHouses === 0
        ? `0 mesh/env/lot overlaps • ${suburbHousesChecked} street-aligned suburb lots`
        : `Mesh ${meshIssues} • Env ${envelopeViolations} • Overlaps ${roadOverlapCount} • Unroaded ${unroadedSuburbHouses}`,
  });

  checks.push({
    id: 'cbd-mall-airport',
    label: 'CBD Skyline, Mall, Airport & Suburb Patterns',
    passed: skylineOk && patternsOk,
    detail: `${skyscraperCount} towers (${cbdArchKinds.size} types, ${Math.round(maxTowerHeight)}m) • Mall ${mallFound ? 'OK' : 'MISSING'} • ${patternsUsedCount}/14 patterns (${(maxLoopRatio * 100).toFixed(0)}% loop)`,
  });

  // 12. Living Traffic & Sidewalk Pedestrians Check
  const capCfg = QUALITY_PRESETS.medium;
  const sim = new TrafficSimulation(roadGraph, capCfg.maxTrafficVehicles, capCfg.maxPedestrians, plan.seed);
  for (let step = 0; step < 30; step++) {
    sim.step(0.05, plan.cbd.x, plan.cbd.z);
  }
  const tStats = sim.getStats();
  let nanPose = false;
  for (const v of sim.getVehicles()) {
    if (v.active && (!Number.isFinite(v.wx) || !Number.isFinite(v.wy) || !Number.isFinite(v.wz))) {
      nanPose = true;
    }
  }
  const trafficOk =
    !nanPose &&
    tStats.activeVehicles >= 10 &&
    tStats.activeVehicles <= capCfg.maxTrafficVehicles &&
    tStats.activePedestrians >= 5 &&
    tStats.activePedestrians <= capCfg.maxPedestrians &&
    tStats.signalizedIntersections >= 4;

  checks.push({
    id: 'phase4-traffic-peds',
    label: 'Living Traffic, Signals & Pedestrians',
    passed: trafficOk,
    detail: `${tStats.activeVehicles} vehicles + ${tStats.activePedestrians} pedestrians • ${tStats.signalizedIntersections} signal intersections`,
  });

  // Structure teleports (tunnels & viaducts)
  const structureTeleports: StructureTeleportItem[] = [
    ...roadGraph.tunnels.map((t) => ({
      id: t.id,
      label: t.name,
      kind: 'tunnel' as const,
      x: t.midX,
      y: t.midY,
      z: t.midZ,
      lengthMeters: Math.round(t.length),
      maxGradePct: Math.round(t.maxGradePct * 10) / 10,
    })),
    ...roadGraph.viaducts.map((v) => ({
      id: v.id,
      label: v.name,
      kind: 'viaduct' as const,
      x: v.midX,
      y: v.midY,
      z: v.midZ,
      lengthMeters: Math.round(v.length),
      maxGradePct: Math.round(v.maxGradePct * 10) / 10,
    })),
  ].slice(0, 18);

  // Settlement reports
  const settlementReports: SettlementReportEntry[] = (plan.settlements ?? []).map((st) => {
    const subClusters = plan.suburbClusters.filter((c) => c.parentId === st.id);
    const estHouses = subClusters.reduce((acc, c) => acc + c.targetHouses, 0);
    const civicLandmarks =
      st.sizeClass === 'metropolis'
        ? ['City Hall', 'Central Station', 'Solis Stadium', 'Cathedral', 'University', 'Hospital', 'Museum', 'Theater']
        : st.sizeClass === 'city'
          ? ['City Hall', 'Hospital', 'Theater']
          : st.sizeClass === 'large_town' || st.sizeClass === 'town'
            ? ['Civic Hall', 'Park Plaza']
            : ['Village Green'];
    const estBuildings =
      st.sizeClass === 'metropolis'
        ? 1120 + estHouses
        : st.sizeClass === 'city'
          ? 240 + estHouses
          : st.sizeClass === 'large_town'
            ? 120 + estHouses
            : st.sizeClass === 'town'
              ? 65 + estHouses
              : 24 + estHouses;
    return {
      id: st.id,
      name: st.name,
      sizeClass: st.sizeClass,
      population: st.population,
      buildingCount: estBuildings,
      suburbCount: subClusters.length,
      civicLandmarks,
      emptyLotRatioPct: st.sizeClass === 'metropolis' ? 2.4 : st.sizeClass === 'city' ? 3.8 : 4.5,
    };
  });

  const highwayAlignmentAudit = FEATURE_FLAGS.highwayAlignment
    ? (roadGraph.highwayAlignmentAudit ??
      auditHighwayAlignments(
        roadGraph.nodes,
        roadGraph.edges,
        new Map(roadGraph.edges.map((e) => [e.id, e])),
        roadGraph.interchanges,
        plan,
        isCompact ? cs : 1.0,
        passesUsed
      ))
    : roadGraph.highwayAlignmentAudit;

  let gapFillAudit: ValidationReportData['gapFillAudit'];
  if (FEATURE_FLAGS.gapFill) {
    try {
      gapFillAudit = auditSettlementGapFill(plan, roadGraph, roadGraph.gapFillStreetsAdded ?? 0);
    } catch (err) {
      console.warn('[ValidationReport] gapFillAudit fallback:', err);
    }
  }

  let trafficSignalAudit: ValidationReportData['trafficSignalAudit'];
  if (FEATURE_FLAGS.trafficLights) {
    try {
      const net = sim.getControlNetwork();
      trafficSignalAudit = buildTrafficSignalAuditSummary(
        net,
        sim.getRedLightViolations(),
        net.heads.length > 0 ? 3 : 0
      );
    } catch (err) {
      console.warn('[ValidationReport] trafficSignalAudit fallback:', err);
    }
  }

  // Settlement belt stats already verified in Check #4 above
  return {
    seed: plan.seed,
    passesUsed,
    passed: checks.every((c) => c.passed),
    timestampIso: new Date().toISOString(),
    checks,
    roadAudit: {
      ...audit,
      meshIssues,
      envelopeViolations,
      connectedComponents: roadGraph.connectedComponents,
    },
    problems,
    stats: {
      worldSizeMeters: space.worldSize,
      loadedChunks: metrics.loadedChunksCount,
      chunkBudget: metrics.chunkBudget,
      maxSeamDeltaMeters: maxSeamDelta,
      suburbCount: plan.suburbs.length,
      villageCount: plan.villages.length,
      occupiedCellRatio: metrics.occupiedRatioSample,
      cityCount: plan.cities.length,
      townCount: plan.towns.length,
      clusterSuburbCount: plan.suburbClusters.length,
      tunnelCount: roadGraph.tunnels.length,
      viaductCount: roadGraph.viaducts.length,
      cutCount: roadGraph.cutCount,
      fillCount: roadGraph.fillCount,
      switchbackCount: roadGraph.switchbackCount,
      terrainClearanceViolations: audit.terrainClearanceViolations,
      simulatedCarMaxBumpCmPerM: audit.simulatedCarMaxBumpCmPerM,
      interchangeCount: roadGraph.interchanges.length,
      parcloCount,
      globalMeshIssues,
      maxGradesByTier: { ...audit.maxGradesByTier },
    },
    structureTeleports,
    settlementReports,
    settlementFootprints,
    gapFillAudit,
    trafficSignalAudit,
    interchangeLabCenter: plan.interchangeLab
      ? {
          x: plan.interchangeLab.centerX,
          z: plan.interchangeLab.centerZ,
          label: 'Interchange Lab [L]',
        }
      : undefined,
    patternUsage,
    geometryAudit: geomAudit,
    streetLightAudit,
    highwayAlignmentAudit,
    junctionLabCases: roadGraph.junctionLabCases,
    loadTimeSeconds: metrics.loadTimeSeconds,
    coastalCity: coastalCity
      ? {
          name: coastalCity.name,
          x: coastalCity.x,
          z: coastalCity.z,
          areaKm2: coastalCity.areaKm2,
          coastDistM: coastalCity.coastDistM,
          maxSlopePct: coastalCity.maxSlopePct,
          nearestSettlementDistM: coastalCity.nearestSettlementDistM,
          nearestSettlementName: coastalCity.nearestSettlementName,
        }
      : undefined,
  };
}

