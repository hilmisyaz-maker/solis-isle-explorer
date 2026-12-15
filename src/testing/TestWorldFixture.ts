import { WORLD_CONFIG } from '../config/WorldConfig';
import { EventBus, ValidationReportData } from '../core/EventBus';
import { WorldSpace } from '../core/WorldSpace';
import { RoadGraph, buildRoadGraph } from '../roads/RoadGraph';
import {
  PlannedStreetLight,
  StreetLightAuditSummary,
  auditStreetLights,
  planStreetLights,
} from '../roads/StreetLightPlanner';
import {
  RegionPlan,
  RegionValidationSummary,
  buildValidatedRegionPlan,
} from '../world/RegionPlan';
import { sampleBaseElevation } from '../world/TerrainGenerator';
import { runPhase1Validation } from '../world/ValidationReport';

export const COMPACT_TEST_WORLD_METERS = 4000;

export interface CompactTestWorldFixture {
  seed: number;
  worldSize: number;
  space: WorldSpace;
  plan: RegionPlan;
  validation: RegionValidationSummary;
  roadGraph: RoadGraph;
  plannedLights: PlannedStreetLight[];
  lightAudit: StreetLightAuditSummary;
  getValidationReport: () => {
    plan: RegionPlan;
    roadGraph: RoadGraph;
    report: ValidationReportData;
  };
}

const fixtureCache = new Map<number, CompactTestWorldFixture>();

/**
 * Returns a cached, logic-only 4 km x 4 km seeded test world so unit test suites
 * share generated terrain, RegionPlan, RoadGraph, StreetLights, and ValidationReport
 * without regenerating the 24 km world or initializing WebGL.
 */
export function getCompactTestFixture(
  seed: number = WORLD_CONFIG.DEFAULT_SEED
): CompactTestWorldFixture {
  const existing = fixtureCache.get(seed);
  if (existing) return existing;

  const bus = new EventBus();
  const space = new WorldSpace(bus, COMPACT_TEST_WORLD_METERS);
  const { plan, validation } = buildValidatedRegionPlan(seed, COMPACT_TEST_WORLD_METERS);
  const roadGraph = buildRoadGraph(plan, sampleBaseElevation);
  const plannedLights = planStreetLights(roadGraph, plan);
  const lightAudit = auditStreetLights(plannedLights, roadGraph);

  let cachedVal: {
    plan: RegionPlan;
    roadGraph: RoadGraph;
    report: ValidationReportData;
  } | null = null;

  const fixture: CompactTestWorldFixture = {
    seed,
    worldSize: COMPACT_TEST_WORLD_METERS,
    space,
    plan,
    validation,
    roadGraph,
    plannedLights,
    lightAudit,
    getValidationReport: () => {
      if (!cachedVal) {
        cachedVal = runPhase1Validation(
          plan,
          {
            loadedChunksCount: 49,
            chunkBudget: 220,
            occupiedRatioSample: 0.25,
            roadGraph,
          },
          space
        );
      }
      return cachedVal;
    },
  };

  fixtureCache.set(seed, fixture);
  return fixture;
}
