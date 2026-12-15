import * as THREE from 'three';
import { WorldSpace, worldSpace } from '../core/WorldSpace';
import {
  BUILDING_PALETTE_HEX,
  BuildingArchetype,
  BuildingCollider,
  PACKED_BUILDING_STRIDE,
} from './BuildingTypes';

const ATLAS_TILES_PER_SIDE = 4;
const TILE_UV_SPAN = 1 / ATLAS_TILES_PER_SIDE;
const TILE_UV_PAD = 0.008;

export const enum AtlasTile {
  GLASS_BLUE = 0,
  GLASS_OFFICE = 1,
  STONE_FACADE = 2,
  BRICK_FACADE = 3,
  MALL_FACADE = 4,
  CONCRETE_CAP = 5,
  WAREHOUSE_SIDING = 6,
  CONTAINER_RIBS = 7,
  HOUSE_SIDING = 8,
  SHINGLE_ROOF = 9,
  PARK_LAWN = 10,
  RUNWAY_STRIP = 11,
  CRANE_TRUSS = 12,
  PARKING_DECK = 13,
  BARN_TIMBER = 14,
  TRIM_CONCRETE = 15,
}

export interface BuildingSharedMaterials {
  solidMat: THREE.MeshStandardMaterial;
  glassMat: THREE.MeshStandardMaterial;
  signalGeo: THREE.BufferGeometry;
  signalMat: THREE.MeshStandardMaterial;
  urbanTreeGeo: THREE.BufferGeometry;
  urbanTreeMat: THREE.MeshStandardMaterial;
  dispose: () => void;
}

interface MeshBuilderBuffers {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
  indices: number[];
}

const SUBURB_ROOF_PALETTE: Array<[number, number, number]> = [
  [0.64, 0.31, 0.22], // Terracotta clay
  [0.24, 0.27, 0.33], // Charcoal slate
  [0.48, 0.31, 0.21], // Warm cedar brown
  [0.32, 0.44, 0.38], // Sage standing-seam
  [0.56, 0.50, 0.41], // Warm sandstone shingle
];

function createEmptyBuffers(): MeshBuilderBuffers {
  return {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
}

function finalizeBufferGeometry(buf: MeshBuilderBuffers): THREE.BufferGeometry | null {
  if (buf.positions.length === 0 || buf.indices.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(buf.positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(buf.normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uvs, 2));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(buf.colors, 3));
  geo.setIndex(buf.indices);
  return geo;
}

function getTileUvBounds(tile: AtlasTile): [number, number, number, number] {
  const col = tile % ATLAS_TILES_PER_SIDE;
  const row = Math.floor(tile / ATLAS_TILES_PER_SIDE);
  const u0 = col * TILE_UV_SPAN + TILE_UV_PAD;
  const u1 = (col + 1) * TILE_UV_SPAN - TILE_UV_PAD;
  const v1 = 1 - row * TILE_UV_SPAN - TILE_UV_PAD;
  const v0 = 1 - (row + 1) * TILE_UV_SPAN + TILE_UV_PAD;
  return [u0, v0, u1, v1];
}

function hexToRgb01(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  const num = parseInt(clean, 16);
  return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255];
}

const PALETTE_RGB: Array<[number, number, number]> = BUILDING_PALETTE_HEX.map(hexToRgb01);

function getPaletteRgb(colorIdx: number, brightness = 1.0): [number, number, number] {
  const base = PALETTE_RGB[Math.abs(Math.floor(colorIdx)) % PALETTE_RGB.length];
  return [
    Math.min(1, base[0] * brightness),
    Math.min(1, base[1] * brightness),
    Math.min(1, base[2] * brightness),
  ];
}

/**
 * Generates paired 512x512 procedural diffuse & emissive-window atlases and shared urban prop geometries.
 */
export function createBuildingSharedMaterials(): BuildingSharedMaterials {
  const size = 512;
  const tilePx = size / ATLAS_TILES_PER_SIDE; // 128

  const diffuseCanvas = document.createElement('canvas');
  diffuseCanvas.width = size;
  diffuseCanvas.height = size;
  const dCtx = diffuseCanvas.getContext('2d')!;

  const emissiveCanvas = document.createElement('canvas');
  emissiveCanvas.width = size;
  emissiveCanvas.height = size;
  const eCtx = emissiveCanvas.getContext('2d')!;
  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, 0, size, size);

  const drawWindowGridTile = (
    tile: AtlasTile,
    bgHex: string,
    mullionHex: string,
    cols: number,
    rows: number,
    litChance: number,
    seedBias: number,
    emissiveHex: string,
    verticalPiersonly = false
  ) => {
    const ox = (tile % ATLAS_TILES_PER_SIDE) * tilePx;
    const oy = Math.floor(tile / ATLAS_TILES_PER_SIDE) * tilePx;
    dCtx.fillStyle = bgHex;
    dCtx.fillRect(ox, oy, tilePx, tilePx);

    const cellW = tilePx / cols;
    const cellH = tilePx / rows;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const hash = Math.abs(Math.sin((r + 1) * 19.31 + (c + 1) * 43.17 + seedBias)) % 1;
        const padX = verticalPiersonly ? 2.4 : 1.4;
        const px = ox + c * cellW + padX;
        const py = oy + r * cellH + 2;
        const pw = Math.max(2, cellW - padX * 2);
        const ph = Math.max(2, cellH - 3.6);

        if (verticalPiersonly) {
          dCtx.fillStyle = hash > 0.5 ? '#5d7b96' : '#3a5166';
        } else {
          dCtx.fillStyle = hash > 0.58 ? '#cde4f5' : hash > 0.25 ? '#86abc9' : '#4a6882';
        }
        dCtx.fillRect(px, py, pw, ph);

        if (hash < litChance) {
          eCtx.fillStyle = emissiveHex;
          eCtx.fillRect(px + 0.5, py + 0.5, Math.max(1, pw - 1), Math.max(1, ph - 1));
        }
      }
      dCtx.fillStyle = mullionHex;
      dCtx.fillRect(ox, oy + r * cellH, tilePx, verticalPiersonly ? 2.6 : 1.8);
    }
    dCtx.fillStyle = mullionHex;
    for (let c = 0; c < cols; c++) {
      dCtx.fillRect(ox + c * cellW, oy, verticalPiersonly ? 3.2 : 1.4, tilePx);
    }
  };

  // Tiles 0..3: Distinct Skyscraper Curtain Glass, Corporate Office, Limestone Piers & Chicago Brick
  drawWindowGridTile(AtlasTile.GLASS_BLUE, '#8ab0cf', '#3b5169', 8, 12, 0.34, 1.1, '#ffe4b5');
  drawWindowGridTile(AtlasTile.GLASS_OFFICE, '#a5b8c9', '#475569', 7, 11, 0.4, 2.7, '#dbeafe');
  drawWindowGridTile(AtlasTile.STONE_FACADE, '#e7e4df', '#b8b2a8', 6, 9, 0.28, 4.3, '#fde68a', true);
  drawWindowGridTile(AtlasTile.BRICK_FACADE, '#c47f6c', '#824b3d', 5, 8, 0.26, 6.9, '#fed7aa', true);

  // Tile 4: Shopping Mall & Street-Level Retail Storefront
  drawWindowGridTile(AtlasTile.MALL_FACADE, '#eef2f6', '#94a3b8', 4, 3, 0.65, 9.2, '#fef08a');

  // Tile 5: Architectural Gravel & Mechanical Terrace Roof Cap
  {
    const ox = (AtlasTile.CONCRETE_CAP % 4) * tilePx;
    const oy = Math.floor(AtlasTile.CONCRETE_CAP / 4) * tilePx;
    dCtx.fillStyle = '#dde3ea';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    dCtx.fillStyle = '#c2cbd6';
    dCtx.fillRect(ox + 10, oy + 10, tilePx - 20, tilePx - 20);
    dCtx.strokeStyle = '#94a3b8';
    dCtx.lineWidth = 3;
    dCtx.strokeRect(ox + 5, oy + 5, tilePx - 10, tilePx - 10);
    dCtx.fillStyle = '#94a3b8';
    dCtx.fillRect(ox + 26, oy + 26, 26, 26);
    dCtx.fillRect(ox + 72, oy + 68, 30, 22);
  }

  // Tile 6: Corrugated Industrial Warehouse / Hangar
  {
    const ox = (AtlasTile.WAREHOUSE_SIDING % 4) * tilePx;
    const oy = Math.floor(AtlasTile.WAREHOUSE_SIDING / 4) * tilePx;
    dCtx.fillStyle = '#cbd5e1';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    for (let x = 0; x < tilePx; x += 8) {
      dCtx.fillStyle = x % 16 === 0 ? '#94a3b8' : '#e2e8f0';
      dCtx.fillRect(ox + x, oy, 4, tilePx);
    }
    dCtx.fillStyle = '#475569';
    dCtx.fillRect(ox, oy + 14, tilePx, 14);
    eCtx.fillStyle = '#fef3c7';
    eCtx.fillRect(ox + 6, oy + 17, tilePx - 12, 8);
  }

  // Tile 7: Shipping Container Ribs
  {
    const ox = (AtlasTile.CONTAINER_RIBS % 4) * tilePx;
    const oy = Math.floor(AtlasTile.CONTAINER_RIBS / 4) * tilePx;
    dCtx.fillStyle = '#ffffff';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    for (let x = 0; x < tilePx; x += 8) {
      dCtx.fillStyle = 'rgba(15, 23, 42, 0.24)';
      dCtx.fillRect(ox + x, oy, 3, tilePx);
    }
    dCtx.strokeStyle = 'rgba(15, 23, 42, 0.35)';
    dCtx.lineWidth = 4;
    dCtx.strokeRect(ox + 2, oy + 2, tilePx - 4, tilePx - 4);
  }

  // Tile 8: Suburban House Clapboard Siding + White-Trimmed Windows
  {
    const ox = (AtlasTile.HOUSE_SIDING % 4) * tilePx;
    const oy = Math.floor(AtlasTile.HOUSE_SIDING / 4) * tilePx;
    dCtx.fillStyle = '#f8fafc';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    for (let y = 0; y < tilePx; y += 7) {
      dCtx.fillStyle = 'rgba(30, 41, 59, 0.08)';
      dCtx.fillRect(ox, oy + y, tilePx, 2);
    }
    for (const wx of [18, 76]) {
      for (const wy of [22, 74]) {
        dCtx.fillStyle = '#ffffff';
        dCtx.fillRect(ox + wx - 4, oy + wy - 4, 36, 36);
        dCtx.fillStyle = '#608bb3';
        dCtx.fillRect(ox + wx, oy + wy, 28, 28);
        dCtx.fillStyle = '#ffffff';
        dCtx.fillRect(ox + wx + 13, oy + wy, 2, 28);
        dCtx.fillRect(ox + wx, oy + wy + 13, 28, 2);
        eCtx.fillStyle = '#fde68a';
        eCtx.fillRect(ox + wx + 2, oy + wy + 2, 24, 24);
      }
    }
  }

  // Tile 9: Pitched Roof Architectural Shingles (neutral bright base for color tinting)
  {
    const ox = (AtlasTile.SHINGLE_ROOF % 4) * tilePx;
    const oy = Math.floor(AtlasTile.SHINGLE_ROOF / 4) * tilePx;
    dCtx.fillStyle = '#eceef1';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    for (let y = 0; y < tilePx; y += 10) {
      dCtx.fillStyle = 'rgba(15, 23, 42, 0.14)';
      dCtx.fillRect(ox, oy + y, tilePx, 2.5);
      for (let x = (y % 20 === 0 ? 0 : 12); x < tilePx; x += 24) {
        dCtx.fillRect(ox + x, oy + y, 2, 10);
      }
    }
  }

  // Tile 10: Civic Park Plaza Lawn & Walkways
  {
    const ox = (AtlasTile.PARK_LAWN % 4) * tilePx;
    const oy = Math.floor(AtlasTile.PARK_LAWN / 4) * tilePx;
    dCtx.fillStyle = '#4f8541';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    dCtx.fillStyle = '#cbd5e1';
    dCtx.fillRect(ox + 54, oy, 20, tilePx);
    dCtx.fillRect(ox, oy + 54, tilePx, 20);
    dCtx.beginPath();
    dCtx.arc(ox + 64, oy + 64, 28, 0, Math.PI * 2);
    dCtx.fill();
    dCtx.fillStyle = '#38bdf8';
    dCtx.beginPath();
    dCtx.arc(ox + 64, oy + 64, 16, 0, Math.PI * 2);
    dCtx.fill();
  }

  // Tile 11: Airport Runway Strip
  {
    const ox = (AtlasTile.RUNWAY_STRIP % 4) * tilePx;
    const oy = Math.floor(AtlasTile.RUNWAY_STRIP / 4) * tilePx;
    dCtx.fillStyle = '#334155';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    dCtx.fillStyle = '#f8fafc';
    dCtx.fillRect(ox, oy + 4, tilePx, 5);
    dCtx.fillRect(ox, oy + tilePx - 9, tilePx, 5);
    dCtx.fillRect(ox + 16, oy + 60, 42, 8);
    dCtx.fillRect(ox + 78, oy + 60, 38, 8);
  }

  // Tile 12: Crane Structural Truss
  {
    const ox = (AtlasTile.CRANE_TRUSS % 4) * tilePx;
    const oy = Math.floor(AtlasTile.CRANE_TRUSS / 4) * tilePx;
    dCtx.fillStyle = '#f8fafc';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    dCtx.strokeStyle = 'rgba(15, 23, 42, 0.35)';
    dCtx.lineWidth = 4;
    for (let k = 0; k < tilePx; k += 32) {
      dCtx.strokeRect(ox + 2, oy + k + 2, tilePx - 4, 28);
      dCtx.beginPath();
      dCtx.moveTo(ox + 2, oy + k + 2);
      dCtx.lineTo(ox + tilePx - 2, oy + k + 30);
      dCtx.stroke();
    }
  }

  // Tile 13: Rooftop Parking / Helipad Deck
  {
    const ox = (AtlasTile.PARKING_DECK % 4) * tilePx;
    const oy = Math.floor(AtlasTile.PARKING_DECK / 4) * tilePx;
    dCtx.fillStyle = '#475569';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    dCtx.fillStyle = '#facc15';
    for (let x = 16; x < tilePx; x += 24) {
      dCtx.fillRect(ox + x, oy + 12, 3, 36);
      dCtx.fillRect(ox + x, oy + 80, 3, 36);
    }
    dCtx.fillStyle = '#f8fafc';
    dCtx.fillRect(ox + 8, oy + 62, tilePx - 16, 4);
  }

  // Tile 14: Rural Barn Timber
  {
    const ox = (AtlasTile.BARN_TIMBER % 4) * tilePx;
    const oy = Math.floor(AtlasTile.BARN_TIMBER / 4) * tilePx;
    dCtx.fillStyle = '#b94a3a';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    for (let x = 0; x < tilePx; x += 12) {
      dCtx.fillStyle = 'rgba(0,0,0,0.16)';
      dCtx.fillRect(ox + x, oy, 2, tilePx);
    }
    dCtx.strokeStyle = '#f8fafc';
    dCtx.lineWidth = 6;
    dCtx.strokeRect(ox + 34, oy + 42, 60, 82);
    dCtx.beginPath();
    dCtx.moveTo(ox + 34, oy + 42);
    dCtx.lineTo(ox + 94, oy + 124);
    dCtx.moveTo(ox + 94, oy + 42);
    dCtx.lineTo(ox + 34, oy + 124);
    dCtx.stroke();
  }

  // Tile 15: Crisp Stone/Concrete Pavers & Driveway Pad
  {
    const ox = (AtlasTile.TRIM_CONCRETE % 4) * tilePx;
    const oy = Math.floor(AtlasTile.TRIM_CONCRETE / 4) * tilePx;
    dCtx.fillStyle = '#e5e7eb';
    dCtx.fillRect(ox, oy, tilePx, tilePx);
    dCtx.strokeStyle = 'rgba(100, 116, 139, 0.22)';
    dCtx.lineWidth = 2;
    for (let k = 0; k < tilePx; k += 32) {
      dCtx.beginPath();
      dCtx.moveTo(ox + k, oy);
      dCtx.lineTo(ox + k, oy + tilePx);
      dCtx.moveTo(ox, oy + k);
      dCtx.lineTo(ox + tilePx, oy + k);
      dCtx.stroke();
    }
  }

  const diffuseTex = new THREE.CanvasTexture(diffuseCanvas);
  diffuseTex.colorSpace = THREE.SRGBColorSpace;
  diffuseTex.anisotropy = 4;
  diffuseTex.needsUpdate = true;

  const emissiveTex = new THREE.CanvasTexture(emissiveCanvas);
  emissiveTex.colorSpace = THREE.SRGBColorSpace;
  emissiveTex.needsUpdate = true;

  const solidMat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    map: diffuseTex,
    emissiveMap: emissiveTex,
    emissive: new THREE.Color('#ffdca8'),
    emissiveIntensity: 0.24,
    vertexColors: true,
    roughness: 0.84,
    metalness: 0.08,
  });

  const glassMat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    map: diffuseTex,
    emissiveMap: emissiveTex,
    emissive: new THREE.Color('#bae6fd'),
    emissiveIntensity: 0.3,
    vertexColors: true,
    roughness: 0.2,
    metalness: 0.52,
  });

  // Shared urban prop geometries: Traffic Signal & Multi-Tier Sculpted Boulevard/Yard Tree
  const sigPole = new THREE.CylinderGeometry(0.14, 0.18, 5.6, 6);
  sigPole.translate(0, 2.8, 0);
  const sigArm = new THREE.BoxGeometry(2.6, 0.18, 0.18);
  sigArm.translate(1.2, 5.3, 0);
  const sigHead = new THREE.BoxGeometry(0.45, 1.15, 0.38);
  sigHead.translate(2.1, 4.9, 0);
  const signalGeo = mergeSimplePropGeos([sigPole, sigArm, sigHead]);
  const signalMat = new THREE.MeshStandardMaterial({
    color: '#334155',
    roughness: 0.5,
    metalness: 0.55,
  });

  const treeTrunk = new THREE.CylinderGeometry(0.22, 0.34, 2.9, 6);
  treeTrunk.translate(0, 1.45, 0);
  const crownBase = new THREE.DodecahedronGeometry(1.75, 1);
  crownBase.scale(1.1, 0.85, 1.1);
  crownBase.translate(-0.25, 3.6, 0.15);
  const crownMid = new THREE.DodecahedronGeometry(1.45, 1);
  crownMid.translate(0.55, 4.2, -0.35);
  const crownTop = new THREE.DodecahedronGeometry(1.15, 1);
  crownTop.translate(-0.1, 4.95, 0.05);
  const urbanTreeGeo = mergeSimplePropGeos([treeTrunk, crownBase, crownMid, crownTop]);
  const urbanTreeMat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    roughness: 0.84,
  });

  return {
    solidMat,
    glassMat,
    signalGeo,
    signalMat,
    urbanTreeGeo,
    urbanTreeMat,
    dispose: () => {
      diffuseTex.dispose();
      emissiveTex.dispose();
      solidMat.dispose();
      glassMat.dispose();
      signalGeo.dispose();
      signalMat.dispose();
      urbanTreeGeo.dispose();
      urbanTreeMat.dispose();
    },
  };
}

