import { WORLD_CONFIG } from '../config/WorldConfig';
import { EventBus, worldEvents } from './EventBus';

export interface WorldVec3 {
  x: number;
  y: number;
  z: number;
}

export interface ChunkCoord {
  cx: number;
  cz: number;
}

export interface LocalChunkCell {
  cx: number;
  cz: number;
  cellX: number;
  cellZ: number;
}

export interface MapUv {
  u: number;
  v: number;
}

/**
 * WorldSpace — SOLE coordinate authority for the entire application.
 *
 * Converts between:
 *  - World Meters (float64 absolute coords in [-8000, +8000])
 *  - 128 m Chunk Coordinates (cx, cz)
 *  - Local Chunk Coordinates & 1 m Occupancy Cell indices
 *  - Floating Render Origin (re-centered near player to avoid float32 precision jitter)
 *  - Normalized [0..1] Map UVs
 *
 * No other module performs coordinate system conversions.
 */
export class WorldSpace {
  private originX = 0;
  private originY = 0;
  private originZ = 0;
  private readonly bus: EventBus;

  private _worldSize: number = WORLD_CONFIG.WORLD_SIZE_METERS;
  private _worldHalf: number = WORLD_CONFIG.WORLD_HALF_METERS;
  readonly chunkSize = WORLD_CONFIG.CHUNK_SIZE_METERS;
  readonly cellSize = WORLD_CONFIG.CELL_SIZE_METERS;
  readonly cellsPerChunk = WORLD_CONFIG.CELLS_PER_CHUNK;
  readonly recenterThreshold = WORLD_CONFIG.FLOATING_ORIGIN_THRESHOLD_METERS;

  constructor(bus: EventBus = worldEvents, initialWorldSizeMeters: number = WORLD_CONFIG.WORLD_SIZE_METERS) {
    this.bus = bus;
    this.setWorldSize(initialWorldSizeMeters);
  }

  get worldSize(): number {
    return this._worldSize;
  }

  get worldHalf(): number {
    return this._worldHalf;
  }

  setWorldSize(sizeMeters: number): void {
    const safe = Math.max(4000, Math.round(sizeMeters));
    this._worldSize = safe;
    this._worldHalf = safe * 0.5;
  }

  getOrigin(): Readonly<WorldVec3> {
    return { x: this.originX, y: this.originY, z: this.originZ };
  }

  resetOrigin(x = 0, y = 0, z = 0): void {
    this.originX = x;
    this.originY = y;
    this.originZ = z;
  }

  /**
   * Re-centers the floating render origin whenever the player exceeds the threshold distance.
   * Returns true if recentering occurred.
   */
  maybeRecenterOrigin(playerWorldX: number, playerWorldY: number, playerWorldZ: number): boolean {
    const dx = playerWorldX - this.originX;
    const dz = playerWorldZ - this.originZ;
    if (Math.abs(dx) < this.recenterThreshold && Math.abs(dz) < this.recenterThreshold) {
      return false;
    }

    // Snap origin to chunk boundaries so chunk-relative math stays exact
    const snap = this.chunkSize;
    const nextOriginX = Math.round(playerWorldX / snap) * snap;
    const nextOriginY = 0;
    const nextOriginZ = Math.round(playerWorldZ / snap) * snap;

    const deltaX = nextOriginX - this.originX;
    const deltaY = nextOriginY - this.originY;
    const deltaZ = nextOriginZ - this.originZ;

    if (deltaX === 0 && deltaY === 0 && deltaZ === 0) {
      return false;
    }

    this.originX = nextOriginX;
    this.originY = nextOriginY;
    this.originZ = nextOriginZ;

    this.bus.emit('originRecentered', {
      originX: this.originX,
      originY: this.originY,
      originZ: this.originZ,
      deltaX,
      deltaY,
      deltaZ,
    });
    return true;
  }

  /**
   * World meters -> chunk index (cx, cz).
   */
  worldToChunk(worldX: number, worldZ: number, out: ChunkCoord = { cx: 0, cz: 0 }): ChunkCoord {
    out.cx = Math.floor(worldX / this.chunkSize);
    out.cz = Math.floor(worldZ / this.chunkSize);
    return out;
  }

  /**
   * Chunk index -> world meter origin (north-west corner of chunk).
   */
  chunkToWorldOrigin(cx: number, cz: number, out: { x: number; z: number } = { x: 0, z: 0 }): { x: number; z: number } {
    out.x = cx * this.chunkSize;
    out.z = cz * this.chunkSize;
    return out;
  }

