import { FEATURE_FLAGS, GAP_FILL_CONFIG, LAND_USE_ZONES, WORLD_CONFIG } from '../config/WorldConfig';
import { ChunkOccupancyGrid, OccupancyCell } from '../core/OccupancyGrid';
import { WorldSpace, worldSpace } from '../core/WorldSpace';
import { RoadEdge, RoadGraph, queryNearestRoadAt } from '../roads/RoadGraph';
import { classifyLandUseZone } from '../world/DensityAndZoning';
import { clamp, dist2D, hash2D, lerp, sdOrientedBox2D } from '../world/Noise';
import { RegionPlan, worldToBasis } from '../world/RegionPlan';
import { sampleRiverAt, sampleTerrainHeight } from '../world/TerrainGenerator';
import {
  BuildingArchetype,
  PACKED_BUILDING_STRIDE,
  SkylineLandmarkSpec,
} from './BuildingTypes';
import { fillChunkUrbanGaps } from './SettlementGapFiller';

interface PlacedBox2D {
  wx: number;
  wz: number;
  radius: number;
}

export interface ChunkBuildingsAndProps {
  buildingSpecs: Float32Array;
  urbanProps: number[]; // packed tuples [localX, worldY, localZ, scale, yawRad, kind]
}

const CBD_POCKET_PARK_BLOCKS = new Set<string>(['0,0', '-2,1', '2,-2', '1,2']);

function evalEdgeSampleAtS(
  edge: RoadEdge,
  targetS: number
): {
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  nx: number;
  nz: number;
  isBridge: boolean;
  isOverpass: boolean;
  isViaduct: boolean;
  isTunnel: boolean;
} {
  const samples = edge.samples;
  if (samples.length === 0) {
    return {
      x: 0,
      y: 0,
      z: 0,
      tx: 1,
      tz: 0,
      nx: 0,
      nz: 1,
      isBridge: false,
      isOverpass: false,
      isViaduct: false,
      isTunnel: false,
    };
  }
  if (targetS <= samples[0].s) {
    const s0 = samples[0];
    return {
      x: s0.x,
      y: s0.y,
      z: s0.z,
      tx: s0.nz,
      tz: -s0.nx,
      nx: s0.nx,
      nz: s0.nz,
      isBridge: s0.isBridge,
      isOverpass: s0.isOverpass,
      isViaduct: Boolean(s0.isViaduct),
      isTunnel: Boolean(s0.isTunnel),
    };
  }
  const last = samples[samples.length - 1];
  if (targetS >= last.s) {
    return {
      x: last.x,
      y: last.y,
      z: last.z,
      tx: last.nz,
      tz: -last.nx,
      nx: last.nx,
      nz: last.nz,
      isBridge: last.isBridge,
      isOverpass: last.isOverpass,
      isViaduct: Boolean(last.isViaduct),
      isTunnel: Boolean(last.isTunnel),
    };
  }

  let lo = 0;
  let hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].s <= targetS) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const span = Math.max(1e-4, b.s - a.s);
  const t = clamp((targetS - a.s) / span, 0, 1);
  let nx = lerp(a.nx, b.nx, t);
  let nz = lerp(a.nz, b.nz, t);
  const nLen = Math.hypot(nx, nz) || 1;
  nx /= nLen;
  nz /= nLen;
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    z: lerp(a.z, b.z, t),
    tx: nz,
    tz: -nx,
    nx,
    nz,
    isBridge: a.isBridge || b.isBridge,
    isOverpass: a.isOverpass || b.isOverpass,
    isViaduct: Boolean(a.isViaduct || b.isViaduct),
    isTunnel: Boolean(a.isTunnel || b.isTunnel),
  };
}

function checkRoadAndOccupancyClearance(
  wx: number,
  wz: number,
  halfW: number,
  halfD: number,
  yawRad: number,
  cx: number,
  cz: number,
  grid: ChunkOccupancyGrid,
  roadGraph: RoadGraph | undefined,
  space: WorldSpace,
  allowZoneReserved = false,
  extraRoadBuffer = 3.2
): boolean {
  const cos = Math.cos(yawRad);
  const sin = Math.sin(yawRad);
  const origin = space.chunkToWorldOrigin(cx, cz);
  const tmpC = { cx: 0, cz: 0 };

  const sampleOffsets: Array<[number, number]> = [
    [0, 0],
    [-halfW, -halfD],
    [halfW, -halfD],
    [-halfW, halfD],
    [halfW, halfD],
    [0, -halfD],
    [0, halfD],
    [-halfW, 0],
    [halfW, 0],
  ];

  for (let i = 0; i < sampleOffsets.length; i++) {
    const lx = sampleOffsets[i][0];
    const lz = sampleOffsets[i][1];
    const sx = wx + lx * cos - lz * sin;
    const sz = wz + lx * sin + lz * cos;

    // Strict road & highway clear-envelope + Part 0.7 elevated deck (15m) & pier (8m) clearance
    if (roadGraph) {
      const hit = queryNearestRoadAt(sx, sz, roadGraph, tmpC);
      if (hit) {
        const roadClear = hit.edge.halfWidth + hit.edge.shoulderWidth + hit.edge.sidewalkWidth + extraRoadBuffer;
        if (hit.dist <= roadClear) return false;
        if (hit.isBridge || hit.isOverpass || hit.isViaduct) {
          const deckClear = hit.edge.halfWidth + hit.edge.shoulderWidth + 15.0;
          if (hit.dist <= deckClear) return false;
        }
        if (
          (hit.edge.tier === 'highway' || hit.edge.tier === 'ramp') &&
          hit.dist <= hit.edge.envelopeHalfWidth + 1.5
        ) {
          return false;
        }
      }
    }

    const cellX = Math.floor(sx - origin.x);
    const cellZ = Math.floor(sz - origin.z);
    if (cellX >= 0 && cellX < space.cellsPerChunk && cellZ >= 0 && cellZ < space.cellsPerChunk) {
      const state = grid.get(cellX, cellZ);
      if (state !== OccupancyCell.FREE) {
        if (!(allowZoneReserved && state === OccupancyCell.ZONE_RESERVED)) {
          return false;
        }
      }
    }
  }

  return true;
}

function stampLotAndBuildingCells(
  wx: number,
  wz: number,
  halfW: number,
  halfD: number,
  yawRad: number,
  cx: number,
  cz: number,
  grid: ChunkOccupancyGrid,
  space: WorldSpace,
  writeBuilding: boolean
): void {
  const origin = space.chunkToWorldOrigin(cx, cz);
  const cos = Math.cos(yawRad);
  const sin = Math.sin(yawRad);
  const boundR = Math.ceil(Math.hypot(halfW, halfD)) + 2;

  const minCellX = Math.max(0, Math.floor(wx - boundR - origin.x));
  const maxCellX = Math.min(space.cellsPerChunk - 1, Math.ceil(wx + boundR - origin.x));
  const minCellZ = Math.max(0, Math.floor(wz - boundR - origin.z));
  const maxCellZ = Math.min(space.cellsPerChunk - 1, Math.ceil(wz + boundR - origin.z));

  for (let czCell = minCellZ; czCell <= maxCellZ; czCell++) {
    const pwz = origin.z + czCell + 0.5;
    const dz = pwz - wz;
    for (let cxCell = minCellX; cxCell <= maxCellX; cxCell++) {
      const pwx = origin.x + cxCell + 0.5;
      const dx = pwx - wx;
      const lx = dx * cos + dz * sin;
      const lz = -dx * sin + dz * cos;

      if (Math.abs(lx) <= halfW && Math.abs(lz) <= halfD) {
        grid.writeCell(cxCell, czCell, writeBuilding ? OccupancyCell.BUILDING : OccupancyCell.LOT);
      } else if (Math.abs(lx) <= halfW + 2.5 && Math.abs(lz) <= halfD + 2.5) {
        grid.writeCell(cxCell, czCell, OccupancyCell.LOT);
      }
    }
  }
}

/**
 * Generates deterministic Phase 3 + Part 2 (Suburbs) + Part 3 (Downtown Buildings & Blocks)
 * lots, buildings, landmarks, and roadside urban props for a 128 m chunk.
 * Must run AFTER ROAD and HIGHWAY_ENVELOPE cells are written to `grid`.
 */
