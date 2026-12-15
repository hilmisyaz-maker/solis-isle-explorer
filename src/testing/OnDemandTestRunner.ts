import { BuildingArchetype, PACKED_BUILDING_STRIDE } from '../city/BuildingTypes';
import { collectSkylineLandmarkSpecs } from '../city/LotPlanner';
import { auditSettlementGapFill } from '../city/SettlementGapFiller';
import { WORLD_CONFIG } from '../config/WorldConfig';
import { EventBus } from '../core/EventBus';
import { ChunkOccupancyGrid, OccupancyCell } from '../core/OccupancyGrid';
import { WorldSpace } from '../core/WorldSpace';
import { evaluateEdgeCrossSectionAtS } from '../roads/RoadGeometryMath';
import { evaluateEdgeAtS, queryNearestRoadAt } from '../roads/RoadGraph';
import { buildGlobalCorridorSpecs, measureChunkRoadMeshIssues, measureGlobalRoadMeshIssues } from '../roads/RoadMeshBuilder';
import { buildTrafficSignalAuditSummary } from '../traffic/TrafficSignalSystem';
import { TrafficSimulation, getEdgeLaneOffset, getEdgeSpeedLimit, sampleEdgePoseAtS } from '../traffic/TrafficSimulation';
import { generateChunkPayload } from '../world/ChunkData';
import { classifyLandUseZone } from '../world/DensityAndZoning';
import { buildOverviewMapRaster } from '../world/OverviewMapData';
import { computeSettlementFootprintStats, evaluateCoastSignedDist } from '../world/RegionPlan';
import { sampleBaseElevation, sampleRiverAt, sampleTerrainHeight } from '../world/TerrainGenerator';
import { measureChunkSeamMaxDelta } from '../world/ValidationReport';
import { getCompactTestFixture } from './TestWorldFixture';

export interface OnDemandFailure {
  suite: string;
  name: string;
  expected: string;
  actual: string;
}

export interface OnDemandSuiteResult {
  index: number;
  label: string;
  status: 'passed' | 'failed' | 'timeout';
  passed: number;
  total: number;
  durationSec: string;
  timeoutFunction?: string;
  failures: OnDemandFailure[];
}

export interface OnDemandTestRunSummary {
  passed: number;
  failed: number;
  timedOut: number;
  totalDurationMs: number;
  suites: OnDemandSuiteResult[];
  failures: OnDemandFailure[];
  summaryLine: string;
}

const SUITE_TIMEOUT_MS = 30_000;
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

function checkEq<T>(actual: T, expected: T, msg: string) {
  if (actual !== expected) {
    throw { expected: String(expected), actual: String(actual), message: msg };
  }
}

function checkOk(cond: unknown, expected: string, actual: string) {
  if (!cond) {
    throw { expected, actual, message: `${expected} (got ${actual})` };
  }
}

