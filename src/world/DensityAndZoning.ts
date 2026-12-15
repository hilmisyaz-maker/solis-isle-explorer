import { LAND_USE_ZONES, LandUseZoneId, WORLD_CONFIG } from '../config/WorldConfig';
import { clamp, dist2D, distToPolyline2D, fbm2D, sdOrientedBox2D, smoothstep } from './Noise';
import { RegionPlan } from './RegionPlan';
import { TerrainSample, sampleRiverAt, sampleTerrainFull } from './TerrainGenerator';

export interface DensityZoneResult {
  density: number;
  zone: LandUseZoneId;
  zoneNumericId: number;
  highwayDistance: number;
}

/**
 * Computes distance from (wx, wz) to the nearest planned highway corridor.
 */
export function distanceToPlannedHighways(wx: number, wz: number, plan: RegionPlan): number {
  let minDist = Infinity;
  for (const corridor of plan.plannedHighways) {
    const hit = distToPolyline2D(wx, wz, corridor.points);
    if (hit.dist < minDist) {
      minDist = hit.dist;
    }
  }
  return minDist;
}

/**
 * Computes continuous urban density field [0..1] combining:
 * - CBD primary peak
 * - Secondary peaks at Suburbs, Satellite City, Port City, Villages
 * - Planned highway corridor boost
 * - Steep slope & water attenuation
 */
export function evaluateUrbanDensity(
  wx: number,
  wz: number,
  plan: RegionPlan,
  terrain: TerrainSample,
  highwayDist: number
): number {
  if (
    terrain.coastSignedDist > 0 ||
    terrain.lakeSignedDist < 0 ||
    terrain.height <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.35
  ) {
    return 0;
  }

  // Primary CBD density peak
  const dCbd = dist2D(wx, wz, plan.cbd.x, plan.cbd.z);
  let density = Math.exp(-(dCbd * dCbd) / (2 * 980 * 980)) * 1.0;

  // Suburban ring glow
  density = Math.max(density, Math.exp(-(dCbd * dCbd) / (2 * 2350 * 2350)) * 0.56);

  // Port peak
  const dPort = dist2D(wx, wz, plan.port.centerX, plan.port.centerZ);
  density = Math.max(density, Math.exp(-(dPort * dPort) / (2 * 640 * 640)) * 0.68);

  if (plan.secondHarbor) {
    const dSh = dist2D(wx, wz, plan.secondHarbor.x, plan.secondHarbor.z);
    density = Math.max(density, Math.exp(-(dSh * dSh) / (2 * 440 * 440)) * 0.62);
  }

  // Cities
  const cityNodes = plan.cities && plan.cities.length > 0 ? plan.cities : [plan.satelliteCity];
  for (const ct of cityNodes) {
    const d = dist2D(wx, wz, ct.x, ct.z);
    density = Math.max(density, Math.exp(-(d * d) / (2 * (ct.radius * 0.72) ** 2)) * ct.peakDensity);
  }

  // Towns, suburbs, clusters & villages
  for (const sub of plan.suburbs) {
    const d = dist2D(wx, wz, sub.x, sub.z);
    const val = Math.exp(-(d * d) / (2 * (sub.radius * 0.72) ** 2)) * sub.peakDensity;
    if (val > density) density = val;
  }
  for (const tw of plan.towns ?? []) {
    const d = dist2D(wx, wz, tw.x, tw.z);
    const val = Math.exp(-(d * d) / (2 * (tw.radius * 0.72) ** 2)) * tw.peakDensity;
    if (val > density) density = val;
  }
  for (const nsub of plan.neighborhoodSuburbs) {
    const d = dist2D(wx, wz, nsub.x, nsub.z);
    const val = Math.exp(-(d * d) / (2 * (nsub.radius * 0.76) ** 2)) * nsub.peakDensity;
    if (val > density) density = val;
  }
  for (const vil of plan.villages) {
    const d = dist2D(wx, wz, vil.x, vil.z);
    density = Math.max(density, Math.exp(-(d * d) / (2 * (vil.radius * 0.72) ** 2)) * vil.peakDensity);
  }

  // Planned highway corridor boost
  const hwBoost = (1 - smoothstep(35, 360, highwayDist)) * 0.22;
  density = clamp(density + hwBoost, 0, 1);

  // Steep slopes suppress urban buildability
  const slopePenalty = 1 - smoothstep(0.16, 0.42, terrain.slope);
  return clamp(density * slopePenalty, 0, 1);
}