export function planChunkLotsAndBuildings(
  plan: RegionPlan,
  cx: number,
  cz: number,
  grid: ChunkOccupancyGrid,
  heights: Float32Array,
  slopes: Float32Array,
  zoneIds: Uint8Array,
  lodSegments: number,
  space: WorldSpace = worldSpace,
  roadGraph?: RoadGraph
): ChunkBuildingsAndProps {
  const origin = space.chunkToWorldOrigin(cx, cz);
  const vertsPerSide = lodSegments + 1;
  const stepMeters = space.chunkSize / lodSegments;
  const specFloats: number[] = [];
  const urbanProps: number[] = [];
  const placedBoxes: PlacedBox2D[] = [];
  const tmpChunk = { cx: 0, cz: 0 };

  const sampleLocalHeightSlope = (wx: number, wz: number): { h: number; sl: number; zId: number } => {
    const lx = clamp(wx - origin.x, 0, space.chunkSize);
    const lz = clamp(wz - origin.z, 0, space.chunkSize);
    const vx = Math.min(lodSegments, Math.round(lx / stepMeters));
    const vz = Math.min(lodSegments, Math.round(lz / stepMeters));
    const idx = vz * vertsPerSide + vx;
    return {
      h: heights[idx] ?? sampleTerrainHeight(wx, wz, plan, roadGraph),
      sl: slopes[idx] ?? 0,
      zId: zoneIds[idx] ?? LAND_USE_ZONES.wilderness.numericId,
    };
  };

  const tryPlaceBuilding = (
    wx: number,
    wz: number,
    width: number,
    depth: number,
    height: number,
    yawRad: number,
    archetype: BuildingArchetype,
    styleSeed: number,
    colorIdx: number,
    floors: number,
    flags: number,
    maxSlope = 0.24,
    writeBuildingCell = true,
    allowZoneReserved = false,
    extraRoadBuffer = 2.0
  ): boolean => {
    space.worldToChunk(wx, wz, tmpChunk);
    if (tmpChunk.cx !== cx || tmpChunk.cz !== cz) return false;

    if (
      archetype !== BuildingArchetype.AIRPORT_RUNWAY &&
      archetype !== BuildingArchetype.URBAN_BLOCK_PAD &&
      dist2D(wx, wz, plan.spawnPoint.x, plan.spawnPoint.z) < 88
    ) {
      return false;
    }

    const r = Math.hypot(width * 0.5, depth * 0.5);
    if (archetype !== BuildingArchetype.URBAN_BLOCK_PAD) {
      for (let i = 0; i < placedBoxes.length; i++) {
        if (dist2D(wx, wz, placedBoxes[i].wx, placedBoxes[i].wz) < r + placedBoxes[i].radius - 1.5) {
          return false;
        }
      }
    }

    const sample = sampleLocalHeightSlope(wx, wz);
    if (sample.sl > maxSlope) return false;
    if (sample.h <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.7) return false;

    const river = sampleRiverAt(wx, wz, plan);
    if (river.dist < river.width * 0.7 + r * 0.4) return false;

    if (
      !checkRoadAndOccupancyClearance(
        wx,
        wz,
        width * 0.5,
        depth * 0.5,
        yawRad,
        cx,
        cz,
        grid,
        roadGraph,
        space,
        allowZoneReserved,
        extraRoadBuffer
      )
    ) {
      return false;
    }

    const cos = Math.cos(yawRad);
    const sin = Math.sin(yawRad);
    let minGround = sample.h;
    const hw = width * 0.45;
    const hd = depth * 0.45;
    const cornerPts: Array<[number, number]> = [
      [-hw, -hd],
      [hw, -hd],
      [-hw, hd],
      [hw, hd],
    ];
    for (let c = 0; c < cornerPts.length; c++) {
      const cwx = wx + cornerPts[c][0] * cos - cornerPts[c][1] * sin;
      const cwz = wz + cornerPts[c][0] * sin + cornerPts[c][1] * cos;
      const ch = sampleTerrainHeight(cwx, cwz, plan, roadGraph);
      if (ch < minGround) minGround = ch;
    }

    if (archetype !== BuildingArchetype.URBAN_BLOCK_PAD) {
      stampLotAndBuildingCells(
        wx,
        wz,
        width * 0.5,
        depth * 0.5,
        yawRad,
        cx,
        cz,
        grid,
        space,
        writeBuildingCell
      );
      placedBoxes.push({ wx, wz, radius: r });
    }

    specFloats.push(
      wx - origin.x,
      minGround,
      wz - origin.z,
      width,
      depth,
      height,
      yawRad,
      archetype,
      styleSeed,
      colorIdx,
      floors,
      flags
    );
    return true;
  };

  const tryPlaceUrbanTree = (wx: number, wz: number, scale: number, yaw: number): void => {
    space.worldToChunk(wx, wz, tmpChunk);
    if (tmpChunk.cx !== cx || tmpChunk.cz !== cz) return;
    const cellX = Math.floor(wx - origin.x);
    const cellZ = Math.floor(wz - origin.z);
    if (cellX < 1 || cellX >= space.cellsPerChunk - 1 || cellZ < 1 || cellZ >= space.cellsPerChunk - 1) return;
    if (!grid.isFree(cellX, cellZ)) return;
    if (roadGraph) {
      const hit = queryNearestRoadAt(wx, wz, roadGraph, tmpChunk);
      if (hit && hit.dist <= hit.edge.halfWidth + hit.edge.shoulderWidth + hit.edge.sidewalkWidth + 0.6) return;
    }
    const th = sampleTerrainHeight(wx, wz, plan, roadGraph);
    if (th <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.6) return;
    grid.writeCell(cellX, cellZ, OccupancyCell.VEGETATION);
    urbanProps.push(wx - origin.x, th, wz - origin.z, scale, yaw, 5);
  };

  const chunkCenterX = origin.x + space.chunkSize * 0.5;
  const chunkCenterZ = origin.z + space.chunkSize * 0.5;

  // =========================================================================
  // 1. INTERNATIONAL AIRPORT RUNWAY MARKINGS + TERMINAL + HANGARS + ATC TOWER
  // =========================================================================
  const distAirport = dist2D(chunkCenterX, chunkCenterZ, plan.airport.centerX, plan.airport.centerZ);
  if (distAirport < plan.airport.runwayLength * 0.72) {
    const cosA = Math.cos(plan.airport.angleRad);
    const sinA = Math.sin(plan.airport.angleRad);
    const airToWorld = (lx: number, lz: number) => ({
      x: plan.airport.centerX + lx * cosA - lz * sinA,
      z: plan.airport.centerZ + lx * sinA + lz * cosA,
    });

    for (let lx = -672; lx <= 672; lx += 96) {
      const p = airToWorld(lx, 0);
      tryPlaceBuilding(
        p.x,
        p.z,
        94,
        46,
        0.22,
        plan.airport.angleRad,
        BuildingArchetype.AIRPORT_RUNWAY,
        Math.abs(lx) > 600 ? 1 : 0,
        0,
        1,
        0,
        0.12,
        false,
        true
      );
    }

    const termPos = airToWorld(0, 140);
    tryPlaceBuilding(
      termPos.x,
      termPos.z,
      104,
      32,
      16,
      plan.airport.angleRad,
      BuildingArchetype.AIRPORT_TERMINAL,
      0.5,
      3,
      2,
      3,
      0.16
    );

    const towerPos = airToWorld(96, 134);
    tryPlaceBuilding(
      towerPos.x,
      towerPos.z,
      16,
      16,
      54,
      plan.airport.angleRad,
      BuildingArchetype.AIRPORT_TOWER,
      0.7,
      4,
      12,
      2,
      0.16
    );

    for (const hx of [-210, -130, 185]) {
      const hPos = airToWorld(hx, 146);
      tryPlaceBuilding(
        hPos.x,
        hPos.z,
        42,
        36,
        15,
        plan.airport.angleRad,
        BuildingArchetype.AIRPORT_HANGAR,
        0.4,
        1,
        1,
        1,
        0.16
      );
    }
  }

  // =========================================================================
  // 2. REGIONAL SHOPPING MALL DISTRICT (1 GRAND MALL + STRIP RETAIL)
  // =========================================================================
  const distMall = dist2D(chunkCenterX, chunkCenterZ, plan.mall.centerX, plan.mall.centerZ);
  if (distMall < plan.mall.radius + 128) {
    const cosM = Math.cos(plan.mall.angleRad);
    const sinM = Math.sin(plan.mall.angleRad);
    const mallToWorld = (lx: number, lz: number) => ({
      x: plan.mall.centerX + lx * cosM - lz * sinM,
      z: plan.mall.centerZ + lx * sinM + lz * cosM,
    });

    const isCompactMall = space.worldSize < 12000;
    const mallCandidates: Array<[number, number, number, number]> = isCompactMall
      ? [
          [0, -12, 56, 36],
          [0, 0, 52, 34],
          [18, 0, 48, 32],
          [-18, 0, 48, 32],
          [0, 18, 48, 32],
          [0, -24, 44, 30],
          [0, -36, 44, 30],
          [24, -24, 44, 30],
          [-24, -24, 44, 30],
          [8, 0, 28, 20],
          [4, 12, 28, 20],
          [8, 0, 26, 18],
          [0, 0, 24, 18],
        ]
      : [
          [0, -12, 84, 56],
          [0, 0, 74, 48],
          [0, 14, 68, 44],
          [0, 46, 56, 36],
          [0, -46, 56, 36],
          [48, 0, 48, 32],
          [-48, 0, 48, 32],
          [44, 44, 42, 28],
          [-44, 44, 42, 28],
          [44, -44, 42, 28],
          [-44, -44, 42, 28],
          [0, 0, 36, 26],
          [0, 0, 28, 20],
        ];
    for (const [lx, lz, mw, md] of mallCandidates) {
      const mp = mallToWorld(lx, lz);
      if (
        tryPlaceBuilding(
          mp.x,
          mp.z,
          mw,
          md,
          18,
          plan.mall.angleRad,
          BuildingArchetype.SHOPPING_MALL,
          0.8,
          4,
          3,
          3,
          0.18
        )
      ) {
        break;
      }
    }

    const stripOffsets: Array<[number, number, number, number]> = [
      [-74, 24, 26, 18],
      [74, 24, 26, 18],
      [0, 68, 42, 18],
    ];
    for (let i = 0; i < stripOffsets.length; i++) {
      const [lx, lz, w, d] = stripOffsets[i];
      const sp = mallToWorld(lx, lz);
      tryPlaceBuilding(
        sp.x,
        sp.z,
        w,
        d,
        8.5,
        plan.mall.angleRad,
        BuildingArchetype.MIDRISE_COMMERCIAL,
        0.3 + i * 0.2,
        6 + (i % 3),
        2,
        1,
        0.2
      );
    }
  }

  // =========================================================================
  // 3. METROPOLIS CBD (800-1,500 BUILDINGS, <5% EMPTY LOTS, CIVIC LANDMARKS)
  // =========================================================================
  const distCbd = dist2D(chunkCenterX, chunkCenterZ, plan.cbd.x, plan.cbd.z);
  if (distCbd < 920) {
    const cosC = Math.cos(plan.harborAngle);
    const sinC = Math.sin(plan.harborAngle);

    const CBD_LANDMARK_BLOCKS: Record<
      string,
      { arch: BuildingArchetype; w: number; d: number; h: number; color: number }
    > = {
      '0,-1': { arch: BuildingArchetype.CITY_HALL, w: 68, d: 58, h: 46, color: 4 },
      '-2,-1': { arch: BuildingArchetype.CENTRAL_STATION, w: 78, d: 62, h: 32, color: 5 },
      '1,-1': { arch: BuildingArchetype.MUSEUM, w: 66, d: 56, h: 26, color: 4 },
      '-1,0': { arch: BuildingArchetype.THEATER, w: 56, d: 52, h: 25, color: 6 },
      '1,0': { arch: BuildingArchetype.CATHEDRAL, w: 62, d: 74, h: 58, color: 4 },
      '-2,0': { arch: BuildingArchetype.HOSPITAL, w: 72, d: 60, h: 48, color: 3 },
      '-1,1': { arch: BuildingArchetype.UNIVERSITY, w: 78, d: 68, h: 26, color: 6 },
      '-2,2': { arch: BuildingArchetype.STADIUM, w: 84, d: 82, h: 34, color: 4 },
    };

    for (let bx = -4; bx <= 3; bx++) {
      for (let bz = -4; bz <= 3; bz++) {
        const blockCenterLx = (bx + 0.5) * 120;
        const blockCenterLz = (bz + 0.5) * 120;
        const blockWx = plan.cbd.x + blockCenterLx * cosC - blockCenterLz * sinC;
        const blockWz = plan.cbd.z + blockCenterLx * sinC + blockCenterLz * cosC;
        if (dist2D(blockWx, blockWz, chunkCenterX, chunkCenterZ) > 185) continue;

        const isCoreGrid = bx >= -3 && bx <= 2 && bz >= -3 && bz <= 2;

        // Landmark Spire block (-1, -1) => 118 floors (~365m) on civic granite podium plaza
        if (bx === -1 && bz === -1) {
          tryPlaceBuilding(
            blockWx,
            blockWz,
            88,
            88,
            0.28,
            plan.harborAngle,
            BuildingArchetype.URBAN_BLOCK_PAD,
            0.8,
            5,
            1,
            0,
            0.22,
            false,
            false,
            0.6
          );
          tryPlaceBuilding(
            blockWx,
            blockWz,
            56,
            56,
            365,
            plan.harborAngle,
            BuildingArchetype.LANDMARK_SPIRE,
            0.95,
            2,
            118,
            3,
            0.22
          );
          continue;
        }

        // Civic & Pocket Parks + Tree-lined Plazas (REF 1)
        if (CBD_POCKET_PARK_BLOCKS.has(`${bx},${bz}`)) {
          const isCentral = bx === 0 && bz === 0;
          const placedPlaza = tryPlaceBuilding(
            blockWx,
            blockWz,
            84,
            84,
            isCentral ? 2.4 : 0.85,
            plan.harborAngle,
            BuildingArchetype.PARK_PLAZA,
            isCentral ? 0.5 : 0.2,
            8,
            1,
            isCentral ? 3 : 1,
            0.22,
            false,
            false,
            0.8
          );
          if (placedPlaza) {
            const pOffs: Array<[number, number]> = [
              [-32, -32],
              [32, -32],
              [-32, 32],
              [32, 32],
              [0, -34],
              [0, 34],
              [-34, 0],
              [34, 0],
            ];
            for (const [tx, tz] of pOffs) {
              const twx = blockWx + tx * cosC - tz * sinC;
              const twz = blockWz + tx * sinC + tz * cosC;
              const th = sampleTerrainHeight(twx, twz, plan, roadGraph);
              urbanProps.push(twx - origin.x, th, twz - origin.z, 1.05, (tx + tz) * 0.25, 5);
            }
          }
          continue;
        }

        // Paved granite/limestone urban block apron inside each CBD/collar block
        tryPlaceBuilding(
          blockWx,
          blockWz,
          90,
          90,
          0.22,
          plan.harborAngle,
          BuildingArchetype.URBAN_BLOCK_PAD,
          0.3,
          4,
          1,
          0,
          0.22,
          false,
          false,
          0.5
        );

        // Dedicated Civic Landmarks on inner CBD blocks
        const landmarkSpec = CBD_LANDMARK_BLOCKS[`${bx},${bz}`];
        if (landmarkSpec) {
          tryPlaceBuilding(
            blockWx,
            blockWz,
            landmarkSpec.w,
            landmarkSpec.d,
            landmarkSpec.h,
            plan.harborAngle,
            landmarkSpec.arch,
            0.7,
            landmarkSpec.color,
            Math.max(2, Math.round(landmarkSpec.h / 4)),
            3,
            0.22,
            true,
            false,
            0.8
          );
          continue;
        }

        // Tall 2x2 skyscraper blocks near core heart, dense 3x3 perimeter street-wall blocks on outer CBD & collar
        const useTallQuad = isCoreGrid && Math.abs(bx + 0.5) <= 1.6 && Math.abs(bz + 0.5) <= 1.6;
        const subOffsets: Array<[number, number, number]> = useTallQuad
          ? [
              [-26, -26, Math.PI],
              [26, -26, Math.PI * 0.5],
              [-26, 26, -Math.PI * 0.5],
              [26, 26, 0],
            ]
          : [
              [-31, -31, Math.PI],
              [0, -31, Math.PI],
              [31, -31, Math.PI * 0.5],
              [-31, 0, -Math.PI * 0.5],
              [31, 0, Math.PI * 0.5],
              [-31, 31, -Math.PI * 0.5],
              [0, 31, 0],
              [31, 31, 0],
            ];

        for (let si = 0; si < subOffsets.length; si++) {
          const sx = blockCenterLx + subOffsets[si][0];
          const sz = blockCenterLz + subOffsets[si][1];
          const lwx = plan.cbd.x + sx * cosC - sz * sinC;
          const lwz = plan.cbd.z + sx * sinC + sz * cosC;
          if (dist2D(lwx, lwz, origin.x + 64, origin.z + 64) > 96) continue;

          const rSeed = hash2D(bx * 17 + si, bz * 23 - si, plan.seed + 3101);
          const rStyle = hash2D(si * 11 - bx, bz * 19 + 5, plan.seed + 3203);
          const rColor = hash2D(bx + 9, bz * 7 + si, plan.seed + 3313);
          const dCenter = dist2D(lwx, lwz, plan.cbd.x, plan.cbd.z);
          const radialT = clamp(1 - dCenter / 680, 0, 1);

          const heightWave = ((Math.abs(bx) * 3 + Math.abs(bz) * 5 + si * 2) % 4) / 3;
          const floors = useTallQuad
            ? clamp(Math.round(36 + radialT * 46 + rSeed * 20 + heightWave * 14), 32, 115)
            : isCoreGrid
            ? clamp(Math.round(14 + radialT * 28 + rSeed * 18 + heightWave * 10), 10, 62)
            : clamp(Math.round(5 + radialT * 10 + rSeed * 8), 4, 24);
          const height = floors * 3.15;
          const width = useTallQuad ? 28 + rSeed * 10 : 21 + rSeed * 4.5;
          const depth = useTallQuad ? 27 + rStyle * 10 : 20 + rStyle * 4.5;

          const archPick = rStyle;
          let arch: BuildingArchetype;
          if (!isCoreGrid && floors < 10) {
            if (roadGraph) {
              const rHit = queryNearestRoadAt(lwx, lwz, roadGraph, tmpChunk, 48);
              if (!rHit || rHit.dist > 45) continue;
            }
            arch = BuildingArchetype.MIDRISE_COMMERCIAL;
          } else if (archPick < 0.28) {
            arch = BuildingArchetype.SKYSCRAPER_STEPPED;
          } else if (archPick < 0.52) {
            arch = BuildingArchetype.SKYSCRAPER_TWIN;
          } else if (archPick < 0.76) {
            arch = BuildingArchetype.SKYSCRAPER_TAPERED;
          } else {
            arch = BuildingArchetype.SKYSCRAPER_SLAB;
          }

          const facadePalette = [0, 1, 2, 3, 4, 5, 6, 14];
          const colorIdx = facadePalette[Math.floor(rColor * facadePalette.length) % facadePalette.length];
          const crownStyle = Math.floor(rSeed * 4) & 3;
          const matStyle = Math.floor(rStyle * 4) & 3;
          const flags = crownStyle | (matStyle << 2);

          tryPlaceBuilding(
            lwx,
            lwz,
            width,
            depth,
            height,
            plan.harborAngle + subOffsets[si][2],
            arch,
            rSeed,
            colorIdx,
            floors,
            flags,
            0.22,
            true,
            false,
            1.0
          );
        }
      }
    }
  }

  // =========================================================================
  // 3B. MID-SIZE CITIES (NORTHPORT CITY & WESTCREST CITY: 200-500 BUILDINGS)
  // =========================================================================
  for (let ci = 0; ci < plan.cities.length; ci++) {
    const city = plan.cities[ci];
    if (dist2D(chunkCenterX, chunkCenterZ, city.x, city.z) > 640) continue;
    const cosC = Math.cos(plan.harborAngle);
    const sinC = Math.sin(plan.harborAngle);
    for (let bx = -2; bx <= 1; bx++) {
      for (let bz = -2; bz <= 1; bz++) {
        const blockLx = (bx + 0.5) * 96;
        const blockLz = (bz + 0.5) * 96;
        const bwx = city.x + blockLx * cosC - blockLz * sinC;
        const bwz = city.z + blockLx * sinC + blockLz * cosC;
        if (dist2D(bwx, bwz, chunkCenterX, chunkCenterZ) > 170) continue;

        tryPlaceBuilding(
          bwx,
          bwz,
          72,
          72,
          0.2,
          plan.harborAngle,
          BuildingArchetype.URBAN_BLOCK_PAD,
          0.4,
          4,
          1,
          0,
          0.24,
          false,
          false,
          0.6
        );

        if (bx === 0 && bz === 0) {
          tryPlaceBuilding(
            bwx,
            bwz,
            46,
            38,
            26,
            plan.harborAngle,
            BuildingArchetype.CITY_HALL,
            0.7,
            4,
            5,
            3,
            0.24
          );
          continue;
        }
        if (bx === -1 && bz === 0) {
          tryPlaceBuilding(
            bwx,
            bwz,
            52,
            42,
            28,
            plan.harborAngle,
            ci % 2 === 0 ? BuildingArchetype.HOSPITAL : BuildingArchetype.UNIVERSITY,
            0.6,
            3,
            7,
            2,
            0.24
          );
          continue;
        }
        if (bx === 0 && bz === -1) {
          tryPlaceBuilding(
            bwx,
            bwz,
            58,
            58,
            0.7,
            plan.harborAngle,
            BuildingArchetype.PARK_PLAZA,
            0.5,
            8,
            1,
            3,
            0.24,
            false
          );
          continue;
        }

        const subLots: Array<[number, number, number]> = [
          [-21, -21, Math.PI],
          [21, -21, Math.PI * 0.5],
          [-21, 21, -Math.PI * 0.5],
          [21, 21, 0],
        ];
        for (let si = 0; si < subLots.length; si++) {
          const lwx = bwx + subLots[si][0] * cosC - subLots[si][1] * sinC;
          const lwz = bwz + subLots[si][0] * sinC + subLots[si][1] * cosC;
          const r1 = hash2D(bx * 13 + si + ci * 7, bz * 19 - si, plan.seed + 8101);
          const r2 = hash2D(si * 7 - bx, bz * 11 + ci, plan.seed + 8209);
          const isHigh = Math.abs(bx + 0.5) <= 1.2 && Math.abs(bz + 0.5) <= 1.2 && r1 > 0.35;
          const floors = isHigh ? Math.round(12 + r1 * 16) : Math.round(4 + r2 * 7);
          const arch = isHigh
            ? r2 > 0.5
              ? BuildingArchetype.SKYSCRAPER_SLAB
              : BuildingArchetype.SKYSCRAPER_STEPPED
            : r2 > 0.72
            ? BuildingArchetype.TOWNHOUSE_COURT
            : BuildingArchetype.MIDRISE_COMMERCIAL;
          const pal = [2, 3, 4, 5, 6, 7, 9, 14];
          tryPlaceBuilding(
            lwx,
            lwz,
            22 + r1 * 5,
            20 + r2 * 5,
            floors * 3.15,
            plan.harborAngle + subLots[si][2],
            arch,
            r1,
            pal[Math.floor(r2 * pal.length) % pal.length],
            floors,
            Math.floor(r1 * 4) & 3,
            0.24,
            true,
            false,
            1.1
          );
        }
      }
    }
  }

  // =========================================================================
  // 3B-COAST. SOLIS BAY COASTAL CITY DISTRICTS (PROMENADE, MARINA, FERRY, PORT, LIGHTHOUSE, BEACH HOTELS, OLD TOWN, CORE TOWERS)
  // =========================================================================
  if (plan.coastalCity && dist2D(chunkCenterX, chunkCenterZ, plan.coastalCity.x, plan.coastalCity.z) < 920) {
    const cc = plan.coastalCity;
    const axis = cc.axisAngle;
    const cosA = Math.cos(axis);
    const sinA = Math.sin(axis);
    const localToCoast = (along: number, seaward: number) => ({
      x: cc.x + along * cosA - seaward * sinA,
      z: cc.z + along * sinA + seaward * cosA,
    });

    // Maritime terminals: Ferry Terminal, Fishing Port Warehouses, Marina Pier Sheds, Headland Lighthouse
    if (dist2D(cc.ferryPt.x, cc.ferryPt.z, chunkCenterX, chunkCenterZ) < 190) {
      const ferryCands: Array<[number, number, number, number]> = [
        [0, 0, 54, 36],
        [0, 0, 34, 24],
        [0, 0, 20, 14],
        [-6, -4, 16, 12],
        [-4, -6, 14, 10],
        [0, 0, 12, 9],
        [-14, -14, 18, 12],
        [-22, 0, 18, 12],
        [0, -22, 18, 12],
      ];
      for (const [ox, oz, fw, fd] of ferryCands) {
        if (
          tryPlaceBuilding(
            cc.ferryPt.x + ox,
            cc.ferryPt.z + oz,
            fw,
            fd,
            15,
            axis,
            BuildingArchetype.FERRY_TERMINAL,
            0.5,
            2,
            2,
            1,
            0.38,
            true,
            true,
            0.5
          )
        ) {
          break;
        }
      }
    }
    if (dist2D(cc.marinaPt.x, cc.marinaPt.z, chunkCenterX, chunkCenterZ) < 190) {
      tryPlaceBuilding(
        cc.marinaPt.x,
        cc.marinaPt.z,
        38,
        26,
        9.5,
        axis,
        BuildingArchetype.GATED_CLUBHOUSE,
        0.6,
        12,
        2,
        0,
        0.2,
        true,
        false,
        0.8
      );
    }
    if (dist2D(cc.fishingPt.x, cc.fishingPt.z, chunkCenterX, chunkCenterZ) < 200) {
      tryPlaceBuilding(
        cc.fishingPt.x,
        cc.fishingPt.z,
        46,
        24,
        9.2,
        axis,
        BuildingArchetype.WAREHOUSE_INDUSTRIAL,
        0.3,
        11,
        2,
        0,
        0.2,
        true,
        false,
        0.8
      );
      tryPlaceBuilding(
        cc.fishingPt.x + 28 * cosA,
        cc.fishingPt.z + 28 * sinA,
        22,
        14,
        16,
        axis,
        BuildingArchetype.PORT_CRANE,
        0.4,
        11,
        1,
        0,
        0.15,
        true,
        false,
        0.8
      );
    }
    if (dist2D(cc.lighthousePt.x, cc.lighthousePt.z, chunkCenterX, chunkCenterZ) < 170) {
      const lhOffsets: Array<[number, number, number]> = [
        [0, 0, 18],
        [0, 0, 12],
        [14, 0, 12],
        [-14, 0, 12],
        [0, 14, 12],
        [0, -14, 12],
      ];
      for (const [ox, oz, sz] of lhOffsets) {
        if (
          tryPlaceBuilding(
            cc.lighthousePt.x + ox,
            cc.lighthousePt.z + oz,
            sz,
            sz,
            31,
            axis,
            BuildingArchetype.LIGHTHOUSE,
            0.8,
            15,
            6,
            0,
            0.48,
            true,
            true,
            0.5
          )
        ) {
          break;
        }
      }
    }

    // Beachfront resort hotels facing the coast
    for (let hi = -1; hi <= 1; hi++) {
      const hx = cc.beachHotelCenter.x + hi * 68 * cosA;
      const hz = cc.beachHotelCenter.z + hi * 68 * sinA;
      if (dist2D(hx, hz, chunkCenterX, chunkCenterZ) > 190) continue;
      if (
        !tryPlaceBuilding(
          hx,
          hz,
          44,
          30,
          18 + (Math.abs(hi) === 0 ? 9 : 3),
          axis,
          BuildingArchetype.BEACH_HOTEL,
          0.4 + (hi + 1) * 0.2,
          7,
          5 + (hi === 0 ? 3 : 0),
          0,
          0.26,
          true,
          false,
          0.9
        )
      ) {
        for (const [bx, bz] of [[0, 0], [18, 0], [-18, 0], [0, 18], [0, -18]]) {
          if (
            tryPlaceBuilding(
              hx + bx,
              hz + bz,
              22,
              16,
              18 + (Math.abs(hi) === 0 ? 9 : 3),
              axis,
              BuildingArchetype.BEACH_HOTEL,
              0.4 + (hi + 1) * 0.2,
              7,
              5 + (hi === 0 ? 3 : 0),
              0,
              0.42,
              true,
              true,
              0.5
            )
          ) {
            break;
          }
        }
      }
    }

    // Waterfront Promenade Plazas & Greenway Park Pavilions
    for (let pi = 0; pi < cc.promenadePoints.length; pi++) {
      const pp = cc.promenadePoints[pi];
      if (dist2D(pp.x, pp.z, chunkCenterX, chunkCenterZ) > 160) continue;
      if (pi % 2 === 1) {
        tryPlaceBuilding(
          pp.x,
          pp.z,
          28,
          20,
          0.6,
          axis,
          BuildingArchetype.PARK_PLAZA,
          0.5,
          8,
          1,
          pi === 3 ? 2 : 0,
          0.22,
          false,
          false,
          0.6
        );
      }
    }

    // Old Town Brick Grid directly inland behind Harbor
    for (let ox = -2; ox <= 2; ox++) {
      for (let oz = -1; oz <= 0; oz++) {
        const pt = localToCoast(ox * 58 - 30, -210 + oz * 58);
        if (dist2D(pt.x, pt.z, chunkCenterX, chunkCenterZ) > 160) continue;
        const r = hash2D(ox * 17, oz * 29, plan.seed + 9401);
        const floors = Math.round(3 + r * 2);
        tryPlaceBuilding(
          pt.x,
          pt.z,
          26 + r * 6,
          18 + r * 4,
          floors * 3.1,
          axis,
          r > 0.55 ? BuildingArchetype.TOWNHOUSE_COURT : BuildingArchetype.MIDRISE_COMMERCIAL,
          r,
          r > 0.4 ? 6 : 15,
          floors,
          1,
          0.22,
          true,
          false,
          0.9
        );
      }
    }

    // Coastal Downtown Towers (mid-rise core + 3-4 landmark waterfront towers)
    for (let tx = -1; tx <= 1; tx++) {
      const towerPt = localToCoast(tx * 88, -60);
      if (dist2D(towerPt.x, towerPt.z, chunkCenterX, chunkCenterZ) > 170) continue;
      const floors = tx === 0 ? 28 : 20 + Math.abs(tx) * 2;
      tryPlaceBuilding(
        towerPt.x,
        towerPt.z,
        28,
        26,
        floors * 3.15,
        axis,
        tx === 0 ? BuildingArchetype.SKYSCRAPER_TAPERED : BuildingArchetype.SKYSCRAPER_SLAB,
        0.6 + tx * 0.15,
        tx === 0 ? 2 : 3,
        floors,
        1,
        0.24,
        true,
        false,
        1.1
      );
    }
  }

  // =========================================================================
  // 3C. TOWNS & LARGE TOWNS CIVIC CORES + REST AREA SERVICE STATIONS
  // =========================================================================
  const allTownCenters = [...plan.suburbs, ...plan.towns];
  for (let ti = 0; ti < allTownCenters.length; ti++) {
    const town = allTownCenters[ti];
    if (dist2D(chunkCenterX, chunkCenterZ, town.x, town.z) > 260) continue;
    const cosT = Math.cos(plan.harborAngle);
    const sinT = Math.sin(plan.harborAngle);
    const civicArch =
      ti % 3 === 0
        ? BuildingArchetype.CITY_HALL
        : ti % 3 === 1
        ? BuildingArchetype.THEATER
        : BuildingArchetype.CATHEDRAL;
    tryPlaceBuilding(
      town.x + 28 * cosT - 26 * sinT,
      town.z + 28 * sinT + 26 * cosT,
      30,
      24,
      civicArch === BuildingArchetype.CATHEDRAL ? 28 : 16,
      plan.harborAngle,
      civicArch,
      0.5,
      4 + (ti % 3),
      3,
      2,
      0.24
    );
    tryPlaceBuilding(
      town.x - 28 * cosT + 26 * sinT,
      town.z - 28 * sinT - 26 * cosT,
      28,
      28,
      0.6,
      plan.harborAngle,
      BuildingArchetype.PARK_PLAZA,
      0.4,
      8,
      1,
      1,
      0.24,
      false
    );
  }

  for (let ri = 0; ri < plan.restAreas.length; ri++) {
    const ra = plan.restAreas[ri];
    if (dist2D(chunkCenterX, chunkCenterZ, ra.x, ra.z) > 160) continue;
    const rx = ra.x + Math.cos(ra.angleRad + Math.PI * 0.5) * 44;
    const rz = ra.z + Math.sin(ra.angleRad + Math.PI * 0.5) * 44;
    tryPlaceBuilding(
      rx,
      rz,
      28,
      22,
      7.5,
      ra.angleRad,
      BuildingArchetype.SERVICE_STATION,
      0.6,
      4,
      1,
      1,
      0.22
    );
  }

  // =========================================================================
  // 4. PORT & INDUSTRIAL DISTRICT (CRANES, CONTAINERS, FACTORIES)
  // =========================================================================
  const distPort = dist2D(chunkCenterX, chunkCenterZ, plan.port.centerX, plan.port.centerZ);
  if (distPort < 1450) {
    for (let lz = 16; lz < space.chunkSize; lz += 32) {
      for (let lx = 16; lx < space.chunkSize; lx += 32) {
        const wx = origin.x + lx;
        const wz = origin.z + lz;
        const sample = sampleLocalHeightSlope(wx, wz);
        if (
          sample.zId !== LAND_USE_ZONES.port.numericId &&
          sample.zId !== LAND_USE_ZONES.industrial.numericId
        ) {
          continue;
        }
        const r = hash2D(cx * 32 + lx, cz * 32 + lz, plan.seed + 4201);
        const yaw = plan.harborAngle;

        if (sample.zId === LAND_USE_ZONES.port.numericId) {
          const nearCoast = dist2D(wx, wz, plan.port.marinaZone.x, plan.port.marinaZone.z) < 420;
          if (!nearCoast && r > 0.78) {
            tryPlaceBuilding(
              wx,
              wz,
              18,
              14,
              46,
              yaw,
              BuildingArchetype.PORT_CRANE,
              r,
              10 + (Math.floor(r * 10) % 2),
              1,
              2,
              0.18
            );
          } else if (r > 0.25) {
            tryPlaceBuilding(
              wx,
              wz,
              22,
              11,
              6 + Math.floor(r * 3) * 2.8,
              yaw,
              BuildingArchetype.CONTAINER_STACK,
              r,
              Math.floor(r * 12) % 12,
              Math.max(1, Math.floor(r * 3)),
              1,
              0.18
            );
          }
        } else if (r > 0.36) {
          tryPlaceBuilding(
            wx,
            wz,
            26 + r * 12,
            20 + r * 8,
            11 + r * 7,
            yaw,
            BuildingArchetype.WAREHOUSE_INDUSTRIAL,
            r,
            Math.floor(r * 6),
            2,
            3,
            0.2
          );
        }
      }
    }
  }

  // =========================================================================
  // 5. ROAD-FRONTAGE LOTS: REAL SUBURBS (PART 2) & STREET-ALIGNED INNER CITY (PART 3)
  // =========================================================================
  const nearbyEdges: RoadEdge[] = [];
  if (roadGraph) {
    const seenIds = new Set<string>();
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = roadGraph.chunkEdgeIndex.get(space.chunkKey(cx + dx, cz + dz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const edge = roadGraph.edges[list[i]];
          if (seenIds.has(edge.id)) continue;
          seenIds.add(edge.id);
          nearbyEdges.push(edge);
        }
      }
    }
  }

  // 5A. Cul-de-sac bulb residential lots (radial houses facing inward to turnaround center)
  if (roadGraph) {
    for (const node of roadGraph.nodes.values()) {
      if (node.kind !== 'cul_de_sac') continue;
      if (dist2D(node.x, node.z, chunkCenterX, chunkCenterZ) > 130) continue;

      const connEdge = roadGraph.edges.find((e) => e.id === node.edgeIds[0]);
      if (!connEdge || connEdge.samples.length < 2) continue;
      const atStart = connEdge.startNodeId === node.id;
      const p0 = atStart ? connEdge.samples[0] : connEdge.samples[connEdge.samples.length - 1];
      const p1 = atStart ? connEdge.samples[1] : connEdge.samples[connEdge.samples.length - 2];
      const backAngle = Math.atan2(p1.z - p0.z, p1.x - p0.x);

      const radialAngles = [backAngle + Math.PI - 0.85, backAngle + Math.PI, backAngle + Math.PI + 0.85];
      for (let ai = 0; ai < radialAngles.length; ai++) {
        const ang = radialAngles[ai];
        const rDist = 23.5;
        const wx = node.x + Math.cos(ang) * rDist;
        const wz = node.z + Math.sin(ang) * rDist;
        space.worldToChunk(wx, wz, tmpChunk);
        if (tmpChunk.cx !== cx || tmpChunk.cz !== cz) continue;

        const r1 = hash2D(Math.round(wx), Math.round(wz), plan.seed + 7103);
        const r2 = hash2D(Math.round(wz), Math.round(wx), plan.seed + 7211);
        const fx = -Math.cos(ang);
        const fz = -Math.sin(ang);
        const yawRad = Math.atan2(-fx, fz);

        const housePalette = [7, 8, 9, 12, 13, 15];
        const colorIdx = housePalette[Math.floor(r1 * housePalette.length) % housePalette.length];
        const styleBits = Math.floor(r1 * 4) & 3;
        const roofBits = (Math.floor(r2 * 5) % 5) << 2;
        const garageBit = 1 << 5;
        const floors = styleBits === 1 || styleBits === 3 ? 2 : 1;
        const w = 11.2 + r1 * 3.2;
        const d = 9.4 + r2 * 2.6;
        const h = floors === 2 ? 7.8 : 5.4;

        const placed = tryPlaceBuilding(
          wx,
          wz,
          w,
          d,
          h,
          yawRad,
          BuildingArchetype.SUBURBAN_HOUSE,
          r1,
          colorIdx,
          floors,
          styleBits | roofBits | garageBit,
          0.26
        );
        if (placed) {
          const perpX = -fz;
          const perpZ = fx;
          tryPlaceUrbanTree(wx + perpX * (w * 0.68), wz + perpZ * (w * 0.68), 0.9 + r2 * 0.35, r1 * 6.28);
        }
      }
    }
  }

  // 5B. Street-aligned Suburban Houses (PART 2/D) & Inner-City Mid-Rises (PART 3/C) along road edges
  for (let ei = 0; ei < nearbyEdges.length; ei++) {
    const edge = nearbyEdges[ei];
    if (edge.tier === 'highway' || edge.tier === 'ramp') continue;
    if (edge.samples.length < 2 || edge.totalLength < 28) continue;

    const edgeSeed = hash2D(Math.round(edge.samples[0].x), Math.round(edge.samples[0].z), plan.seed + 6011);
    const isSuburbanStreet = edge.tier === 'local' || edge.tier === 'collector';
    const lotStep = edge.tier === 'local' ? 23 : edge.tier === 'collector' ? 25 : 22;
    const edgeHalf = edge.halfWidth + edge.shoulderWidth + edge.sidewalkWidth;
    const sStart = Math.max(edge.trimStart + 16, 16);
    const sEnd = edge.totalLength - Math.max(edge.trimEnd + 16, 16);

    for (let s = sStart; s <= sEnd; s += lotStep) {
      const sp = evalEdgeSampleAtS(edge, s);
      if (sp.isBridge || sp.isOverpass || sp.isViaduct || sp.isTunnel) continue;

      for (const side of [-1, 1] as const) {
        const outX = sp.nx * side;
        const outZ = sp.nz * side;
        const probeX = sp.x + outX * (edgeHalf + 13);
        const probeZ = sp.z + outZ * (edgeHalf + 13);

        space.worldToChunk(probeX, probeZ, tmpChunk);
        if (tmpChunk.cx !== cx || tmpChunk.cz !== cz) continue;

        if (dist2D(probeX, probeZ, plan.cbd.x, plan.cbd.z) < 470) continue;
        if (dist2D(probeX, probeZ, plan.mall.centerX, plan.mall.centerZ) < 195) continue;

        const zRes = classifyLandUseZone(probeX, probeZ, plan);
        const r1 = hash2D(Math.round(s * 0.5) + side * 7, Math.round(sp.x + sp.z), plan.seed + 6421);
        const r2 = hash2D(Math.round(sp.z) + ei, Math.round(sp.x) + side * 13, plan.seed + 6899);

        const fx = -outX;
        const fz = -outZ;
        const yawRad = Math.atan2(-fx, fz);

        // PART 2 & D: Suburban & village homes fronting local/collector streets
        if (
          isSuburbanStreet &&
          (zRes.zone === 'inner_suburbs' || zRes.zone === 'outer_suburbs' || zRes.zone === 'farmland')
        ) {
          const skipThreshold = zRes.zone === 'inner_suburbs' ? 0.08 : zRes.zone === 'farmland' ? 0.22 : 0.14;
          if (r1 < skipThreshold) continue;

          const style32 = Math.floor((r1 * 21 + edgeSeed * 32 + r2 * 13) % 32);
          const styleBits = style32 & 3;
          const roofBits = (Math.floor(r2 * 5) % 5) << 2;
          const garageBit = r2 > 0.16 ? 1 << 5 : 0;
          const parkedCarBit = r1 > 0.66 ? 1 << 11 : 0;
          const floors = ((style32 >> 2) & 7) === 1 || ((style32 >> 2) & 7) === 4 || ((style32 >> 2) & 7) === 6 ? 2 : 1;

          const w = 10.6 + r1 * 4.4;
          const d = 9.0 + r2 * 3.4;
          const h = floors === 2 ? 7.8 : 5.3;
          const driveLen = 6.2;
          const lotCenterDist = edgeHalf + driveLen + d * 0.5;
          const wx = sp.x + outX * lotCenterDist;
          const wz = sp.z + outZ * lotCenterDist;

          const sampleH = sampleTerrainHeight(wx, wz, plan, roadGraph);
          if (Math.abs(sampleH - sp.y) > 4.2) continue;

          const housePalette = [7, 8, 9, 12, 13, 15];
          const colorIdx = housePalette[Math.floor((r2 + edgeSeed) * housePalette.length) % housePalette.length];
          const driveBucket = 2;
          const flags = styleBits | roofBits | garageBit | (style32 << 6) | parkedCarBit | (driveBucket << 12);

          const placed = tryPlaceBuilding(
            wx,
            wz,
            w,
            d,
            h,
            yawRad,
            BuildingArchetype.SUBURBAN_HOUSE,
            r1,
            colorIdx,
            floors,
            flags,
            0.26
          );
          if (placed) {
            const perpX = -fz;
            const perpZ = fx;
            if (r2 > 0.25) {
              tryPlaceUrbanTree(
                wx - perpX * (w * 0.62) - fx * 1.2,
                wz - perpZ * (w * 0.62) - fz * 1.2,
                0.85 + r1 * 0.4,
                r2 * 6.28
              );
            }
            if (r1 > 0.55) {
              tryPlaceUrbanTree(
                wx + perpX * (w * 0.48) - fx * (d * 0.66),
                wz + perpZ * (w * 0.48) - fz * (d * 0.66),
                0.95 + r2 * 0.45,
                r1 * 6.28
              );
            }
          }
          continue;
        }

        // PART 3 & C: Dense Street-aligned Inner City mid-rises & downtown collar slabs (<3% empty lots)
        if (zRes.zone === 'inner_city' || zRes.zone === 'cbd') {
          if (r1 < 0.025) continue;
          const isSlabTower = r1 > 0.72;
          const floors = isSlabTower ? Math.round(14 + r2 * 14) : Math.round(4 + r2 * 9);
          const w = isSlabTower ? 21 + r2 * 5 : 17 + r2 * 5;
          const d = isSlabTower ? 17 + r1 * 4 : 15 + r1 * 4;
          const lotCenterDist = edgeHalf + 4.0 + d * 0.5;
          const wx = sp.x + outX * lotCenterDist;
          const wz = sp.z + outZ * lotCenterDist;

          const sampleH = sampleTerrainHeight(wx, wz, plan, roadGraph);
          if (Math.abs(sampleH - sp.y) > 4.5) continue;

          tryPlaceBuilding(
            wx,
            wz,
            w + 3.2,
            d + 3.2,
            0.22,
            yawRad,
            BuildingArchetype.URBAN_BLOCK_PAD,
            r1,
            4,
            1,
            0,
            0.24,
            false,
            false,
            1.4
          );

          const midPalette = [2, 3, 4, 5, 6, 7, 9, 14];
          const colorIdx = midPalette[Math.floor(r2 * midPalette.length) % midPalette.length];
          tryPlaceBuilding(
            wx,
            wz,
            w,
            d,
            floors * 3.2,
            yawRad,
            isSlabTower
              ? BuildingArchetype.SKYSCRAPER_SLAB
              : r1 > 0.58
              ? BuildingArchetype.TOWNHOUSE_COURT
              : BuildingArchetype.MIDRISE_COMMERCIAL,
            r1,
            colorIdx,
            floors,
            (Math.floor(r1 * 4) & 3) | ((Math.floor(r2 * 4) & 3) << 2),
            0.24,
            true,
            false,
            1.2
          );
        }
      }
    }
  }

  // 5C. Interior Inner-City block infill & Rural Farmland barns
  const gridStep = 24;
  for (let lz = 12; lz < space.chunkSize; lz += gridStep) {
    for (let lx = 12; lx < space.chunkSize; lx += gridStep) {
      const wx = origin.x + lx;
      const wz = origin.z + lz;

      if (dist2D(wx, wz, plan.cbd.x, plan.cbd.z) < 520) continue;
      if (dist2D(wx, wz, plan.mall.centerX, plan.mall.centerZ) < 195) continue;

      const sample = sampleLocalHeightSlope(wx, wz);
      const zId = sample.zId;
      if (
        zId !== LAND_USE_ZONES.inner_city.numericId &&
        zId !== LAND_USE_ZONES.cbd.numericId &&
        zId !== LAND_USE_ZONES.farmland.numericId
      ) {
        continue;
      }

      const r = hash2D(cx * 19 + lx, cz * 23 + lz, plan.seed + 5119);
      const r2 = hash2D(cz * 13 + lz, cx * 29 + lx, plan.seed + 5441);

      let yaw = plan.harborAngle;
      let nearRoadDist = Infinity;
      if (roadGraph) {
        const nearRoad = queryNearestRoadAt(wx, wz, roadGraph, tmpChunk, 48);
        if (
          nearRoad &&
          nearRoad.edge.tier !== 'highway' &&
          nearRoad.edge.tier !== 'ramp' &&
          nearRoad.edge.samples.length >= 2
        ) {
          nearRoadDist = nearRoad.dist;
          const sp = evalEdgeSampleAtS(nearRoad.edge, nearRoad.s);
          const dxR = sp.x - wx;
          const dzR = sp.z - wz;
          const dR = Math.hypot(dxR, dzR) || 1;
          yaw = Math.atan2(-(dxR / dR), dzR / dR);
        }
      }

      if (zId === LAND_USE_ZONES.inner_city.numericId || zId === LAND_USE_ZONES.cbd.numericId) {
        if (nearRoadDist > 42) continue;
        if (r < 0.06) continue;
        const floors = Math.round(5 + r * 12);
        const w = 17 + r2 * 5;
        const d = 15 + r * 5;
        tryPlaceBuilding(
          wx,
          wz,
          w + 3.0,
          d + 3.0,
          0.2,
          yaw,
          BuildingArchetype.URBAN_BLOCK_PAD,
          r,
          4,
          1,
          0,
          0.24,
          false,
          false,
          1.4
        );
        tryPlaceBuilding(
          wx,
          wz,
          w,
          d,
          floors * 3.2,
          yaw,
          r > 0.72 ? BuildingArchetype.SKYSCRAPER_SLAB : BuildingArchetype.MIDRISE_COMMERCIAL,
          r,
          [3, 4, 5, 6, 7, 9, 14][Math.floor(r2 * 7) % 7],
          floors,
          (Math.floor(r * 4) & 3) | ((Math.floor(r2 * 4) & 3) << 2),
          0.24,
          true,
          false,
          1.2
        );
      } else if (zId === LAND_USE_ZONES.farmland.numericId) {
        if (lx > 54 || lz > 54 || r < 0.74) continue;
        tryPlaceBuilding(
          wx,
          wz,
          14 + r2 * 5,
          10 + r * 4,
          7.5,
          yaw,
          BuildingArchetype.RURAL_FARM,
          r,
          6 + (Math.floor(r2 * 3) % 3),
          1,
          1,
          0.2
        );
      }
    }
  }

  // 5D. PART D: Planned Suburb Clusters (all 14 street patterns & 32 house styles with exact driveways)
  if (roadGraph && roadGraph.suburbLayouts.size > 0) {
    for (let si = 0; si < plan.suburbClusters.length; si++) {
      const cluster = plan.suburbClusters[si];
      if (dist2D(chunkCenterX, chunkCenterZ, cluster.x, cluster.z) > cluster.radius + 170) continue;
      const layout = roadGraph.suburbLayouts.get(cluster.id);
      if (!layout) continue;

      for (let li = 0; li < layout.lots.length; li++) {
        const lot = layout.lots[li];
        space.worldToChunk(lot.wx, lot.wz, tmpChunk);
        if (tmpChunk.cx !== cx || tmpChunk.cz !== cz) continue;

        if (lot.isParkPad) {
          tryPlaceBuilding(
            lot.wx,
            lot.wz,
            lot.width,
            lot.depth,
            0.55,
            lot.yawRad,
            BuildingArchetype.PARK_PLAZA,
            0.5,
            8,
            1,
            1,
            0.24,
            false,
            false,
            1.4
          );
          continue;
        }
        if (lot.isClubhouse) {
          tryPlaceBuilding(
            lot.wx,
            lot.wz,
            lot.width,
            lot.depth,
            8.2,
            lot.yawRad,
            BuildingArchetype.GATED_CLUBHOUSE,
            0.6,
            9,
            1,
            2,
            0.24,
            true,
            false,
            1.4
          );
          continue;
        }
        if (lot.isTownhouse) {
          tryPlaceBuilding(
            lot.wx,
            lot.wz,
            lot.width,
            lot.depth,
            9.2,
            lot.yawRad,
            BuildingArchetype.TOWNHOUSE_COURT,
            0.5,
            lot.colorIdx,
            2,
            0,
            0.26,
            true,
            false,
            1.4
          );
          continue;
        }

        if (!lot.isParkPad) {
          const streetHit = queryNearestRoadAt(lot.wx, lot.wz, roadGraph, tmpChunk, 45);
          if (!streetHit || streetHit.dist > 41 || streetHit.edge.tier === 'highway' || streetHit.edge.tier === 'ramp') {
            continue;
          }
        }
        const style32 = lot.styleIdx & 31;
        const style4 = style32 & 3;
        const roofBits = (lot.roofColorIdx & 7) << 2;
        const garageBit = lot.hasGarage ? 1 << 5 : 0;
        const parkedBit = (lot.styleIdx + lot.colorIdx) % 3 === 0 ? 1 << 11 : 0;
        const driveBucket = clamp(Math.round((lot.drivewayLen - 4.0) / 1.05), 1, 7);
        const flags = style4 | roofBits | garageBit | (style32 << 6) | parkedBit | (driveBucket << 12);
        const family = (style32 >> 2) & 7;
        const floors = family === 1 || family === 4 || family === 6 || family === 7 ? 2 : 1;
        const height = floors === 2 ? 7.8 + (style32 % 3) * 0.45 : 5.2 + (style32 % 3) * 0.35;

        const housePalette = [7, 8, 9, 12, 13, 15];
        const colorIdx = housePalette[lot.colorIdx % housePalette.length];

        const placed = tryPlaceBuilding(
          lot.wx,
          lot.wz,
          lot.width,
          lot.depth,
          height,
          lot.yawRad,
          BuildingArchetype.SUBURBAN_HOUSE,
          (lot.styleIdx + 1) / 33,
          colorIdx,
          floors,
          flags,
          0.26,
          true,
          false,
          1.3
        );
        if (placed) {
          const fx = -Math.sin(lot.yawRad);
          const fz = Math.cos(lot.yawRad);
          const perpX = -fz;
          const perpZ = fx;
          if ((li + si) % 2 === 0) {
            tryPlaceUrbanTree(
              lot.wx - perpX * (lot.width * 0.62) - fx * 1.4,
              lot.wz - perpZ * (lot.width * 0.62) - fz * 1.4,
              0.88 + (li % 3) * 0.14,
              (li * 1.7) % 6.28
            );
          }
          if ((li + si) % 3 === 1) {
            tryPlaceUrbanTree(
              lot.wx + perpX * (lot.width * 0.46) - fx * (lot.depth * 0.68),
              lot.wz + perpZ * (lot.width * 0.46) - fz * (lot.depth * 0.68),
              0.94 + (si % 3) * 0.14,
              (si * 2.1) % 6.28
            );
          }
        }
      }
    }
  }

  // 5E. GAP FILLER PASS: Fill remaining empty urban gaps across every settlement & coastal belt
  if (FEATURE_FLAGS.gapFill && roadGraph) {
    try {
      fillChunkUrbanGaps({
        plan,
        cx,
        cz,
        originX: origin.x,
        originZ: origin.z,
        grid,
        roadGraph,
        space,
        nearbyEdges,
        tryPlaceBuilding,
        tryPlaceUrbanTree,
      });
    } catch (err) {
      console.warn('[LotPlanner] fillChunkUrbanGaps failed cleanly:', err);
    }
  }

  // =========================================================================
  // 6. TREE-LINED URBAN AVENUES, WATERFRONT PROMENADE & SUBURBAN SIDEWALKS
  // =========================================================================
  if (roadGraph && roadGraph.chunkEdgeIndex.has(space.chunkKey(cx, cz))) {
    const edgeIndices = roadGraph.chunkEdgeIndex.get(space.chunkKey(cx, cz))!;
    for (let ei = 0; ei < edgeIndices.length; ei++) {
      const edge = roadGraph.edges[edgeIndices[ei]];
      if (edge.tier === 'highway' || edge.tier === 'ramp') continue;

      const treeStep = edge.tier === 'local' ? 4 : 3; // ~24-32m paired boulevard rhythm
      for (let si = 0; si < edge.samples.length; si += treeStep) {
        const s = edge.samples[si];
        if (s.isBridge || s.isOverpass) continue;
        if (s.s < edge.trimStart + 8 || s.s > edge.totalLength - edge.trimEnd - 8) continue;
        space.worldToChunk(s.x, s.z, tmpChunk);
        if (tmpChunk.cx !== cx || tmpChunk.cz !== cz) continue;

        const zRes = classifyLandUseZone(s.x, s.z, plan);
        if (
          zRes.zone !== 'cbd' &&
          zRes.zone !== 'inner_city' &&
          zRes.zone !== 'inner_suburbs' &&
          zRes.zone !== 'outer_suburbs' &&
          zRes.zone !== 'parks'
        ) {
          continue;
        }

        const off = edge.halfWidth + edge.shoulderWidth + edge.sidewalkWidth + 1.35;
        for (const side of [-1, 1] as const) {
          if (side === -1 && si % 2 === 1 && edge.tier === 'local') continue;
          const px = s.x + s.nx * off * side;
          const pz = s.z + s.nz * off * side;
          const cellX = Math.floor(px - origin.x);
          const cellZ = Math.floor(pz - origin.z);
          if (cellX < 0 || cellX >= space.cellsPerChunk || cellZ < 0 || cellZ >= space.cellsPerChunk) continue;
          if (!grid.isFree(cellX, cellZ)) continue;

          const nearRoad = queryNearestRoadAt(px, pz, roadGraph, tmpChunk);
          if (nearRoad && nearRoad.insideRoad) continue;

          const isSignal = !FEATURE_FLAGS.trafficLights && si === 0 && side === 1 && edge.tier === 'arterial';
          grid.writeCell(cellX, cellZ, isSignal ? OccupancyCell.PROP : OccupancyCell.VEGETATION);
          urbanProps.push(
            px - origin.x,
            s.y,
            pz - origin.z,
            isSignal ? 1.0 : 0.92 + ((si + (side > 0 ? 1 : 0)) % 3) * 0.12,
            Math.atan2(s.nx * side, s.nz * side),
            isSignal ? 4 : 5
          );
        }
      }
    }
  }

  return {
    buildingSpecs: new Float32Array(specFloats),
    urbanProps,
  };
}

