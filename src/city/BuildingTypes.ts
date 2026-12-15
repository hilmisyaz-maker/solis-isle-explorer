/**
 * Shared architectural archetypes and packed typed-array schemas for Phase 3
 * city lots, zoned buildings, landmarks, and urban props.
 */

export const enum BuildingArchetype {
  SKYSCRAPER_STEPPED = 0,
  SKYSCRAPER_TWIN = 1,
  LANDMARK_SPIRE = 2,
  MIDRISE_COMMERCIAL = 3,
  SHOPPING_MALL = 4,
  WAREHOUSE_INDUSTRIAL = 5,
  CONTAINER_STACK = 6,
  PORT_CRANE = 7,
  AIRPORT_TERMINAL = 8,
  AIRPORT_HANGAR = 9,
  AIRPORT_TOWER = 10,
  SUBURBAN_HOUSE = 11,
  RURAL_FARM = 12,
  PARK_PLAZA = 13,
  AIRPORT_RUNWAY = 14,
  SKYSCRAPER_TAPERED = 15,
  SKYSCRAPER_SLAB = 16,
  URBAN_BLOCK_PAD = 17,
  CITY_HALL = 18,
  CENTRAL_STATION = 19,
  STADIUM = 20,
  CATHEDRAL = 21,
  UNIVERSITY = 22,
  HOSPITAL = 23,
  MUSEUM = 24,
  THEATER = 25,
  SERVICE_STATION = 26,
  TOWNHOUSE_COURT = 27,
  GATED_CLUBHOUSE = 28,
  LIGHTHOUSE = 29,
  FERRY_TERMINAL = 30,
  BEACH_HOTEL = 31,
}

/**
 * Packed building spec stride inside chunk Float32Array:
 * [0] localX (meters from chunk origin)
 * [1] groundY (world elevation meters)
 * [2] localZ (meters from chunk origin)
 * [3] width (X extent meters)
 * [4] depth (Z extent meters)
 * [5] height (Y extent meters)
 * [6] yawRad
 * [7] archetype (BuildingArchetype)
 * [8] styleSeed (0..1)
 * [9] colorIdx (0..15)
 * [10] floors
 * [11] flags (suburban: bits 0-1 houseStyle4, bits 2-4 roofColor, bit 5 garage, bits 6-10 style32, bit 11 parkedCar, bits 12-14 driveBucket; skyscraper: bit 0-1 crownStyle, bit 2-3 materialStyle)
 */
export const PACKED_BUILDING_STRIDE = 12;

export interface BuildingCollider {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  topY: number;
  minY?: number;
}

export interface SkylineLandmarkSpec {
  wx: number;
  wy: number;
  wz: number;
  width: number;
  depth: number;
  height: number;
  yawRad: number;
  colorIdx: number;
  archetype: BuildingArchetype;
  cx: number;
  cz: number;
}

export const BUILDING_PALETTE_HEX = [
  '#475569', // 0: dark slate steel
  '#64748b', // 1: cool silver-slate
  '#6c8fb0', // 2: blue curtain glass
  '#8ca4bc', // 3: bright architectural glass
  '#cbd5e1', // 4: limestone concrete
  '#a89f91', // 5: warm granite
  '#9e5a47', // 6: terracotta brick
  '#e7e0d4', // 7: stucco cream
  '#7e9378', // 8: sage suburban siding
  '#d2be9c', // 9: warm sandstone
  '#b45309', // 10: industrial rust / container
  '#0284c7', // 11: maritime crane / container blue
  '#7892a8', // 12: coastal blue-gray clapboard
  '#c97e63', // 13: warm coral-cedar siding
  '#57534e', // 14: charcoal bronze modern glass
  '#dfd8cc', // 15: ivory classic brick/stucco
] as const;