/**
 * Classifies continuous position + terrain + density into one of the 12 Land-Use Zones.
 */
export function classifyLandUseZone(
  wx: number,
  wz: number,
  plan: RegionPlan,
  terrainArg?: TerrainSample
): DensityZoneResult {
  const terrain = terrainArg ?? sampleTerrainFull(wx, wz, plan);
  const highwayDist = distanceToPlannedHighways(wx, wz, plan);
  const river = sampleRiverAt(wx, wz, plan);

  const inRiver = terrain.riverDist < river.width * 0.62;
  const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
  const nearestLake = lakes.reduce(
    (best, lk) => {
      const d = dist2D(wx, wz, lk.centerX, lk.centerZ);
      return d < best.d ? { d, lk } : best;
    },
    { d: Infinity, lk: plan.lake }
  ).lk;
  const inLake = terrain.lakeSignedDist < 12 && terrain.height < nearestLake.waterLevel + 0.25;
  const inOcean = terrain.coastSignedDist > 0 || terrain.height <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.08;

  if (inOcean || inLake || inRiver) {
    return {
      density: 0,
      zone: 'water',
      zoneNumericId: LAND_USE_ZONES.water.numericId,
      highwayDistance: highwayDist,
    };
  }

  const dPortContainer = dist2D(wx, wz, plan.port.containerZone.x, plan.port.containerZone.z);
  const dPortIndustrial = dist2D(wx, wz, plan.port.industrialZone.x, plan.port.industrialZone.z);
  const dPortMarina = dist2D(wx, wz, plan.port.marinaZone.x, plan.port.marinaZone.z);

  const cc = plan.coastalCity;
  const inSolisMaritime = Boolean(
    cc &&
      (dist2D(wx, wz, cc.marinaPt.x, cc.marinaPt.z) < 110 ||
        dist2D(wx, wz, cc.ferryPt.x, cc.ferryPt.z) < 120 ||
        dist2D(wx, wz, cc.fishingPt.x, cc.fishingPt.z) < 120)
  );

  if (
    dPortContainer < plan.port.containerZone.radius ||
    dPortMarina < plan.port.marinaZone.radius ||
    inSolisMaritime ||
    (plan.secondHarbor && dist2D(wx, wz, plan.secondHarbor.x, plan.secondHarbor.z) < 220)
  ) {
    return {
      density: 0.72,
      zone: 'port',
      zoneNumericId: LAND_USE_ZONES.port.numericId,
      highwayDistance: highwayDist,
    };
  }

  if (dPortIndustrial < plan.port.industrialZone.radius) {
    return {
      density: 0.66,
      zone: 'industrial',
      zoneNumericId: LAND_USE_ZONES.industrial.numericId,
      highwayDistance: highwayDist,
    };
  }

  const airportSd = sdOrientedBox2D(
    wx,
    wz,
    plan.airport.centerX,
    plan.airport.centerZ,
    plan.airport.angleRad,
    plan.airport.runwayLength * 0.52,
    plan.airport.runwayWidth * 0.58
  );
  if (airportSd < 0) {
    return {
      density: 0.45,
      zone: 'airport',
      zoneNumericId: LAND_USE_ZONES.airport.numericId,
      highwayDistance: highwayDist,
    };
  }

  if (
    (terrain.coastSignedDist > -95 &&
      terrain.height < WORLD_CONFIG.BEACH_MAX_ELEVATION_METERS &&
      terrain.slope < 0.22) ||
    (cc && dist2D(wx, wz, cc.beachHotelCenter.x, cc.beachHotelCenter.z) < 170 && terrain.coastSignedDist > -210)
  ) {
    return {
      density: 0.05,
      zone: 'beach',
      zoneNumericId: LAND_USE_ZONES.beach.numericId,
      highwayDistance: highwayDist,
    };
  }

  const density = evaluateUrbanDensity(wx, wz, plan, terrain, highwayDist);
  const dCbd = dist2D(wx, wz, plan.cbd.x, plan.cbd.z);

  const nearSolisGreenway = Boolean(cc && distToPolyline2D(wx, wz, cc.greenwayPoints).dist < 58);
  const nearRiverGreen = terrain.riverDist > river.width * 0.62 && terrain.riverDist < river.width * 1.35;
  const nearLakeGreen = terrain.lakeSignedDist >= 12 && terrain.lakeSignedDist < 135;
  const nearResidentialHub =
    plan.suburbs.some((s) => dist2D(wx, wz, s.x, s.z) < 260) ||
    (plan.towns ?? []).some((t) => dist2D(wx, wz, t.x, t.z) < 260) ||
    plan.neighborhoodSuburbs.some((s) => dist2D(wx, wz, s.x, s.z) < 230) ||
    plan.villages.some((v) => dist2D(wx, wz, v.x, v.z) < 180);
  const parkPatchNoise = fbm2D(wx * 0.0028, wz * 0.0028, plan.seed + 1301, 2);
  if (
    nearSolisGreenway ||
    nearRiverGreen ||
    nearLakeGreen ||
    (!nearResidentialHub && density > 0.36 && parkPatchNoise > 0.48 && dCbd > 340)
  ) {
    return {
      density,
      zone: 'parks',
      zoneNumericId: LAND_USE_ZONES.parks.numericId,
      highwayDistance: highwayDist,
    };
  }

  const cityNodes = plan.cities && plan.cities.length > 0 ? plan.cities : [plan.satelliteCity];
  const nearMidCityCore = cityNodes.some((ct) => dist2D(wx, wz, ct.x, ct.z) < 460);

  let zone: LandUseZoneId;
  if (dCbd < 720 && density >= 0.72) {
    zone = 'cbd';
  } else if (density >= 0.56 && (dCbd < 1500 || nearMidCityCore)) {
    zone = 'inner_city';
  } else if (density >= 0.36) {
    zone = 'inner_suburbs';
  } else if (density >= 0.2) {
    zone = 'outer_suburbs';
  } else if (
    terrain.slope < 0.14 &&
    terrain.height < 42 &&
    fbm2D(wx * 0.0009, wz * 0.0009, plan.seed + 1609, 3) > -0.18
  ) {
    zone = 'farmland';
  } else {
    zone = 'wilderness';
  }

  return {
    density,
    zone,
    zoneNumericId: LAND_USE_ZONES[zone].numericId,
    highwayDistance: highwayDist,
  };
}