export async function runAllTestSuitesOnDemand(
  onProgress?: (line: string) => void
): Promise<OnDemandTestRunSummary> {
  const tAll = performance.now();
  const fixture = getCompactTestFixture(WORLD_CONFIG.DEFAULT_SEED);
  const sampleGround = (wx: number, wz: number) => sampleBaseElevation(wx, wz, fixture.plan);

  const suiteDefs: Array<{
    label: string;
    checks: Array<{ name: string; fn: () => void | Promise<void> }>;
  }> = [
    {
      label: 'world_terrain',
      checks: [
        {
          name: 'WorldSpace conversions',
          fn: () => {
            const bus = new EventBus();
            const sp = new WorldSpace(bus, fixture.worldSize);
            const r = sp.worldToRender(6420, 18, -5180);
            const rt = sp.renderToWorld(r.x, r.y, r.z);
            checkOk(Math.hypot(rt.x - 6420, rt.z + 5180) < 1e-4, '<1e-4', `${Math.hypot(rt.x - 6420, rt.z + 5180)}`);
          },
        },
        {
          name: 'OccupancyGrid ROADS ALWAYS WIN',
          fn: () => {
            const grid = new ChunkOccupancyGrid(0, 0);
            grid.writeCell(10, 10, OccupancyCell.BUILDING);
            checkEq(grid.writeCell(10, 10, OccupancyCell.VEGETATION), false, 'veg blocked');
            checkEq(grid.writeCell(10, 10, OccupancyCell.ROAD), true, 'road wins');
          },
        },
        {
          name: 'RegionPlan & 0m seams',
          fn: () => {
            checkEq(fixture.validation.valid, true, 'plan valid');
            const cbdH = sampleTerrainHeight(fixture.plan.cbd.x, fixture.plan.cbd.z, fixture.plan);
            checkOk(cbdH >= 4 && cbdH <= 14, '4..14m', `${cbdH.toFixed(1)}m`);
            checkEq(classifyLandUseZone(fixture.plan.cbd.x, fixture.plan.cbd.z, fixture.plan).zone, 'cbd', 'cbd zone');
            checkOk(evaluateCoastSignedDist(fixture.plan.cbd.x, fixture.plan.cbd.z, fixture.plan) < -75, '<-75', 'coast');
            const c = fixture.space.worldToChunk(fixture.plan.cbd.x, fixture.plan.cbd.z);
            checkEq(measureChunkSeamMaxDelta(fixture.plan, c.cx, c.cz, 32, fixture.space, fixture.roadGraph), 0, '0m seam');
            checkEq(buildOverviewMapRaster(fixture.plan, 64).size, 64, 'overview raster');
          },
        },
      ],
    },
    {
      label: 'roads_junctions',
      checks: [
        {
          name: 'RoadGraph connectivity & bridge clearance',
          fn: () => {
            checkEq(fixture.roadGraph.connectedComponents, 1, '1 component');
            checkEq(fixture.roadGraph.audit.danglingEdges, 0, '0 dangling');
            checkEq(fixture.roadGraph.audit.overlappingUnconnectedRoads, 0, '0 overlaps');
            const br = fixture.roadGraph.edges.find((e) => e.samples.some((s) => s.isBridge));
            checkOk(Boolean(br), 'bridge edge present', 'none');
            if (br) {
              for (const s of br.samples) {
                if (!s.isBridge) continue;
                const rv = sampleRiverAt(s.x, s.z, fixture.plan);
                if (rv.dist < rv.width) checkOk(s.y > rv.waterElevation + 2.5, '>water+2.5m', `${s.y.toFixed(1)}m`);
              }
            }
          },
        },
        {
          name: 'Highway & interchange audit (all 0)',
          fn: () => {
            const a = fixture.roadGraph.audit;
            checkEq(a.endCapViolations, 0, 'endCaps');
            checkEq(a.continuityViolations, 0, 'continuity');
            checkEq(a.coplanarDeckViolations, 0, 'coplanar');
            checkEq(a.floatingDeckViolations, 0, 'floating');
            checkEq(a.urbanStreetsOnStilts, 0, 'stilts');
            checkEq(a.liftedNonHighwayRoads, 0, 'liftedNonHighway');
            checkEq(a.nonHighwayPiers, 0, 'nonHighwayPiers');
            checkEq(a.partialInterchanges, 0, 'partial');
            checkEq(a.interchangeMovementRatePct, 100, 'movements 100%');
            checkOk((a.maxGradesByTier.highway ?? 0) <= 0.06, '<=6%', `${((a.maxGradesByTier.highway ?? 0) * 100).toFixed(2)}%`);
            const hwa = fixture.roadGraph.highwayAlignmentAudit;
            if (hwa) {
              checkEq(hwa.sharpCorners, 0, 'hw sharpCorners');
              checkEq(hwa.joinErrors, 0, 'hw joinErrors');
              checkEq(hwa.illegalHighwayEnds, 0, 'hw illegalEnds');
              checkEq(hwa.corridorOverlaps, 0, 'hw corridorOverlaps');
              checkEq(hwa.carSimFailures, 0, 'hw carSimFailures');
            }
          },
        },
        {
          name: 'Merge cross-sections & corridor meshes',
          fn: () => {
            const merged = fixture.roadGraph.edges.filter((e) => e.mergeZones.length > 0);
            checkOk(merged.length >= 2, '>=2 merged edges', `${merged.length}`);
            const mz = merged[0].mergeZones[0];
            const xs = evaluateEdgeCrossSectionAtS(merged[0], mz.noseS);
            checkOk((mz.side === 1 ? xs.rightExtra : xs.leftExtra) >= mz.auxWidth * 0.9, '>=0.9*auxWidth', 'narrow');
            checkOk(Number.isFinite(evaluateEdgeAtS(merged[0], mz.noseS).y), 'finite nose', 'NaN');
            checkOk(buildGlobalCorridorSpecs(fixture.roadGraph, sampleGround).length >= 10, '>=10 specs', 'few');
            checkEq(measureGlobalRoadMeshIssues(fixture.roadGraph, sampleGround), 0, '0 global mesh issues');
          },
        },
      ],
    },
    {
      label: 'city_skyline',
      checks: [
        {
          name: 'CBD skyline & road win',
          fn: () => {
            const c = fixture.space.worldToChunk(fixture.plan.cbd.x, fixture.plan.cbd.z);
            let tall = 0;
            for (let dz = -2; dz <= 2; dz++) {
              for (let dx = -2; dx <= 2; dx++) {
                const p = generateChunkPayload(fixture.plan, c.cx + dx, c.cz + dz, 16, 16, fixture.space, fixture.roadGraph);
                const org = fixture.space.chunkToWorldOrigin(p.cx, p.cz);
                for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
                  const a = Math.round(p.buildingSpecs[i + 7]) as BuildingArchetype;
                  const fl = Math.round(p.buildingSpecs[i + 10]);
                  if (a <= BuildingArchetype.LANDMARK_SPIRE && fl >= 30) tall++;
                  if (a !== BuildingArchetype.PARK_PLAZA && a !== BuildingArchetype.URBAN_BLOCK_PAD) {
                    const hit = queryNearestRoadAt(org.x + p.buildingSpecs[i], org.z + p.buildingSpecs[i + 2], fixture.roadGraph);
                    if (hit) checkEq(hit.insideRoad, false, 'no road overlap');
                  }
                }
              }
            }
            checkOk(tall >= 6, '>=6 tall towers', `${tall}`);
          },
        },
        {
          name: 'Mall, Port, Airport & Impostors',
          fn: () => {
            const mc = fixture.space.worldToChunk(fixture.plan.mall.centerX, fixture.plan.mall.centerZ);
            let mall = false;
            for (let dz = -1; dz <= 1; dz++) {
              for (let dx = -1; dx <= 1; dx++) {
                const p = generateChunkPayload(fixture.plan, mc.cx + dx, mc.cz + dz, 16, 0, fixture.space, fixture.roadGraph);
                for (let i = 0; i < p.buildingSpecs.length; i += PACKED_BUILDING_STRIDE) {
                  if (Math.round(p.buildingSpecs[i + 7]) === BuildingArchetype.SHOPPING_MALL) mall = true;
                }
              }
            }
            checkEq(mall, true, 'SHOPPING_MALL found');
            const specs = collectSkylineLandmarkSpecs(fixture.plan, fixture.roadGraph, fixture.space);
            checkOk(specs.length >= 60, '>=60 impostors', `${specs.length}`);
          },
        },
      ],
    },
    {
      label: 'suburbs_belts',
      checks: [
        {
          name: 'Street-aligned suburbs & settlement belts',
          fn: () => {
            const stats = computeSettlementFootprintStats(fixture.plan);
            checkOk(stats.length >= 6, '>=6 settlements', `${stats.length}`);
            for (const st of stats) {
              checkEq(st.isolatedSuburbCount, 0, `${st.name} isolated suburbs`);
              checkEq(st.gapsOver150Count, 0, `${st.name} belt gaps`);
            }
            const sub = fixture.plan.suburbs[0];
            const sc = fixture.space.worldToChunk(sub.x, sub.z);
            const p = generateChunkPayload(fixture.plan, sc.cx, sc.cz, 16, 0, fixture.space, fixture.roadGraph);
            checkEq(measureChunkRoadMeshIssues(sc.cx, sc.cz, fixture.roadGraph, fixture.space, sampleGround), 0, 'suburb road mesh');
            checkOk(p.buildingSpecs.length >= 0, 'chunk payload built', 'err');
            const gf = auditSettlementGapFill(fixture.plan, fixture.roadGraph, fixture.roadGraph.gapFillStreetsAdded ?? 0);
            checkOk(gf.minCoveragePct >= 92, '>=92% coverage', `${gf.minCoveragePct}%`);
            checkEq(gf.totalEmptyGapCount, 0, '0 empty urban gaps');
            checkEq(gf.corridorOverlaps, 0, '0 corridor overlaps');
          },
        },
      ],
    },
    {
      label: 'traffic_signals',
      checks: [
        {
          name: 'Right-hand lanes, signal safety & finite simulation',
          fn: () => {
            const art = fixture.roadGraph.edges.find((e) => e.tier === 'arterial' && !e.oneWay && e.totalLength > 80)!;
            checkOk(getEdgeLaneOffset(art, 1, 0) > 0, '>0', `${getEdgeLaneOffset(art, 1, 0)}`);
            const hwy = fixture.roadGraph.edges.find((e) => e.tier === 'highway' && !e.oneWay)!;
            checkOk(getEdgeSpeedLimit(hwy) > getEdgeSpeedLimit(art), 'hwy faster', 'not faster');
            const pose = { wx: 0, wy: 0, wz: 0, yawRad: 0, pitchRad: 0 };
            sampleEdgePoseAtS(art, art.totalLength * 0.5, 0, 1, pose);
            checkOk(Number.isFinite(pose.wx) && Number.isFinite(pose.wy), 'finite pose', 'NaN');

            const sim = new TrafficSimulation(fixture.roadGraph, 75, 45, WORLD_CONFIG.DEFAULT_SEED);
            for (let i = 0; i < 60; i++) sim.step(0.05, fixture.plan.cbd.x, fixture.plan.cbd.z);
            const a = sim.getAxisPhase('A');
            const b = sim.getAxisPhase('B');
            checkOk(!(a === 'green' && b === 'green'), 'no green conflict', `${a}/${b}`);
            checkOk(sim.getStats().activeVehicles >= 10, '>=10 vehicles', `${sim.getStats().activeVehicles}`);
            const net = sim.getControlNetwork();
            const ts = buildTrafficSignalAuditSummary(net, sim.getRedLightViolations(), 3);
            checkEq(ts.headsInsideLanes, 0, '0 headsInsideLanes');
            checkEq(ts.redLightViolations, 0, '0 redLightViolations');
            checkOk(ts.rampTerminalsSignalized >= 1, '>=1 ramp terminal signal', `${ts.rampTerminalsSignalized}`);
            checkEq(ts.passed, true, 'traffic signals pass');
          },
        },
      ],
    },
    {
      label: 'coastal_lights_validation',
      checks: [
        {
          name: 'Solis Bay, road smoothness & 8-class street lights',
          fn: () => {
            const cc = fixture.plan.coastalCity!;
            checkOk(Boolean(cc), 'coastalCity present', 'missing');
            checkOk(cc.maxSlopePct < 5.0, '<5% slope', `${cc.maxSlopePct.toFixed(2)}%`);
            const ga = fixture.roadGraph.geometryAudit!;
            checkEq(ga.sharpCorners, 0, 'sharpCorners');
            checkEq(ga.zigzags, 0, 'zigzags');
            checkEq(ga.curvatureViolations, 0, 'curvatureViolations');
            checkEq(ga.duplicateRoads, 0, 'duplicateRoads');
            checkOk(ga.maxDetourRatio < 1.4, '<1.4 detour', `${ga.maxDetourRatio.toFixed(3)}`);
            checkEq(fixture.lightAudit.allStylesPresent, true, '8/8 light styles');
            checkEq(fixture.lightAudit.insideLaneOrGoreViolations, 0, 'gore/lane lights');
            checkEq(fixture.lightAudit.floatingPoleViolations, 0, 'floating poles');
          },
        },
        {
          name: '12/12 Full ValidationReport',
          fn: () => {
            const val = fixture.getValidationReport();
            const failed = val.report.checks.filter((c) => !c.passed).map((c) => c.label);
            checkEq(val.report.passed, true, `checks failed: ${failed.join(', ')}`);
          },
        },
      ],
    },
  ];

  const suites: OnDemandSuiteResult[] = [];
  const allFailures: OnDemandFailure[] = [];

  for (let sIdx = 0; sIdx < suiteDefs.length; sIdx++) {
    const sDef = suiteDefs[sIdx];
    const t0 = performance.now();
    onProgress?.(`Running Suite ${sIdx + 1}/${suiteDefs.length} (${sDef.label})...`);
    await tick();

    let activeFn = sDef.checks[0]?.name ?? 'init';
    const suiteFailures: OnDemandFailure[] = [];
    let passCount = 0;
    let timedOut = false;

    const runBody = (async () => {
      for (const chk of sDef.checks) {
        activeFn = chk.name;
        await tick();
        try {
          await chk.fn();
          passCount++;
        } catch (err) {
          const e = err as { expected?: string; actual?: string; message?: string };
          suiteFailures.push({
            suite: sDef.label,
            name: chk.name,
            expected: e.expected ?? 'pass',
            actual: e.actual ?? e.message ?? String(err),
          });
        }
      }
    })();

    const timeoutGuard = new Promise<'timeout'>((resolve) =>
      setTimeout(() => resolve('timeout'), SUITE_TIMEOUT_MS)
    );
    const race = await Promise.race([runBody.then(() => 'done' as const), timeoutGuard]);
    if (race === 'timeout') timedOut = true;

    const sec = ((performance.now() - t0) / 1000).toFixed(2);
    const status: OnDemandSuiteResult['status'] = timedOut
      ? 'timeout'
      : suiteFailures.length > 0
      ? 'failed'
      : 'passed';

    const line = timedOut
      ? `Suite ${sIdx + 1}/${suiteDefs.length} ${sDef.label}: TIMEOUT in ${activeFn}, ${sec}s`
      : `Suite ${sIdx + 1}/${suiteDefs.length} ${sDef.label}: ${passCount}/${sDef.checks.length} passed, ${sec}s`;
    onProgress?.(line);

    allFailures.push(...suiteFailures);
    suites.push({
      index: sIdx + 1,
      label: sDef.label,
      status,
      passed: passCount,
      total: sDef.checks.length,
      durationSec: sec,
      timeoutFunction: timedOut ? activeFn : undefined,
      failures: suiteFailures,
    });
  }

  const passed = suites.filter((s) => s.status === 'passed').length;
  const failed = suites.filter((s) => s.status === 'failed').length;
  const timedOut = suites.filter((s) => s.status === 'timeout').length;
  const summaryLine = `Passed ${passed}/${suites.length}, Failed ${failed}, Timed out ${timedOut} (${((performance.now() - tAll) / 1000).toFixed(1)}s)`;

  return {
    passed,
    failed,
    timedOut,
    totalDurationMs: performance.now() - tAll,
    suites,
    failures: allFailures,
    summaryLine,
  };
}