/**
 * Computes lightweight distant skyline landmark specs across the entire island once at startup
 * for the single-draw-call SkylineImpostors system (hidden automatically when real chunks load).
 */
export function collectSkylineLandmarkSpecs(
  plan: RegionPlan,
  roadGraph: RoadGraph,
  space: WorldSpace = worldSpace
): SkylineLandmarkSpec[] {
  const out: SkylineLandmarkSpec[] = [];
  const cosC = Math.cos(plan.harborAngle);
  const sinC = Math.sin(plan.harborAngle);
  const tmpC = { cx: 0, cz: 0 };

  for (let bx = -3; bx <= 2; bx++) {
    for (let bz = -3; bz <= 2; bz++) {
      if (CBD_POCKET_PARK_BLOCKS.has(`${bx},${bz}`)) continue;
      const blockCenterLx = (bx + 0.5) * 120;
      const blockCenterLz = (bz + 0.5) * 120;
      const blockWx = plan.cbd.x + blockCenterLx * cosC - blockCenterLz * sinC;
      const blockWz = plan.cbd.z + blockCenterLx * sinC + blockCenterLz * cosC;

      if (bx === -1 && bz === -1) {
        const wy = sampleTerrainHeight(blockWx, blockWz, plan, roadGraph);
        space.worldToChunk(blockWx, blockWz, tmpC);
        out.push({
          wx: blockWx,
          wy,
          wz: blockWz,
          width: 54,
          depth: 54,
          height: 365,
          yawRad: plan.harborAngle,
          colorIdx: 2,
          archetype: BuildingArchetype.LANDMARK_SPIRE,
          cx: tmpC.cx,
          cz: tmpC.cz,
        });
        continue;
      }

      const subOffsets: Array<[number, number, number]> = [
        [-26, -26, Math.PI],
        [26, -26, Math.PI * 0.5],
        [-26, 26, -Math.PI * 0.5],
        [26, 26, 0],
      ];
      for (let si = 0; si < subOffsets.length; si++) {
        const sx = blockCenterLx + subOffsets[si][0];
        const sz = blockCenterLz + subOffsets[si][1];
        const lwx = plan.cbd.x + sx * cosC - sz * sinC;
        const lwz = plan.cbd.z + sx * sinC + sz * cosC;
        const rSeed = hash2D(bx * 17 + si, bz * 23 - si, plan.seed + 3101);
        const rStyle = hash2D(si * 11 - bx, bz * 19 + 5, plan.seed + 3203);
        const rColor = hash2D(bx + 9, bz * 7 + si, plan.seed + 3313);
        const dCenter = dist2D(lwx, lwz, plan.cbd.x, plan.cbd.z);
        const radialT = clamp(1 - dCenter / 560, 0, 1);
        const heightWave = ((bx * 3 + bz * 5 + si * 2) % 4) / 3;
        const floors = clamp(Math.round(30 + radialT * 48 + rSeed * 22 + heightWave * 16), 30, 115);
        const height = floors * 3.15;
        const wy = sampleTerrainHeight(lwx, lwz, plan, roadGraph);
        if (wy <= WORLD_CONFIG.SEA_LEVEL_METERS + 0.8) continue;

        const roadHit = queryNearestRoadAt(lwx, lwz, roadGraph, tmpC);
        if (roadHit && roadHit.insideRoad) continue;

        const facadePalette = [0, 1, 2, 3, 4, 5, 6, 14];
        space.worldToChunk(lwx, lwz, tmpC);
        out.push({
          wx: lwx,
          wy,
          wz: lwz,
          width: 28 + rSeed * 10,
          depth: 27 + rStyle * 10,
          height,
          yawRad: plan.harborAngle + subOffsets[si][2],
          colorIdx: facadePalette[Math.floor(rColor * facadePalette.length) % facadePalette.length],
          archetype:
            rStyle < 0.30
              ? BuildingArchetype.SKYSCRAPER_STEPPED
              : rStyle < 0.54
                ? BuildingArchetype.SKYSCRAPER_TWIN
                : rStyle < 0.78
                  ? BuildingArchetype.SKYSCRAPER_TAPERED
                  : BuildingArchetype.SKYSCRAPER_SLAB,
          cx: tmpC.cx,
          cz: tmpC.cz,
        });
      }
    }
  }

  // Secondary Mid-Size Cities skyline impostors (Northport City, Westcrest City & Solis Bay)
  for (let ci = 0; ci < plan.cities.length; ci++) {
    const city = plan.cities[ci];
    const isCoastal = city.id === 'city-solisbay';
    const cityYaw = isCoastal && plan.coastalCity ? plan.coastalCity.axisAngle : plan.harborAngle;
    const cosCity = Math.cos(cityYaw);
    const sinCity = Math.sin(cityYaw);
    for (let bx = -1; bx <= 0; bx++) {
      for (let bz = -1; bz <= 0; bz++) {
        const lwx = city.x + (bx + 0.5) * 96 * cosCity - (bz + 0.5) * 96 * sinCity;
        const lwz = city.z + (bx + 0.5) * 96 * sinCity + (bz + 0.5) * 96 * cosCity;
        const wy = sampleTerrainHeight(lwx, lwz, plan, roadGraph);
        space.worldToChunk(lwx, lwz, tmpC);
        out.push({
          wx: lwx,
          wy,
          wz: lwz,
          width: 26,
          depth: 24,
          height: isCoastal ? 68 + ((Math.abs(bx) + Math.abs(bz)) % 3) * 18 : 58 + ((Math.abs(bx) + Math.abs(bz) + ci) % 3) * 22,
          yawRad: cityYaw,
          colorIdx: isCoastal ? 2 : (ci * 2 + Math.abs(bx) + 1) % 6,
          archetype: isCoastal && bx === 0 ? BuildingArchetype.SKYSCRAPER_TAPERED : BuildingArchetype.SKYSCRAPER_STEPPED,
          cx: tmpC.cx,
          cz: tmpC.cz,
        });
      }
    }
  }

  if (plan.coastalCity) {
    const lh = plan.coastalCity.lighthousePt;
    const lhy = sampleTerrainHeight(lh.x, lh.z, plan, roadGraph);
    space.worldToChunk(lh.x, lh.z, tmpC);
    out.push({
      wx: lh.x,
      wy: lhy,
      wz: lh.z,
      width: 14,
      depth: 14,
      height: 31,
      yawRad: plan.coastalCity.axisAngle,
      colorIdx: 15,
      archetype: BuildingArchetype.LIGHTHOUSE,
      cx: tmpC.cx,
      cz: tmpC.cz,
    });
  }

  const mallY = sampleTerrainHeight(plan.mall.centerX, plan.mall.centerZ, plan, roadGraph);
  space.worldToChunk(plan.mall.centerX, plan.mall.centerZ, tmpC);
  out.push({
    wx: plan.mall.centerX,
    wy: mallY,
    wz: plan.mall.centerZ,
    width: 84,
    depth: 56,
    height: 18,
    yawRad: plan.mall.angleRad,
    colorIdx: 4,
    archetype: BuildingArchetype.SHOPPING_MALL,
    cx: tmpC.cx,
    cz: tmpC.cz,
  });

  const airCos = Math.cos(plan.airport.angleRad);
  const airSin = Math.sin(plan.airport.angleRad);
  const twx = plan.airport.centerX + 96 * airCos - 134 * airSin;
  const twz = plan.airport.centerZ + 96 * airSin + 134 * airCos;
  space.worldToChunk(twx, twz, tmpC);
  out.push({
    wx: twx,
    wy: plan.airport.elevation,
    wz: twz,
    width: 16,
    depth: 16,
    height: 54,
    yawRad: plan.airport.angleRad,
    colorIdx: 4,
    archetype: BuildingArchetype.AIRPORT_TOWER,
    cx: tmpC.cx,
    cz: tmpC.cz,
  });

  // Far-fill mid-rise urban massing impostors across settlement rings (auto-hidden when chunks load)
  if (FEATURE_FLAGS.gapFill) {
    try {
      const capPerCity = GAP_FILL_CONFIG.farFillMaxPerSettlement;
      for (const st of plan.settlements) {
        if (st.sizeClass === 'village') continue;
        const axis = st.id === 'city-solisbay' && plan.coastalCity ? plan.coastalCity.axisAngle : plan.harborAngle;
        const cosS = Math.cos(axis);
        const sinS = Math.sin(axis);
        const stepM = st.sizeClass === 'metropolis' ? 140 : 120;
        const minR = st.sizeClass === 'metropolis' ? 540 : st.coreRadius * 0.65;
        const maxR = Math.min(st.innerRingRadius, st.sizeClass === 'metropolis' ? 1550 : 950);
        const maxGrid = Math.min(8, Math.ceil(maxR / stepM));
        let added = 0;

        for (let gx = -maxGrid; gx <= maxGrid && added < capPerCity; gx++) {
          for (let gz = -maxGrid; gz <= maxGrid && added < capPerCity; gz++) {
            const lx = gx * stepM;
            const lz = gz * stepM;
            const d = Math.hypot(lx, lz);
            if (d < minR || d > maxR) continue;
            const wx = st.x + lx * cosS - lz * sinS;
            const wz = st.z + lx * sinS + lz * cosS;
            const wy = sampleTerrainHeight(wx, wz, plan, roadGraph);
            if (wy <= WORLD_CONFIG.SEA_LEVEL_METERS + 1.2) continue;
            const rHit = queryNearestRoadAt(wx, wz, roadGraph, tmpC);
            if (rHit && rHit.insideRoad) continue;
            const tGrad = clamp(1 - (d - minR) / Math.max(120, maxR - minR), 0, 1);
            const rH = hash2D(gx * 13, gz * 17, plan.seed + 9803);
            const floors = Math.round(4 + tGrad * (st.sizeClass === 'metropolis' ? 14 : 7) + rH * 5);
            space.worldToChunk(wx, wz, tmpC);
            out.push({
              wx,
              wy,
              wz,
              width: 34 + rH * 14,
              depth: 30 + rH * 12,
              height: floors * 3.1,
              yawRad: axis,
              colorIdx: [2, 3, 4, 5, 6, 9, 14][(Math.abs(gx) + Math.abs(gz)) % 7],
              archetype: BuildingArchetype.SKYSCRAPER_SLAB,
              cx: tmpC.cx,
              cz: tmpC.cz,
            });
            added++;
          }
        }
      }
    } catch {
      // Safe fallback: landmark impostors already added above
    }
  }

  void sdOrientedBox2D;
  void worldToBasis;

  return out;
}