  /**
   * Chunk center in world meters.
   */
  chunkToWorldCenter(cx: number, cz: number, out: { x: number; z: number } = { x: 0, z: 0 }): { x: number; z: number } {
    out.x = (cx + 0.5) * this.chunkSize;
    out.z = (cz + 0.5) * this.chunkSize;
    return out;
  }

  /**
   * World meters -> 1 m occupancy cell within its chunk.
   */
  worldToOccupancyCell(
    worldX: number,
    worldZ: number,
    out: LocalChunkCell = { cx: 0, cz: 0, cellX: 0, cellZ: 0 }
  ): LocalChunkCell {
    const cx = Math.floor(worldX / this.chunkSize);
    const cz = Math.floor(worldZ / this.chunkSize);
    const localX = worldX - cx * this.chunkSize;
    const localZ = worldZ - cz * this.chunkSize;
    out.cx = cx;
    out.cz = cz;
    out.cellX = Math.min(this.cellsPerChunk - 1, Math.max(0, Math.floor(localX / this.cellSize)));
    out.cellZ = Math.min(this.cellsPerChunk - 1, Math.max(0, Math.floor(localZ / this.cellSize)));
    return out;
  }

  /**
   * Local occupancy cell center in world meters.
   */
  occupancyCellToWorldCenter(
    cx: number,
    cz: number,
    cellX: number,
    cellZ: number,
    out: { x: number; z: number } = { x: 0, z: 0 }
  ): { x: number; z: number } {
    out.x = cx * this.chunkSize + (cellX + 0.5) * this.cellSize;
    out.z = cz * this.chunkSize + (cellZ + 0.5) * this.cellSize;
    return out;
  }

  /**
   * World meters -> float32-safe Three.js render coordinates relative to floating origin.
   */
  worldToRender(
    worldX: number,
    worldY: number,
    worldZ: number,
    out: WorldVec3 = { x: 0, y: 0, z: 0 }
  ): WorldVec3 {
    out.x = worldX - this.originX;
    out.y = worldY - this.originY;
    out.z = worldZ - this.originZ;
    return out;
  }

  /**
   * Render coordinates -> absolute world meters.
   */
  renderToWorld(
    renderX: number,
    renderY: number,
    renderZ: number,
    out: WorldVec3 = { x: 0, y: 0, z: 0 }
  ): WorldVec3 {
    out.x = renderX + this.originX;
    out.y = renderY + this.originY;
    out.z = renderZ + this.originZ;
    return out;
  }

  /**
   * Chunk origin in floating render coordinates.
   */
  chunkToRenderOrigin(cx: number, cz: number, out: WorldVec3 = { x: 0, y: 0, z: 0 }): WorldVec3 {
    out.x = cx * this.chunkSize - this.originX;
    out.y = -this.originY;
    out.z = cz * this.chunkSize - this.originZ;
    return out;
  }

  /**
   * Absolute world meters -> normalized [0..1] map coordinates.
   */
  worldToMapUv(worldX: number, worldZ: number, out: MapUv = { u: 0, v: 0 }): MapUv {
    out.u = (worldX + this.worldHalf) / this.worldSize;
    out.v = (worldZ + this.worldHalf) / this.worldSize;
    return out;
  }

  /**
   * Normalized [0..1] map coordinates -> absolute world meters.
   */
  mapUvToWorld(u: number, v: number, out: { x: number; z: number } = { x: 0, z: 0 }): { x: number; z: number } {
    out.x = u * this.worldSize - this.worldHalf;
    out.z = v * this.worldSize - this.worldHalf;
    return out;
  }

  /**
   * Clamps a world position inside playable 16 km x 16 km boundaries.
   */
  clampToPlayableBounds(worldX: number, worldZ: number, margin = 32, out: { x: number; z: number } = { x: 0, z: 0 }): { x: number; z: number } {
    const limit = this.worldHalf - margin;
    out.x = Math.max(-limit, Math.min(limit, worldX));
    out.z = Math.max(-limit, Math.min(limit, worldZ));
    return out;
  }

  isInsidePlayableWorld(worldX: number, worldZ: number): boolean {
    return (
      worldX >= -this.worldHalf &&
      worldX <= this.worldHalf &&
      worldZ >= -this.worldHalf &&
      worldZ <= this.worldHalf
    );
  }

  chunkKey(cx: number, cz: number): string {
    return `${cx},${cz}`;
  }

  minChunkIndex(): number {
    return Math.floor(-this.worldHalf / this.chunkSize);
  }

  maxChunkIndex(): number {
    return Math.ceil(this.worldHalf / this.chunkSize) - 1;
  }
}

export const worldSpace = new WorldSpace(worldEvents);
