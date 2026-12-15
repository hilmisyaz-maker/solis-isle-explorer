import {
  LAND_USE_ZONES,
  WORLD_CONFIG,
  ZONE_BY_NUMERIC_ID,
} from '../config/WorldConfig';
import { ChunkOccupancyGrid, OccupancyCell } from '../core/OccupancyGrid';
import { WorldSpace, worldSpace } from '../core/WorldSpace';
import { planChunkLotsAndBuildings } from '../city/LotPlanner';
import { hash2D, sdOrientedBox2D } from './Noise';
import { RegionPlan, evaluateCoastSignedDist, evaluateLakeSignedDist } from './RegionPlan';
import { RoadGraph, queryNearestRoadAt } from '../roads/RoadGraph';
import { classifyLandUseZone, computeTerrainVertexColor } from './DensityAndZoning';
import { TerrainSample, sampleRiverAt, sampleTerrainHeight } from './TerrainGenerator';

export interface GeneratedChunkPayload {
  cx: number;
  cz: number;
  lodSegments: number;
  heights: Float32Array;
  naturalColors: Float32Array;
  zoningColors: Float32Array;
  zoneIds: Uint8Array;
  occupancyUniform: number | null;
  occupancyData: Uint8Array | null;
  /**
   * Packed transform tuples: [localX, worldY, localZ, scale, yawRad, kind] per instance.
   * kind: 0 = pine tree, 1 = broadleaf tree, 2 = coastal palm, 3 = boulder, 4 = traffic signal, 5 = urban tree
   */
  scatterInstances: Float32Array;
  buildingSpecs: Float32Array;
  occupiedCount: number;
}

function hexToRgb01(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  const num = parseInt(clean, 16);
  return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255];
}

const ZONE_MAP_RGB_CACHE: Array<[number, number, number]> = ZONE_BY_NUMERIC_ID.map((z) =>
  hexToRgb01(z.mapHex)
);

/**
 * Generates deterministic chunk terrain, zoning, 1m occupancy grid, and natural scatter instances.
 * Samples a padded height grid once so slope computation & occupancy population require zero duplicate terrain calls.
 */
