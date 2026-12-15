import { WORLD_CONFIG } from '../config/WorldConfig';

/**
 * Cell states written in strict generation order:
 * 1. Terrain & Water -> WATER, TERRAIN_STEEP
 * 2. Land-use zones -> ZONE_RESERVED
 * 3. Roads -> ROAD (always wins over buildable/zone/prop/vegetation cells)
 * 4. Highway clear envelopes -> HIGHWAY_ENVELOPE
 * 5. Lots -> LOT
 * 6. Buildings -> BUILDING
 * 7. Props -> PROP
 * 8. Vegetation -> VEGETATION
 */
export const enum OccupancyCell {
  FREE = 0,
  WATER = 1,
  TERRAIN_STEEP = 2,
  ZONE_RESERVED = 3,
  ROAD = 4,
  HIGHWAY_ENVELOPE = 5,
  LOT = 6,
  BUILDING = 7,
  PROP = 8,
  VEGETATION = 9,
}

const CELL_LABELS: Record<number, string> = {
  [OccupancyCell.FREE]: 'Free',
  [OccupancyCell.WATER]: 'Water',
  [OccupancyCell.TERRAIN_STEEP]: 'Steep Terrain',
  [OccupancyCell.ZONE_RESERVED]: 'Zone Reserved',
  [OccupancyCell.ROAD]: 'Road',
  [OccupancyCell.HIGHWAY_ENVELOPE]: 'Highway Envelope',
  [OccupancyCell.LOT]: 'Lot',
  [OccupancyCell.BUILDING]: 'Building',
  [OccupancyCell.PROP]: 'Prop',
  [OccupancyCell.VEGETATION]: 'Vegetation',
};

/**
 * Sparse per-chunk 1 m x 1 m occupancy grid (128 x 128 cells).
 * Uses lazy allocation so completely free or uniform chunks consume minimal memory.
 */
export class ChunkOccupancyGrid {
  readonly cx: number;
  readonly cz: number;
  readonly size = WORLD_CONFIG.CELLS_PER_CHUNK;
  private buffer: Uint8Array | null = null;
  private fillState: OccupancyCell = OccupancyCell.FREE;
  private nonFreeCount = 0;

  constructor(cx: number, cz: number, initialBuffer?: Uint8Array) {
    this.cx = cx;
    this.cz = cz;
    if (initialBuffer && initialBuffer.length === WORLD_CONFIG.CELL_COUNT_PER_CHUNK) {
      let count = 0;
      let first = initialBuffer[0];
      let uniform = true;
      for (let i = 0; i < initialBuffer.length; i++) {
        const v = initialBuffer[i];
        if (v !== OccupancyCell.FREE) count++;
        if (v !== first) uniform = false;
      }
      if (uniform) {
        this.fillState = first as OccupancyCell;
        this.nonFreeCount = first === OccupancyCell.FREE ? 0 : initialBuffer.length;
        this.buffer = null;
      } else {
        this.buffer = initialBuffer;
        this.nonFreeCount = count;
      }
    }
  }

  private ensureBuffer(): Uint8Array {
    if (!this.buffer) {
      this.buffer = new Uint8Array(WORLD_CONFIG.CELL_COUNT_PER_CHUNK);
      if (this.fillState !== OccupancyCell.FREE) {
        this.buffer.fill(this.fillState);
      }
    }
    return this.buffer;
  }

  get(cellX: number, cellZ: number): OccupancyCell {
    if (cellX < 0 || cellX >= this.size || cellZ < 0 || cellZ >= this.size) {
      return OccupancyCell.FREE;
    }
    if (!this.buffer) {
      return this.fillState;
    }
    return this.buffer[cellZ * this.size + cellX] as OccupancyCell;
  }

  isFree(cellX: number, cellZ: number): boolean {
    return this.get(cellX, cellZ) === OccupancyCell.FREE;
  }

  /**
   * Standard generation rule: only FREE cells can be claimed by a later step
   * (except BUILDING which may also occupy LOT, and ROAD which always wins).
   */
  writeCell(cellX: number, cellZ: number, next: OccupancyCell): boolean {
    if (cellX < 0 || cellX >= this.size || cellZ < 0 || cellZ >= this.size) {
      return false;
    }
    const current = this.get(cellX, cellZ);
    if (current === next) return true;

    // Strict occupancy precedence rules
    if (next === OccupancyCell.ROAD) {
      // ROADS ALWAYS WIN over buildings, lots, props, vegetation, envelopes, reserved zones.
      if (current === OccupancyCell.WATER) {
        // Bridge deck passes above water without turning ocean/river cells dry unless desired; keep WATER intact
        return true;
      }
      this.setRaw(cellX, cellZ, next, current);
      return true;
    }

    if (next === OccupancyCell.HIGHWAY_ENVELOPE) {
      // Clear envelope overrides buildings/props/vegetation/lots, never roads or water
      if (current === OccupancyCell.ROAD || current === OccupancyCell.WATER) {
        return false;
      }
      this.setRaw(cellX, cellZ, next, current);
      return true;
    }

    if (next === OccupancyCell.BUILDING) {
      if (current === OccupancyCell.FREE || current === OccupancyCell.LOT) {
        this.setRaw(cellX, cellZ, next, current);
        return true;
      }
      return false;
    }

    // All other layers may only write to FREE cells
    if (current !== OccupancyCell.FREE) {
      return false;
    }

    this.setRaw(cellX, cellZ, next, current);
    return true;
  }

  private setRaw(cellX: number, cellZ: number, next: OccupancyCell, prev: OccupancyCell): void {
    const buf = this.ensureBuffer();
    buf[cellZ * this.size + cellX] = next;
    if (prev === OccupancyCell.FREE && next !== OccupancyCell.FREE) {
      this.nonFreeCount++;
    } else if (prev !== OccupancyCell.FREE && next === OccupancyCell.FREE) {
      this.nonFreeCount--;
    }
  }

  getOccupiedCount(): number {
    return this.nonFreeCount;
  }

  getOccupiedRatio(): number {
    return this.nonFreeCount / WORLD_CONFIG.CELL_COUNT_PER_CHUNK;
  }

  /**
   * Compact export for worker/IndexedDB serialization.
   */
  toCompactBytes(): { uniform: number | null; data: Uint8Array | null } {
    if (!this.buffer) {
      return { uniform: this.fillState, data: null };
    }
    return { uniform: null, data: this.buffer };
  }

  static fromCompactBytes(
    cx: number,
    cz: number,
    uniform: number | null,
    data: Uint8Array | null
  ): ChunkOccupancyGrid {
    if (uniform !== null) {
      const grid = new ChunkOccupancyGrid(cx, cz);
      grid.fillState = uniform as OccupancyCell;
      grid.nonFreeCount = uniform === OccupancyCell.FREE ? 0 : WORLD_CONFIG.CELL_COUNT_PER_CHUNK;
      return grid;
    }
    return new ChunkOccupancyGrid(cx, cz, data ?? undefined);
  }

  static labelOf(state: OccupancyCell): string {
    return CELL_LABELS[state] ?? 'Unknown';
  }
}