export function updateBuildingNightIntensity(
  materials: BuildingSharedMaterials,
  duskFactor: number
): void {
  const clamped = Math.max(0, Math.min(1, duskFactor));
  materials.solidMat.emissiveIntensity = 0.02 + clamped * 1.25;
  materials.glassMat.emissiveIntensity = 0.04 + clamped * 1.35;
}

function mergeSimplePropGeos(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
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

/**
 * Appends an oriented architectural box with verified outward CCW normals to `buf`.
 */
function pushBox(
  buf: MeshBuilderBuffers,
  cx: number,
  bottomY: number,
  cz: number,
  width: number,
  height: number,
  depth: number,
  yawRad: number,
  sideTile: AtlasTile,
  topTile: AtlasTile,
  rgb: [number, number, number],
  includeBottom = false
): void {
  const hw = width * 0.5;
  const hd = depth * 0.5;
  const y0 = bottomY;
  const y1 = bottomY + height;
  const cos = Math.cos(yawRad);
  const sin = Math.sin(yawRad);

  const [su0, sv0, su1, sv1] = getTileUvBounds(sideTile);
  const [tu0, tv0, tu1, tv1] = getTileUvBounds(topTile);

  const emitQuad = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    n: [number, number, number],
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    shade: number
  ) => {
    const base = buf.positions.length / 3;
    const pts = [p0, p1, p2, p3];
    const uvs = [
      [u0, v0],
      [u1, v0],
      [u1, v1],
      [u0, v1],
    ];
    const nx = n[0] * cos - n[2] * sin;
    const ny = n[1];
    const nz = n[0] * sin + n[2] * cos;

    for (let i = 0; i < 4; i++) {
      const lx = pts[i][0];
      const ly = pts[i][1];
      const lz = pts[i][2];
      buf.positions.push(cx + lx * cos - lz * sin, ly, cz + lx * sin + lz * cos);
      buf.normals.push(nx, ny, nz);
      buf.uvs.push(uvs[i][0], uvs[i][1]);
      buf.colors.push(rgb[0] * shade, rgb[1] * shade, rgb[2] * shade);
    }
    buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  emitQuad([-hw, y0, hd], [hw, y0, hd], [hw, y1, hd], [-hw, y1, hd], [0, 0, 1], su0, sv0, su1, sv1, 0.96);
  emitQuad([hw, y0, -hd], [-hw, y0, -hd], [-hw, y1, -hd], [hw, y1, -hd], [0, 0, -1], su0, sv0, su1, sv1, 0.92);
  emitQuad([hw, y0, hd], [hw, y0, -hd], [hw, y1, -hd], [hw, y1, hd], [1, 0, 0], su0, sv0, su1, sv1, 0.95);
  emitQuad([-hw, y0, -hd], [-hw, y0, hd], [-hw, y1, hd], [-hw, y1, -hd], [-1, 0, 0], su0, sv0, su1, sv1, 0.91);
  emitQuad([-hw, y1, -hd], [-hw, y1, hd], [hw, y1, hd], [hw, y1, -hd], [0, 1, 0], tu0, tv0, tu1, tv1, 1.0);
  if (includeBottom) {
    emitQuad([-hw, y0, -hd], [hw, y0, -hd], [hw, y0, hd], [-hw, y0, hd], [0, -1, 0], tu0, tv0, tu1, tv1, 0.7);
  }
}

/**
 * Helper to place a rotated local offset relative to building center (lx, lz) at `yawRad`.
 */
function pushLocalBox(
  buf: MeshBuilderBuffers,
  parentX: number,
  bottomY: number,
  parentZ: number,
  localX: number,
  localZ: number,
  width: number,
  height: number,
  depth: number,
  yawRad: number,
  sideTile: AtlasTile,
  topTile: AtlasTile,
  rgb: [number, number, number],
  includeBottom = false
): void {
  const cos = Math.cos(yawRad);
  const sin = Math.sin(yawRad);
  const wx = parentX + localX * cos - localZ * sin;
  const wz = parentZ + localX * sin + localZ * cos;
  pushBox(buf, wx, bottomY, wz, width, height, depth, yawRad, sideTile, topTile, rgb, includeBottom);
}

/**
 * Appends a pitched gable roof with outward normals over footprint (width x depth) at y = baseY.
 */
function pushGableRoof(
  buf: MeshBuilderBuffers,
  cx: number,
  baseY: number,
  cz: number,
  width: number,
  roofHeight: number,
  depth: number,
  yawRad: number,
  roofTile: AtlasTile,
  gableTile: AtlasTile,
  roofRgb: [number, number, number],
  gableRgb: [number, number, number]
): void {
  const hw = width * 0.54;
  const hd = depth * 0.54;
  const ridgeY = baseY + roofHeight;
  const cos = Math.cos(yawRad);
  const sin = Math.sin(yawRad);

  const [ru0, rv0, ru1, rv1] = getTileUvBounds(roofTile);
  const [gu0, gv0, gu1, gv1] = getTileUvBounds(gableTile);

  const emitTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    uA: number,
    vA: number,
    uB: number,
    vB: number,
    uC: number,
    vC: number,
    rgb: [number, number, number]
  ) => {
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;

    const rnx = nx * cos - nz * sin;
    const rnz = nx * sin + nz * cos;
    const base = buf.positions.length / 3;
    const pts = [a, b, c];
    const uvs = [
      [uA, vA],
      [uB, vB],
      [uC, vC],
    ];
    for (let i = 0; i < 3; i++) {
      const lx = pts[i][0];
      const ly = pts[i][1];
      const lz = pts[i][2];
      buf.positions.push(cx + lx * cos - lz * sin, ly, cz + lx * sin + lz * cos);
      buf.normals.push(rnx, ny, rnz);
      buf.uvs.push(uvs[i][0], uvs[i][1]);
      buf.colors.push(rgb[0], rgb[1], rgb[2]);
    }
    buf.indices.push(base, base + 1, base + 2);
  };

  const lBack: [number, number, number] = [-hw, baseY, -hd];
  const rBack: [number, number, number] = [hw, baseY, -hd];
  const lFront: [number, number, number] = [-hw, baseY, hd];
  const rFront: [number, number, number] = [hw, baseY, hd];
  const lRidge: [number, number, number] = [-hw, ridgeY, 0];
  const rRidge: [number, number, number] = [hw, ridgeY, 0];

  emitTri(lFront, rFront, rRidge, ru0, rv0, ru1, rv0, ru1, rv1, roofRgb);
  emitTri(lFront, rRidge, lRidge, ru0, rv0, ru1, rv1, ru0, rv1, roofRgb);
  emitTri(rBack, lBack, lRidge, ru0, rv0, ru1, rv0, ru1, rv1, roofRgb);
  emitTri(rBack, lRidge, rRidge, ru0, rv0, ru1, rv1, ru0, rv1, roofRgb);
  emitTri(lBack, lFront, lRidge, gu0, gv0, gu1, gv0, (gu0 + gu1) * 0.5, gv1, gableRgb);
  emitTri(rFront, rBack, rRidge, gu0, gv0, gu1, gv0, (gu0 + gu1) * 0.5, gv1, gableRgb);
}