/**
 * Computes natural terrain RGB vertex color [0..1] for Phase 1 realistic rendering
 * (or vibrant zoning overlay colors when `zoningOverlay` is active).
 */
export function computeTerrainVertexColor(
  wx: number,
  wz: number,
  terrain: TerrainSample,
  zoneRes: DensityZoneResult,
  seed: number,
  outRgb: [number, number, number]
): void {
  const macro = fbm2D(wx * 0.0022, wz * 0.0022, seed + 2203, 2) * 0.075;
  const micro = fbm2D(wx * 0.014, wz * 0.014, seed + 2909, 2) * 0.055;
  const detail = macro + micro;

  switch (zoneRes.zone) {
    case 'water': {
      outRgb[0] = 0.09;
      outRgb[1] = 0.28;
      outRgb[2] = 0.36;
      return;
    }
    case 'beach': {
      outRgb[0] = clamp(0.87 + detail, 0, 1);
      outRgb[1] = clamp(0.8 + detail, 0, 1);
      outRgb[2] = clamp(0.58 + detail * 0.8, 0, 1);
      return;
    }
    case 'cbd': {
      // Dark urban asphalt & paved courtyard parcel variation (replaces bare pale gray plain)
      const parcel =
        (Math.abs(Math.floor(wx / 22)) + Math.abs(Math.floor(wz / 22))) % 2 === 0 ? 0.028 : -0.024;
      const paveTone = fbm2D(wx * 0.045, wz * 0.045, seed + 4111, 2) * 0.032;
      outRgb[0] = clamp(0.24 + parcel + paveTone, 0.16, 0.36);
      outRgb[1] = clamp(0.26 + parcel + paveTone, 0.18, 0.38);
      outRgb[2] = clamp(0.29 + parcel + paveTone, 0.2, 0.41);
      return;
    }
    case 'inner_city': {
      // Mixed urban asphalt, paved lots & pocket courtyard turf
      const lotTone =
        (Math.abs(Math.floor(wx / 26)) + Math.abs(Math.floor(wz / 26))) % 3;
      const turfMix = lotTone === 0 ? 0.045 : 0;
      outRgb[0] = clamp(0.26 + micro * 0.55 - turfMix * 0.5, 0.18, 0.38);
      outRgb[1] = clamp(0.31 + micro * 0.55 + turfMix, 0.22, 0.45);
      outRgb[2] = clamp(0.27 + micro * 0.55 - turfMix * 0.6, 0.18, 0.38);
      return;
    }
    case 'port': {
      const dockBay = (Math.abs(Math.floor(wx / 32)) + Math.abs(Math.floor(wz / 32))) % 2 === 0 ? 0.03 : -0.02;
      outRgb[0] = clamp(0.27 + dockBay + micro * 0.4, 0.18, 0.38);
      outRgb[1] = clamp(0.29 + dockBay + micro * 0.4, 0.2, 0.4);
      outRgb[2] = clamp(0.33 + dockBay + micro * 0.4, 0.22, 0.44);
      return;
    }
    case 'industrial': {
      const yardTone = (Math.abs(Math.floor(wx / 30)) + Math.abs(Math.floor(wz / 30))) % 2 === 0 ? 0.025 : -0.02;
      outRgb[0] = clamp(0.29 + yardTone + detail * 0.45, 0.2, 0.42);
      outRgb[1] = clamp(0.28 + yardTone + detail * 0.45, 0.19, 0.4);
      outRgb[2] = clamp(0.27 + yardTone + detail * 0.45, 0.18, 0.38);
      return;
    }
    case 'airport': {
      outRgb[0] = 0.34 + micro * 0.25;
      outRgb[1] = 0.36 + micro * 0.25;
      outRgb[2] = 0.39 + micro * 0.25;
      return;
    }
    case 'inner_suburbs':
    case 'outer_suburbs': {
      // Residential lawn/yard variation paired with street corridors
      const yardChecker =
        (Math.abs(Math.floor(wx / 20)) + Math.abs(Math.floor(wz / 20))) % 2 === 0 ? 0.035 : -0.03;
      outRgb[0] = clamp(0.28 + yardChecker + detail * 0.85, 0.18, 0.46);
      outRgb[1] = clamp(0.47 + yardChecker + detail * 0.85, 0.3, 0.62);
      outRgb[2] = clamp(0.23 + detail * 0.5, 0.14, 0.36);
      return;
    }
    case 'parks': {
      outRgb[0] = clamp(0.23 + detail, 0, 1);
      outRgb[1] = clamp(0.58 + detail, 0, 1);
      outRgb[2] = clamp(0.26 + detail * 0.6, 0, 1);
      return;
    }
    case 'farmland': {
      const fieldChecker =
        (Math.floor((wx + 4000) / 140) + Math.floor((wz + 4000) / 140)) % 2 === 0 ? 0.07 : -0.05;
      outRgb[0] = clamp(0.43 + fieldChecker + detail, 0, 1);
      outRgb[1] = clamp(0.56 + fieldChecker * 0.65 + detail, 0, 1);
      outRgb[2] = clamp(0.23 + detail * 0.5, 0, 1);
      return;
    }
    case 'wilderness':
    default: {
      // Mountain rock & alpine snow transition on high steep ridges
      const rockMix = smoothstep(0.24, 0.55, terrain.slope) + smoothstep(85, 165, terrain.height) * 0.8;
      const snowMix = smoothstep(168, 212, terrain.height) * (1 - smoothstep(0.52, 0.85, terrain.slope));
      let r = clamp(0.22 + detail, 0, 1);
      let g = clamp(0.43 + detail, 0, 1);
      let b = clamp(0.19 + detail * 0.5, 0, 1);

      const rm = clamp(rockMix, 0, 1);
      r = r + (0.46 - r) * rm;
      g = g + (0.44 - g) * rm;
      b = b + (0.41 - b) * rm;

      if (snowMix > 0.01) {
        r = r + (0.91 - r) * snowMix;
        g = g + (0.93 - g) * snowMix;
        b = b + (0.96 - b) * snowMix;
      }
      outRgb[0] = r;
      outRgb[1] = g;
      outRgb[2] = b;
    }
  }
}
