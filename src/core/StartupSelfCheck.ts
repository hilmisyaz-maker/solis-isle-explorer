import { FEATURE_FLAGS } from '../config/WorldConfig';
import { planTrafficSignalsAndSigns } from '../traffic/TrafficSignalSystem';
import { generateChunkPayload } from '../world/ChunkData';
import { buildValidatedRegionPlan } from '../world/RegionPlan';
import { fillSmoothedChunkHeightGrid, sampleTerrainHeight } from '../world/TerrainGenerator';
import { runFastBootValidation } from '../world/ValidationReport';
import { RoadGraph, buildRoadGraph, queryNearestRoadAt } from '../roads/RoadGraph';
import { RoadPlannerOverlay } from '../roads/RoadPlanner';
import { planStreetLights } from '../roads/StreetLightPlanner';
import { getBootStage, plog } from './EventBus';

export interface StartupSelfCheckResult {
  ok: boolean;
  missing: string[];
  checkedCount: number;
}

/**
 * Verifies essential runtime functions, prototypes, and feature flags are defined before world boot.
 */
export function runStartupSelfCheck(): StartupSelfCheckResult {
  const missing: string[] = [];
  const checks: Array<[string, unknown]> = [
    ['globalThis._plog', (globalThis as { _plog?: unknown })._plog],
    ['plog', plog],
    ['getBootStage', getBootStage],
    ['buildValidatedRegionPlan', buildValidatedRegionPlan],
    ['buildRoadGraph', buildRoadGraph],
    ['queryNearestRoadAt', queryNearestRoadAt],
    ['sampleTerrainHeight', sampleTerrainHeight],
    ['fillSmoothedChunkHeightGrid', fillSmoothedChunkHeightGrid],
    ['generateChunkPayload', generateChunkPayload],
    ['planStreetLights', planStreetLights],
    ['planTrafficSignalsAndSigns', planTrafficSignalsAndSigns],
    ['runFastBootValidation', runFastBootValidation],
    ['RoadPlannerOverlay.setChunkGeometryViolations', RoadPlannerOverlay?.prototype?.setChunkGeometryViolations],
  ];

  for (const [name, value] of checks) {
    if (typeof value !== 'function') {
      missing.push(name);
    }
  }

  const requiredFlags: Array<keyof typeof FEATURE_FLAGS> = [
    'highwayAlignment',
    'gapFill',
    'trafficLights',
    'junctionSolverV2',
  ];
  for (const flag of requiredFlags) {
    if (typeof FEATURE_FLAGS[flag] !== 'boolean') {
      missing.push(`FEATURE_FLAGS.${flag}`);
    }
  }

  // Type touch ensures RoadGraph remains structurally sound
  const _typeGuard: RoadGraph | null = null;
  void _typeGuard;

  const ok = missing.length === 0;
  plog(
    'self-check',
    ok
      ? `Startup self-check OK (${checks.length + requiredFlags.length} symbols verified)`
      : `Startup self-check FAILED — missing: ${missing.join(', ')}`
  );

  return {
    ok,
    missing,
    checkedCount: checks.length + requiredFlags.length,
  };
}