/**
 * Appends a 4-slope pyramid/hip roof over footprint (width x depth) at y = baseY.
 */
function pushHipRoof(
  buf: MeshBuilderBuffers,
  cx: number,
  baseY: number,
  cz: number,
  width: number,
  roofHeight: number,
  depth: number,
  yawRad: number,
  roofTile: AtlasTile,
  roofRgb: [number, number, number],
  ridgeRatio = 0.42
): void {
  const hw = width * 0.53;
  const hd = depth * 0.53;
  const rx = hw * ridgeRatio;
  const ridgeY = baseY + roofHeight;
  const cos = Math.cos(yawRad);
  const sin = Math.sin(yawRad);
  const [ru0, rv0, ru1, rv1] = getTileUvBounds(roofTile);

  const emitTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number]
  ) => {
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;

    const rnx = nx * cos - nz * sin;
    const rnz = nx * sin + nz * cos;
    const base = buf.positions.length / 3;
    const pts = [a, b, c];
    const uvs = [
      [ru0, rv0],
      [ru1, rv0],
      [(ru0 + ru1) * 0.5, rv1],
    ];
    for (let i = 0; i < 3; i++) {
      const lx = pts[i][0];
      const ly = pts[i][1];
      const lz = pts[i][2];
      buf.positions.push(cx + lx * cos - lz * sin, ly, cz + lx * sin + lz * cos);
      buf.normals.push(rnx, ny, rnz);
      buf.uvs.push(uvs[i][0], uvs[i][1]);
      buf.colors.push(roofRgb[0], roofRgb[1], roofRgb[2]);
    }
    buf.indices.push(base, base + 1, base + 2);
  };

  const lBack: [number, number, number] = [-hw, baseY, -hd];
  const rBack: [number, number, number] = [hw, baseY, -hd];
  const lFront: [number, number, number] = [-hw, baseY, hd];
  const rFront: [number, number, number] = [hw, baseY, hd];
  const lRidge: [number, number, number] = [-rx, ridgeY, 0];
  const rRidge: [number, number, number] = [rx, ridgeY, 0];

  emitTri(lFront, rFront, rRidge);
  emitTri(lFront, rRidge, lRidge);
  emitTri(rBack, lBack, lRidge);
  emitTri(rBack, lRidge, rRidge);
  emitTri(lBack, lFront, lRidge);
  emitTri(rFront, rBack, rRidge);
}

/**
 * Adds an articulated skyscraper crown (never a flat plain gray box).
 */
function pushSkyscraperCrown(
  solidBuf: MeshBuilderBuffers,
  glassBuf: MeshBuilderBuffers,
  lx: number,
  topY: number,
  lz: number,
  w: number,
  d: number,
  yawRad: number,
  crownStyle: number,
  trimRgb: [number, number, number],
  accentRgb: [number, number, number]
): void {
  if (crownStyle === 0) {
    // Stepped mechanical lantern + dual cooling penthouses
    pushBox(solidBuf, lx, topY, lz, w * 0.68, 4.5, d * 0.68, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, trimRgb);
    pushBox(glassBuf, lx, topY + 4.5, lz, w * 0.42, 5.5, d * 0.42, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, accentRgb);
    pushLocalBox(solidBuf, lx, topY + 4.5, lz, w * 0.24, 0, 3.2, 3.2, 3.2, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, trimRgb);
  } else if (crownStyle === 1) {
    // Green eco-terrace + perimeter stone cornice + glass skylight
    pushBox(solidBuf, lx, topY, lz, w * 1.02, 2.2, d * 1.02, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, trimRgb);
    pushBox(solidBuf, lx, topY + 2.2, lz, w * 0.72, 0.7, d * 0.72, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARK_LAWN, [0.82, 0.92, 0.78]);
    pushBox(glassBuf, lx, topY + 2.9, lz, w * 0.36, 3.4, d * 0.36, yawRad, AtlasTile.GLASS_OFFICE, AtlasTile.GLASS_BLUE, accentRgb);
  } else if (crownStyle === 2) {
    // Sloped pyramid glass crown + spire beacon
    pushHipRoof(glassBuf, lx, topY, lz, w * 0.88, 13.5, d * 0.88, yawRad, AtlasTile.GLASS_BLUE, accentRgb, 0.25);
    pushBox(solidBuf, lx, topY + 12.5, lz, 1.4, 14, 1.4, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, [0.95, 0.96, 0.98]);
  } else {
    // Rooftop helipad apron + telecom mast
    pushBox(solidBuf, lx, topY, lz, w * 0.94, 2.0, d * 0.94, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARKING_DECK, trimRgb);
    pushLocalBox(solidBuf, lx, topY + 2.0, lz, -w * 0.26, -d * 0.26, 2.6, 12.0, 2.6, yawRad, AtlasTile.CRANE_TRUSS, AtlasTile.TRIM_CONCRETE, [0.92, 0.94, 0.97]);
  }
}

/**
 * Computes world-space building colliders for solid walls & walkable rooftops from packed specs.
 */
export function computeChunkBuildingColliders(
  cx: number,
  cz: number,
  buildingSpecs: Float32Array,
  space: WorldSpace = worldSpace
): BuildingCollider[] {
  const origin = space.chunkToWorldOrigin(cx, cz);
  const count = Math.floor(buildingSpecs.length / PACKED_BUILDING_STRIDE);
  const colliders: BuildingCollider[] = [];

  for (let i = 0; i < count; i++) {
    const base = i * PACKED_BUILDING_STRIDE;
    const wx = origin.x + buildingSpecs[base];
    const groundY = buildingSpecs[base + 1];
    const wz = origin.z + buildingSpecs[base + 2];
    const width = buildingSpecs[base + 3];
    const depth = buildingSpecs[base + 4];
    const height = buildingSpecs[base + 5];
    const yawRad = buildingSpecs[base + 6];
    const arch = Math.round(buildingSpecs[base + 7]) as BuildingArchetype;

    if (
      arch === BuildingArchetype.PARK_PLAZA ||
      arch === BuildingArchetype.AIRPORT_RUNWAY ||
      arch === BuildingArchetype.URBAN_BLOCK_PAD
    ) {
      continue;
    }

    const cos = Math.abs(Math.cos(yawRad));
    const sin = Math.abs(Math.sin(yawRad));
    const halfExtX = width * 0.5 * cos + depth * 0.5 * sin;
    const halfExtZ = width * 0.5 * sin + depth * 0.5 * cos;

    colliders.push({
      minX: wx - halfExtX,
      maxX: wx + halfExtX,
      minZ: wz - halfExtZ,
      maxZ: wz + halfExtZ,
      topY: groundY + height,
      minY: groundY,
    });
  }

  return colliders;
}

/**
 * Builds merged per-chunk building meshes (1 solid draw call + 1 glass/metal draw call)
 * across 3 LOD levels plus instanced urban props (traffic signals & multi-tier boulevard/yard trees).
 */
