import * as THREE from 'three';
import { QualityPresetConfig, WORLD_CONFIG } from '../config/WorldConfig';
import { worldEvents } from '../core/EventBus';
import { IndexedDbChunkCache } from '../core/IndexedDbCache';
import { ChunkOccupancyGrid } from '../core/OccupancyGrid';
import { worldSpace } from '../core/WorldSpace';
import { GeneratedChunkPayload, generateChunkPayload } from './ChunkData';
import type { ChunkWorkerRequest, ChunkWorkerResponse } from './ChunkWorker';
import { RegionPlan } from './RegionPlan';
import { sampleBaseElevation } from './TerrainGenerator';
import { RoadGraph } from '../roads/RoadGraph';
import {
  RoadSharedMaterials,
  buildChunkRoadGroup,
  createRoadSharedMaterials,
} from '../roads/RoadMeshBuilder';
import {
  BuildingSharedMaterials,
  buildChunkBuildingsGroup,
  createBuildingSharedMaterials,
  updateBuildingNightIntensity,
} from '../city/BuildingGenerator';
import { BuildingCollider } from '../city/BuildingTypes';

interface LoadedChunk {
  key: string;
  cx: number;
  cz: number;
  lodLevel: 0 | 1 | 2;
  lodSegments: number;
  group: THREE.Group;
  terrainMesh: THREE.Mesh;
  terrainGeometry: THREE.BufferGeometry;
  extraGeometries: THREE.BufferGeometry[];
  naturalColors: Float32Array;
  zoningColors: Float32Array;
  occupancy: ChunkOccupancyGrid;
  colliders: BuildingCollider[];
  lastTouchedFrame: number;
}

interface PendingJob {
  key: string;
  cx: number;
  cz: number;
  lodLevel: 0 | 1 | 2;
  lodSegments: number;
  distSq: number;
}

interface SharedScatterAssets {
  pineGeo: THREE.BufferGeometry;
  pineMat: THREE.MeshStandardMaterial;
  broadGeo: THREE.BufferGeometry;
  broadMat: THREE.MeshStandardMaterial;
  palmGeo: THREE.BufferGeometry;
  palmMat: THREE.MeshStandardMaterial;
  rockGeo: THREE.BufferGeometry;
  rockMat: THREE.MeshStandardMaterial;
}

function mergeGeosSimple(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIdx = 0;
  for (const p of parts) {
    totalVerts += p.getAttribute('position').count;
    totalIdx += p.index ? p.index.count : p.getAttribute('position').count;
  }
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const indices = new Uint32Array(totalIdx);

  let vOffset = 0;
  let iOffset = 0;
  for (const p of parts) {
    const posAttr = p.getAttribute('position');
    const normAttr = p.getAttribute('normal');
    for (let i = 0; i < posAttr.count; i++) {
      positions[(vOffset + i) * 3] = posAttr.getX(i);
      positions[(vOffset + i) * 3 + 1] = posAttr.getY(i);
      positions[(vOffset + i) * 3 + 2] = posAttr.getZ(i);
      normals[(vOffset + i) * 3] = normAttr.getX(i);
      normals[(vOffset + i) * 3 + 1] = normAttr.getY(i);
      normals[(vOffset + i) * 3 + 2] = normAttr.getZ(i);
    }
    if (p.index) {
      for (let i = 0; i < p.index.count; i++) {
        indices[iOffset + i] = p.index.getX(i) + vOffset;
      }
      iOffset += p.index.count;
    } else {
      for (let i = 0; i < posAttr.count; i++) {
        indices[iOffset + i] = vOffset + i;
      }
      iOffset += posAttr.count;
    }
    vOffset += posAttr.count;
    p.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  return out;
}

function createSharedScatterAssets(): SharedScatterAssets {
  const trunk1 = new THREE.CylinderGeometry(0.32, 0.45, 3.2, 6);
  trunk1.translate(0, 1.6, 0);
  const coneA = new THREE.ConeGeometry(2.1, 4.2, 7);
  coneA.translate(0, 4.4, 0);
  const coneB = new THREE.ConeGeometry(1.5, 3.4, 7);
  coneB.translate(0, 6.4, 0);
  const pineGeo = mergeGeosSimple([trunk1, coneA, coneB]);

  const trunk2 = new THREE.CylinderGeometry(0.28, 0.46, 2.7, 6);
  trunk2.translate(0, 1.35, 0);
  const crownBase = new THREE.DodecahedronGeometry(2.15, 1);
  crownBase.scale(1.12, 0.78, 1.08);
  crownBase.translate(0, 3.65, 0);
  const crownMid = new THREE.DodecahedronGeometry(1.65, 1);
  crownMid.scale(1.04, 0.85, 0.98);
  crownMid.translate(0.32, 4.95, -0.2);
  const crownTop = new THREE.DodecahedronGeometry(1.2, 1);
  crownTop.translate(-0.22, 5.85, 0.25);
  const broadGeo = mergeGeosSimple([trunk2, crownBase, crownMid, crownTop]);

  const palmTrunk = new THREE.CylinderGeometry(0.22, 0.38, 5.2, 6);
  palmTrunk.translate(0, 2.6, 0);
  const palmCrown = new THREE.ConeGeometry(2.6, 1.8, 7);
  palmCrown.translate(0, 5.4, 0);
  const palmGeo = mergeGeosSimple([palmTrunk, palmCrown]);

  const rockGeo = new THREE.DodecahedronGeometry(1.35, 0);
  rockGeo.scale(1.2, 0.72, 1.0);
  rockGeo.translate(0, 0.45, 0);

  return {
    pineGeo,
    pineMat: new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.88 }),
    broadGeo,
    broadMat: new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.85 }),
    palmGeo,
    palmMat: new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.82 }),
    rockGeo,
    rockMat: new THREE.MeshStandardMaterial({ color: '#7a7d80', roughness: 0.92 }),
  };
}

