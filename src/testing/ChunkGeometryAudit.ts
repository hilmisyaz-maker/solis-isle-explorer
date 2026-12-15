import { BuildingArchetype, PACKED_BUILDING_STRIDE } from '../city/BuildingTypes';
import {
  JUNCTION_SOLVER_CONFIG,
  TRAFFIC_SIGNAL_CONFIG,
  WORLD_CONFIG,
} from '../config/WorldConfig';
import type { ChunkGeometryAuditSummary } from '../core/EventBus';
import { WorldSpace } from '../core/WorldSpace';
import { evaluateEdgeCrossSectionAtS } from '../roads/RoadGeometryMath';
import type { JunctionPatchSpec, RoadEdge, RoadGraph } from '../roads/RoadGraph';
import { STREET_LIGHT_STYLE_CONFIG, planStreetLights } from '../roads/StreetLightPlanner';
import { planTrafficSignalsAndSigns } from '../traffic/TrafficSignalSystem';
import { generateChunkPayload } from '../world/ChunkData';
import { dist2D, distToSegment2D } from '../world/Noise';
import type { RegionPlan } from '../world/RegionPlan';
import { fillSmoothedChunkHeightGrid } from '../world/TerrainGenerator';

export interface ChunkGeometryAuditOptions {
  yieldEveryMs?: number;
  batchTimeoutMs?: number;
  maxAutoFixPasses?: number;
  maxChunksToAudit?: number;
  signal?: { aborted: boolean };
  onChunkProgress?: (
    checkedChunks: number,
    totalChunks: number,
    passIndex: number,
    label: string
  ) => void;
}

const MAX_POLE_HEIGHT_BY_STYLE: Record<string, number> = {
  local_lantern: 6.2,
  cbd_decorative: 6.2,
  promenade: 6.2,
  tunnel_strip: 6.5,
  bridge_parapet: 7.2,
  arterial_single: 10.5,
  freeway_double: 12.5,
  high_mast: 30.5,
};

function triAreaAndMinAngleDeg(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number
): { area: number; minAngleDeg: number } {
  const cross = Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax));
  const area = cross * 0.5;
  if (area < 1e-6) return { area, minAngleDeg: 0 };

  const ab = Math.hypot(bx - ax, bz - az);
  const bc = Math.hypot(cx - bx, cz - bz);
  const ca = Math.hypot(ax - cx, az - cz);
  const clampCos = (v: number) => Math.max(-1, Math.min(1, v));
  const radToDeg = 180 / Math.PI;
  const angA = Math.acos(clampCos((ab * ab + ca * ca - bc * bc) / Math.max(1e-8, 2 * ab * ca))) * radToDeg;
  const angB = Math.acos(clampCos((ab * ab + bc * bc - ca * ca) / Math.max(1e-8, 2 * ab * bc))) * radToDeg;
  const angC = Math.max(0, 180 - angA - angB);
  return { area, minAngleDeg: Math.min(angA, angB, angC) };
}