export function buildChunkBuildingsGroup(
  cx: number,
  cz: number,
  buildingSpecs: Float32Array,
  urbanProps: Float32Array | number[],
  lodLevel: 0 | 1 | 2,
  materials: BuildingSharedMaterials,
  space: WorldSpace = worldSpace
): { group: THREE.Group; geometries: THREE.BufferGeometry[]; colliders: BuildingCollider[] } | null {
  const bCount = Math.floor(buildingSpecs.length / PACKED_BUILDING_STRIDE);
  const colliders = computeChunkBuildingColliders(cx, cz, buildingSpecs, space);

  const solidBuf = createEmptyBuffers();
  const glassBuf = createEmptyBuffers();

  for (let i = 0; i < bCount; i++) {
    const base = i * PACKED_BUILDING_STRIDE;
    const lx = buildingSpecs[base];
    const groundY = buildingSpecs[base + 1];
    const lz = buildingSpecs[base + 2];
    const width = buildingSpecs[base + 3];
    const depth = buildingSpecs[base + 4];
    const height = buildingSpecs[base + 5];
    const yawRad = buildingSpecs[base + 6];
    const arch = Math.round(buildingSpecs[base + 7]) as BuildingArchetype;
    const styleSeed = buildingSpecs[base + 8];
    const colorIdx = Math.round(buildingSpecs[base + 9]);
    const flags = Math.round(buildingSpecs[base + 11]);

    if (
      lodLevel === 2 &&
      height < 12 &&
      arch !== BuildingArchetype.AIRPORT_RUNWAY &&
      arch !== BuildingArchetype.URBAN_BLOCK_PAD
    ) {
      continue;
    }

    const rgb = getPaletteRgb(colorIdx, 1.0);
    const podiumRgb = getPaletteRgb((colorIdx + 4) % 8, 0.94);
    const whiteRgb: [number, number, number] = [0.95, 0.96, 0.98];
    const trimStoneRgb: [number, number, number] = [0.88, 0.87, 0.84];
    const baseY = groundY - 0.55;
    const fullH = height + 0.55;

    if (lodLevel === 2) {
      if (arch === BuildingArchetype.URBAN_BLOCK_PAD) continue;
      const target =
        arch === BuildingArchetype.SKYSCRAPER_STEPPED ||
        arch === BuildingArchetype.SKYSCRAPER_TWIN ||
        arch === BuildingArchetype.SKYSCRAPER_TAPERED ||
        arch === BuildingArchetype.SKYSCRAPER_SLAB ||
        arch === BuildingArchetype.LANDMARK_SPIRE
          ? glassBuf
          : solidBuf;
      const tile = target === glassBuf ? AtlasTile.GLASS_BLUE : AtlasTile.STONE_FACADE;
      pushBox(target, lx, baseY, lz, width, fullH, depth, yawRad, tile, AtlasTile.CONCRETE_CAP, rgb);
      continue;
    }

    const resolveTowerFacade = (): { buf: MeshBuilderBuffers; tile: AtlasTile } => {
      if (colorIdx === 6) return { buf: solidBuf, tile: AtlasTile.BRICK_FACADE };
      if (colorIdx === 4 || colorIdx === 5) return { buf: solidBuf, tile: AtlasTile.STONE_FACADE };
      if (colorIdx === 0 || colorIdx === 1 || colorIdx === 14) {
        return { buf: glassBuf, tile: AtlasTile.GLASS_OFFICE };
      }
      return { buf: glassBuf, tile: AtlasTile.GLASS_BLUE };
    };

    switch (arch) {
      case BuildingArchetype.URBAN_BLOCK_PAD: {
        // Flush urban granite/concrete plaza apron under CBD & Inner-City blocks
        pushBox(
          solidBuf,
          lx,
          groundY - 0.35,
          lz,
          width,
          0.42,
          depth,
          yawRad,
          AtlasTile.TRIM_CONCRETE,
          AtlasTile.TRIM_CONCRETE,
          [0.82, 0.83, 0.85]
        );
        break;
      }

      case BuildingArchetype.LANDMARK_SPIRE: {
        const podH = 26;
        const t1H = fullH * 0.42;
        const t2H = fullH * 0.28;
        const t3H = fullH * 0.16;
        pushBox(solidBuf, lx, baseY, lz, width, podH, depth, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, trimStoneRgb);
        pushBox(glassBuf, lx, baseY + 1.0, lz, width * 1.03, 6.2, depth * 1.03, yawRad, AtlasTile.MALL_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushBox(glassBuf, lx, baseY + podH, lz, width * 0.84, t1H, depth * 0.84, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, rgb);
        pushBox(glassBuf, lx, baseY + podH + t1H, lz, width * 0.62, t2H, depth * 0.62, yawRad, AtlasTile.GLASS_OFFICE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushBox(glassBuf, lx, baseY + podH + t1H + t2H, lz, width * 0.38, t3H, depth * 0.38, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, whiteRgb);
        const crownY = baseY + podH + t1H + t2H + t3H;
        pushBox(solidBuf, lx, crownY, lz, 5.2, 16, 5.2, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, whiteRgb);
        pushBox(glassBuf, lx, crownY + 16, lz, 1.5, 34, 1.5, yawRad, AtlasTile.CRANE_TRUSS, AtlasTile.TRIM_CONCRETE, whiteRgb);
        break;
      }

      case BuildingArchetype.SKYSCRAPER_STEPPED: {
        const { buf: shaftBuf, tile: shaftTile } = resolveTowerFacade();
        const podH = Math.min(20, fullH * 0.17);
        const midH = fullH * 0.52;
        const crownH = Math.max(10, fullH - podH - midH);
        const crownStyle = flags & 3;

        // Articulated ground storefront + limestone podium cornice
        pushBox(glassBuf, lx, baseY, lz, width * 1.02, 5.2, depth * 1.02, yawRad, AtlasTile.MALL_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushBox(solidBuf, lx, baseY + 5.2, lz, width, podH - 5.2, depth, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, podiumRgb);
        pushBox(shaftBuf, lx, baseY + podH, lz, width * 0.86, midH, depth * 0.86, yawRad, shaftTile, AtlasTile.CONCRETE_CAP, rgb);
        pushBox(shaftBuf, lx, baseY + podH + midH, lz, width * 0.66, crownH, depth * 0.66, yawRad, shaftTile, AtlasTile.CONCRETE_CAP, rgb);
        if (lodLevel === 0) {
          pushSkyscraperCrown(
            solidBuf,
            glassBuf,
            lx,
            baseY + podH + midH + crownH,
            lz,
            width * 0.66,
            depth * 0.66,
            yawRad,
            crownStyle,
            trimStoneRgb,
            rgb
          );
        }
        break;
      }

      case BuildingArchetype.SKYSCRAPER_TWIN: {
        const podH = Math.min(18, fullH * 0.16);
        pushBox(glassBuf, lx, baseY, lz, width * 1.02, 5.0, depth * 1.02, yawRad, AtlasTile.MALL_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushBox(solidBuf, lx, baseY + 5.0, lz, width, podH - 5.0, depth, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, podiumRgb);
        const towerH = fullH - podH;
        const sep = width * 0.24;
        const { buf: shaftBuf, tile: shaftTile } = resolveTowerFacade();
        for (const sgn of [-1, 1]) {
          const hTower = towerH * (sgn > 0 ? 1.0 : 0.84);
          pushLocalBox(
            shaftBuf,
            lx,
            baseY + podH,
            lz,
            sgn * sep,
            0,
            width * 0.4,
            hTower,
            depth * 0.78,
            yawRad,
            shaftTile,
            AtlasTile.CONCRETE_CAP,
            rgb
          );
          if (lodLevel === 0) {
            const cos = Math.cos(yawRad);
            const sin = Math.sin(yawRad);
            pushSkyscraperCrown(
              solidBuf,
              glassBuf,
              lx + sgn * sep * cos,
              baseY + podH + hTower,
              lz + sgn * sep * sin,
              width * 0.4,
              depth * 0.78,
              yawRad,
              (flags + (sgn > 0 ? 0 : 2)) & 3,
              trimStoneRgb,
              rgb
            );
          }
        }
        // Glass skybridge linking twin shafts
        if (lodLevel === 0 && towerH > 40) {
          pushBox(glassBuf, lx, baseY + podH + towerH * 0.58, lz, width * 0.36, 4.4, depth * 0.34, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.TRIM_CONCRETE, whiteRgb);
        }
        break;
      }

      case BuildingArchetype.SKYSCRAPER_TAPERED: {
        // Multi-tier sleek modern glass/stone skyscraper with chamfered upper setbacks & pyramid/spire crown
        const { buf: shaftBuf, tile: shaftTile } = resolveTowerFacade();
        const podH = Math.min(18, fullH * 0.15);
        const t1 = fullH * 0.36;
        const t2 = fullH * 0.26;
        const t3 = Math.max(10, fullH - podH - t1 - t2);
        pushBox(solidBuf, lx, baseY, lz, width, podH, depth, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, podiumRgb);
        pushBox(shaftBuf, lx, baseY + podH, lz, width * 0.88, t1, depth * 0.88, yawRad, shaftTile, AtlasTile.CONCRETE_CAP, rgb);
        pushBox(shaftBuf, lx, baseY + podH + t1, lz, width * 0.72, t2, depth * 0.72, yawRad, shaftTile, AtlasTile.CONCRETE_CAP, rgb);
        pushBox(shaftBuf, lx, baseY + podH + t1 + t2, lz, width * 0.54, t3, depth * 0.54, yawRad, shaftTile, AtlasTile.CONCRETE_CAP, rgb);
        if (lodLevel === 0) {
          pushSkyscraperCrown(
            solidBuf,
            glassBuf,
            lx,
            baseY + podH + t1 + t2 + t3,
            lz,
            width * 0.54,
            depth * 0.54,
            yawRad,
            2,
            trimStoneRgb,
            rgb
          );
        }
        break;
      }

      case BuildingArchetype.SKYSCRAPER_SLAB: {
        // Asymmetric podium + offset high-rise slab + side wing + rooftop garden terrace
        const { buf: shaftBuf, tile: shaftTile } = resolveTowerFacade();
        const podH = Math.min(15, fullH * 0.18);
        const wingH = fullH * 0.58;
        const mainH = fullH - podH;
        pushBox(glassBuf, lx, baseY, lz, width * 1.02, 4.8, depth * 1.02, yawRad, AtlasTile.MALL_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushBox(solidBuf, lx, baseY + 4.8, lz, width, podH - 4.8, depth, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, podiumRgb);
        pushLocalBox(shaftBuf, lx, baseY + podH, lz, -width * 0.14, 0, width * 0.66, mainH, depth * 0.82, yawRad, shaftTile, AtlasTile.CONCRETE_CAP, rgb);
        pushLocalBox(shaftBuf, lx, baseY + podH, lz, width * 0.24, depth * 0.12, width * 0.42, wingH, depth * 0.56, yawRad, shaftTile, AtlasTile.PARK_LAWN, podiumRgb);
        if (lodLevel === 0) {
          const cos = Math.cos(yawRad);
          const sin = Math.sin(yawRad);
          pushSkyscraperCrown(
            solidBuf,
            glassBuf,
            lx - width * 0.14 * cos,
            baseY + podH + mainH,
            lz - width * 0.14 * sin,
            width * 0.66,
            depth * 0.82,
            yawRad,
            (flags & 1) === 0 ? 1 : 3,
            trimStoneRgb,
            rgb
          );
        }
        break;
      }

      case BuildingArchetype.MIDRISE_COMMERCIAL: {
        const tile = colorIdx % 3 === 0 ? AtlasTile.BRICK_FACADE : colorIdx % 3 === 1 ? AtlasTile.STONE_FACADE : AtlasTile.GLASS_OFFICE;
        const upperBuf = tile === AtlasTile.GLASS_OFFICE ? glassBuf : solidBuf;
        const gfH = Math.min(4.8, fullH * 0.36);
        pushBox(glassBuf, lx, baseY, lz, width, gfH, depth, yawRad, AtlasTile.MALL_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        // Projecting front street awning canopy
        if (lodLevel === 0) {
          pushLocalBox(solidBuf, lx, baseY + gfH - 0.5, lz, 0, depth * 0.52, width * 0.94, 0.45, 2.0, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, podiumRgb, true);
        }
        const upperH = Math.max(3, fullH - gfH);
        pushBox(upperBuf, lx, baseY + gfH, lz, width * 0.95, upperH, depth * 0.95, yawRad, tile, AtlasTile.CONCRETE_CAP, rgb);
        if (lodLevel === 0) {
          // Stepped parapet cornice + rooftop HVAC unit
          pushBox(solidBuf, lx, baseY + gfH + upperH, lz, width * 0.98, 1.1, depth * 0.98, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.CONCRETE_CAP, trimStoneRgb);
          pushLocalBox(solidBuf, lx, baseY + gfH + upperH + 1.1, lz, width * 0.16, -depth * 0.12, width * 0.28, 1.8, depth * 0.28, yawRad, AtlasTile.WAREHOUSE_SIDING, AtlasTile.TRIM_CONCRETE, trimStoneRgb);
        }
        break;
      }

      case BuildingArchetype.SHOPPING_MALL: {
        pushBox(solidBuf, lx, groundY - 0.5, lz, width * 1.9, 0.65, depth * 2.1, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARKING_DECK, [0.88, 0.9, 0.94]);
        pushBox(solidBuf, lx, baseY, lz, width, fullH * 0.9, depth, yawRad, AtlasTile.MALL_FACADE, AtlasTile.PARKING_DECK, whiteRgb);
        pushBox(glassBuf, lx, baseY + fullH * 0.9, lz, width * 0.46, 3.6, depth * 0.34, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.GLASS_BLUE, whiteRgb);
        pushLocalBox(glassBuf, lx, baseY, lz, 0, depth * 0.52, width * 0.32, 8.5, 6, yawRad, AtlasTile.MALL_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushLocalBox(solidBuf, lx, baseY, lz, width * 0.58, depth * 0.58, 2.2, 22, 2.2, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, [0.95, 0.35, 0.25]);
        pushLocalBox(glassBuf, lx, baseY + 17, lz, width * 0.58, depth * 0.58, 11, 5.5, 2.6, yawRad, AtlasTile.MALL_FACADE, AtlasTile.TRIM_CONCRETE, [0.98, 0.8, 0.2]);
        break;
      }

      case BuildingArchetype.WAREHOUSE_INDUSTRIAL: {
        pushBox(solidBuf, lx, baseY, lz, width, fullH, depth, yawRad, AtlasTile.WAREHOUSE_SIDING, AtlasTile.CONCRETE_CAP, rgb);
        if (lodLevel === 0) {
          pushBox(solidBuf, lx, baseY + fullH, lz, width * 0.45, 2.2, depth * 0.45, yawRad, AtlasTile.WAREHOUSE_SIDING, AtlasTile.TRIM_CONCRETE, podiumRgb);
        }
        break;
      }

      case BuildingArchetype.CONTAINER_STACK: {
        const layers = Math.max(1, Math.min(3, Math.round(height / 2.8)));
        for (let l = 0; l < layers; l++) {
          const cRgb = getPaletteRgb(colorIdx + l * 3, 1.05);
          pushBox(
            solidBuf,
            lx,
            baseY + l * 2.8,
            lz,
            width * (l === 0 ? 1 : 0.94),
            2.75,
            depth * 0.85,
            yawRad,
            AtlasTile.CONTAINER_RIBS,
            AtlasTile.CONTAINER_RIBS,
            cRgb
          );
        }
        break;
      }

      case BuildingArchetype.PORT_CRANE: {
        const craneRgb =
          colorIdx % 2 === 0
            ? ([0.92, 0.36, 0.14] as [number, number, number])
            : ([0.05, 0.58, 0.85] as [number, number, number]);
        const legOffs: Array<[number, number]> = [
          [-width * 0.34, -depth * 0.32],
          [width * 0.34, -depth * 0.32],
          [-width * 0.34, depth * 0.32],
          [width * 0.34, depth * 0.32],
        ];
        for (const [ox, oz] of legOffs) {
          pushLocalBox(glassBuf, lx, baseY, lz, ox, oz, 2.1, fullH * 0.85, 2.1, yawRad, AtlasTile.CRANE_TRUSS, AtlasTile.TRIM_CONCRETE, craneRgb);
        }
        pushBox(glassBuf, lx, baseY + fullH * 0.72, lz, width * 2.4, 3.2, depth * 0.58, yawRad, AtlasTile.CRANE_TRUSS, AtlasTile.TRIM_CONCRETE, craneRgb, true);
        pushBox(glassBuf, lx, baseY + fullH * 0.85, lz, 4.5, fullH * 0.18, 4.5, yawRad, AtlasTile.CRANE_TRUSS, AtlasTile.TRIM_CONCRETE, craneRgb);
        break;
      }

      case BuildingArchetype.AIRPORT_TERMINAL: {
        pushBox(glassBuf, lx, baseY, lz, width, fullH * 0.75, depth, yawRad, AtlasTile.GLASS_OFFICE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushBox(solidBuf, lx, baseY + fullH * 0.75, lz, width * 1.06, fullH * 0.25, depth * 1.12, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.CONCRETE_CAP, podiumRgb, true);
        break;
      }

      case BuildingArchetype.AIRPORT_HANGAR: {
        const wallH = fullH * 0.62;
        pushBox(solidBuf, lx, baseY, lz, width, wallH, depth, yawRad, AtlasTile.WAREHOUSE_SIDING, AtlasTile.TRIM_CONCRETE, podiumRgb);
        pushGableRoof(solidBuf, lx, baseY + wallH, lz, width, fullH * 0.38, depth, yawRad, AtlasTile.SHINGLE_ROOF, AtlasTile.WAREHOUSE_SIDING, [0.45, 0.5, 0.56], podiumRgb);
        break;
      }

      case BuildingArchetype.AIRPORT_TOWER: {
        pushBox(solidBuf, lx, baseY, lz, width * 0.56, fullH * 0.76, depth * 0.56, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushBox(glassBuf, lx, baseY + fullH * 0.76, lz, width * 1.05, fullH * 0.16, depth * 1.05, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, [0.75, 0.9, 1.0], true);
        pushBox(solidBuf, lx, baseY + fullH * 0.92, lz, width * 0.45, fullH * 0.08, depth * 0.45, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, whiteRgb);
        break;
      }

      case BuildingArchetype.SUBURBAN_HOUSE: {
        // PART D: 32 distinct suburban house styles on clean concrete plinth + exact driveway + mailbox + hedge/fence + parked car
        const rawStyle32 = (flags >> 6) & 31;
        const style4Fallback = flags & 3;
        const style32 = rawStyle32 > 0 || (flags & (31 << 6)) !== 0 ? rawStyle32 : style4Fallback * 4;
        const family = (style32 >> 2) & 7; // 8 distinct architectural families
        const subVar = style32 & 3; // 4 variations per family => 32 styles (0..31)

        const roofColorIdx = (flags >> 2) & 7;
        const hasGarage = (flags & (1 << 5)) !== 0;
        const hasParkedCar = (flags & (1 << 11)) !== 0;
        const driveBucket = (flags >> 12) & 7;
        const driveLen = driveBucket > 0 ? 4.0 + driveBucket * 1.05 : 6.8;

        const houseWallRgb = getPaletteRgb(colorIdx, 1.04);
        const accentWallRgb = getPaletteRgb((colorIdx + 3) % 16, 0.96);
        const roofTint = SUBURB_ROOF_PALETTE[roofColorIdx % SUBURB_ROOF_PALETTE.length];
        const concreteRgb: [number, number, number] = [0.88, 0.89, 0.91];
        const fenceRgb: [number, number, number] = [0.74, 0.66, 0.54];
        const hedgeRgb: [number, number, number] = [0.24, 0.48, 0.25];
        const doorRgb: [number, number, number] = subVar === 2 ? [0.76, 0.42, 0.28] : [0.86, 0.88, 0.92];
        const cos = Math.cos(yawRad);
        const sin = Math.sin(yawRad);

        // 1. Clean concrete plinth foundation flush at groundY (eliminates dark sunken shadow skirt)
        const plinthTop = groundY + 0.36;
        pushBox(solidBuf, lx, groundY - 0.35, lz, width + 0.5, 0.71, depth + 0.5, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, concreteRgb);

        // 2. Paved front driveway connecting garage/front right to street (+Z) + pedestrian walk + mailbox + parked car
        const driveX = hasGarage ? width * 0.25 : 0;
        const driveW = hasGarage ? Math.max(3.5, width * 0.34) : 2.1;
        pushLocalBox(
          solidBuf,
          lx,
          groundY - 0.16,
          lz,
          driveX,
          depth * 0.5 + driveLen * 0.5,
          driveW,
          0.22,
          driveLen,
          yawRad,
          AtlasTile.TRIM_CONCRETE,
          AtlasTile.TRIM_CONCRETE,
          concreteRgb
        );
        if (hasGarage) {
          pushLocalBox(
            solidBuf,
            lx,
            groundY - 0.16,
            lz,
            -width * 0.14,
            depth * 0.5 + Math.min(driveLen, 4.6) * 0.5,
            1.35,
            0.22,
            Math.min(driveLen, 4.6),
            yawRad,
            AtlasTile.TRIM_CONCRETE,
            AtlasTile.TRIM_CONCRETE,
            concreteRgb
          );
        }
        if (lodLevel === 0) {
          // Street-edge mailbox post
          const mbX = driveX + driveW * 0.55;
          const mbZ = depth * 0.5 + driveLen - 0.4;
          pushLocalBox(solidBuf, lx, groundY, lz, mbX, mbZ, 0.14, 1.05, 0.14, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, [0.35, 0.32, 0.28]);
          pushLocalBox(solidBuf, lx, groundY + 0.96, lz, mbX, mbZ, 0.22, 0.2, 0.42, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, subVar % 2 === 0 ? [0.18, 0.22, 0.28] : [0.78, 0.24, 0.2]);

          // Occasional low-poly sedan parked on driveway
          if (hasParkedCar && driveLen >= 4.4) {
            const carPal: Array<[number, number, number]> = [
              [0.72, 0.76, 0.82],
              [0.18, 0.34, 0.62],
              [0.68, 0.22, 0.2],
              [0.24, 0.26, 0.3],
            ];
            const carRgb = carPal[(style32 + colorIdx) % carPal.length];
            const carZ = depth * 0.5 + Math.min(driveLen * 0.55, 2.7);
            pushLocalBox(solidBuf, lx, groundY + 0.12, lz, driveX, carZ, 1.82, 0.68, 4.05, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, carRgb);
            pushLocalBox(glassBuf, lx, groundY + 0.8, lz, driveX, carZ - 0.18, 1.54, 0.54, 2.05, yawRad, AtlasTile.GLASS_OFFICE, AtlasTile.TRIM_CONCRETE, carRgb);
          }
        }

        // 3. 32 Residential Styles across 8 families x 4 sub-variants
        const bodyH = (family === 1 || family === 4 || family === 6 || family === 7) ? Math.max(5.4, height * 0.66) : Math.max(3.6, height * 0.58);
        const roofH = Math.max(1.8, height - bodyH);
        const wallTile = subVar === 3 ? AtlasTile.BRICK_FACADE : subVar === 1 && family === 6 ? AtlasTile.STONE_FACADE : AtlasTile.HOUSE_SIDING;

        if (family === 0) {
          // Styles 0..3: Ranch & Mid-Century Courtyard variants
          const mainW = width * (hasGarage ? 0.68 : 0.95);
          const mainOffX = hasGarage ? -width * 0.16 : 0;
          pushLocalBox(solidBuf, lx, plinthTop, lz, mainOffX, 0, mainW, bodyH, depth * 0.86, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, houseWallRgb);
          if (subVar === 1) {
            // Flat cantilevered Mid-Century roof with clerestory ribbon
            pushLocalBox(glassBuf, lx, plinthTop + bodyH, lz, mainOffX, 0, mainW * 0.86, 0.65, depth * 0.72, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, whiteRgb);
            pushLocalBox(solidBuf, lx, plinthTop + bodyH + 0.65, lz, mainOffX, 0, mainW * 1.06, 0.42, depth * 0.96, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.CONCRETE_CAP, roofTint);
          } else if (subVar === 2) {
            // U-wing courtyard front bump-out + hip roof
            pushHipRoof(solidBuf, lx + mainOffX * cos, plinthTop + bodyH, lz + mainOffX * sin, mainW, roofH, depth * 0.86, yawRad, AtlasTile.SHINGLE_ROOF, roofTint);
            pushLocalBox(solidBuf, lx, plinthTop, lz, -width * 0.34, depth * 0.25, width * 0.28, bodyH * 0.92, depth * 0.44, yawRad, wallTile, AtlasTile.SHINGLE_ROOF, accentWallRgb);
          } else {
            pushHipRoof(solidBuf, lx + mainOffX * cos, plinthTop + bodyH, lz + mainOffX * sin, mainW, roofH, depth * 0.86, yawRad, AtlasTile.SHINGLE_ROOF, roofTint, subVar === 3 ? 0.18 : 0.42);
          }
          if (hasGarage) {
            const gW = width * 0.36;
            const gX = width * 0.32;
            pushLocalBox(solidBuf, lx, plinthTop, lz, gX, depth * 0.08, gW, bodyH * 0.86, depth * 0.74, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, houseWallRgb);
            pushLocalBox(solidBuf, lx, plinthTop + 0.1, lz, gX, depth * 0.45, gW * 0.76, bodyH * 0.66, 0.25, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, doorRgb);
            pushHipRoof(solidBuf, lx + gX * cos - depth * 0.08 * sin, plinthTop + bodyH * 0.86, lz + gX * sin + depth * 0.08 * cos, gW, roofH * 0.72, depth * 0.74, yawRad, AtlasTile.SHINGLE_ROOF, roofTint, 0.3);
          }
        } else if (family === 1) {
          // Styles 4..7: 2-Story Colonial, Federal, Georgian & Garrison
          pushBox(solidBuf, lx, plinthTop, lz, width * 0.88, bodyH, depth * 0.84, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, houseWallRgb);
          if (subVar === 2) {
            // Georgian hip roof + roof cupola
            pushHipRoof(solidBuf, lx, plinthTop + bodyH, lz, width * 0.88, roofH, depth * 0.84, yawRad, AtlasTile.SHINGLE_ROOF, roofTint, 0.36);
            if (lodLevel === 0) {
              pushBox(solidBuf, lx, plinthTop + bodyH + roofH * 0.7, lz, 1.6, 1.5, 1.6, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.SHINGLE_ROOF, whiteRgb);
            }
          } else {
            pushGableRoof(solidBuf, lx, plinthTop + bodyH, lz, width * 0.88, roofH, depth * 0.84, yawRad, AtlasTile.SHINGLE_ROOF, wallTile, roofTint, houseWallRgb);
          }
          if (subVar === 3) {
            // Garrison upper-story overhang trim band
            pushBox(solidBuf, lx, plinthTop + bodyH * 0.48, lz, width * 0.91, 0.35, depth * 0.89, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, whiteRgb);
          }
          // Front entry portico porch + columns
          pushLocalBox(solidBuf, lx, plinthTop + bodyH * 0.44, lz, -width * 0.14, depth * 0.47, width * 0.34, 0.34, 2.2, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.SHINGLE_ROOF, roofTint, true);
          if (lodLevel === 0) {
            pushLocalBox(solidBuf, lx, plinthTop, lz, -width * 0.28, depth * 0.53, 0.26, bodyH * 0.44, 0.26, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, whiteRgb);
            pushLocalBox(solidBuf, lx, plinthTop, lz, 0, depth * 0.53, 0.26, bodyH * 0.44, 0.26, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, whiteRgb);
            pushLocalBox(solidBuf, lx, plinthTop + bodyH * 0.6, lz, -width * 0.32, -depth * 0.18, 1.05, roofH + 1.3, 1.05, yawRad, AtlasTile.BRICK_FACADE, AtlasTile.TRIM_CONCRETE, [0.72, 0.38, 0.3]);
          }
          if (hasGarage) {
            pushLocalBox(solidBuf, lx, plinthTop + 0.1, lz, width * 0.22, depth * 0.425, width * 0.32, 2.3, 0.22, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, doorRgb);
          }
        } else if (family === 2) {
          // Styles 8..11: Craftsman Bungalow & Prairie variants
          pushBox(solidBuf, lx, plinthTop, lz, width * 0.9, bodyH, depth * 0.82, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, houseWallRgb);
          if (subVar === 1) {
            // Wide Prairie overhanging hip roof
            pushHipRoof(solidBuf, lx, plinthTop + bodyH, lz, width * 1.06, roofH * 0.85, depth * 0.98, yawRad, AtlasTile.SHINGLE_ROOF, roofTint, 0.35);
          } else {
            pushGableRoof(solidBuf, lx, plinthTop + bodyH, lz, width * 0.9, roofH, depth * 0.82, yawRad + Math.PI * 0.5, AtlasTile.SHINGLE_ROOF, wallTile, roofTint, houseWallRgb);
          }
          // Full-width Craftsman porch with stone tapered piers
          pushLocalBox(solidBuf, lx, plinthTop + bodyH * 0.58, lz, -width * 0.08, depth * 0.48, width * 0.72, 0.36, 2.5, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.SHINGLE_ROOF, roofTint, true);
          if (lodLevel === 0) {
            for (const px of [-width * 0.38, -width * 0.08, width * 0.22]) {
              pushLocalBox(solidBuf, lx, plinthTop, lz, px, depth * 0.55, 0.46, bodyH * 0.58, 0.46, yawRad, AtlasTile.STONE_FACADE, AtlasTile.TRIM_CONCRETE, [0.76, 0.72, 0.66]);
            }
          }
          if (hasGarage) {
            pushLocalBox(solidBuf, lx, plinthTop + 0.1, lz, width * 0.24, depth * 0.415, width * 0.3, 2.25, 0.22, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, doorRgb);
          }
        } else if (family === 3) {
          // Styles 12..15: L-Shaped Modern, Cantilevered Dual-Box & Shed-Roof Contemporary
          if (subVar === 1 || subVar === 3) {
            // Cantilevered contemporary box + glass window wall
            pushLocalBox(solidBuf, lx, plinthTop, lz, -width * 0.1, 0, width * 0.76, bodyH * 0.58, depth * 0.78, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, accentWallRgb);
            pushLocalBox(glassBuf, lx, plinthTop + bodyH * 0.58, lz, subVar === 3 ? width * 0.06 : -width * 0.04, 0.35, width * 0.84, bodyH * 0.52, depth * 0.72, yawRad, AtlasTile.GLASS_OFFICE, AtlasTile.CONCRETE_CAP, houseWallRgb);
            pushLocalBox(solidBuf, lx, plinthTop + bodyH * 1.1, lz, 0, 0.35, width * 0.92, 0.45, depth * 0.82, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.CONCRETE_CAP, roofTint);
          } else {
            pushLocalBox(solidBuf, lx, plinthTop, lz, -width * 0.15, -depth * 0.08, width * 0.68, bodyH, depth * 0.72, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, houseWallRgb);
            pushGableRoof(solidBuf, lx - width * 0.15 * cos + depth * 0.08 * sin, plinthTop + bodyH, lz - width * 0.15 * sin - depth * 0.08 * cos, width * 0.68, roofH, depth * 0.72, yawRad, AtlasTile.SHINGLE_ROOF, wallTile, roofTint, houseWallRgb);
            pushLocalBox(solidBuf, lx, plinthTop, lz, width * 0.28, depth * 0.12, width * 0.38, bodyH * 0.88, depth * 0.76, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, houseWallRgb);
            pushGableRoof(solidBuf, lx + width * 0.28 * cos - depth * 0.12 * sin, plinthTop + bodyH * 0.88, lz + width * 0.28 * sin + depth * 0.12 * cos, width * 0.38, roofH * 0.85, depth * 0.76, yawRad + Math.PI * 0.5, AtlasTile.SHINGLE_ROOF, wallTile, roofTint, houseWallRgb);
          }
          if (hasGarage) {
            pushLocalBox(solidBuf, lx, plinthTop + 0.1, lz, width * 0.26, depth * 0.48, width * 0.28, 2.25, 0.22, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, doorRgb);
          }
        } else if (family === 4) {
          // Styles 16..19: Cape Cod Dormers, Saltbox, Storybook Cottage & Tudor Cross-Gable
          const wallFrac = subVar === 3 ? 0.82 : 0.74;
          pushBox(solidBuf, lx, plinthTop, lz, width * 0.86, bodyH * wallFrac, depth * 0.84, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, houseWallRgb);
          pushGableRoof(solidBuf, lx, plinthTop + bodyH * wallFrac, lz, width * 0.86, roofH + bodyH * (1 - wallFrac), depth * 0.84, yawRad, AtlasTile.SHINGLE_ROOF, wallTile, roofTint, houseWallRgb);
          if (lodLevel === 0) {
            pushLocalBox(solidBuf, lx, plinthTop + bodyH * wallFrac, lz, -width * 0.18, depth * 0.22, 2.2, 2.0, 2.2, yawRad, wallTile, AtlasTile.SHINGLE_ROOF, accentWallRgb);
            if (subVar === 0 || subVar === 3) {
              pushLocalBox(solidBuf, lx, plinthTop + bodyH * wallFrac, lz, width * 0.18, depth * 0.22, 2.2, 2.0, 2.2, yawRad, wallTile, AtlasTile.SHINGLE_ROOF, accentWallRgb);
            }
          }
          if (hasGarage) {
            pushLocalBox(solidBuf, lx, plinthTop + 0.1, lz, width * 0.22, depth * 0.425, width * 0.3, 2.25, 0.22, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, doorRgb);
          }
        } else if (family === 5) {
          // Styles 20..23: Waterfront Coastal Stilt Cottages & Veranda Beach Houses
          const stiltH = subVar === 0 || subVar === 2 ? 1.6 : 0.55;
          if (stiltH > 1.0 && lodLevel === 0) {
            for (const sx of [-width * 0.38, 0, width * 0.38]) {
              for (const sz of [-depth * 0.32, depth * 0.32]) {
                pushLocalBox(solidBuf, lx, plinthTop, lz, sx, sz, 0.36, stiltH, 0.36, yawRad, AtlasTile.BARN_TIMBER, AtlasTile.TRIM_CONCRETE, fenceRgb);
              }
            }
          }
          pushBox(solidBuf, lx, plinthTop + stiltH, lz, width * 0.88, bodyH * 0.86, depth * 0.8, yawRad, AtlasTile.HOUSE_SIDING, AtlasTile.TRIM_CONCRETE, houseWallRgb);
          pushHipRoof(solidBuf, lx, plinthTop + stiltH + bodyH * 0.86, lz, width * 0.94, roofH, depth * 0.88, yawRad, AtlasTile.SHINGLE_ROOF, roofTint, 0.38);
          // Front coastal veranda deck + railing
          pushLocalBox(solidBuf, lx, plinthTop + stiltH - 0.1, lz, 0, depth * 0.44, width * 0.88, 0.25, 2.2, yawRad, AtlasTile.BARN_TIMBER, AtlasTile.TRIM_CONCRETE, fenceRgb);
          pushLocalBox(solidBuf, lx, plinthTop + stiltH + bodyH * 0.72, lz, 0, depth * 0.46, width * 0.88, 0.28, 2.3, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.SHINGLE_ROOF, roofTint, true);
        } else if (family === 6) {
          // Styles 24..27: Victorian Turret, Mansard Second-Empire, French Country & Mediterranean Tile
          pushBox(solidBuf, lx, plinthTop, lz, width * 0.86, bodyH, depth * 0.84, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, houseWallRgb);
          if (subVar === 0) {
            // Victorian octagonal/square corner turret tower
            pushLocalBox(solidBuf, lx, plinthTop, lz, -width * 0.32, depth * 0.28, 3.6, bodyH + 1.8, 3.6, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, accentWallRgb);
            pushHipRoof(solidBuf, lx - width * 0.32 * cos - depth * 0.28 * sin, plinthTop + bodyH + 1.8, lz - width * 0.32 * sin + depth * 0.28 * cos, 3.8, roofH * 1.15, 3.8, yawRad, AtlasTile.SHINGLE_ROOF, roofTint, 0.08);
          }
          pushHipRoof(solidBuf, lx, plinthTop + bodyH, lz, width * 0.9, roofH * (subVar === 1 ? 0.75 : 1.05), depth * 0.88, yawRad, AtlasTile.SHINGLE_ROOF, roofTint, subVar === 1 ? 0.68 : 0.3);
          if (hasGarage) {
            pushLocalBox(solidBuf, lx, plinthTop + 0.1, lz, width * 0.22, depth * 0.425, width * 0.3, 2.3, 0.22, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, doorRgb);
          }
        } else {
          // Styles 28..31: Mountain A-Frame, Modern Farmhouse, Split-Entry & Twin-Gable Duplex
          if (subVar === 0) {
            // Steep Mountain A-Frame Cabin
            pushBox(solidBuf, lx, plinthTop, lz, width * 0.82, 1.4, depth * 0.84, yawRad, AtlasTile.STONE_FACADE, AtlasTile.TRIM_CONCRETE, [0.76, 0.72, 0.68]);
            pushGableRoof(solidBuf, lx, plinthTop + 1.4, lz, width * 0.86, bodyH + roofH - 0.6, depth * 0.86, yawRad + Math.PI * 0.5, AtlasTile.SHINGLE_ROOF, AtlasTile.BARN_TIMBER, roofTint, houseWallRgb);
          } else if (subVar === 3) {
            // Twin-gable symmetrical suburban duplex
            pushBox(solidBuf, lx, plinthTop, lz, width * 0.94, bodyH * 0.92, depth * 0.84, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, houseWallRgb);
            for (const sgn of [-1, 1]) {
              pushGableRoof(solidBuf, lx + sgn * width * 0.23 * cos, plinthTop + bodyH * 0.92, lz + sgn * width * 0.23 * sin, width * 0.46, roofH, depth * 0.84, yawRad + Math.PI * 0.5, AtlasTile.SHINGLE_ROOF, wallTile, roofTint, houseWallRgb);
            }
          } else {
            pushBox(solidBuf, lx, plinthTop, lz, width * 0.88, bodyH, depth * 0.84, yawRad, wallTile, AtlasTile.TRIM_CONCRETE, houseWallRgb);
            pushGableRoof(solidBuf, lx, plinthTop + bodyH, lz, width * 0.92, roofH, depth * 0.88, yawRad, AtlasTile.SHINGLE_ROOF, wallTile, roofTint, houseWallRgb);
            pushLocalBox(solidBuf, lx, plinthTop + bodyH * 0.46, lz, 0, depth * 0.45, width * 0.86, 0.3, 1.9, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.SHINGLE_ROOF, [0.22, 0.24, 0.28], true);
          }
          if (hasGarage) {
            pushLocalBox(solidBuf, lx, plinthTop + 0.1, lz, width * 0.22, depth * 0.425, width * 0.3, 2.25, 0.22, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, doorRgb);
          }
        }

        // 4. Property fences & front yard boxwood hedges (LOD 0)
        if (lodLevel === 0) {
          const fw = width * 0.58;
          const fd = depth * 0.58;
          pushLocalBox(solidBuf, lx, groundY - 0.1, lz, -fw, -fd * 0.15, 0.22, 1.05, depth * 0.9, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, fenceRgb);
          pushLocalBox(solidBuf, lx, groundY - 0.1, lz, fw, -fd * 0.15, 0.22, 1.05, depth * 0.9, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, fenceRgb);
          pushLocalBox(solidBuf, lx, groundY - 0.1, lz, 0, -fd - 0.4, fw * 2.0, 1.05, 0.22, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, fenceRgb);
          // Front landscape hedge along porch side
          pushLocalBox(solidBuf, lx, groundY, lz, -width * 0.26, depth * 0.5 + 0.6, width * 0.38, 0.72, 0.68, yawRad, AtlasTile.PARK_LAWN, AtlasTile.PARK_LAWN, hedgeRgb);
        }
        break;
      }

      case BuildingArchetype.CITY_HALL: {
        // Neoclassical City Hall: stepped plaza + colonnade portico + twin wings + civic dome & lantern
        pushBox(solidBuf, lx, groundY - 0.3, lz, width * 1.12, 1.5, depth * 1.12, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, trimStoneRgb);
        const podY = groundY + 1.2;
        const bodyH = fullH * 0.48;
        pushBox(solidBuf, lx, podY, lz, width, bodyH, depth * 0.78, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushBox(glassBuf, lx, podY + 1.2, lz, width * 0.34, bodyH * 0.84, depth * 0.86, yawRad, AtlasTile.GLASS_OFFICE, AtlasTile.CONCRETE_CAP, whiteRgb);
        // Front colonnade columns
        for (const cxOff of [-width * 0.14, -width * 0.05, width * 0.05, width * 0.14]) {
          pushLocalBox(solidBuf, lx, podY, lz, cxOff, depth * 0.46, 1.0, bodyH * 0.88, 1.0, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, whiteRgb);
        }
        pushLocalBox(solidBuf, lx, podY + bodyH * 0.88, lz, 0, depth * 0.44, width * 0.38, 1.8, depth * 0.16, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, trimStoneRgb, true);
        // Drum + Dome + Lantern
        const drumY = podY + bodyH;
        pushBox(solidBuf, lx, drumY, lz, width * 0.28, fullH * 0.22, depth * 0.32, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, trimStoneRgb);
        pushHipRoof(solidBuf, lx, drumY + fullH * 0.22, lz, width * 0.26, fullH * 0.22, depth * 0.3, yawRad, AtlasTile.CONCRETE_CAP, [0.85, 0.74, 0.46], 0.22);
        pushBox(solidBuf, lx, drumY + fullH * 0.44, lz, 2.2, fullH * 0.12, 2.2, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, whiteRgb);
        break;
      }

      case BuildingArchetype.CENTRAL_STATION: {
        // Grand Rail / Transit Hub: stone headhouse + barrel/hip glass concourse hall + clock tower
        pushBox(solidBuf, lx, groundY - 0.3, lz, width * 1.08, 0.8, depth * 1.08, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, trimStoneRgb);
        pushLocalBox(solidBuf, lx, baseY, lz, 0, depth * 0.26, width, fullH * 0.56, depth * 0.34, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, trimStoneRgb);
        // Vaulted glass train shed behind headhouse
        pushLocalBox(glassBuf, lx, baseY, lz, 0, -depth * 0.18, width * 0.92, fullH * 0.52, depth * 0.52, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, [0.76, 0.88, 0.96]);
        pushHipRoof(glassBuf, lx - Math.sin(yawRad) * (-depth * 0.18), baseY + fullH * 0.52, lz + Math.cos(yawRad) * (-depth * 0.18), width * 0.92, fullH * 0.24, depth * 0.52, yawRad, AtlasTile.GLASS_OFFICE, [0.8, 0.9, 0.98], 0.72);
        // Clock tower on right corner
        pushLocalBox(solidBuf, lx, baseY, lz, width * 0.38, depth * 0.32, 8.5, fullH * 1.05, 8.5, yawRad, AtlasTile.BRICK_FACADE, AtlasTile.CONCRETE_CAP, podiumRgb);
        pushHipRoof(solidBuf, lx + width * 0.38 * Math.cos(yawRad) - depth * 0.32 * Math.sin(yawRad), baseY + fullH * 1.05, lz + width * 0.38 * Math.sin(yawRad) + depth * 0.32 * Math.cos(yawRad), 8.8, 9.0, 8.8, yawRad, AtlasTile.SHINGLE_ROOF, [0.24, 0.42, 0.38], 0.12);
        break;
      }

      case BuildingArchetype.STADIUM: {
        // Monumental Stadium Bowl: green playing field + 4 tiered grandstand wings + cantilevered roof canopy
        pushBox(solidBuf, lx, groundY - 0.25, lz, width * 1.02, 0.65, depth * 1.02, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARK_LAWN, [0.35, 0.72, 0.36]);
        const bowlH = Math.max(18, fullH * 0.78);
        const wallT = Math.min(width, depth) * 0.18;
        pushLocalBox(solidBuf, lx, baseY, lz, 0, depth * 0.41, width, bowlH, wallT, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushLocalBox(solidBuf, lx, baseY, lz, 0, -depth * 0.41, width, bowlH, wallT, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushLocalBox(solidBuf, lx, baseY, lz, -width * 0.41, 0, wallT, bowlH, depth * 0.76, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushLocalBox(solidBuf, lx, baseY, lz, width * 0.41, 0, wallT, bowlH, depth * 0.76, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        // Cantilevered steel/glass upper stadium roof canopy ring
        const canH = 2.6;
        pushLocalBox(glassBuf, lx, baseY + bowlH, lz, 0, depth * 0.38, width * 1.04, canH, wallT * 1.45, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, [0.85, 0.92, 0.98], true);
        pushLocalBox(glassBuf, lx, baseY + bowlH, lz, 0, -depth * 0.38, width * 1.04, canH, wallT * 1.45, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, [0.85, 0.92, 0.98], true);
        pushLocalBox(glassBuf, lx, baseY + bowlH, lz, -width * 0.38, 0, wallT * 1.45, canH, depth * 0.8, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, [0.85, 0.92, 0.98], true);
        pushLocalBox(glassBuf, lx, baseY + bowlH, lz, width * 0.38, 0, wallT * 1.45, canH, depth * 0.8, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, [0.85, 0.92, 0.98], true);
        break;
      }

      case BuildingArchetype.CATHEDRAL: {
        // Cruciform Stone Cathedral: nave + cross-transept + twin gothic bell towers + central spire
        const naveH = fullH * 0.46;
        pushBox(solidBuf, lx, baseY, lz, width * 0.48, naveH, depth * 0.94, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, trimStoneRgb);
        pushGableRoof(solidBuf, lx, baseY + naveH, lz, width * 0.5, fullH * 0.18, depth * 0.94, yawRad + Math.PI * 0.5, AtlasTile.SHINGLE_ROOF, AtlasTile.STONE_FACADE, [0.24, 0.38, 0.36], trimStoneRgb);
        pushBox(solidBuf, lx, baseY, lz, width * 0.94, naveH * 0.9, depth * 0.34, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, trimStoneRgb);
        pushGableRoof(solidBuf, lx, baseY + naveH * 0.9, lz, width * 0.94, fullH * 0.16, depth * 0.34, yawRad, AtlasTile.SHINGLE_ROOF, AtlasTile.STONE_FACADE, [0.24, 0.38, 0.36], trimStoneRgb);
        // Twin front towers + central crossing spire
        const cos = Math.cos(yawRad);
        const sin = Math.sin(yawRad);
        for (const sgn of [-1, 1]) {
          const tx = sgn * width * 0.22;
          const tz = depth * 0.38;
          pushLocalBox(solidBuf, lx, baseY, lz, tx, tz, 6.2, fullH * 0.72, 6.2, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, trimStoneRgb);
          pushHipRoof(solidBuf, lx + tx * cos - tz * sin, baseY + fullH * 0.72, lz + tx * sin + tz * cos, 6.0, fullH * 0.22, 6.0, yawRad, AtlasTile.SHINGLE_ROOF, [0.24, 0.38, 0.36], 0.05);
        }
        pushHipRoof(solidBuf, lx, baseY + naveH + fullH * 0.15, lz, 7.2, fullH * 0.38, 7.2, yawRad, AtlasTile.SHINGLE_ROOF, [0.28, 0.45, 0.42], 0.04);
        break;
      }

      case BuildingArchetype.UNIVERSITY: {
        // Brick Collegiate Quad: U-shaped academic complex + central green lawn + clock cupola
        pushBox(solidBuf, lx, groundY - 0.25, lz, width * 1.04, 0.55, depth * 1.04, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARK_LAWN, whiteRgb);
        const wingH = fullH * 0.66;
        pushLocalBox(solidBuf, lx, baseY, lz, 0, -depth * 0.32, width, wingH, depth * 0.3, yawRad, AtlasTile.BRICK_FACADE, AtlasTile.CONCRETE_CAP, [0.84, 0.46, 0.38]);
        pushGableRoof(solidBuf, lx - (-depth * 0.32) * Math.sin(yawRad), baseY + wingH, lz + (-depth * 0.32) * Math.cos(yawRad), width, fullH * 0.24, depth * 0.3, yawRad, AtlasTile.SHINGLE_ROOF, AtlasTile.BRICK_FACADE, [0.24, 0.26, 0.3], [0.84, 0.46, 0.38]);
        pushLocalBox(solidBuf, lx, baseY, lz, -width * 0.36, depth * 0.08, width * 0.24, wingH * 0.92, depth * 0.74, yawRad, AtlasTile.BRICK_FACADE, AtlasTile.CONCRETE_CAP, [0.84, 0.46, 0.38]);
        pushLocalBox(solidBuf, lx, baseY, lz, width * 0.36, depth * 0.08, width * 0.24, wingH * 0.92, depth * 0.74, yawRad, AtlasTile.BRICK_FACADE, AtlasTile.CONCRETE_CAP, [0.84, 0.46, 0.38]);
        // Central clock cupola
        pushLocalBox(solidBuf, lx, baseY + wingH + fullH * 0.16, lz, 0, -depth * 0.32, 4.4, 7.0, 4.4, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.SHINGLE_ROOF, whiteRgb);
        break;
      }

      case BuildingArchetype.HOSPITAL: {
        // Modern Medical Center: wide clinical podium + twin patient bed towers + ambulance canopy + rooftop helipad
        const podH = Math.min(10, fullH * 0.28);
        pushBox(solidBuf, lx, baseY, lz, width, podH, depth, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushLocalBox(glassBuf, lx, baseY + 0.5, lz, 0, depth * 0.52, width * 0.42, 4.2, 5.5, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.TRIM_CONCRETE, whiteRgb, true);
        // Red cross emblem accent on facade
        pushLocalBox(solidBuf, lx, baseY + podH * 0.65, lz, 0, depth * 0.505, 3.6, 1.1, 0.3, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, [0.88, 0.18, 0.18]);
        pushLocalBox(solidBuf, lx, baseY + podH * 0.54, lz, 0, depth * 0.505, 1.1, 3.6, 0.3, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, [0.88, 0.18, 0.18]);
        // Stepped patient tower + rooftop helipad
        const twH = fullH - podH;
        pushBox(glassBuf, lx, baseY + podH, lz, width * 0.72, twH, depth * 0.58, yawRad, AtlasTile.GLASS_OFFICE, AtlasTile.PARKING_DECK, whiteRgb);
        pushBox(solidBuf, lx, baseY + podH + twH, lz, width * 0.42, 1.4, depth * 0.42, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARKING_DECK, trimStoneRgb);
        break;
      }

      case BuildingArchetype.MUSEUM: {
        // Monumental Civic Museum: stone plaza + colonnade gallery wings + central glass pyramid skylight
        pushBox(solidBuf, lx, groundY - 0.3, lz, width * 1.08, 1.2, depth * 1.08, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, trimStoneRgb);
        pushBox(solidBuf, lx, groundY + 0.9, lz, width, fullH * 0.62, depth * 0.84, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        pushHipRoof(glassBuf, lx, groundY + 0.9 + fullH * 0.62, lz, width * 0.46, fullH * 0.48, depth * 0.46, yawRad, AtlasTile.GLASS_BLUE, [0.76, 0.92, 1.0], 0.04);
        break;
      }

      case BuildingArchetype.THEATER: {
        // Performing Arts & Cinema Theater: tall fly-loft + illuminated marquee canopy + vertical blade sign
        pushLocalBox(solidBuf, lx, baseY, lz, 0, -depth * 0.12, width * 0.88, fullH, depth * 0.64, yawRad, AtlasTile.BRICK_FACADE, AtlasTile.CONCRETE_CAP, [0.78, 0.34, 0.3]);
        pushLocalBox(glassBuf, lx, baseY, lz, 0, depth * 0.32, width * 0.96, fullH * 0.56, depth * 0.34, yawRad, AtlasTile.MALL_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        // Projecting front marquee + vertical sign
        pushLocalBox(glassBuf, lx, baseY + 4.4, lz, 0, depth * 0.56, width * 0.72, 1.8, 4.2, yawRad, AtlasTile.MALL_FACADE, AtlasTile.TRIM_CONCRETE, [0.98, 0.82, 0.25], true);
        pushLocalBox(glassBuf, lx, baseY + 6.4, lz, -width * 0.32, depth * 0.56, 1.4, fullH * 0.55, 2.2, yawRad, AtlasTile.MALL_FACADE, AtlasTile.TRIM_CONCRETE, [0.96, 0.42, 0.25]);
        break;
      }

      case BuildingArchetype.SERVICE_STATION: {
        // Highway Rest Stop & Fuel Canopy: convenience store market + cantilevered pump canopy
        pushBox(solidBuf, lx, groundY - 0.25, lz, width * 1.18, 0.45, depth * 1.25, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARKING_DECK, [0.78, 0.8, 0.84]);
        pushLocalBox(glassBuf, lx, baseY, lz, 0, -depth * 0.22, width * 0.78, fullH * 0.72, depth * 0.42, yawRad, AtlasTile.MALL_FACADE, AtlasTile.CONCRETE_CAP, whiteRgb);
        // Detached fuel canopy + steel columns toward +Z
        pushLocalBox(solidBuf, lx, baseY + fullH * 0.75, lz, 0, depth * 0.28, width * 0.92, 1.4, depth * 0.38, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.CONCRETE_CAP, [0.92, 0.32, 0.22], true);
        for (const px of [-width * 0.3, width * 0.3]) {
          pushLocalBox(solidBuf, lx, baseY, lz, px, depth * 0.28, 0.8, fullH * 0.75, 0.8, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, whiteRgb);
        }
        break;
      }

      case BuildingArchetype.TOWNHOUSE_COURT: {
        // 3-Unit Attached Rowhouse Court with individual stoops, alternating brick/clapboard hues, and gable roofs
        const concreteRgb: [number, number, number] = [0.86, 0.87, 0.89];
        pushBox(solidBuf, lx, groundY - 0.3, lz, width + 0.6, 0.65, depth + 0.6, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, concreteRgb);
        const unitW = width * 0.31;
        const unitH = Math.max(6.2, fullH * 0.72);
        const roofH = Math.max(2.0, fullH - unitH);
        const cos = Math.cos(yawRad);
        const sin = Math.sin(yawRad);
        for (let u = -1; u <= 1; u++) {
          const uX = u * (unitW + 0.25);
          const uZ = u === 0 ? 0.5 : -0.35;
          const uRgb = getPaletteRgb((colorIdx + u + 16) % 16, 1.0);
          const rTint = SUBURB_ROOF_PALETTE[(colorIdx + u + 5) % SUBURB_ROOF_PALETTE.length];
          pushLocalBox(solidBuf, lx, groundY + 0.35, lz, uX, uZ, unitW, unitH, depth * 0.84, yawRad, u === 0 ? AtlasTile.BRICK_FACADE : AtlasTile.HOUSE_SIDING, AtlasTile.TRIM_CONCRETE, uRgb);
          pushGableRoof(solidBuf, lx + uX * cos - uZ * sin, groundY + 0.35 + unitH, lz + uX * sin + uZ * cos, unitW, roofH, depth * 0.84, yawRad + Math.PI * 0.5, AtlasTile.SHINGLE_ROOF, AtlasTile.HOUSE_SIDING, rTint, uRgb);
          // Front entry stoop
          pushLocalBox(solidBuf, lx, groundY + 0.1, lz, uX, uZ + depth * 0.46, 1.8, 0.4, 1.4, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, concreteRgb);
        }
        break;
      }

      case BuildingArchetype.GATED_CLUBHOUSE: {
        // Resort & Gated Community Lodge Clubhouse + Pool Deck
        pushBox(solidBuf, lx, groundY - 0.28, lz, width * 1.15, 0.55, depth * 1.15, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARK_LAWN, whiteRgb);
        pushLocalBox(solidBuf, lx, groundY + 0.27, lz, 0, -depth * 0.15, width * 0.84, fullH * 0.65, depth * 0.54, yawRad, AtlasTile.STONE_FACADE, AtlasTile.TRIM_CONCRETE, [0.92, 0.88, 0.8]);
        pushHipRoof(solidBuf, lx - (-depth * 0.15) * Math.sin(yawRad), groundY + 0.27 + fullH * 0.65, lz + (-depth * 0.15) * Math.cos(yawRad), width * 0.92, fullH * 0.35, depth * 0.62, yawRad, AtlasTile.SHINGLE_ROOF, [0.58, 0.32, 0.22], 0.35);
        // Sparkling turquoise resort pool deck in front courtyard
        pushLocalBox(glassBuf, lx, groundY + 0.12, lz, 0, depth * 0.32, width * 0.52, 0.35, depth * 0.28, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.GLASS_BLUE, [0.22, 0.78, 0.94]);
        break;
      }

      case BuildingArchetype.RURAL_FARM: {
        const wallH = fullH * 0.58;
        pushBox(solidBuf, lx, baseY, lz, width, wallH, depth, yawRad, AtlasTile.BARN_TIMBER, AtlasTile.TRIM_CONCRETE, [0.85, 0.32, 0.26]);
        pushGableRoof(solidBuf, lx, baseY + wallH, lz, width, fullH * 0.42, depth, yawRad, AtlasTile.SHINGLE_ROOF, AtlasTile.BARN_TIMBER, [0.35, 0.3, 0.28], [0.85, 0.32, 0.26]);
        break;
      }

      case BuildingArchetype.PARK_PLAZA: {
        pushBox(solidBuf, lx, groundY - 0.35, lz, width, 0.52, depth, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARK_LAWN, whiteRgb);
        if ((flags & 2) !== 0) {
          pushBox(solidBuf, lx, groundY + 0.17, lz, 14, 1.3, 14, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, whiteRgb);
          pushBox(glassBuf, lx, groundY + 1.35, lz, 3.2, 4.0, 3.2, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.GLASS_BLUE, [0.6, 0.9, 1.0]);
        } else {
          // Pocket park pavilion pergola
          pushBox(solidBuf, lx, groundY + 0.17, lz, 8, 0.4, 8, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, trimStoneRgb);
          pushBox(solidBuf, lx, groundY + 3.4, lz, 7.2, 0.45, 7.2, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.SHINGLE_ROOF, [0.55, 0.42, 0.3], true);
        }
        break;
      }

      case BuildingArchetype.AIRPORT_RUNWAY: {
        pushBox(solidBuf, lx, groundY - 0.15, lz, width, 0.34, depth, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.RUNWAY_STRIP, whiteRgb);
        break;
      }

      case BuildingArchetype.LIGHTHOUSE: {
        const stoneBaseRgb: [number, number, number] = [0.82, 0.81, 0.78];
        const stripeRedRgb: [number, number, number] = [0.88, 0.24, 0.2];
        // Keeper cottage + rock plinth
        pushBox(solidBuf, lx, groundY - 0.35, lz, width * 1.4, 1.4, depth * 1.4, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.CONCRETE_CAP, stoneBaseRgb);
        pushLocalBox(solidBuf, lx, groundY + 1.05, lz, -width * 0.42, 0, width * 0.68, 4.8, depth * 0.78, yawRad, AtlasTile.HOUSE_SIDING, AtlasTile.TRIM_CONCRETE, whiteRgb);
        // Tapered striped cylindrical-like octagonal shaft via stacked stepped drums
        const shaftX = width * 0.2;
        const bands = [
          { y0: 1.05, h: 6.2, s: 0.46, col: whiteRgb },
          { y0: 7.25, h: 6.0, s: 0.4, col: stripeRedRgb },
          { y0: 13.25, h: 6.0, s: 0.34, col: whiteRgb },
          { y0: 19.25, h: 5.5, s: 0.29, col: stripeRedRgb },
        ];
        for (const b of bands) {
          pushLocalBox(solidBuf, lx, groundY + b.y0, lz, shaftX, 0, width * b.s, b.h, width * b.s, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.TRIM_CONCRETE, b.col);
        }
        // Gallery deck + glowing glass lantern room + cupola cap
        pushLocalBox(solidBuf, lx, groundY + 24.75, lz, shaftX, 0, width * 0.42, 0.85, width * 0.42, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.CONCRETE_CAP, [0.22, 0.25, 0.3]);
        pushLocalBox(glassBuf, lx, groundY + 25.6, lz, shaftX, 0, width * 0.28, 3.4, width * 0.28, yawRad, AtlasTile.MALL_FACADE, AtlasTile.GLASS_BLUE, [1.0, 0.92, 0.62]);
        pushLocalBox(solidBuf, lx, groundY + 29.0, lz, shaftX, 0, width * 0.32, 1.8, width * 0.32, yawRad, AtlasTile.CONCRETE_CAP, AtlasTile.CONCRETE_CAP, [0.85, 0.25, 0.22]);
        break;
      }

      case BuildingArchetype.FERRY_TERMINAL: {
        // Quay apron deck, vaulted glass concourse hall, elevated boarding skybridge, and twin passenger finger piers
        pushBox(solidBuf, lx, groundY - 0.35, lz, width * 1.15, 0.75, depth * 1.15, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.CONCRETE_CAP, trimStoneRgb);
        pushLocalBox(glassBuf, lx, groundY + 0.4, lz, 0, -depth * 0.14, width * 0.88, Math.max(8, fullH * 0.56), depth * 0.52, yawRad, AtlasTile.MALL_FACADE, AtlasTile.CONCRETE_CAP, [0.9, 0.95, 1.0]);
        pushLocalBox(solidBuf, lx, groundY + 0.4 + Math.max(8, fullH * 0.56), lz, 0, -depth * 0.14, width * 0.94, 1.3, depth * 0.58, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.CONCRETE_CAP, [0.18, 0.42, 0.68], true);
        // Seaward boarding canopy & piers
        for (const px of [-width * 0.28, width * 0.28]) {
          pushLocalBox(solidBuf, lx, groundY + 0.2, lz, px, depth * 0.34, width * 0.16, 1.2, depth * 0.48, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARKING_DECK, [0.68, 0.72, 0.78]);
          pushLocalBox(glassBuf, lx, groundY + 3.2, lz, px, depth * 0.28, width * 0.12, 2.2, depth * 0.38, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, whiteRgb);
        }
        break;
      }

      case BuildingArchetype.BEACH_HOTEL: {
        // Terraced coastal resort hotel: sandy courtyard + pool deck + stepped white-stucco wings with glazed ocean balconies
        const stuccoRgb: [number, number, number] = [0.96, 0.95, 0.91];
        const coralTrim: [number, number, number] = [0.92, 0.62, 0.48];
        pushBox(solidBuf, lx, groundY - 0.25, lz, width * 1.12, 0.5, depth * 1.12, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.PARK_LAWN, stuccoRgb);
        pushLocalBox(solidBuf, lx, baseY, lz, 0, -depth * 0.14, width * 0.9, fullH * 0.52, depth * 0.56, yawRad, AtlasTile.STONE_FACADE, AtlasTile.CONCRETE_CAP, stuccoRgb);
        pushLocalBox(glassBuf, lx, baseY + fullH * 0.52, lz, -width * 0.12, -depth * 0.18, width * 0.62, fullH * 0.46, depth * 0.42, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.CONCRETE_CAP, whiteRgb);
        // Pool deck facing ocean (+Z local)
        pushLocalBox(glassBuf, lx, groundY + 0.14, lz, 0, depth * 0.32, width * 0.54, 0.36, depth * 0.26, yawRad, AtlasTile.GLASS_BLUE, AtlasTile.GLASS_BLUE, [0.18, 0.82, 0.96]);
        pushLocalBox(solidBuf, lx, baseY + fullH * 0.98, lz, -width * 0.12, -depth * 0.18, width * 0.66, 0.9, depth * 0.46, yawRad, AtlasTile.TRIM_CONCRETE, AtlasTile.SHINGLE_ROOF, coralTrim, true);
        break;
      }
    }
  }

  const group = new THREE.Group();
  const geometries: THREE.BufferGeometry[] = [];

  const solidGeo = finalizeBufferGeometry(solidBuf);
  if (solidGeo) {
    const mesh = new THREE.Mesh(solidGeo, materials.solidMat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    geometries.push(solidGeo);
  }

  const glassGeo = finalizeBufferGeometry(glassBuf);
  if (glassGeo) {
    const mesh = new THREE.Mesh(glassGeo, materials.glassMat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    geometries.push(glassGeo);
  }

  // Build instanced urban roadside props (kind 4 = traffic signal, kind 5 = sculpted boulevard/yard tree)
  const pCount = Math.floor(urbanProps.length / 6);
  if (pCount > 0 && lodLevel < 2) {
    let sigCount = 0;
    let treeCount = 0;
    for (let i = 0; i < pCount; i++) {
      const kind = Math.round(urbanProps[i * 6 + 5]);
      if (kind === 4) sigCount++;
      else if (kind === 5) treeCount++;
    }

    const tmpMat4 = new THREE.Matrix4();
    const tmpPos = new THREE.Vector3();
    const tmpQuat = new THREE.Quaternion();
    const tmpScale = new THREE.Vector3();
    const tmpEuler = new THREE.Euler();
    const tmpColor = new THREE.Color();

    if (sigCount > 0) {
      const sigMesh = new THREE.InstancedMesh(materials.signalGeo, materials.signalMat, sigCount);
      sigMesh.receiveShadow = true;
      let idx = 0;
      for (let i = 0; i < pCount; i++) {
        const b = i * 6;
        if (Math.round(urbanProps[b + 5]) !== 4) continue;
        tmpPos.set(urbanProps[b], urbanProps[b + 1] - 0.1, urbanProps[b + 2]);
        tmpEuler.set(0, urbanProps[b + 4], 0);
        tmpQuat.setFromEuler(tmpEuler);
        tmpScale.setScalar(urbanProps[b + 3]);
        tmpMat4.compose(tmpPos, tmpQuat, tmpScale);
        sigMesh.setMatrixAt(idx++, tmpMat4);
      }
      sigMesh.instanceMatrix.needsUpdate = true;
      group.add(sigMesh);
    }

    if (treeCount > 0) {
      const treeMesh = new THREE.InstancedMesh(materials.urbanTreeGeo, materials.urbanTreeMat, treeCount);
      treeMesh.receiveShadow = true;
      const greens = ['#3a7a38', '#4a8b3f', '#2f6a37', '#559642', '#3f7848'];
      let idx = 0;
      for (let i = 0; i < pCount; i++) {
        const b = i * 6;
        if (Math.round(urbanProps[b + 5]) !== 5) continue;
        tmpPos.set(urbanProps[b], urbanProps[b + 1] - 0.08, urbanProps[b + 2]);
        tmpEuler.set(0, urbanProps[b + 4], 0);
        tmpQuat.setFromEuler(tmpEuler);
        tmpScale.setScalar(urbanProps[b + 3]);
        tmpMat4.compose(tmpPos, tmpQuat, tmpScale);
        treeMesh.setMatrixAt(idx, tmpMat4);
        tmpColor.set(greens[idx % greens.length]);
        treeMesh.setColorAt(idx, tmpColor);
        idx++;
      }
      treeMesh.instanceMatrix.needsUpdate = true;
      if (treeMesh.instanceColor) treeMesh.instanceColor.needsUpdate = true;
      group.add(treeMesh);
    }
  }

  if (group.children.length === 0) return null;
  return { group, geometries, colliders };
}