/**
 * Streams deterministic 128 m chunks asynchronously via Web Worker pool + IndexedDB cache.
 * Supports 3 LOD levels, instant Z zoning color swap, and floating origin updates.
 */
export class ChunkManager {
  readonly rootGroup = new THREE.Group();
  private readonly chunks = new Map<string, LoadedChunk>();
  private readonly inFlight = new Set<string>();
  private readonly cache: IndexedDbChunkCache;
  private readonly terrainMaterial: THREE.MeshStandardMaterial;
  private readonly scatterAssets: SharedScatterAssets;

  private workers: Worker[] = [];
  private workersWithGraph = new WeakSet<Worker>();
  private workerCursor = 0;
  private nextRequestId = 1;
  private pendingCallbacks = new Map<number, (res: ChunkWorkerResponse) => void>();
  private pendingWorkerTimeouts = new Map<number, ReturnType<typeof setTimeout>>();

  private plan: RegionPlan;
  private roadGraph: RoadGraph;
  private quality: QualityPresetConfig;
  private readonly roadMaterials: RoadSharedMaterials;
  private readonly buildingMaterials: BuildingSharedMaterials;
  private zoningOverlay = false;
  private frameCounter = 0;
  private lastDuskBucket = -1;
  private readonly readyInstallQueue: Array<{
    payload: GeneratedChunkPayload;
    lodLevel: 0 | 1 | 2;
    fromCache: boolean;
  }> = [];

  private readonly tmpMatrix = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpPlayerChunk = { cx: 0, cz: 0 };
  private readonly tmpRenderOrigin = { x: 0, y: 0, z: 0 };

  private unsubOrigin: (() => void) | null = null;