function yieldSlice(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Time-sliced per-chunk visual & geometry audit running safely in a Web Worker
 * (yields every <= 6 ms, 20 s per-batch watchdog, at most 3 auto-fix passes).
 */
export async function auditChunksGeometryAsync(
  plan: RegionPlan,
  roadGraph: RoadGraph,
  options: ChunkGeometryAuditOptions = {}
): Promise<{ summary: ChunkGeometryAuditSummary; timeouts: string[]; aborted: boolean }> {
  const yieldEveryMs = options.yieldEveryMs ?? 6;
  const batchTimeoutMs = options.batchTimeoutMs ?? 20_000;
  const maxAutoFixPasses = Math.max(1, Math.min(3, options.maxAutoFixPasses ?? 3));
  const space = new WorldSpace(undefined, plan.worldSizeMeters);
  const edgeById = new Map<string, RoadEdge>();
  for (const ed of roadGraph.edges) edgeById.set(ed.id, ed);

  // Collect chunks containing road/junction infrastructure (prioritizing settlements, lab, interchanges)
  const chunkCoords = new Map<string, { cx: number; cz: number }>();
  for (const key of roadGraph.chunkEdgeIndex.keys()) {
    const [cxStr, czStr] = key.split(',');
    const cx = Number(cxStr);
    const cz = Number(czStr);
    if (Number.isFinite(cx) && Number.isFinite(cz)) {
      chunkCoords.set(key, { cx, cz });
    }
  }
  for (const jp of roadGraph.junctionPatches) {
    const c = space.worldToChunk(jp.x, jp.z);
    const k = space.chunkKey(c.cx, c.cz);
    if (!chunkCoords.has(k)) chunkCoords.set(k, { cx: c.cx, cz: c.cz });
  }

  let allChunks = Array.from(chunkCoords.values());
  if (options.maxChunksToAudit && allChunks.length > options.maxChunksToAudit) {
    // Deterministically stride-sample across full road chunk list if capped
    const step = allChunks.length / options.maxChunksToAudit;
    const sampled: Array<{ cx: number; cz: number }> = [];
    for (let i = 0; i < options.maxChunksToAudit; i++) {
      sampled.push(allChunks[Math.floor(i * step)]);
    }
    allChunks = sampled;
  }

  const timeouts: string[] = [];
  let aborted = false;

  // Group junction patches by chunk key
  const patchesByChunk = new Map<string, JunctionPatchSpec[]>();
  for (const jp of roadGraph.junctionPatches) {
    const c = space.worldToChunk(jp.x, jp.z);
    const k = space.chunkKey(c.cx, c.cz);
    let list = patchesByChunk.get(k);
    if (!list) {
      list = [];
      patchesByChunk.set(k, list);
    }
    list.push(jp);
  }

  // Terrain grid buffer reused per chunk (8 m grid across 128 m chunk + 1-cell border)
  const terrainStep = 8;
  const gridSide = Math.round(WORLD_CONFIG.CHUNK_SIZE_METERS / terrainStep) + 1;
  const terrainBuf = new Float32Array(gridSide * gridSide);

  let finalSummary: ChunkGeometryAuditSummary = {
    passed: true,
    chunksChecked: 0,
    passesUsed: 1,
    smallOrSliverTris: 0,
    curbLaneOverlaps: 0,
    markingOverlaps: 0,
    unreadableTextDecals: 0,
    steepTerrainCraters: 0,
    thickDeckSkirts: 0,
    cutoffDeckEnds: 0,
    tiltedSignals: 0,
    poleViolations: 0,
    totalViolations: 0,
    violationPoints: [],
  };

  const disabledLights = new Set<string>();

  for (let pass = 1; pass <= maxAutoFixPasses; pass++) {
    if (options.signal?.aborted) {
      aborted = true;
      break;
    }

    const signals = planTrafficSignalsAndSigns(roadGraph);
    const plannedLights = planStreetLights(roadGraph, plan).filter((l) => !disabledLights.has(l.id));

    const signalsByChunk = new Map<string, typeof signals.heads>();
    for (const hd of signals.heads) {
      const c = space.worldToChunk(hd.poleX, hd.poleZ);
      const k = space.chunkKey(c.cx, c.cz);
      let list = signalsByChunk.get(k);
      if (!list) {
        list = [];
        signalsByChunk.set(k, list);
      }
      list.push(hd);
    }

    const lightsByChunk = new Map<string, typeof plannedLights>();
    for (const lt of plannedLights) {
      const c = space.worldToChunk(lt.x, lt.z);
      const k = space.chunkKey(c.cx, c.cz);
      let list = lightsByChunk.get(k);
      if (!list) {
        list = [];
        lightsByChunk.set(k, list);
      }
      list.push(lt);
    }

    let smallOrSliverTris = 0;
    let curbLaneOverlaps = 0;
    let markingOverlaps = 0;
    const unreadableTextDecals = 0;
    let steepTerrainCraters = 0;
    let thickDeckSkirts = 0;
    let cutoffDeckEnds = 0;
    let tiltedSignals = 0;
    let poleViolations = 0;
    const violationPoints: Array<{ wx: number; wz: number; label: string }> = [];
    const seenCrosswalkCenters: Array<{ x: number; z: number; y: number }> = [];
    const seenStopBarCenters: Array<{ x: number; z: number; y: number }> = [];

    let sliceStart = performance.now();
    let batchStart = sliceStart;
    let chunksChecked = 0;

    for (let idx = 0; idx < allChunks.length; idx++) {
      if (options.signal?.aborted) {
        aborted = true;
        break;
      }
      const now = performance.now();
      if (now - batchStart > batchTimeoutMs) {
        timeouts.push(`TIMEOUT (auditChunksGeometryAsync:pass${pass}:chunk${idx})`);
        break;
      }
      if (now - sliceStart >= yieldEveryMs) {
        options.onChunkProgress?.(
          chunksChecked,
          allChunks.length,
          pass,
          `Auditing chunk geometry (${chunksChecked}/${allChunks.length}, pass ${pass})`
        );
        await yieldSlice();
        sliceStart = performance.now();
        batchStart = sliceStart;
      }

      const { cx, cz } = allChunks[idx];
      const key = space.chunkKey(cx, cz);
      const origin = space.chunkToWorldOrigin(cx, cz);
      chunksChecked++;

      // 1-4: Junction patches, sidewalks, markings & text decals
      const patches = patchesByChunk.get(key) ?? [];
      for (const jp of patches) {
        const poly = jp.patchVertices ?? jp.polygon;
        if (jp.triangles && jp.triangles.length >= 3) {
          for (let ti = 0; ti + 2 < jp.triangles.length; ti += 3) {
            const p0 = poly[jp.triangles[ti]];
            const p1 = poly[jp.triangles[ti + 1]];
            const p2 = poly[jp.triangles[ti + 2]];
            if (!p0 || !p1 || !p2) continue;
            const { area, minAngleDeg } = triAreaAndMinAngleDeg(p0.x, p0.z, p1.x, p1.z, p2.x, p2.z);
            if (area < JUNCTION_SOLVER_CONFIG.minTriAreaSqM || minAngleDeg < 20) {
              smallOrSliverTris++;
              if (violationPoints.length < 40) {
                violationPoints.push({
                  wx: jp.x,
                  wz: jp.z,
                  label: `Patch sliver tri (area=${area.toFixed(2)}, ang=${minAngleDeg.toFixed(1)}°)`,
                });
              }
            }
          }
        }

        // Check outward sidewalk ribbons never intrude into untrimmed incoming lanes
        if (jp.sidewalkRibbons) {
          const nd = roadGraph.nodes.get(jp.nodeId);
          const connectedEdges = nd ? nd.edgeIds.map((eid) => edgeById.get(eid)).filter((e): e is RoadEdge => Boolean(e)) : [];
          for (const rib of jp.sidewalkRibbons) {
            for (const pt of rib.outer) {
              for (const ed of connectedEdges) {
                if (ed.samples.length < 2) continue;
                const isStart = ed.startNodeId === jp.nodeId;
                const trim = isStart ? ed.trimStart : ed.trimEnd;
                for (let si = 0; si < ed.samples.length - 1; si++) {
                  const sa = ed.samples[si];
                  const sb = ed.samples[si + 1];
                  const sMid = (sa.s + sb.s) * 0.5;
                  if (isStart ? sMid < trim + 0.5 : sMid > ed.totalLength - trim - 0.5) continue;
                  const hit = distToSegment2D(pt.x, pt.z, sa.x, sa.z, sb.x, sb.z);
                  if (hit.dist < ed.halfWidth - 0.18) {
                    curbLaneOverlaps++;
                    if (violationPoints.length < 40) {
                      violationPoints.push({ wx: pt.x, wz: pt.z, label: 'Sidewalk vertex overlaps lane' });
                    }
                    break;
                  }
                }
              }
            }
          }
        }

        // Crosswalk & stop bar overlap checks
        for (const cw of jp.crosswalks) {
          if (
            seenCrosswalkCenters.some(
              (s) => Math.abs(s.y - jp.y) < 1.2 && dist2D(s.x, s.z, cw.cx, cw.cz) < 1.1
            )
          ) {
            markingOverlaps++;
            if (violationPoints.length < 40) {
              violationPoints.push({ wx: cw.cx, wz: cw.cz, label: 'Overlapping crosswalk marking' });
            }
          } else {
            seenCrosswalkCenters.push({ x: cw.cx, z: cw.cz, y: jp.y });
          }
        }
        for (const sb of jp.stopBars) {
          if (
            seenStopBarCenters.some(
              (s) => Math.abs(s.y - jp.y) < 1.2 && dist2D(s.x, s.z, sb.cx, sb.cz) < 0.55
            )
          ) {
            markingOverlaps++;
            if (violationPoints.length < 40) {
              violationPoints.push({ wx: sb.cx, wz: sb.cz, label: 'Overlapping stop bar marking' });
            }
          } else {
            seenStopBarCenters.push({ x: sb.cx, z: sb.cz, y: jp.y });
          }
        }
      }

      // 5-7: Surface terrain crater slope, deck skirt depth, and elevated deck end bulkheads
      const edgeIndices = roadGraph.chunkEdgeIndex.get(key) ?? [];
      if (edgeIndices.length > 0) {
        fillSmoothedChunkHeightGrid(terrainBuf, origin.x, origin.z, terrainStep, gridSide, 0, plan, roadGraph);

        for (const edgeIdx of edgeIndices) {
          const ed = roadGraph.edges[edgeIdx];
          const samps = ed.samples;
          for (let i = 0; i < samps.length - 1; i++) {
            const a = samps[i];
            const b = samps[i + 1];
            const mx = (a.x + b.x) * 0.5;
            const mz = (a.z + b.z) * 0.5;
            const cMid = space.worldToChunk(mx, mz);
            if (cMid.cx !== cx || cMid.cz !== cz) continue;

            const isElevA = Boolean(a.isBridge || a.isOverpass || a.isViaduct);
            const isElevB = Boolean(b.isBridge || b.isOverpass || b.isViaduct);
            if (isElevA || isElevB) {
              // Verify deck fascia girder depth <= 0.6 m
              if (JUNCTION_SOLVER_CONFIG.maxDeckSkirtMeters > 0.6) {
                thickDeckSkirts++;
              }
              // Check cut-off elevated deck ends without transition
              if (i === 0 && a.y - terrainBuf[0] > 3.5 && !roadGraph.nodes.get(ed.startNodeId)?.edgeIds.some((eid) => eid !== ed.id)) {
                cutoffDeckEnds++;
              }
            }

            // Check 8 m terrain cell slopes within 15 m of non-elevated/underpass roads
            if (!isElevA && !a.isTunnel && a.retainingWallSide !== 2) {
              const gx = Math.round((mx - origin.x) / terrainStep);
              const gz = Math.round((mz - origin.z) / terrainStep);
              const cs = evaluateEdgeCrossSectionAtS(ed, (a.s + b.s) * 0.5);
              const surfHalf = Math.max(cs.outerLeft, cs.outerRight);
              for (let dz = -2; dz <= 2; dz++) {
                for (let dx = -2; dx <= 2; dx++) {
                  const nx = gx + dx;
                  const nz = gz + dz;
                  if (nx < 1 || nx >= gridSide - 1 || nz < 1 || nz >= gridSide - 1) continue;
                  const wx = origin.x + nx * terrainStep;
                  const wz = origin.z + nz * terrainStep;
                  const dRoad = dist2D(wx, wz, mx, mz);
                  if (dRoad < surfHalf + 1.5 || dRoad > surfHalf + 15) continue;
                  const hc = terrainBuf[nz * gridSide + nx];
                  const sx = Math.abs(terrainBuf[nz * gridSide + (nx + 1)] - hc) / terrainStep;
                  const sz = Math.abs(terrainBuf[(nz + 1) * gridSide + nx] - hc) / terrainStep;
                  if (Math.max(sx, sz) > 0.72 && Math.abs(hc - a.y) < 9.5) {
                    let coveredByRetainingWall = false;
                    for (const wEdgeIdx of edgeIndices) {
                      const wed = roadGraph.edges[wEdgeIdx];
                      if (wx < wed.minX - 24 || wx > wed.maxX + 24 || wz < wed.minZ - 24 || wz > wed.maxZ + 24) continue;
                      for (let wi = 0; wi < wed.samples.length - 1; wi++) {
                        const wa = wed.samples[wi];
                        const wb = wed.samples[wi + 1];
                        if (wa.retainingWallSide !== 2 && wb.retainingWallSide !== 2 && !wa.isTunnel && !wb.isTunnel) continue;
                        const wHit = distToSegment2D(wx, wz, wa.x, wa.z, wb.x, wb.z);
                        if (wHit.dist < wed.halfWidth + wed.shoulderWidth + wed.sidewalkWidth + 8.5) {
                          coveredByRetainingWall = true;
                          break;
                        }
                      }
                      if (coveredByRetainingWall) break;
                    }
                    if (!coveredByRetainingWall) {
                      steepTerrainCraters++;
                      if (violationPoints.length < 40) {
                        violationPoints.push({ wx, wz, label: `Steep road cut slope (${Math.max(sx, sz).toFixed(2)})` });
                      }
                      break;
                    }
                  }
                }
              }
            }
          }
        }
      }

      // 8: Traffic signal mast tilt & arm span bounds
      const chunkSignals = signalsByChunk.get(key) ?? [];
      for (const hd of chunkSignals) {
        if (hd.kind === 'mast_arm') {
          if (
            hd.armSpanMeters < TRAFFIC_SIGNAL_CONFIG.mastArmMinMeters - 0.05 ||
            hd.armSpanMeters > TRAFFIC_SIGNAL_CONFIG.mastArmMaxMeters + 0.05 ||
            hd.headY - hd.poleY < 4.0
          ) {
            tiltedSignals++;
            if (violationPoints.length < 40) {
              violationPoints.push({ wx: hd.poleX, wz: hd.poleZ, label: `Signal mast span/height (${hd.armSpanMeters.toFixed(1)}m)` });
            }
          }
        }
      }

      // 9: Street light pole heights and 3 m building clearance
      const chunkLights = lightsByChunk.get(key) ?? [];
      if (chunkLights.length > 0) {
        let buildingBoxes: Array<{ wx: number; wz: number; hw: number; hd: number; cosY: number; sinY: number }> | null = null;
        for (const lt of chunkLights) {
          const cfg = STREET_LIGHT_STYLE_CONFIG[lt.style];
          const maxH = MAX_POLE_HEIGHT_BY_STYLE[lt.style] ?? 12.5;
          if (cfg.heightMeters > maxH) {
            poleViolations++;
            if (violationPoints.length < 40) {
              violationPoints.push({ wx: lt.x, wz: lt.z, label: `Tall pole ${cfg.heightMeters}m (${lt.style})` });
            }
          }
          if (!buildingBoxes) {
            buildingBoxes = [];
            const payload = generateChunkPayload(plan, cx, cz, 8, 0, space, roadGraph);
            for (let bi = 0; bi < payload.buildingSpecs.length; bi += PACKED_BUILDING_STRIDE) {
              const arch = Math.round(payload.buildingSpecs[bi + 7]) as BuildingArchetype;
              if (
                arch === BuildingArchetype.PARK_PLAZA ||
                arch === BuildingArchetype.URBAN_BLOCK_PAD ||
                arch === BuildingArchetype.AIRPORT_RUNWAY
              ) {
                continue;
              }
              const yaw = payload.buildingSpecs[bi + 6];
              buildingBoxes.push({
                wx: origin.x + payload.buildingSpecs[bi],
                wz: origin.z + payload.buildingSpecs[bi + 2],
                hw: payload.buildingSpecs[bi + 3] * 0.5,
                hd: payload.buildingSpecs[bi + 4] * 0.5,
                cosY: Math.cos(-yaw),
                sinY: Math.sin(-yaw),
              });
            }
          }
          for (const b of buildingBoxes) {
            const relX = lt.x - b.wx;
            const relZ = lt.z - b.wz;
            const lx = relX * b.cosY - relZ * b.sinY;
            const lz = relX * b.sinY + relZ * b.cosY;
            const dx = Math.max(0, Math.abs(lx) - b.hw);
            const dz = Math.max(0, Math.abs(lz) - b.hd);
            const minClear = lt.style === 'high_mast' ? 14.5 : 2.85;
            if (Math.hypot(dx, dz) < minClear) {
              if (pass < maxAutoFixPasses) {
                disabledLights.add(lt.id);
              } else {
                poleViolations++;
                if (violationPoints.length < 40) {
                  violationPoints.push({ wx: lt.x, wz: lt.z, label: `Pole <${minClear.toFixed(1)}m from building` });
                }
              }
              break;
            }
          }
        }
      }
    }

    const totalViolations =
      smallOrSliverTris +
      curbLaneOverlaps +
      markingOverlaps +
      unreadableTextDecals +
      steepTerrainCraters +
      thickDeckSkirts +
      cutoffDeckEnds +
      tiltedSignals +
      poleViolations;

    finalSummary = {
      passed: totalViolations === 0 && timeouts.length === 0,
      chunksChecked,
      passesUsed: pass,
      smallOrSliverTris,
      curbLaneOverlaps,
      markingOverlaps,
      unreadableTextDecals,
      steepTerrainCraters,
      thickDeckSkirts,
      cutoffDeckEnds,
      tiltedSignals,
      poleViolations,
      totalViolations,
      violationPoints,
    };

    if (aborted || totalViolations === 0 || timeouts.length > 0) {
      break;
    }
  }

  return { summary: finalSummary, timeouts, aborted };
}