export function generateChunkPayload(
  plan: RegionPlan,
  cx: number,
  cz: number,
  lodSegments: number,
  maxInstances: number,
  space: WorldSpace = worldSpace,
  roadGraph?: RoadGraph,
  heightsOnly = false
): GeneratedChunkPayload {
  const origin = space.chunkToWorldOrigin(cx, cz);
  const vertsPerSide = lodSegments + 1;
  const vertCount = vertsPerSide * vertsPerSide;
  const stepMeters = space.chunkSize / lodSegments;

  if (heightsOnly) {
    const heights = new Float32Array(vertCount);
    for (let vz = 0; vz < vertsPerSide; vz++) {
      const wz = origin.z + vz * stepMeters;
      for (let vx = 0; vx < vertsPerSide; vx++) {
        const wx = origin.x + vx * stepMeters;
        heights[vz * vertsPerSide + vx] = sampleTerrainHeight(wx, wz, plan, roadGraph);
      }
    }
    return {
      cx,
      cz,
      lodSegments,
      heights,
      naturalColors: new Float32Array(0),
      zoningColors: new Float32Array(0),
      zoneIds: new Uint8Array(0),
      occupancyUniform: 0,
      occupancyData: null,
      scatterInstances: new Float32Array(0),
      buildingSpecs: new Float32Array(0),
      occupiedCount: 0,
    };
  }

  // Sample padded height grid (vertsPerSide + 2) so slopes on chunk borders are exact & computed once
  const paddedSide = vertsPerSide + 2;
  const paddedHeights = new Float32Array(paddedSide * paddedSide);
  for (let pz = 0; pz < paddedSide; pz++) {
    const wz = origin.z + (pz - 1) * stepMeters;
    for (let px = 0; px < paddedSide; px++) {
      const wx = origin.x + (px - 1) * stepMeters;
      paddedHeights[pz * paddedSide + px] = sampleTerrainHeight(wx, wz, plan, roadGraph);
    }
  }

  const heights = new Float32Array(vertCount);
  const slopes = new Float32Array(vertCount);
  const naturalColors = new Float32Array(vertCount * 3);
  const zoningColors = new Float32Array(vertCount * 3);
  const zoneIds = new Uint8Array(vertCount);
  const rgbTmp: [number, number, number] = [0, 0, 0];
  const terrainSample: TerrainSample = {
    height: 0,
    slope: 0,
    riverDist: 0,
    riverWaterElevation: 0,
    coastSignedDist: 0,
    lakeSignedDist: 0,
  };

  for (let vz = 0; vz < vertsPerSide; vz++) {
    const wz = origin.z + vz * stepMeters;
    const pz = vz + 1;
    for (let vx = 0; vx < vertsPerSide; vx++) {
      const wx = origin.x + vx * stepMeters;
      const px = vx + 1;
      const idx = vz * vertsPerSide + vx;

      const h = paddedHeights[pz * paddedSide + px];
      const hx = paddedHeights[pz * paddedSide + (px + 1)] - paddedHeights[pz * paddedSide + (px - 1)];
      const hz = paddedHeights[(pz + 1) * paddedSide + px] - paddedHeights[(pz - 1) * paddedSide + px];
      const slope = Math.hypot(hx, hz) / (stepMeters * 2);

      heights[idx] = h;
      slopes[idx] = slope;

      const river = sampleRiverAt(wx, wz, plan);
      const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
      let minLakeSd = Infinity;
      for (let li = 0; li < lakes.length; li++) {
        const lsd = evaluateLakeSignedDist(wx, wz, lakes[li], plan.seed);
        if (lsd < minLakeSd) minLakeSd = lsd;
      }
      terrainSample.height = h;
      terrainSample.slope = slope;
      terrainSample.riverDist = river.dist;
      terrainSample.riverWaterElevation = river.waterElevation;
      terrainSample.coastSignedDist = evaluateCoastSignedDist(wx, wz, plan);
      terrainSample.lakeSignedDist = minLakeSd;

      const zoneRes = classifyLandUseZone(wx, wz, plan, terrainSample);
      zoneIds[idx] = zoneRes.zoneNumericId;

      computeTerrainVertexColor(wx, wz, terrainSample, zoneRes, plan.seed, rgbTmp);
      naturalColors[idx * 3] = rgbTmp[0];
      naturalColors[idx * 3 + 1] = rgbTmp[1];
      naturalColors[idx * 3 + 2] = rgbTmp[2];

      const zRgb = ZONE_MAP_RGB_CACHE[zoneRes.zoneNumericId] ?? ZONE_MAP_RGB_CACHE[0];
      zoningColors[idx * 3] = zRgb[0];
      zoningColors[idx * 3 + 1] = zRgb[1];
      zoningColors[idx * 3 + 2] = zRgb[2];
    }
  }

  // Fast-path uniform ocean chunks
  let allWater = true;
  for (let i = 0; i < vertCount; i++) {
    if (zoneIds[i] !== LAND_USE_ZONES.water.numericId) {
      allWater = false;
      break;
    }
  }

  if (allWater) {
    const waterBuf = new Uint8Array(WORLD_CONFIG.CELL_COUNT_PER_CHUNK);
    waterBuf.fill(OccupancyCell.WATER);
    const waterGrid = new ChunkOccupancyGrid(cx, cz, waterBuf);
    const compact = waterGrid.toCompactBytes();
    return {
      cx,
      cz,
      lodSegments,
      heights,
      naturalColors,
      zoningColors,
      zoneIds,
      occupancyUniform: compact.uniform,
      occupancyData: compact.data,
      scatterInstances: new Float32Array(0),
      buildingSpecs: new Float32Array(0),
      occupiedCount: waterGrid.getOccupiedCount(),
    };
  }

  // Populate 1m occupancy grid cleanly from vertex zone/slope samples (no extra terrain height calls!)
  const grid = new ChunkOccupancyGrid(cx, cz);
  const size = space.cellsPerChunk;
  const sampleVertexNearest = (cellX: number, cellZ: number) => {
    const vx = Math.min(lodSegments, Math.round((cellX + 0.5) / stepMeters));
    const vz = Math.min(lodSegments, Math.round((cellZ + 0.5) / stepMeters));
    return vz * vertsPerSide + vx;
  };

  const tmpCellCenter = { x: 0, z: 0 };
  for (let czCell = 0; czCell < size; czCell += 2) {
    for (let cxCell = 0; cxCell < size; cxCell += 2) {
      const vIdx = sampleVertexNearest(cxCell, czCell);
      const zId = zoneIds[vIdx];
      const sl = slopes[vIdx];

      let cellState: OccupancyCell = OccupancyCell.FREE;
      if (zId === LAND_USE_ZONES.water.numericId) {
        cellState = OccupancyCell.WATER;
      } else if (sl >= 0.45) {
        cellState = OccupancyCell.TERRAIN_STEEP;
      } else if (zId === LAND_USE_ZONES.airport.numericId) {
        // Reserve ONLY the active airport runway strip; terminal/hangar/ATC aprons remain FREE for LotPlanner
        space.occupancyCellToWorldCenter(cx, cz, cxCell, czCell, tmpCellCenter);
        const runwaySd = sdOrientedBox2D(
          tmpCellCenter.x,
          tmpCellCenter.z,
          plan.airport.centerX,
          plan.airport.centerZ,
          plan.airport.angleRad,
          plan.airport.runwayLength * 0.49,
          34
        );
        if (runwaySd < 0) {
          cellState = OccupancyCell.ZONE_RESERVED;
        }
      }

      if (cellState !== OccupancyCell.FREE) {
        grid.writeCell(cxCell, czCell, cellState);
        grid.writeCell(cxCell + 1, czCell, cellState);
        grid.writeCell(cxCell, czCell + 1, cellState);
        grid.writeCell(cxCell + 1, czCell + 1, cellState);
      }
    }
  }

  // Step 3 & 4: Roads & Highway Clear Envelopes (ROADS ALWAYS WIN!)
  if (roadGraph && roadGraph.chunkEdgeIndex.has(space.chunkKey(cx, cz))) {
    const cellCenter = { x: 0, z: 0 };
    const tmpC = { cx, cz };
    for (let czCell = 0; czCell < size; czCell += 2) {
      for (let cxCell = 0; cxCell < size; cxCell += 2) {
        space.occupancyCellToWorldCenter(cx, cz, cxCell, czCell, cellCenter);
        const hit = queryNearestRoadAt(cellCenter.x, cellCenter.z, roadGraph, tmpC);
        if (!hit) continue;
        if (hit.isTunnel) {
          // Reserve surface near tunnel portals so no trees spawn in tunnel mouths, while leaving deep mountain roofs natural
          const nearPortal = roadGraph.tunnels.some((tun) => {
            if (tun.edgeId !== hit.edge.id) return false;
            return (
              Math.hypot(cellCenter.x - tun.startX, cellCenter.z - tun.startZ) < 34 ||
              Math.hypot(cellCenter.x - tun.endX, cellCenter.z - tun.endZ) < 34
            );
          });
          if (!nearPortal) continue;
        }
        if (hit.insideRoad) {
          grid.writeCell(cxCell, czCell, OccupancyCell.ROAD);
          grid.writeCell(cxCell + 1, czCell, OccupancyCell.ROAD);
          grid.writeCell(cxCell, czCell + 1, OccupancyCell.ROAD);
          grid.writeCell(cxCell + 1, czCell + 1, OccupancyCell.ROAD);
        } else if (
          hit.insideEnvelope &&
          (hit.edge.tier === 'highway' || hit.edge.tier === 'ramp')
        ) {
          grid.writeCell(cxCell, czCell, OccupancyCell.HIGHWAY_ENVELOPE);
          grid.writeCell(cxCell + 1, czCell, OccupancyCell.HIGHWAY_ENVELOPE);
          grid.writeCell(cxCell, czCell + 1, OccupancyCell.HIGHWAY_ENVELOPE);
          grid.writeCell(cxCell + 1, czCell + 1, OccupancyCell.HIGHWAY_ENVELOPE);
        }
      }
    }
  }

  // Step 5 & 6: Phase 3 Lots, Zoned Buildings, Landmarks & Urban Props (only on FREE cells; ROADS ALWAYS WIN)
  const { buildingSpecs, urbanProps } = planChunkLotsAndBuildings(
    plan,
    cx,
    cz,
    grid,
    heights,
    slopes,
    zoneIds,
    lodSegments,
    space,
    roadGraph
  );

  // Step 7: Natural foliage/boulders strictly on remaining FREE cells
  const scatterList: number[] = [...urbanProps];
  if (maxInstances > 0) {
    const cellCenter = { x: 0, z: 0 };
    const stride = 8;
    for (let czCell = 4; czCell < size - 4 && scatterList.length / 6 < maxInstances; czCell += stride) {
      for (let cxCell = 4; cxCell < size - 4 && scatterList.length / 6 < maxInstances; cxCell += stride) {
        if (!grid.isFree(cxCell, czCell)) continue;
        const r = hash2D(cx * 31 + cxCell, cz * 31 + czCell, plan.seed + 551);
        if (r < 0.72) continue;

        const vIdx = sampleVertexNearest(cxCell, czCell);
        const zId = zoneIds[vIdx];
        const h = heights[vIdx];
        const sl = slopes[vIdx];

        if (
          zId !== LAND_USE_ZONES.wilderness.numericId &&
          zId !== LAND_USE_ZONES.parks.numericId &&
          zId !== LAND_USE_ZONES.farmland.numericId &&
          zId !== LAND_USE_ZONES.outer_suburbs.numericId &&
          zId !== LAND_USE_ZONES.beach.numericId
        ) {
          continue;
        }
        if (h <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.5 || h > 155 || sl > 0.36) {
          continue;
        }
        if (zId === LAND_USE_ZONES.farmland.numericId && r < 0.85) {
          continue;
        }

        let kind = 1; // broadleaf
        if (zId === LAND_USE_ZONES.beach.numericId && h < 3.2) {
          kind = 2; // coastal palm
        } else if (h > 46 || sl > 0.24) {
          kind = r > 0.9 ? 3 : 0; // boulder or pine
        }

        const written = grid.writeCell(
          cxCell,
          czCell,
          kind === 3 ? OccupancyCell.PROP : OccupancyCell.VEGETATION
        );
        if (!written) continue;

        space.occupancyCellToWorldCenter(cx, cz, cxCell, czCell, cellCenter);
        const scale = 0.78 + hash2D(cxCell, czCell, plan.seed + 99) * 0.55;
        const yaw = hash2D(czCell, cxCell, plan.seed + 173) * Math.PI * 2;
        const localX = cellCenter.x - origin.x;
        const localZ = cellCenter.z - origin.z;

        scatterList.push(localX, h, localZ, scale, yaw, kind);
      }
    }
  }

  const compact = grid.toCompactBytes();
  return {
    cx,
    cz,
    lodSegments,
    heights,
    naturalColors,
    zoningColors,
    zoneIds,
    occupancyUniform: compact.uniform,
    occupancyData: compact.data,
    scatterInstances: new Float32Array(scatterList),
    buildingSpecs,
    occupiedCount: grid.getOccupiedCount(),
  };
}
