import { QUALITY_PRESETS, QualityPresetId } from '../config/WorldConfig';

export interface TrafficBudgetCaps {
  maxTrafficVehicles: number;
  maxPedestrians: number;
}

/**
 * Provides hard per-preset traffic and pedestrian simulation caps derived from WorldConfig.
 */
export function getTrafficBudgetCaps(preset: QualityPresetId): TrafficBudgetCaps {
  const cfg = QUALITY_PRESETS[preset];
  return {
    maxTrafficVehicles: cfg.maxTrafficVehicles,
    maxPedestrians: cfg.maxPedestrians,
  };
}
