import { LAND_USE_ZONES, ZONE_BY_NUMERIC_ID } from '../config/WorldConfig';
import { WorldSpace, worldSpace } from '../core/WorldSpace';
import { classifyLandUseZone } from './DensityAndZoning';
import { RegionPlan, evaluateCoastSignedDist, evaluateLakeSignedDist } from './RegionPlan';
import { TerrainSample, sampleBaseElevation, sampleRiverAt } from './TerrainGenerator';

export interface OverviewMapImage {
  size: number;
  rgba: Uint8ClampedArray;
}

function hexToRgbBytes(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const ZONE_MAP_BYTES = ZONE_BY_NUMERIC_ID.map((z) => hexToRgbBytes(z.mapHex));

/**
 * Instant lightweight placeholder map so startup never blocks on full-world overview rasterization.
 */
export function createPlaceholderOverviewImage(size = 64): OverviewMapImage {
  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 16;
    rgba[i + 1] = 74;
    rgba[i + 2] = 110;
    rgba[i + 3] = 255;
  }
  return { size, rgba };
}

/**
 * Generates a real-data RGBA raster map from the RegionPlan, TerrainGenerator, and DensityAndZoning.
 * Uses a fast two-pass height grid + grid slope evaluation (~40ms for 256x256).
 */
export function buildOverviewMapRaster(
  plan: RegionPlan,
  size = 256,
  space: WorldSpace = worldSpace
): OverviewMapImage {
  const rgba = new Uint8ClampedArray(size * size * 4);
  const heights = new Float32Array(size * size);
  const worldPt = { x: 0, z: 0 };
  const cellSpanMeters = space.worldSize / size;

  // Pass 1: sample elevation once per pixel
  for (let py = 0; py < size; py++) {
    const v = (py + 0.5) / size;
    for (let px = 0; px < size; px++) {
      const u = (px + 0.5) / size;
      space.mapUvToWorld(u, v, worldPt);
      heights[py * size + px] = sampleBaseElevation(worldPt.x, worldPt.z, plan);
    }
  }

  // Pass 2: derive slope from height grid and classify all 12 zones
  const terrainSample: TerrainSample = {
    height: 0,
    slope: 0,
    riverDist: 0,
    riverWaterElevation: 0,
    coastSignedDist: 0,
    lakeSignedDist: 0,
  };

  for (let py = 0; py < size; py++) {
    const v = (py + 0.5) / size;
    const pyUp = Math.max(0, py - 1);
    const pyDn = Math.min(size - 1, py + 1);
    for (let px = 0; px < size; px++) {
      const u = (px + 0.5) / size;
      space.mapUvToWorld(u, v, worldPt);

      const h = heights[py * size + px];
      const hx = heights[py * size + Math.min(size - 1, px + 1)] - heights[py * size + Math.max(0, px - 1)];
      const hz = heights[pyDn * size + px] - heights[pyUp * size + px];

      const river = sampleRiverAt(worldPt.x, worldPt.z, plan);
      const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
      let minLakeSd = Infinity;
      for (const lk of lakes) {
        const sd = evaluateLakeSignedDist(worldPt.x, worldPt.z, lk, plan.seed);
        if (sd < minLakeSd) minLakeSd = sd;
      }
      terrainSample.height = h;
      terrainSample.slope = Math.hypot(hx, hz) / (cellSpanMeters * 2);
      terrainSample.riverDist = river.dist;
      terrainSample.riverWaterElevation = river.waterElevation;
      terrainSample.coastSignedDist = evaluateCoastSignedDist(worldPt.x, worldPt.z, plan);
      terrainSample.lakeSignedDist = minLakeSd;

      const zoneRes = classifyLandUseZone(worldPt.x, worldPt.z, plan, terrainSample);
      const idx = (py * size + px) * 4;

      if (zoneRes.zone === 'water') {
        const depthBoost = terrainSample.coastSignedDist > 0
          ? Math.max(0, 1 - terrainSample.coastSignedDist / 1200) * 32
          : 44;
        rgba[idx] = Math.round(12 + depthBoost * 0.45);
        rgba[idx + 1] = Math.round(68 + depthBoost * 1.15);
        rgba[idx + 2] = Math.round(115 + depthBoost * 1.1);
        rgba[idx + 3] = 255;
        continue;
      }

      const base = ZONE_MAP_BYTES[zoneRes.zoneNumericId] ?? hexToRgbBytes(LAND_USE_ZONES.wilderness.mapHex);
      const shade = Math.max(0.76, Math.min(1.22, 0.88 + h / 260));
      rgba[idx] = Math.min(255, Math.round(base[0] * shade));
      rgba[idx + 1] = Math.min(255, Math.round(base[1] * shade));
      rgba[idx + 2] = Math.min(255, Math.round(base[2] * shade));
      rgba[idx + 3] = 255;
    }
  }

  return { size, rgba };
}