  constructor(
    scene: THREE.Scene,
    plan: RegionPlan,
    roadGraph: RoadGraph,
    quality: QualityPresetConfig
  ) {
    this.rootGroup.name = 'ChunkWorldRoot';
    scene.add(this.rootGroup);

    this.plan = plan;
    this.roadGraph = roadGraph;
    this.quality = quality;
    this.cache = new IndexedDbChunkCache(quality.maxChunkCacheEntries);
    this.terrainMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.9,
      metalness: 0.04,
      flatShading: false,
    });
    this.scatterAssets = createSharedScatterAssets();
    this.roadMaterials = createRoadSharedMaterials();
    this.buildingMaterials = createBuildingSharedMaterials();

    this.initWorkerPool();
    this.unsubOrigin = worldEvents.on('originRecentered', () => {
      this.syncAllChunkRenderPositions();
    });
  }

  private initWorkerPool(): void {
    if (typeof Worker === 'undefined') return;
    for (let i = 0; i < WORLD_CONFIG.WORKER_POOL_SIZE; i++) {
      try {
        const w = new Worker(new URL('./ChunkWorker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (ev: MessageEvent<ChunkWorkerResponse>) => {
          const cb = this.pendingCallbacks.get(ev.data.requestId);
          if (cb) {
            this.pendingCallbacks.delete(ev.data.requestId);
            cb(ev.data);
          }
        };
        w.onerror = (err) => {
          console.warn('[ChunkWorker] worker error; retrying pending chunks on the main thread:', err);
          // A crashed worker must never leave preloadSpawnArea waiting forever.
          for (const [requestId, callback] of this.pendingCallbacks) {
            clearTimeout(this.pendingWorkerTimeouts.get(requestId));
            this.pendingWorkerTimeouts.delete(requestId);
            this.pendingCallbacks.delete(requestId);
            callback({
              requestId, cx: 0, cz: 0, lodSegments: 0,
              heights: new Float32Array(0), naturalColors: new Float32Array(0),
              zoningColors: new Float32Array(0), zoneIds: new Uint8Array(0),
              occupancyUniform: 0, occupancyData: null,
              scatterInstances: new Float32Array(0), buildingSpecs: new Float32Array(0),
              occupiedCount: 0, error: 'Worker crashed',
            });
          }
          w.terminate();
          this.workers = this.workers.filter((worker) => worker !== w);
        };
        this.workers.push(w);
      } catch {
        // Worker fallback to synchronous/microtask execution if blocked by CSP
      }
    }
  }

  setPlan(plan: RegionPlan, roadGraph: RoadGraph): void {
    worldSpace.setWorldSize(plan.worldSizeMeters);
    this.clearAllChunks();
    this.readyInstallQueue.length = 0;
    this.plan = plan;
    this.roadGraph = roadGraph;
    this.workersWithGraph = new WeakSet<Worker>();
  }

  refreshRoadGraph(roadGraph: RoadGraph): void {
    this.roadGraph = roadGraph;
    this.workersWithGraph = new WeakSet<Worker>();
  }

  setQuality(quality: QualityPresetConfig): void {
    this.quality = quality;
    this.cache.setMaxEntries(quality.maxChunkCacheEntries);
  }

  getCache(): IndexedDbChunkCache {
    return this.cache;
  }

  getRoadMaterials(): RoadSharedMaterials {
    return this.roadMaterials;
  }

  updateDuskFactor(duskFactor: number): void {
    const bucket = Math.round(duskFactor * 20);
    if (bucket === this.lastDuskBucket) return;
    this.lastDuskBucket = bucket;
    updateBuildingNightIntensity(this.buildingMaterials, duskFactor);
  }

  setZoningOverlay(enabled: boolean): void {
    if (this.zoningOverlay === enabled) return;
    this.zoningOverlay = enabled;
    for (const chunk of this.chunks.values()) {
      const colors = enabled ? chunk.zoningColors : chunk.naturalColors;
      const attr = chunk.terrainGeometry.getAttribute('color') as THREE.BufferAttribute;
      if (attr && attr.array instanceof Float32Array && attr.array.length === colors.length) {
        attr.array.set(colors);
        attr.needsUpdate = true;
      }
    }
  }

  isZoningOverlayEnabled(): boolean {
    return this.zoningOverlay;
  }

  getLoadedCount(): number {
    return this.chunks.size;
  }

  getPendingCount(): number {
    return this.inFlight.size;
  }

  getSampledOccupancyRatio(): number {
    if (this.chunks.size === 0) return 0;
    let sum = 0;
    for (const c of this.chunks.values()) {
      sum += c.occupancy.getOccupiedRatio();
    }
    return sum / this.chunks.size;
  }

  /**
   * Resolves horizontal player collision against loaded chunk buildings and reports walkable roof height.
   */
  resolvePlayerCollision(
    wx: number,
    wz: number,
    playerY: number,
    radius = 0.65
  ): { wx: number; wz: number; roofY: number | null } {
    worldSpace.worldToChunk(wx, wz, this.tmpPlayerChunk);
    let outX = wx;
    let outZ = wz;
    let roofY: number | null = null;

    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const key = worldSpace.chunkKey(this.tmpPlayerChunk.cx + dx, this.tmpPlayerChunk.cz + dz);
        const chunk = this.chunks.get(key);
        if (!chunk || chunk.colliders.length === 0) continue;

        for (let i = 0; i < chunk.colliders.length; i++) {
          const c = chunk.colliders[i];
          if (
            outX + radius <= c.minX ||
            outX - radius >= c.maxX ||
            outZ + radius <= c.minZ ||
            outZ - radius >= c.maxZ
          ) {
            continue;
          }

          if (typeof c.minY === 'number' && playerY + 2.4 < c.minY) {
            continue;
          }

          if (playerY >= c.topY - 0.55) {
            if (roofY === null || c.topY > roofY) {
              roofY = c.topY;
            }
            continue;
          }

          // Push out along minimum penetration axis
          const penLeft = outX + radius - c.minX;
          const penRight = c.maxX - (outX - radius);
          const penFront = outZ + radius - c.minZ;
          const penBack = c.maxZ - (outZ - radius);
          const minPen = Math.min(penLeft, penRight, penFront, penBack);

          if (minPen === penLeft) outX = c.minX - radius;
          else if (minPen === penRight) outX = c.maxX + radius;
          else if (minPen === penFront) outZ = c.minZ - radius;
          else outZ = c.maxZ + radius;
        }
      }
    }

    return { wx: outX, wz: outZ, roofY };
  }

  /**
   * Streams the initial spawn chunk ring via Web Workers + IndexedDB cache while reporting loading progress.
   */
  async preloadSpawnArea(
    spawnX: number,
    spawnZ: number,
    radiusOrMeters: number = WORLD_CONFIG.INITIAL_SPAWN_RADIUS_METERS
  ): Promise<void> {
    const center = worldSpace.worldToChunk(spawnX, spawnZ);
    const minIdx = worldSpace.minChunkIndex();
    const maxIdx = worldSpace.maxChunkIndex();
    const isMeterLimit = radiusOrMeters >= 64;
    const radiusMeters = isMeterLimit
      ? radiusOrMeters
      : radiusOrMeters * worldSpace.chunkSize + 64;
    const radiusChunks = isMeterLimit
      ? Math.max(2, Math.ceil(radiusMeters / worldSpace.chunkSize))
      : Math.max(1, Math.round(radiusOrMeters));

    const jobs: PendingJob[] = [];
    for (let dz = -radiusChunks; dz <= radiusChunks; dz++) {
      for (let dx = -radiusChunks; dx <= radiusChunks; dx++) {
        const cx = center.cx + dx;
        const cz = center.cz + dz;
        if (cx < minIdx || cx > maxIdx || cz < minIdx || cz > maxIdx) continue;
        const distSq = dx * dx + dz * dz;
        const chunkCenterX = (cx + 0.5) * worldSpace.chunkSize;
        const chunkCenterZ = (cz + 0.5) * worldSpace.chunkSize;
        const edgeDistM = Math.max(0, Math.hypot(chunkCenterX - spawnX, chunkCenterZ - spawnZ) - worldSpace.chunkSize * 0.71);
        if (edgeDistM > radiusMeters) continue;

        const lodLevel: 0 | 1 | 2 =
          edgeDistM <= this.quality.lod0DistanceMeters
            ? 0
            : edgeDistM <= this.quality.lod1DistanceMeters
              ? 1
              : 2;
        const lodSegments =
          lodLevel === 0
            ? this.quality.terrainLod0Segments
            : lodLevel === 1
              ? this.quality.terrainLod1Segments
              : this.quality.terrainLod2Segments;

        jobs.push({
          key: worldSpace.chunkKey(cx, cz),
          cx,
          cz,
          lodLevel,
          lodSegments,
          distSq,
        });
      }
    }

    jobs.sort((a, b) => a.distSq - b.distSq);
    const total = jobs.length;
    let loaded = 0;
    worldEvents.emit('loadingProgress', {
      loaded: 0,
      total,
      ready: false,
      stageId: 'spawn_chunks',
      phaseLabel: `Generating spawn terrain chunks (~${Math.round(radiusMeters)} m)...`,
    });

    const batchSize = 6;
    for (let i = 0; i < jobs.length; i += batchSize) {
      const slice = jobs.slice(i, i + batchSize);
      await Promise.all(slice.map((job) => this.loadOrRequestChunk(job, true)));
      loaded = Math.min(total, i + slice.length);
      worldEvents.emit('loadingProgress', {
        loaded,
        total,
        ready: loaded === total,
        stageId: 'spawn_chunks',
        phaseLabel:
          loaded === total
            ? 'Validating spawn region...'
            : `Streaming spawn chunks (${loaded}/${total})...`,
      });
    }
  }

  /**
   * Non-blocking fast warmup around a teleport destination so surrounding roads & terrain appear immediately.
   */
  warmupAround(worldX: number, worldZ: number, radiusChunks = 3): void {
    const center = worldSpace.worldToChunk(worldX, worldZ);
    const minIdx = worldSpace.minChunkIndex();
    const maxIdx = worldSpace.maxChunkIndex();
    const jobs: PendingJob[] = [];

    for (let dz = -radiusChunks; dz <= radiusChunks; dz++) {
      for (let dx = -radiusChunks; dx <= radiusChunks; dx++) {
        const cx = center.cx + dx;
        const cz = center.cz + dz;
        if (cx < minIdx || cx > maxIdx || cz < minIdx || cz > maxIdx) continue;
        const key = worldSpace.chunkKey(cx, cz);
        if (this.chunks.has(key) || this.inFlight.has(key)) continue;
        const distSq = dx * dx + dz * dz;
        const lodLevel: 0 | 1 | 2 = distSq <= 4 ? 0 : 1;
        const lodSegments =
          lodLevel === 0 ? this.quality.terrainLod0Segments : this.quality.terrainLod1Segments;
        jobs.push({
          key,
          cx,
          cz,
          lodLevel,
          lodSegments,
          distSq,
        });
      }
    }

    jobs.sort((a, b) => a.distSq - b.distSq);
    for (let i = 0; i < Math.min(jobs.length, 36); i++) {
      void this.loadOrRequestChunk(jobs[i]);
    }
  }

  /**
   * Called each frame: streams missing chunks inside active radius, distance-culls chunks beyond active fog, and enforces memory budget.
   */
  update(playerWorldX: number, playerWorldZ: number, effectiveFogFar = 3500): void {
    this.frameCounter++;
    worldSpace.worldToChunk(playerWorldX, playerWorldZ, this.tmpPlayerChunk);

    // Install queued worker chunks inside <= 8 ms per-frame slice
    if (this.readyInstallQueue.length > 0) {
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
      while (this.readyInstallQueue.length > 0) {
        const next = this.readyInstallQueue.shift()!;
        this.installChunkMesh(next.payload, next.lodLevel, next.fromCache);
        if (now() - t0 >= 8) break;
      }
    }

    const radius = this.quality.chunkStreamRadius;
    const minIdx = worldSpace.minChunkIndex();
    const maxIdx = worldSpace.maxChunkIndex();
    const cullDistMeters = effectiveFogFar + worldSpace.chunkSize * 1.15;

    const neededJobs: PendingJob[] = [];

    for (let dz = -radius; dz <= radius; dz++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const cx = this.tmpPlayerChunk.cx + dx;
        const cz = this.tmpPlayerChunk.cz + dz;
        if (cx < minIdx || cx > maxIdx || cz < minIdx || cz > maxIdx) continue;

        const distMeters = Math.hypot(dx, dz) * worldSpace.chunkSize;
        if (distMeters > radius * worldSpace.chunkSize + 64) continue;

        const lodLevel: 0 | 1 | 2 =
          distMeters <= this.quality.lod0DistanceMeters
            ? 0
            : distMeters <= this.quality.lod1DistanceMeters
              ? 1
              : 2;

        const lodSegments =
          lodLevel === 0
            ? this.quality.terrainLod0Segments
            : lodLevel === 1
              ? this.quality.terrainLod1Segments
              : this.quality.terrainLod2Segments;

        const key = worldSpace.chunkKey(cx, cz);
        const existing = this.chunks.get(key);
        if (existing) {
          existing.lastTouchedFrame = this.frameCounter;
          existing.group.visible = distMeters <= cullDistMeters;
          if (existing.lodLevel !== lodLevel && !this.inFlight.has(key) && this.inFlight.size < 4) {
            neededJobs.push({ key, cx, cz, lodLevel, lodSegments, distSq: dx * dx + dz * dz });
          }
        } else if (!this.inFlight.has(key)) {
          neededJobs.push({ key, cx, cz, lodLevel, lodSegments, distSq: dx * dx + dz * dz });
        }
      }
    }

    // Dispatch closest chunks up to concurrent worker limit
    if (neededJobs.length > 0 && this.inFlight.size < 6) {
      neededJobs.sort((a, b) => a.distSq - b.distSq);
      const slots = Math.min(4, 6 - this.inFlight.size, neededJobs.length);
      for (let i = 0; i < slots; i++) {
        void this.loadOrRequestChunk(neededJobs[i]);
      }
    }

    // Distance-bucket cull any cached chunks that sit beyond fog edge
    if (this.frameCounter % 4 === 0) {
      for (const chunk of this.chunks.values()) {
        const distMeters = Math.hypot(chunk.cx - this.tmpPlayerChunk.cx, chunk.cz - this.tmpPlayerChunk.cz) * worldSpace.chunkSize;
        chunk.group.visible = distMeters <= cullDistMeters;
      }
    }

    // Enforce memory budget & unload distant chunks beyond active radius + 2
    const unloadDistSq = (radius + 2.2) ** 2;
    if (this.chunks.size > this.quality.maxLoadedChunks || this.frameCounter % 20 === 0) {
      const toRemove: Array<{ key: string; distSq: number }> = [];
      for (const [key, chunk] of this.chunks) {
        const dx = chunk.cx - this.tmpPlayerChunk.cx;
        const dz = chunk.cz - this.tmpPlayerChunk.cz;
        const dSq = dx * dx + dz * dz;
        if (dSq > unloadDistSq) {
          toRemove.push({ key, distSq: dSq });
        }
      }
      toRemove.sort((a, b) => b.distSq - a.distSq);
      for (const item of toRemove) {
        this.unloadChunk(item.key);
      }

      // Hard memory budget cap
      if (this.chunks.size > this.quality.maxLoadedChunks) {
        const remaining = Array.from(this.chunks.values()).map((c) => ({
          key: c.key,
          distSq: (c.cx - this.tmpPlayerChunk.cx) ** 2 + (c.cz - this.tmpPlayerChunk.cz) ** 2,
        }));
        remaining.sort((a, b) => b.distSq - a.distSq);
        const excess = this.chunks.size - this.quality.maxLoadedChunks;
        for (let i = 0; i < excess && i < remaining.length; i++) {
          this.unloadChunk(remaining[i].key);
        }
      }
    }
  }

  private async loadOrRequestChunk(job: PendingJob, installImmediate = false): Promise<void> {
    if (this.inFlight.has(job.key)) return;
    this.inFlight.add(job.key);

    try {
      const cached = await this.cache.get(this.plan.seed, job.cx, job.cz, job.lodSegments);
      if (cached && cached.naturalColors && cached.zoningColors && cached.buildingSpecs) {
        const payload: GeneratedChunkPayload = {
          cx: cached.cx,
          cz: cached.cz,
          lodSegments: cached.lodSegments,
          heights: cached.heights,
          naturalColors: cached.naturalColors,
          zoningColors: cached.zoningColors,
          zoneIds: cached.zoneIds,
          occupancyUniform: cached.occupancyUniform,
          occupancyData: cached.occupancyData,
          scatterInstances: cached.scatterTransforms,
          buildingSpecs: cached.buildingSpecs,
          occupiedCount: 0,
        };
        if (installImmediate) {
          this.installChunkMesh(payload, job.lodLevel, true);
        } else {
          this.readyInstallQueue.push({ payload, lodLevel: job.lodLevel, fromCache: true });
        }
        return;
      }

      const payload = await this.generateViaWorker(job.cx, job.cz, job.lodSegments);
      if (installImmediate) {
        this.installChunkMesh(payload, job.lodLevel, false);
      } else {
        this.readyInstallQueue.push({ payload, lodLevel: job.lodLevel, fromCache: false });
      }

      // Persist deterministic record to IndexedDB cache
      void this.cache.put({
        key: this.cache.makeKey(this.plan.seed, job.cx, job.cz, job.lodSegments),
        seed: this.plan.seed,
        cx: job.cx,
        cz: job.cz,
        lodSegments: job.lodSegments,
        heights: payload.heights,
        naturalColors: payload.naturalColors,
        zoningColors: payload.zoningColors,
        zoneIds: payload.zoneIds,
        occupancyUniform: payload.occupancyUniform,
        occupancyData: payload.occupancyData,
        scatterTransforms: payload.scatterInstances,
        buildingSpecs: payload.buildingSpecs,
        scatterKinds: new Uint8Array(0),
        lastAccessMs: Date.now(),
      });
    } finally {
      this.inFlight.delete(job.key);
    }
  }

  private generateViaWorker(cx: number, cz: number, lodSegments: number): Promise<GeneratedChunkPayload> {
    const maxInst = this.quality.maxInstancesPerChunk;
    const generateFallback = (): GeneratedChunkPayload =>
      generateChunkPayload(this.plan, cx, cz, lodSegments, maxInst, worldSpace, this.roadGraph);

    if (this.workers.length === 0) {
      return Promise.resolve().then(generateFallback);
    }

    return new Promise((resolve, reject) => {
      const worker = this.workers[this.workerCursor % this.workers.length];
      this.workerCursor++;
      const requestId = this.nextRequestId++;
      let settled = false;
      const finishFallback = (reason: string) => {
        if (settled) return;
        settled = true;
        console.warn(`[ChunkWorker] ${reason}; generating chunk locally (${cx}, ${cz}).`);
        this.pendingCallbacks.delete(requestId);
        clearTimeout(this.pendingWorkerTimeouts.get(requestId));
        this.pendingWorkerTimeouts.delete(requestId);
        try {
          resolve(generateFallback());
        } catch (error) {
          reject(error);
        }
      };

      this.pendingCallbacks.set(requestId, (res) => {
        if (settled) return;
        if (res.error) {
          finishFallback(res.error);
          return;
        }
        settled = true;
        clearTimeout(this.pendingWorkerTimeouts.get(requestId));
        this.pendingWorkerTimeouts.delete(requestId);
        resolve({
          cx: res.cx,
          cz: res.cz,
          lodSegments: res.lodSegments,
          heights: res.heights,
          naturalColors: res.naturalColors,
          zoningColors: res.zoningColors,
          zoneIds: res.zoneIds,
          occupancyUniform: res.occupancyUniform,
          occupancyData: res.occupancyData,
          scatterInstances: res.scatterInstances,
          buildingSpecs: res.buildingSpecs,
          occupiedCount: res.occupiedCount,
        });
      });

      // A worker that silently hangs previously prevented the game from ever opening.
      this.pendingWorkerTimeouts.set(requestId, setTimeout(() => {
        // Remove an unresponsive worker so later jobs do not keep targeting it.
        worker.terminate();
        this.workers = this.workers.filter((candidate) => candidate !== worker);
        this.workersWithGraph.delete(worker);
        finishFallback('Worker timed out after 12 seconds; worker removed from pool');
      }, 12_000));

      const req: ChunkWorkerRequest = {
        requestId,
        cx,
        cz,
        lodSegments,
        maxInstances: maxInst,
        plan: this.plan,
      };
      if (!this.workersWithGraph.has(worker)) {
        req.roadGraph = this.roadGraph;
        this.workersWithGraph.add(worker);
      }
      try {
        worker.postMessage(req);
      } catch (error) {
        finishFallback(error instanceof Error ? error.message : 'Worker message failed');
      }
    });
  }

  private installChunkMesh(
    payload: GeneratedChunkPayload,
    lodLevel: 0 | 1 | 2,
    fromCache: boolean
  ): void {
    const key = worldSpace.chunkKey(payload.cx, payload.cz);
    const old = this.chunks.get(key);
    if (old) {
      this.unloadChunk(key);
    }

    const vertsPerSide = payload.lodSegments + 1;
    const vertCount = vertsPerSide * vertsPerSide;
    const stepMeters = worldSpace.chunkSize / payload.lodSegments;

    // Build terrain BufferGeometry with skirts on LOD1/LOD2 to prevent T-junction gaps
    const positions = new Float32Array(vertCount * 3);
    const colors = new Float32Array(vertCount * 3);
    const activeColors = this.zoningOverlay ? payload.zoningColors : payload.naturalColors;
    colors.set(activeColors);

    for (let vz = 0; vz < vertsPerSide; vz++) {
      const lz = vz * stepMeters;
      for (let vx = 0; vx < vertsPerSide; vx++) {
        const lx = vx * stepMeters;
        const idx = vz * vertsPerSide + vx;
        positions[idx * 3] = lx;
        positions[idx * 3 + 1] = payload.heights[idx];
        positions[idx * 3 + 2] = lz;
      }
    }

    const chunkOrigin = worldSpace.chunkToWorldOrigin(payload.cx, payload.cz);
    const localTunnels = this.roadGraph.tunnels.filter((tun) => {
      const minX = Math.min(tun.startX, tun.endX) - 36;
      const maxX = Math.max(tun.startX, tun.endX) + 36;
      const minZ = Math.min(tun.startZ, tun.endZ) - 36;
      const maxZ = Math.max(tun.startZ, tun.endZ) + 36;
      return (
        maxX >= chunkOrigin.x &&
        minX <= chunkOrigin.x + worldSpace.chunkSize &&
        maxZ >= chunkOrigin.z &&
        minZ <= chunkOrigin.z + worldSpace.chunkSize
      );
    });

    const indices: number[] = [];
    for (let vz = 0; vz < payload.lodSegments; vz++) {
      for (let vx = 0; vx < payload.lodSegments; vx++) {
        const a = vz * vertsPerSide + vx;
        const b = a + 1;
        const c = a + vertsPerSide;
        const d = c + 1;

        if (localTunnels.length > 0) {
          const qx = chunkOrigin.x + (vx + 0.5) * stepMeters;
          const qz = chunkOrigin.z + (vz + 0.5) * stepMeters;
          const ha = payload.heights[a];
          const hb = payload.heights[b];
          const hc = payload.heights[c];
          const hd = payload.heights[d];
          const minH = Math.min(ha, hb, hc, hd);
          const maxH = Math.max(ha, hb, hc, hd);
          let cullTunnelQuad = false;
          for (let ti = 0; ti < localTunnels.length; ti++) {
            const tun = localTunnels[ti];
            const samples = tun.samples;
            if (!samples || samples.length < 2) continue;
            const maxLat = tun.halfWidth + stepMeters * 0.65 + 2.5;
            let bestSegDist = Infinity;
            let bestSegY = tun.midY;
            for (let si = 0; si < samples.length - 1; si++) {
              const p0 = samples[si];
              const p1 = samples[si + 1];
              const dx = p1.x - p0.x;
              const dz = p1.z - p0.z;
              const segLenSq = dx * dx + dz * dz;
              let t = segLenSq > 1e-4 ? ((qx - p0.x) * dx + (qz - p0.z) * dz) / segLenSq : 0;
              const tMin = si === 0 ? -0.45 : 0;
              const tMax = si === samples.length - 2 ? 1.45 : 1;
              if (t < tMin) t = tMin;
              else if (t > tMax) t = tMax;
              const cx = p0.x + dx * t;
              const cz = p0.z + dz * t;
              const dist = Math.hypot(qx - cx, qz - cz);
              if (dist < bestSegDist) {
                bestSegDist = dist;
                const tY = t < 0 ? 0 : t > 1 ? 1 : t;
                bestSegY = p0.y + (p1.y - p0.y) * tY;
              }
            }
            if (bestSegDist <= maxLat && minH <= bestSegY + tun.boreHeight + 2.4 && maxH >= bestSegY + 0.35) {
              cullTunnelQuad = true;
              break;
            }
          }
          if (cullTunnelQuad) continue;
        }

        indices.push(a, c, b, b, c, d);
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();

    const terrainMesh = new THREE.Mesh(geometry, this.terrainMaterial);
    terrainMesh.receiveShadow = true;
    terrainMesh.castShadow = false;

    const group = new THREE.Group();
    group.add(terrainMesh);

    // Add instanced vegetation / boulders strictly from FREE-cell scatter tuples
    this.buildScatterMeshes(group, payload.scatterInstances);

    // Attach merged roads, continuous aux lanes, junction patches, embankments, bridges, and lamps
    const extraGeometries: THREE.BufferGeometry[] = [];
    const roadBuilt = buildChunkRoadGroup(
      payload.cx,
      payload.cz,
      this.roadGraph,
      this.roadMaterials,
      worldSpace,
      (wx, wz) => sampleBaseElevation(wx, wz, this.plan)
    );
    if (roadBuilt) {
      group.add(roadBuilt.group);
      extraGeometries.push(...roadBuilt.geometries);
    }

    // Attach merged Phase 3 zoned buildings, landmarks, mall, airport & port structures
    let colliders: BuildingCollider[] = [];
    const bldgBuilt = buildChunkBuildingsGroup(
      payload.cx,
      payload.cz,
      payload.buildingSpecs,
      [],
      lodLevel,
      this.buildingMaterials,
      worldSpace
    );
    if (bldgBuilt) {
      group.add(bldgBuilt.group);
      extraGeometries.push(...bldgBuilt.geometries);
      colliders = bldgBuilt.colliders;
    }

    worldSpace.chunkToRenderOrigin(payload.cx, payload.cz, this.tmpRenderOrigin);
    group.position.set(this.tmpRenderOrigin.x, this.tmpRenderOrigin.y, this.tmpRenderOrigin.z);
    this.rootGroup.add(group);

    const occupancy = ChunkOccupancyGrid.fromCompactBytes(
      payload.cx,
      payload.cz,
      payload.occupancyUniform,
      payload.occupancyData
    );

    this.chunks.set(key, {
      key,
      cx: payload.cx,
      cz: payload.cz,
      lodLevel,
      lodSegments: payload.lodSegments,
      group,
      terrainMesh,
      terrainGeometry: geometry,
      extraGeometries,
      naturalColors: payload.naturalColors,
      zoningColors: payload.zoningColors,
      occupancy,
      colliders,
      lastTouchedFrame: this.frameCounter,
    });

    worldEvents.emit('chunkLoaded', { cx: payload.cx, cz: payload.cz, fromCache });
  }

  private buildScatterMeshes(group: THREE.Group, instances: Float32Array): void {
    const total = Math.floor(instances.length / 6);
    if (total === 0) return;

    const counts = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < total; i++) {
      const kind = Math.min(5, Math.max(0, Math.round(instances[i * 6 + 5])));
      counts[kind]++;
    }

    const specs: Array<{ geo: THREE.BufferGeometry; mat: THREE.MeshStandardMaterial; count: number }> = [
      { geo: this.scatterAssets.pineGeo, mat: this.scatterAssets.pineMat, count: counts[0] },
      { geo: this.scatterAssets.broadGeo, mat: this.scatterAssets.broadMat, count: counts[1] },
      { geo: this.scatterAssets.palmGeo, mat: this.scatterAssets.palmMat, count: counts[2] },
      { geo: this.scatterAssets.rockGeo, mat: this.scatterAssets.rockMat, count: counts[3] },
      { geo: this.buildingMaterials.signalGeo, mat: this.buildingMaterials.signalMat, count: counts[4] },
      { geo: this.buildingMaterials.urbanTreeGeo, mat: this.buildingMaterials.urbanTreeMat, count: counts[5] },
    ];

    const meshes = specs.map((s) => {
      if (s.count === 0) return null;
      const m = new THREE.InstancedMesh(s.geo, s.mat, s.count);
      m.castShadow = false;
      m.receiveShadow = true;
      return m;
    });

    const tmpTint = new THREE.Color();
    const pineShades = ['#275234', '#2e5d3b', '#234a2f', '#346640'];
    const broadShades = ['#3d7336', '#4a823f', '#558b43', '#366832'];
    const urbanShades = ['#3f7a3c', '#4c8844', '#58934b', '#386f36'];

    const cursors = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < total; i++) {
      const base = i * 6;
      const lx = instances[base];
      const wy = instances[base + 1];
      const lz = instances[base + 2];
      const scale = instances[base + 3];
      const yaw = instances[base + 4];
      const kind = Math.min(5, Math.max(0, Math.round(instances[base + 5])));
      const mesh = meshes[kind];
      if (!mesh) continue;

      const idx = cursors[kind]++;
      this.tmpPos.set(lx, wy - 0.15, lz);
      this.tmpEuler.set(0, yaw, 0);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.tmpScale.setScalar(scale);
      this.tmpMatrix.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      mesh.setMatrixAt(idx, this.tmpMatrix);

      if (kind === 0) {
        tmpTint.set(pineShades[i % pineShades.length]);
        mesh.setColorAt(idx, tmpTint);
      } else if (kind === 1) {
        tmpTint.set(broadShades[i % broadShades.length]);
        mesh.setColorAt(idx, tmpTint);
      } else if (kind === 2) {
        tmpTint.set('#588c3b');
        mesh.setColorAt(idx, tmpTint);
      } else if (kind === 5) {
        tmpTint.set(urbanShades[i % urbanShades.length]);
        mesh.setColorAt(idx, tmpTint);
      }
    }

    for (const m of meshes) {
      if (m) {
        m.instanceMatrix.needsUpdate = true;
        if (m.instanceColor) m.instanceColor.needsUpdate = true;
        group.add(m);
      }
    }
  }

  private unloadChunk(key: string): void {
    const chunk = this.chunks.get(key);
    if (!chunk) return;
    this.rootGroup.remove(chunk.group);
    chunk.terrainGeometry.dispose();
    for (const g of chunk.extraGeometries) {
      g.dispose();
    }
    this.chunks.delete(key);
    worldEvents.emit('chunkUnloaded', { cx: chunk.cx, cz: chunk.cz });
  }

  private clearAllChunks(): void {
    for (const key of Array.from(this.chunks.keys())) {
      this.unloadChunk(key);
    }
  }

  private syncAllChunkRenderPositions(): void {
    for (const chunk of this.chunks.values()) {
      worldSpace.chunkToRenderOrigin(chunk.cx, chunk.cz, this.tmpRenderOrigin);
      chunk.group.position.set(this.tmpRenderOrigin.x, this.tmpRenderOrigin.y, this.tmpRenderOrigin.z);
    }
  }

  dispose(): void {
    this.clearAllChunks();
    for (const timer of this.pendingWorkerTimeouts.values()) clearTimeout(timer);
    this.pendingWorkerTimeouts.clear();
    this.pendingCallbacks.clear();
    this.unsubOrigin?.();
    for (const w of this.workers) {
      w.terminate();
    }
    this.workers = [];
    this.terrainMaterial.dispose();
    this.roadMaterials.dispose();
    this.buildingMaterials.dispose();
    this.scatterAssets.pineGeo.dispose();
    this.scatterAssets.pineMat.dispose();
    this.scatterAssets.broadGeo.dispose();
    this.scatterAssets.broadMat.dispose();
    this.scatterAssets.palmGeo.dispose();
    this.scatterAssets.palmMat.dispose();
    this.scatterAssets.rockGeo.dispose();
    this.scatterAssets.rockMat.dispose();
  }
}
