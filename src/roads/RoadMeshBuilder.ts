import * as THREE from 'three';
import { FEATURE_FLAGS, JUNCTION_SOLVER_CONFIG } from '../config/WorldConfig';
import { WorldSpace, worldSpace } from '../core/WorldSpace';
import { Point2D, clamp, dist2D, lerp } from '../world/Noise';
import {
  countMeshGeometryIssues,
  evaluateEdgeCrossSectionAtS,
} from './RoadGeometryMath';
import { computeHighwayProtectedCorridorHalfWidth } from './HighwayAlignment';
import {
  RoadEdge,
  RoadGraph,
  RoadSamplePoint,
  RoadTier,
  evaluateEdgeAtS,
  isGlobalCorridorEdge,
} from './RoadGraph';

export interface RoadSharedMaterials {
  highwayMat: THREE.MeshStandardMaterial;
  arterialMat: THREE.MeshStandardMaterial;
  streetMat: THREE.MeshStandardMaterial;
  rampMat: THREE.MeshStandardMaterial;
  patchMat: THREE.MeshStandardMaterial;
  concreteMat: THREE.MeshStandardMaterial;
  goreMat: THREE.MeshStandardMaterial;
  markingMat: THREE.MeshStandardMaterial;
  infieldMat: THREE.MeshStandardMaterial;
  embankmentMat: THREE.MeshStandardMaterial;
  cushionMat: THREE.MeshStandardMaterial;
  gantrySteelMat: THREE.MeshStandardMaterial;
  gantrySignMat: THREE.MeshStandardMaterial;
  poleGeo: THREE.BufferGeometry;
  poleMat: THREE.MeshStandardMaterial;
  lampHeadGeo: THREE.BufferGeometry;
  lampHeadMat: THREE.MeshStandardMaterial;
  tunnelLightMat: THREE.MeshStandardMaterial;
  tunnelWallMat: THREE.MeshStandardMaterial;
  medianMat: THREE.MeshStandardMaterial;
  dispose: () => void;
}

function makeAsphaltTexture(
  lanes: number,
  dividedMedian: boolean,
  dashedCenter: boolean
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#2d3138';
  ctx.fillRect(0, 0, 256, 256);

  for (let i = 0; i < 1400; i++) {
    const x = (i * 73) % 256;
    const y = (i * 139) % 256;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.06)';
    ctx.fillRect(x, y, 2, 2);
  }

  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(10, 0, 4, 256);
  ctx.fillRect(242, 0, 4, 256);

  if (dividedMedian) {
    ctx.fillStyle = '#475569';
    ctx.fillRect(118, 0, 20, 256);
    ctx.fillStyle = '#facc15';
    ctx.fillRect(113, 0, 3, 256);
    ctx.fillRect(140, 0, 3, 256);

    ctx.fillStyle = '#f8fafc';
    for (let y = 12; y < 256; y += 64) {
      ctx.fillRect(62, y, 3, 34);
      ctx.fillRect(191, y, 3, 34);
    }
  } else if (lanes === 4) {
    ctx.fillStyle = '#facc15';
    ctx.fillRect(124, 0, 3, 256);
    ctx.fillRect(129, 0, 3, 256);
    ctx.fillStyle = '#f8fafc';
    for (let y = 12; y < 256; y += 64) {
      ctx.fillRect(67, y, 3, 34);
      ctx.fillRect(186, y, 3, 34);
    }
  } else if (lanes === 2) {
    ctx.fillStyle = '#facc15';
    if (dashedCenter) {
      for (let y = 14; y < 256; y += 64) {
        ctx.fillRect(126, y, 4, 34);
      }
    } else {
      ctx.fillRect(126, 0, 4, 256);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function makePlainAsphaltTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#2d3138';
  ctx.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 650; i++) {
    const x = (i * 53) % 128;
    const y = (i * 97) % 128;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.05)';
    ctx.fillRect(x, y, 2, 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeGoreChevronTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#2d3138';
  ctx.fillRect(0, 0, 128, 128);
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = 10;
  for (let y = 16; y <= 112; y += 28) {
    ctx.beginPath();
    ctx.moveTo(20, y + 14);
    ctx.lineTo(64, y);
    ctx.lineTo(108, y + 14);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createRoadSharedMaterials(): RoadSharedMaterials {
  const hwTex = makeAsphaltTexture(4, true, false);
  const artTex = makeAsphaltTexture(4, false, false);
  const stTex = makeAsphaltTexture(2, false, true);
  const rampTex = makeAsphaltTexture(1, false, false);
  const patchTex = makePlainAsphaltTexture();
  const goreTex = makeGoreChevronTexture();

  const highwayMat = new THREE.MeshStandardMaterial({
    map: hwTex,
    roughness: 0.86,
    metalness: 0.05,
  });
  const arterialMat = new THREE.MeshStandardMaterial({
    map: artTex,
    roughness: 0.88,
    metalness: 0.04,
  });
  const streetMat = new THREE.MeshStandardMaterial({
    map: stTex,
    roughness: 0.9,
    metalness: 0.03,
  });
  const rampMat = new THREE.MeshStandardMaterial({
    map: rampTex,
    roughness: 0.86,
    metalness: 0.04,
  });
  const patchMat = new THREE.MeshStandardMaterial({
    map: patchTex,
    roughness: 0.87,
    metalness: 0.04,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
  });
  const concreteMat = new THREE.MeshStandardMaterial({
    color: '#94a3b8',
    roughness: 0.92,
    metalness: 0.02,
  });
  const goreMat = new THREE.MeshStandardMaterial({
    map: goreTex,
    roughness: 0.84,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4,
  });
  const markingMat = new THREE.MeshStandardMaterial({
    color: '#f8fafc',
    roughness: 0.72,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -6,
  });
  const infieldMat = new THREE.MeshStandardMaterial({
    color: '#547d3e',
    roughness: 0.94,
  });
  const embankmentMat = new THREE.MeshStandardMaterial({
    color: '#5c7c48',
    roughness: 0.96,
  });
  const cushionMat = new THREE.MeshStandardMaterial({
    color: '#facc15',
    roughness: 0.55,
    metalness: 0.15,
  });
  const gantrySteelMat = new THREE.MeshStandardMaterial({
    color: '#64748b',
    roughness: 0.45,
    metalness: 0.65,
  });
  const gantrySignMat = new THREE.MeshStandardMaterial({
    color: '#15803d',
    roughness: 0.5,
    metalness: 0.1,
  });

  const poleGeo = new THREE.CylinderGeometry(0.11, 0.16, 7.5, 6);
  poleGeo.translate(0, 3.75, 0);
  const poleMat = new THREE.MeshStandardMaterial({ color: '#475569', roughness: 0.6, metalness: 0.4 });
  const lampHeadGeo = new THREE.BoxGeometry(1.4, 0.22, 0.42);
  const lampHeadMat = new THREE.MeshStandardMaterial({
    color: '#e2e8f0',
    emissive: '#fef08a',
    emissiveIntensity: 0.35,
  });

  const tunnelLightMat = new THREE.MeshStandardMaterial({
    color: '#fef9c3',
    emissive: '#fde047',
    emissiveIntensity: 1.25,
    roughness: 0.35,
  });
  const tunnelWallMat = new THREE.MeshStandardMaterial({
    color: '#d4dce6',
    emissive: '#334155',
    emissiveIntensity: 0.28,
    roughness: 0.85,
    metalness: 0.04,
    side: THREE.DoubleSide,
  });
  const medianMat = new THREE.MeshStandardMaterial({
    color: '#4d7c3f',
    roughness: 0.94,
  });

  return {
    highwayMat,
    arterialMat,
    streetMat,
    rampMat,
    patchMat,
    concreteMat,
    goreMat,
    markingMat,
    infieldMat,
    embankmentMat,
    cushionMat,
    gantrySteelMat,
    gantrySignMat,
    poleGeo,
    poleMat,
    lampHeadGeo,
    lampHeadMat,
    tunnelLightMat,
    tunnelWallMat,
    medianMat,
    dispose: () => {
      hwTex.dispose();
      artTex.dispose();
      stTex.dispose();
      rampTex.dispose();
      patchTex.dispose();
      goreTex.dispose();
      highwayMat.dispose();
      arterialMat.dispose();
      streetMat.dispose();
      rampMat.dispose();
      patchMat.dispose();
      concreteMat.dispose();
      goreMat.dispose();
      markingMat.dispose();
      infieldMat.dispose();
      embankmentMat.dispose();
      cushionMat.dispose();
      gantrySteelMat.dispose();
      gantrySignMat.dispose();
      poleGeo.dispose();
      poleMat.dispose();
      lampHeadGeo.dispose();
      lampHeadMat.dispose();
      tunnelLightMat.dispose();
      tunnelWallMat.dispose();
      medianMat.dispose();
    },
  };
}

export interface MeshAccumulator {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

function createAcc(): MeshAccumulator {
  return { positions: [], normals: [], uvs: [], indices: [] };
}

function pushQuad(
  acc: MeshAccumulator,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
  x3: number,
  y3: number,
  z3: number,
  nx: number,
  ny: number,
  nz: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number
): void {
  const base = acc.positions.length / 3;
  acc.positions.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3);
  acc.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
  acc.uvs.push(u0, v0, u1, v0, u0, v1, u1, v1);
  acc.indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
}

/**
 * Emits a quad where (v1 - v0) is right (+n) and (v2 - v0) is forward (+t),
 * producing a strictly upward (+Y) CCW front face in Three.js.
 */
function pushRoadQuad(
  acc: MeshAccumulator,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
  x3: number,
  y3: number,
  z3: number,
  nx: number,
  ny: number,
  nz: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number
): void {
  const base = acc.positions.length / 3;
  acc.positions.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3);
  acc.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
  acc.uvs.push(u0, v0, u1, v0, u0, v1, u1, v1);
  acc.indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
}

function pushSurfaceTriSafe(
  acc: MeshAccumulator,
  x0: number,
  y0: number,
  z0: number,
  u0: number,
  v0: number,
  x1: number,
  y1: number,
  z1: number,
  u1: number,
  v1: number,
  x2: number,
  y2: number,
  z2: number,
  u2: number,
  v2: number,
  nx: number,
  ny: number,
  nz: number
): void {
  const ux = x1 - x0;
  const uy = y1 - y0;
  const uz = z1 - z0;
  const vx = x2 - x0;
  const vy = y2 - y0;
  const vz = z2 - z0;
  const cx = uy * vz - uz * vy;
  const cy = uz * vx - ux * vz;
  const cz = ux * vy - uy * vx;
  const area2 = Math.hypot(cx, cy, cz);
  if (area2 < 1e-4) return;
  const dot = cx * nx + cy * ny + cz * nz;
  const base = acc.positions.length / 3;
  if (dot >= 0) {
    acc.positions.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
    acc.uvs.push(u0, v0, u1, v1, u2, v2);
  } else {
    acc.positions.push(x0, y0, z0, x2, y2, z2, x1, y1, z1);
    acc.uvs.push(u0, v0, u2, v2, u1, v1);
  }
  acc.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  acc.indices.push(base, base + 1, base + 2);
}

function pushSurfaceQuadSafe(
  acc: MeshAccumulator,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
  x3: number,
  y3: number,
  z3: number,
  nx: number,
  ny: number,
  nz: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number
): void {
  pushSurfaceTriSafe(acc, x0, y0, z0, u0, v0, x1, y1, z1, u1, v0, x2, y2, z2, u0, v1, nx, ny, nz);
  pushSurfaceTriSafe(acc, x1, y1, z1, u1, v0, x3, y3, z3, u1, v1, x2, y2, z2, u0, v1, nx, ny, nz);
}

/**
 * Emits a strictly upward (+Y) CCW triangle in XZ plane regardless of vertex ordering.
 */
function pushUpwardTriangleXZ(
  acc: MeshAccumulator,
  p0x: number,
  p0z: number,
  u0: number,
  v0: number,
  p1x: number,
  p1z: number,
  u1: number,
  v1: number,
  p2x: number,
  p2z: number,
  u2: number,
  v2: number,
  y: number
): void {
  const ux = p1x - p0x;
  const uz = p1z - p0z;
  const vx = p2x - p0x;
  const vz = p2z - p0z;
  // Cross product (p1-p0) x (p2-p0): Y component is uz*vx - ux*vz
  const ny = uz * vx - ux * vz;
  if (Math.abs(ny) < 1e-5) return;

  const base = acc.positions.length / 3;
  if (ny > 0) {
    acc.positions.push(p0x, y, p0z, p1x, y, p1z, p2x, y, p2z);
    acc.uvs.push(u0, v0, u1, v1, u2, v2);
  } else {
    acc.positions.push(p0x, y, p0z, p2x, y, p2z, p1x, y, p1z);
    acc.uvs.push(u0, v0, u2, v2, u1, v1);
  }
  acc.normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
  acc.indices.push(base, base + 1, base + 2);
}

function pushBox(
  acc: MeshAccumulator,
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number
): void {
  const x0 = cx - hx;
  const x1 = cx + hx;
  const y0 = cy - hy;
  const y1 = cy + hy;
  const z0 = cz - hz;
  const z1 = cz + hz;
  // Top (+Y)
  pushQuad(acc, x0, y1, z0, x1, y1, z0, x0, y1, z1, x1, y1, z1, 0, 1, 0, 0, 0, 1, 1);
  // Front (+Z): (v1-v0)x(v2-v0) = (+dx,0,0)x(0,+dy,0) = (0,0,+1)
  pushRoadQuad(acc, x0, y0, z1, x1, y0, z1, x0, y1, z1, x1, y1, z1, 0, 0, 1, 0, 0, 1, 1);
  // Back (-Z): (v1-v0)x(v2-v0) = (-dx,0,0)x(0,+dy,0) = (0,0,-1)
  pushRoadQuad(acc, x1, y0, z0, x0, y0, z0, x1, y1, z0, x0, y1, z0, 0, 0, -1, 0, 0, 1, 1);
  // Right (+X): (v1-v0)x(v2-v0) = (0,0,-dz)x(0,+dy,0) = (+1,0,0)
  pushRoadQuad(acc, x1, y0, z1, x1, y0, z0, x1, y1, z1, x1, y1, z0, 1, 0, 0, 0, 0, 1, 1);
  // Left (-X): (v1-v0)x(v2-v0) = (0,0,+dz)x(0,+dy,0) = (-1,0,0)
  pushRoadQuad(acc, x0, y0, z0, x0, y0, z1, x0, y1, z0, x0, y1, z1, -1, 0, 0, 0, 0, 1, 1);
}

function pushOrientedBoxXZ(
  acc: MeshAccumulator,
  cx: number,
  cy: number,
  cz: number,
  tx: number,
  tz: number,
  nx: number,
  nz: number,
  halfLen: number,
  halfHeight: number,
  halfWidth: number
): void {
  if (
    halfLen < 1e-4 ||
    halfHeight < 1e-4 ||
    halfWidth < 1e-4 ||
    Math.hypot(tx, tz) < 1e-4 ||
    Math.hypot(nx, nz) < 1e-4
  ) {
    return;
  }
  // Ensure (tx, tz) -> (nx, nz) is strictly right-handed in XZ (+Y up) so quad faces always wind outward
  if (nz * tx - nx * tz < 0) {
    nx = -nx;
    nz = -nz;
  }
  const pts: Array<[number, number]> = [
    [cx - tx * halfLen - nx * halfWidth, cz - tz * halfLen - nz * halfWidth],
    [cx - tx * halfLen + nx * halfWidth, cz - tz * halfLen + nz * halfWidth],
    [cx + tx * halfLen - nx * halfWidth, cz + tz * halfLen - nz * halfWidth],
    [cx + tx * halfLen + nx * halfWidth, cz + tz * halfLen + nz * halfWidth],
  ];
  const y0 = cy - halfHeight;
  const y1 = cy + halfHeight;
  // Top face
  pushRoadQuad(
    acc,
    pts[0][0], y1, pts[0][1],
    pts[1][0], y1, pts[1][1],
    pts[2][0], y1, pts[2][1],
    pts[3][0], y1, pts[3][1],
    0, 1, 0, 0, 0, 1, 1
  );
  // Left side
  pushRoadQuad(
    acc,
    pts[0][0], y0, pts[0][1],
    pts[0][0], y1, pts[0][1],
    pts[2][0], y0, pts[2][1],
    pts[2][0], y1, pts[2][1],
    -nx, 0, -nz, 0, 0, 1, 1
  );
  // Right side
  pushRoadQuad(
    acc,
    pts[1][0], y1, pts[1][1],
    pts[1][0], y0, pts[1][1],
    pts[3][0], y1, pts[3][1],
    pts[3][0], y0, pts[3][1],
    nx, 0, nz, 0, 0, 1, 1
  );
  // Front & back caps
  pushRoadQuad(
    acc,
    pts[2][0], y1, pts[2][1],
    pts[3][0], y1, pts[3][1],
    pts[2][0], y0, pts[2][1],
    pts[3][0], y0, pts[3][1],
    tx, 0, tz, 0, 0, 1, 1
  );
  pushRoadQuad(
    acc,
    pts[1][0], y1, pts[1][1],
    pts[0][0], y1, pts[0][1],
    pts[1][0], y0, pts[1][1],
    pts[0][0], y0, pts[0][1],
    -tx, 0, -tz, 0, 0, 1, 1
  );
}

function finalizeGeometry(acc: MeshAccumulator): THREE.BufferGeometry | null {
  if (acc.indices.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(acc.positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(acc.normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(acc.uvs, 2));
  geo.setIndex(acc.indices);
  return geo;
}

function clipEdgeSamplesToTrim(edge: RoadEdge): RoadSamplePoint[] {
  const sMin = clamp(edge.trimStart, 0, edge.totalLength * 0.45);
  const sMax = clamp(edge.totalLength - edge.trimEnd, sMin + 1, edge.totalLength);
  const samples = edge.samples;
  if (samples.length < 2) return [];

  const out: RoadSamplePoint[] = [];
  if (sMin <= 0.05) {
    out.push(samples[0]);
  } else {
    const pStart = evaluateEdgeAtS(edge, sMin);
    const firstFlag = samples.find((sp) => sp.s >= sMin) ?? samples[0];
    out.push({
      x: pStart.x,
      y: pStart.y,
      z: pStart.z,
      nx: firstFlag.nx,
      nz: firstFlag.nz,
      s: sMin,
      kappa: firstFlag.kappa,
      bankSlope: pStart.bankSlope,
      isBridge: firstFlag.isBridge,
      isOverpass: firstFlag.isOverpass,
      isViaduct: firstFlag.isViaduct,
      isTunnel: firstFlag.isTunnel,
      cutDepth: firstFlag.cutDepth,
      fillHeight: firstFlag.fillHeight,
      retainingWallSide: firstFlag.retainingWallSide,
    });
  }

  for (let i = 0; i < samples.length; i++) {
    const sp = samples[i];
    if (sp.s > sMin + 0.5 && sp.s < sMax - 0.5) {
      out.push(sp);
    }
  }

  if (sMax >= edge.totalLength - 0.05) {
    out.push(samples[samples.length - 1]);
  } else {
    const pEnd = evaluateEdgeAtS(edge, sMax);
    const lastFlag = [...samples].reverse().find((sp) => sp.s <= sMax) ?? samples[samples.length - 1];
    out.push({
      x: pEnd.x,
      y: pEnd.y,
      z: pEnd.z,
      nx: lastFlag.nx,
      nz: lastFlag.nz,
      s: sMax,
      kappa: lastFlag.kappa,
      bankSlope: pEnd.bankSlope,
      isBridge: lastFlag.isBridge,
      isOverpass: lastFlag.isOverpass,
      isViaduct: lastFlag.isViaduct,
      isTunnel: lastFlag.isTunnel,
      cutDepth: lastFlag.cutDepth,
      fillHeight: lastFlag.fillHeight,
      retainingWallSide: lastFlag.retainingWallSide,
    });
  }

  return out;
}

export interface GlobalRoadCorridorSpec {
  id: string;
  centerX: number;
  centerZ: number;
  boundingRadius: number;
  tier: RoadTier;
  buckets: Record<RoadTier, MeshAccumulator>;
  patchAcc: MeshAccumulator;
  concreteAcc: MeshAccumulator;
  goreAcc: MeshAccumulator;
  markingAcc: MeshAccumulator;
  embankmentAcc: MeshAccumulator;
  cushionAcc: MeshAccumulator;
  gantrySteelAcc: MeshAccumulator;
  gantrySignAcc: MeshAccumulator;
  tunnelWallAcc: MeshAccumulator;
  tunnelLightAcc: MeshAccumulator;
  medianAcc: MeshAccumulator;
  lampTransforms: Array<{ x: number; y: number; z: number; yaw: number }>;
  meshIssues: number;
}

export interface GlobalRoadMeshGroup {
  id: string;
  centerX: number;
  centerZ: number;
  boundingRadius: number;
  tier: RoadTier;
  group: THREE.Group;
  geometries: THREE.BufferGeometry[];
  meshIssues: number;
}

function isPierBlockedByOtherRoad(
  px: number,
  pz: number,
  deckY: number,
  ownerEdge: RoadEdge,
  graph: RoadGraph
): boolean {
  const c = worldSpace.worldToChunk(px, pz);
  const idxs = graph.chunkEdgeIndex.get(worldSpace.chunkKey(c.cx, c.cz));
  if (!idxs) return false;
  for (let k = 0; k < idxs.length; k++) {
    const other = graph.edges[idxs[k]];
    if (!other || other.id === ownerEdge.id) continue;
    const margin = other.tier === 'highway' ? 28 : 6;
    if (
      px < other.minX - margin ||
      px > other.maxX + margin ||
      pz < other.minZ - margin ||
      pz > other.maxZ + margin
    ) {
      continue;
    }
    const clrHalf =
      other.tier === 'highway'
        ? computeHighwayProtectedCorridorHalfWidth(other)
        : other.halfWidth + other.shoulderWidth + 2.4;
    for (let si = 0; si < other.samples.length - 1; si++) {
      const s0 = other.samples[si];
      const s1 = other.samples[si + 1];
      const minY = Math.min(s0.y, s1.y);
      if (minY > deckY - 1.5) continue; // road above deck doesn't block pier below
      const dx = s1.x - s0.x;
      const dz = s1.z - s0.z;
      const l2 = dx * dx + dz * dz;
      const t = l2 > 1e-4 ? clamp(((px - s0.x) * dx + (pz - s0.z) * dz) / l2, 0, 1) : 0;
      const qx = s0.x + dx * t;
      const qz = s0.z + dz * t;
      if (Math.hypot(px - qx, pz - qz) < clrHalf) {
        return true;
      }
    }
  }
  return false;
}

interface EdgeAccTargets {
  buckets: Record<RoadTier, MeshAccumulator>;
  patchAcc: MeshAccumulator;
  concreteAcc: MeshAccumulator;
  goreAcc: MeshAccumulator;
  markingAcc: MeshAccumulator;
  embankmentAcc: MeshAccumulator;
  cushionAcc: MeshAccumulator;
  gantrySteelAcc: MeshAccumulator;
  gantrySignAcc: MeshAccumulator;
  tunnelWallAcc: MeshAccumulator;
  tunnelLightAcc: MeshAccumulator;
  medianAcc: MeshAccumulator;
  lampTransforms: Array<{ x: number; y: number; z: number; yaw: number }>;
}

function accumulateRoadEdgeGeometry(
  edge: RoadEdge,
  originX: number,
  originZ: number,
  graph: RoadGraph,
  targets: EdgeAccTargets,
  acceptSegmentMid: (mx: number, mz: number) => boolean,
  acceptWorldPoint: (wx: number, wz: number) => boolean,
  sampleGroundY?: (wx: number, wz: number) => number
): void {
  const {
    buckets,
    patchAcc,
    concreteAcc,
    goreAcc,
    markingAcc,
    embankmentAcc,
    cushionAcc,
    gantrySteelAcc,
    gantrySignAcc,
    tunnelWallAcc,
    tunnelLightAcc,
    medianAcc,
    lampTransforms,
  } = targets;

  const acc = buckets[edge.tier];
  const baseRoadHalf = edge.halfWidth + edge.shoulderWidth;
  const clipped = clipEdgeSamplesToTrim(edge);
  if (clipped.length < 2) return;

  const isSurfaceEdge = edge.tier !== 'highway' && edge.tier !== 'ramp';
  const startNeighbors: RoadEdge[] = [];
  const endNeighbors: RoadEdge[] = [];
  if (isSurfaceEdge) {
    const sn = graph.nodes.get(edge.startNodeId);
    if (sn && sn.edgeIds.length >= 3) {
      for (const eid of sn.edgeIds) {
        if (eid === edge.id) continue;
        const ne = graph.edges.find((cand) => cand.id === eid);
        if (ne && ne.samples.length >= 2) startNeighbors.push(ne);
      }
    }
    const en = graph.nodes.get(edge.endNodeId);
    if (en && en.edgeIds.length >= 3) {
      for (const eid of en.edgeIds) {
        if (eid === edge.id) continue;
        const ne = graph.edges.find((cand) => cand.id === eid);
        if (ne && ne.samples.length >= 2) endNeighbors.push(ne);
      }
    }
  }
  const sidewalkPointBlocked = (wx: number, wz: number, sPos: number): boolean => {
    const checkList =
      edge.trimStart > 0 && sPos < edge.trimStart + 26
        ? startNeighbors
        : edge.trimEnd > 0 && sPos > edge.totalLength - edge.trimEnd - 26
          ? endNeighbors
          : null;
    if (!checkList || checkList.length === 0) return false;
    const nodeId = sPos < edge.totalLength * 0.5 ? edge.startNodeId : edge.endNodeId;
    for (let ni = 0; ni < checkList.length; ni++) {
      const ne = checkList[ni];
      const nIsStart = ne.startNodeId === nodeId;
      const nTrim = nIsStart ? ne.trimStart : ne.trimEnd;
      const clr = ne.halfWidth + ne.shoulderWidth - 0.12;
      for (let si = 0; si < ne.samples.length - 1; si++) {
        const sa = ne.samples[si];
        const sb = ne.samples[si + 1];
        const sMid = (sa.s + sb.s) * 0.5;
        if (nIsStart ? sMid < Math.max(0, nTrim - 0.5) : sMid > ne.totalLength - Math.max(0, nTrim - 0.5)) {
          continue;
        }
        const dx = sb.x - sa.x;
        const dz = sb.z - sa.z;
        const l2 = dx * dx + dz * dz;
        const t = l2 > 1e-4 ? clamp(((wx - sa.x) * dx + (wz - sa.z) * dz) / l2, 0, 1) : 0;
        if (Math.hypot(wx - (sa.x + dx * t), wz - (sa.z + dz * t)) < clr) {
          return true;
        }
      }
    }
    return false;
  };

  for (let i = 0; i < clipped.length - 1; i++) {
    const a = clipped[i];
    const b = clipped[i + 1];
    if (Math.hypot(b.x - a.x, b.z - a.z) < 0.25) continue;
    const mx = (a.x + b.x) * 0.5;
    const mz = (a.z + b.z) * 0.5;
    if (!acceptSegmentMid(mx, mz)) continue;

    const csA = evaluateEdgeCrossSectionAtS(edge, a.s);
    const csB = evaluateEdgeCrossSectionAtS(edge, b.s);

    const ax = a.x - originX;
    const az = a.z - originZ;
    const ay = a.y + 0.14;
    const bx = b.x - originX;
    const bz = b.z - originZ;
    const by = b.y + 0.14;
    const bankA = edge.tier === 'highway' || edge.tier === 'ramp' ? (a.bankSlope ?? 0) : 0;
    const bankB = edge.tier === 'highway' || edge.tier === 'ramp' ? (b.bankSlope ?? 0) : 0;
    const yAtA = (latOffset: number) => ay + bankA * latOffset;
    const yAtB = (latOffset: number) => by + bankB * latOffset;

    const va = a.s / 24;
    const vb = b.s / 24;

    const coreLeftA = baseRoadHalf;
    const coreRightA = baseRoadHalf;
    const coreLeftB = baseRoadHalf;
    const coreRightB = baseRoadHalf;

    // Stop centerlines cleanly at the crosswalk/stop-line junction apron on surface roads
    const isJunctionApron =
      isSurfaceEdge &&
      ((edge.trimStart > 0 && a.s < edge.trimStart + 5.8) ||
        (edge.trimEnd > 0 && b.s > edge.totalLength - edge.trimEnd - 5.8));

    // Core carriageway [0..1] with lateral superelevation
    pushSurfaceQuadSafe(
      isJunctionApron ? patchAcc : acc,
      ax - a.nx * coreLeftA,
      yAtA(-coreLeftA),
      az - a.nz * coreLeftA,
      ax + a.nx * coreRightA,
      yAtA(coreRightA),
      az + a.nz * coreRightA,
      bx - b.nx * coreLeftB,
      yAtB(-coreLeftB),
      bz - b.nz * coreLeftB,
      bx + b.nx * coreRightB,
      yAtB(coreRightB),
      bz + b.nz * coreRightB,
      0,
      1,
      0,
      0,
      va,
      1,
      vb
    );

    // Continuous Right Aux Lane Extension (flush on banked surface, zero degenerate triangles!)
    if (csA.rightExtra > 0.05 || csB.rightExtra > 0.05) {
      const rInAx = ax + a.nx * coreRightA;
      const rInAz = az + a.nz * coreRightA;
      const rOutAx = ax + a.nx * csA.roadRight;
      const rOutAz = az + a.nz * csA.roadRight;
      const rInBx = bx + b.nx * coreRightB;
      const rInBz = bz + b.nz * coreRightB;
      const rOutBx = bx + b.nx * csB.roadRight;
      const rOutBz = bz + b.nz * csB.roadRight;
      const rInAy = yAtA(coreRightA);
      const rOutAy = yAtA(csA.roadRight);
      const rInBy = yAtB(coreRightB);
      const rOutBy = yAtB(csB.roadRight);
      if (csA.rightExtra > 0.01 && csB.rightExtra > 0.01) {
        pushSurfaceQuadSafe(
          patchAcc,
          rInAx, rInAy, rInAz,
          rOutAx, rOutAy, rOutAz,
          rInBx, rInBy, rInBz,
          rOutBx, rOutBy, rOutBz,
          0, 1, 0,
          0, va, 1, vb
        );
      } else if (csB.rightExtra > 0.05) {
        pushSurfaceTriSafe(
          patchAcc,
          rInAx, rInAy, rInAz, 0, va,
          rOutBx, rOutBy, rOutBz, 1, vb,
          rInBx, rInBy, rInBz, 0, vb,
          0, 1, 0
        );
      } else {
        pushSurfaceTriSafe(
          patchAcc,
          rInAx, rInAy, rInAz, 0, va,
          rOutAx, rOutAy, rOutAz, 1, va,
          rInBx, rInBy, rInBz, 0, vb,
          0, 1, 0
        );
      }
      if (i % 2 === 0 && (csA.rightExtra >= 3.2 || csB.rightExtra >= 3.2)) {
        pushSurfaceQuadSafe(
          markingAcc,
          ax + a.nx * (coreRightA - 0.14),
          rInAy + 0.02,
          az + a.nz * (coreRightA - 0.14),
          ax + a.nx * (coreRightA + 0.14),
          rInAy + 0.02,
          az + a.nz * (coreRightA + 0.14),
          bx + b.nx * (coreRightB - 0.14),
          rInBy + 0.02,
          bz + b.nz * (coreRightB - 0.14),
          bx + b.nx * (coreRightB + 0.14),
          rInBy + 0.02,
          bz + b.nz * (coreRightB + 0.14),
          0,
          1,
          0,
          0,
          0,
          1,
          1
        );
      }
      pushSurfaceQuadSafe(
        markingAcc,
        ax + a.nx * (csA.roadRight - 0.45),
        yAtA(csA.roadRight - 0.45) + 0.02,
        az + a.nz * (csA.roadRight - 0.45),
        ax + a.nx * (csA.roadRight - 0.15),
        yAtA(csA.roadRight - 0.15) + 0.02,
        az + a.nz * (csA.roadRight - 0.15),
        bx + b.nx * (csB.roadRight - 0.45),
        yAtB(csB.roadRight - 0.45) + 0.02,
        bz + b.nz * (csB.roadRight - 0.45),
        bx + b.nx * (csB.roadRight - 0.15),
        yAtB(csB.roadRight - 0.15) + 0.02,
        bz + b.nz * (csB.roadRight - 0.15),
        0,
        1,
        0,
        0,
        0,
        1,
        1
      );
    }

    // Continuous Left Aux Lane Extension
    if (csA.leftExtra > 0.05 || csB.leftExtra > 0.05) {
      const lOutAx = ax - a.nx * csA.roadLeft;
      const lOutAz = az - a.nz * csA.roadLeft;
      const lInAx = ax - a.nx * coreLeftA;
      const lInAz = az - a.nz * coreLeftA;
      const lOutBx = bx - b.nx * csB.roadLeft;
      const lOutBz = bz - b.nz * csB.roadLeft;
      const lInBx = bx - b.nx * coreLeftB;
      const lInBz = bz - b.nz * coreLeftB;
      const lOutAy = yAtA(-csA.roadLeft);
      const lInAy = yAtA(-coreLeftA);
      const lOutBy = yAtB(-csB.roadLeft);
      const lInBy = yAtB(-coreLeftB);
      if (csA.leftExtra > 0.01 && csB.leftExtra > 0.01) {
        pushSurfaceQuadSafe(
          patchAcc,
          lOutAx, lOutAy, lOutAz,
          lInAx, lInAy, lInAz,
          lOutBx, lOutBy, lOutBz,
          lInBx, lInBy, lInBz,
          0, 1, 0,
          0, va, 1, vb
        );
      } else if (csB.leftExtra > 0.05) {
        pushSurfaceTriSafe(
          patchAcc,
          lInAx, lInAy, lInAz, 1, va,
          lInBx, lInBy, lInBz, 1, vb,
          lOutBx, lOutBy, lOutBz, 0, vb,
          0, 1, 0
        );
      } else {
        pushSurfaceTriSafe(
          patchAcc,
          lOutAx, lOutAy, lOutAz, 0, va,
          lInAx, lInAy, lInAz, 1, va,
          lInBx, lInBy, lInBz, 1, vb,
          0, 1, 0
        );
      }
      if (i % 2 === 0 && (csA.leftExtra >= 3.2 || csB.leftExtra >= 3.2)) {
        pushSurfaceQuadSafe(
          markingAcc,
          ax - a.nx * (coreLeftA + 0.14),
          lInAy + 0.02,
          az - a.nz * (coreLeftA + 0.14),
          ax - a.nx * (coreLeftA - 0.14),
          lInAy + 0.02,
          az - a.nz * (coreLeftA - 0.14),
          bx - b.nx * (coreLeftB + 0.14),
          lInBy + 0.02,
          bz - b.nz * (coreLeftB + 0.14),
          bx - b.nx * (coreLeftB - 0.14),
          lInBy + 0.02,
          bz - b.nz * (coreLeftB - 0.14),
          0,
          1,
          0,
          0,
          0,
          1,
          1
        );
      }
      pushSurfaceQuadSafe(
        markingAcc,
        ax - a.nx * (csA.roadLeft - 0.15),
        yAtA(-(csA.roadLeft - 0.15)) + 0.02,
        az - a.nz * (csA.roadLeft - 0.15),
        ax - a.nx * (csA.roadLeft - 0.45),
        yAtA(-(csA.roadLeft - 0.45)) + 0.02,
        az - a.nz * (csA.roadLeft - 0.45),
        bx - b.nx * (csB.roadLeft - 0.15),
        yAtB(-(csB.roadLeft - 0.15)) + 0.02,
        bz - b.nz * (csB.roadLeft - 0.15),
        bx - b.nx * (csB.roadLeft - 0.45),
        yAtB(-(csB.roadLeft - 0.45)) + 0.02,
        bz - b.nz * (csB.roadLeft - 0.45),
        0,
        1,
        0,
        0,
        0,
        1,
        1
      );
    }

    // 2. Sidewalks + raised curbs on urban/suburban streets (guarded against acute Y-fork lane intrusion)
    if (edge.sidewalkWidth > 0) {
      const sMidEdge = (a.s + b.s) * 0.5;
      const lOutAx = a.x - a.nx * csA.outerLeft;
      const lOutAz = a.z - a.nz * csA.outerLeft;
      const lOutBx = b.x - b.nx * csB.outerLeft;
      const lOutBz = b.z - b.nz * csB.outerLeft;
      const leftBlocked =
        sidewalkPointBlocked(lOutAx, lOutAz, sMidEdge) ||
        sidewalkPointBlocked(lOutBx, lOutBz, sMidEdge) ||
        sidewalkPointBlocked((lOutAx + lOutBx) * 0.5, (lOutAz + lOutBz) * 0.5, sMidEdge);
      if (!leftBlocked) {
        pushSurfaceQuadSafe(
          concreteAcc,
          ax - a.nx * csA.outerLeft,
          yAtA(-csA.outerLeft) + 0.16,
          az - a.nz * csA.outerLeft,
          ax - a.nx * csA.roadLeft,
          yAtA(-csA.roadLeft) + 0.16,
          az - a.nz * csA.roadLeft,
          bx - b.nx * csB.outerLeft,
          yAtB(-csB.outerLeft) + 0.16,
          bz - b.nz * csB.outerLeft,
          bx - b.nx * csB.roadLeft,
          yAtB(-csB.roadLeft) + 0.16,
          bz - b.nz * csB.roadLeft,
          0,
          1,
          0,
          0,
          0,
          1,
          1
        );
      }
      const rOutAx = a.x + a.nx * csA.outerRight;
      const rOutAz = a.z + a.nz * csA.outerRight;
      const rOutBx = b.x + b.nx * csB.outerRight;
      const rOutBz = b.z + b.nz * csB.outerRight;
      const rightBlocked =
        sidewalkPointBlocked(rOutAx, rOutAz, sMidEdge) ||
        sidewalkPointBlocked(rOutBx, rOutBz, sMidEdge) ||
        sidewalkPointBlocked((rOutAx + rOutBx) * 0.5, (rOutAz + rOutBz) * 0.5, sMidEdge);
      if (!rightBlocked) {
        pushSurfaceQuadSafe(
          concreteAcc,
          ax + a.nx * csA.roadRight,
          yAtA(csA.roadRight) + 0.16,
          az + a.nz * csA.roadRight,
          ax + a.nx * csA.outerRight,
          yAtA(csA.outerRight) + 0.16,
          az + a.nz * csA.outerRight,
          bx + b.nx * csB.roadRight,
          yAtB(csB.roadRight) + 0.16,
          bz + b.nz * csB.roadRight,
          bx + b.nx * csB.outerRight,
          yAtB(csB.outerRight) + 0.16,
          bz + b.nz * csB.outerRight,
          0,
          1,
          0,
          0,
          0,
          1,
          1
        );
      }
    }

    // 3. Tunnels vs Slim-Edge Elevated Decks (curb + rail <= 1.0 m!) vs 1:2 Embankments
    const deckLA = csA.outerLeft + 0.65;
    const deckRA = csA.outerRight + 0.65;
    const deckLB = csB.outerLeft + 0.65;
    const deckRB = csB.outerRight + 0.65;

    const groundYMid = sampleGroundY ? sampleGroundY(mx, mz) : Math.min(a.y, b.y);
    const clearanceMid = (a.y + b.y) * 0.5 - groundYMid;
    const isTunnelSeg = Boolean(a.isTunnel || b.isTunnel);
    const isHighwayOrRamp = edge.tier === 'highway' || edge.tier === 'ramp';
    const isElevated =
      !isTunnelSeg &&
      (a.isBridge ||
        b.isBridge ||
        a.isOverpass ||
        b.isOverpass ||
        (isHighwayOrRamp && (a.isViaduct || b.isViaduct || clearanceMid > 6.0)));

    if (isTunnelSeg) {
      const boreH = 6.8;
      const wallHalfA = csA.outerLeft + 0.65;
      const wallHalfB = csB.outerLeft + 0.65;
      pushSurfaceQuadSafe(
        tunnelWallAcc,
        ax - a.nx * wallHalfA,
        ay + boreH,
        az - a.nz * wallHalfA,
        ax - a.nx * wallHalfA,
        ay - 0.1,
        az - a.nz * wallHalfA,
        bx - b.nx * wallHalfB,
        by + boreH,
        bz - b.nz * wallHalfB,
        bx - b.nx * wallHalfB,
        by - 0.1,
        bz - b.nz * wallHalfB,
        a.nx,
        0,
        a.nz,
        0,
        0,
        1,
        1
      );
      pushSurfaceQuadSafe(
        tunnelWallAcc,
        ax + a.nx * wallHalfA,
        ay - 0.1,
        az + a.nz * wallHalfA,
        ax + a.nx * wallHalfA,
        ay + boreH,
        az + a.nz * wallHalfA,
        bx + b.nx * wallHalfB,
        by - 0.1,
        bz + b.nz * wallHalfB,
        bx + b.nx * wallHalfB,
        by + boreH,
        bz + b.nz * wallHalfB,
        -a.nx,
        0,
        -a.nz,
        0,
        0,
        1,
        1
      );
      pushSurfaceQuadSafe(
        tunnelWallAcc,
        ax - a.nx * wallHalfA,
        ay + boreH,
        az - a.nz * wallHalfA,
        ax + a.nx * wallHalfA,
        ay + boreH,
        az + a.nz * wallHalfA,
        bx - b.nx * wallHalfB,
        by + boreH,
        bz - b.nz * wallHalfB,
        bx + b.nx * wallHalfB,
        by + boreH,
        bz + b.nz * wallHalfB,
        0,
        -1,
        0,
        0,
        0,
        1,
        1
      );
      const isPortalStart = i === 0 || !clipped[i - 1]?.isTunnel;
      const isPortalEnd = i === clipped.length - 2 || !clipped[i + 1]?.isTunnel;
      if (isPortalStart || isPortalEnd) {
        const px = isPortalStart ? ax : bx;
        const py = isPortalStart ? ay : by;
        const pz = isPortalStart ? az : bz;
        const pnx = isPortalStart ? a.nx : b.nx;
        const pnz = isPortalStart ? a.nz : b.nz;
        const tx = pnz;
        const tz = -pnx;
        const wallHalf = isPortalStart ? wallHalfA : wallHalfB;
        pushOrientedBoxXZ(
          concreteAcc,
          px,
          py + boreH + 1.5,
          pz,
          tx,
          tz,
          pnx,
          pnz,
          2.8,
          1.5,
          wallHalf + 3.2
        );
        pushOrientedBoxXZ(
          concreteAcc,
          px - pnx * (wallHalf + 1.6),
          py + boreH * 0.5,
          pz - pnz * (wallHalf + 1.6),
          tx,
          tz,
          pnx,
          pnz,
          2.8,
          boreH * 0.5,
          1.6
        );
        pushOrientedBoxXZ(
          concreteAcc,
          px + pnx * (wallHalf + 1.6),
          py + boreH * 0.5,
          pz + pnz * (wallHalf + 1.6),
          tx,
          tz,
          pnx,
          pnz,
          2.8,
          boreH * 0.5,
          1.6
        );
      }
      if (i % 2 === 0) {
        const lmx = (ax + bx) * 0.5;
        const lmy = (ay + by) * 0.5 + boreH - 0.18;
        const lmz = (az + bz) * 0.5;
        pushOrientedBoxXZ(
          tunnelLightAcc,
          lmx,
          lmy,
          lmz,
          a.nz,
          -a.nx,
          a.nx,
          a.nz,
          1.4,
          0.12,
          1.6
        );
      }
    } else if (isElevated) {
      // BUG 4 fix: Slim girder fascia (<= 0.54 m < 0.55 m), open post-and-rail parapet (<= 0.94 m < 1.0 m), zero thick skirts/gussets
      const girderDepth = Math.min(0.36, JUNCTION_SOLVER_CONFIG.maxDeckSkirtMeters - 0.18);
      const deckBotOff = -girderDepth;
      const curbTopOff = 0.18;
      const railTopOff = Math.min(0.94, JUNCTION_SOLVER_CONFIG.maxDeckRailHeightMeters - 0.04);
      const railMidOff = 0.52;
      const segLenXZ = Math.max(0.5, Math.hypot(bx - ax, bz - az));
      const tSegX = (bx - ax) / segLenXZ;
      const tSegZ = (bz - az) / segLenXZ;

      // Slim left & right concrete girder fascia (-0.42m to +0.18m = 0.60m total with curb, <0.6m below deck!)
      pushSurfaceQuadSafe(
        concreteAcc,
        ax - a.nx * deckLA,
        yAtA(-deckLA) + deckBotOff,
        az - a.nz * deckLA,
        ax - a.nx * deckLA,
        yAtA(-deckLA) + curbTopOff,
        az - a.nz * deckLA,
        bx - b.nx * deckLB,
        yAtB(-deckLB) + deckBotOff,
        bz - b.nz * deckLB,
        bx - b.nx * deckLB,
        yAtB(-deckLB) + curbTopOff,
        bz - b.nz * deckLB,
        -a.nx,
        0,
        -a.nz,
        0,
        0,
        1,
        1
      );
      pushSurfaceQuadSafe(
        concreteAcc,
        ax + a.nx * deckRA,
        yAtA(deckRA) + curbTopOff,
        az + a.nz * deckRA,
        ax + a.nx * deckRA,
        yAtA(deckRA) + deckBotOff,
        az + a.nz * deckRA,
        bx + b.nx * deckRB,
        yAtB(deckRB) + curbTopOff,
        bz + b.nz * deckRB,
        bx + b.nx * deckRB,
        yAtB(deckRB) + deckBotOff,
        bz + b.nz * deckRB,
        a.nx,
        0,
        a.nz,
        0,
        0,
        1,
        1
      );
      // Girder bottom soffit
      pushSurfaceQuadSafe(
        concreteAcc,
        ax - a.nx * deckLA,
        yAtA(-deckLA) + deckBotOff,
        az - a.nz * deckLA,
        ax + a.nx * deckRA,
        yAtA(deckRA) + deckBotOff,
        az + a.nz * deckRA,
        bx - b.nx * deckLB,
        yAtB(-deckLB) + deckBotOff,
        bz - b.nz * deckLB,
        bx + b.nx * deckRB,
        yAtB(deckRB) + deckBotOff,
        bz + b.nz * deckRB,
        0,
        -1,
        0,
        0,
        0,
        1,
        1
      );

      // Open slender post-and-rail bridge parapet along left & right edges
      for (const sideSign of [-1, 1] as const) {
        const offA = sideSign < 0 ? -(deckLA - 0.18) : deckRA - 0.18;
        const offB = sideSign < 0 ? -(deckLB - 0.18) : deckRB - 0.18;
        const rxA = ax + a.nx * offA;
        const rzA = az + a.nz * offA;
        const ryA = yAtA(offA);
        const rxB = bx + b.nx * offB;
        const rzB = bz + b.nz * offB;
        const ryB = yAtB(offB);
        const rmx = (rxA + rxB) * 0.5;
        const rmz = (rzA + rzB) * 0.5;
        const rmy = (ryA + ryB) * 0.5;
        // Top & mid horizontal rails
        for (const hOff of [railTopOff, railMidOff]) {
          pushOrientedBoxXZ(
            gantrySteelAcc,
            rmx,
            rmy + hOff,
            rmz,
            tSegX,
            tSegZ,
            a.nx,
            a.nz,
            segLenXZ * 0.5,
            0.055,
            0.075
          );
        }
        // Slender vertical rail post at start (and mid if long segment)
        pushBox(gantrySteelAcc, rxA, ryA + railTopOff * 0.5, rzA, 0.09, railTopOff * 0.5, 0.09);
        if (segLenXZ > 10) {
          pushBox(gantrySteelAcc, rmx, rmy + railTopOff * 0.5, rmz, 0.09, railTopOff * 0.5, 0.09);
        }
      }

      // Closed deck end bulkheads & concrete bridge abutments where elevated deck starts or ends
      const isSampleElevated = (sp: RoadSamplePoint | undefined): boolean => {
        if (!sp || sp.isTunnel) return false;
        const gy = sampleGroundY ? sampleGroundY(sp.x, sp.z) : sp.y;
        return Boolean(sp.isBridge || sp.isOverpass || (isHighwayOrRamp && (sp.isViaduct || sp.y - gy > 6.0)));
      };
      const prevElevated = i > 0 && isSampleElevated(clipped[i - 1]);
      const nextElevated = i + 1 < clipped.length - 1 && isSampleElevated(clipped[i + 1]);
      const emitEndBulkheadAndAbutment = (
        px: number,
        py: number,
        pz: number,
        pnx: number,
        pnz: number,
        dL: number,
        dR: number,
        wX: number,
        wZ: number,
        fwdSign: number
      ) => {
        const gY = sampleGroundY ? sampleGroundY(wX, wZ) : py;
        const clr = py - gY;
        const spanHalf = (dL + dR) * 0.5;
        const midOff = (dR - dL) * 0.5;
        // Closed girder end diaphragm bulkhead
        pushOrientedBoxXZ(
          concreteAcc,
          px + pnx * midOff,
          py + (deckBotOff + curbTopOff) * 0.5,
          pz + pnz * midOff,
          tSegX * fwdSign,
          tSegZ * fwdSign,
          pnx * fwdSign,
          pnz * fwdSign,
          0.42,
          (curbTopOff - deckBotOff) * 0.5,
          spanHalf
        );
        // Solid concrete bridge abutment + wingwalls seated into terrain whenever >= 0.35 m above ground
        if (clr > 0.35 && clr < 24.0) {
          const abutH = clr + 1.4;
          pushOrientedBoxXZ(
            concreteAcc,
            px + pnx * midOff,
            py + deckBotOff - abutH * 0.5,
            pz + pnz * midOff,
            tSegX * fwdSign,
            tSegZ * fwdSign,
            pnx * fwdSign,
            pnz * fwdSign,
            1.15,
            abutH * 0.5,
            spanHalf + 0.35
          );
          // Flared concrete wingwalls
          pushOrientedBoxXZ(
            concreteAcc,
            px - pnx * (dL + 0.45) - tSegX * fwdSign * 1.4,
            py + deckBotOff - abutH * 0.42,
            pz - pnz * (dL + 0.45) - tSegZ * fwdSign * 1.4,
            tSegX * fwdSign,
            tSegZ * fwdSign,
            pnx * fwdSign,
            pnz * fwdSign,
            1.6,
            abutH * 0.42,
            0.35
          );
          pushOrientedBoxXZ(
            concreteAcc,
            px + pnx * (dR + 0.45) - tSegX * fwdSign * 1.4,
            py + deckBotOff - abutH * 0.42,
            pz + pnz * (dR + 0.45) - tSegZ * fwdSign * 1.4,
            tSegX * fwdSign,
            tSegZ * fwdSign,
            pnx * fwdSign,
            pnz * fwdSign,
            1.6,
            abutH * 0.42,
            0.35
          );
        }
      };
      if (i === 0 || !prevElevated) {
        emitEndBulkheadAndAbutment(ax, ay, az, a.nx, a.nz, deckLA, deckRA, a.x, a.z, -1);
      }
      if (i === clipped.length - 2 || !nextElevated) {
        emitEndBulkheadAndAbutment(bx, by, bz, b.nx, b.nz, deckLB, deckRB, b.x, b.z, 1);
      }
      if (edge.sidewalkWidth === 0) {
        pushSurfaceQuadSafe(
          concreteAcc,
          ax - a.nx * deckLA,
          yAtA(-deckLA) + 0.02,
          az - a.nz * deckLA,
          ax - a.nx * csA.roadLeft,
          yAtA(-csA.roadLeft) + 0.02,
          az - a.nz * csA.roadLeft,
          bx - b.nx * deckLB,
          yAtB(-deckLB) + 0.02,
          bz - b.nz * deckLB,
          bx - b.nx * csB.roadLeft,
          yAtB(-csB.roadLeft) + 0.02,
          bz - b.nz * csB.roadLeft,
          0,
          1,
          0,
          0,
          0,
          1,
          1
        );
        pushSurfaceQuadSafe(
          concreteAcc,
          ax + a.nx * csA.roadRight,
          yAtA(csA.roadRight) + 0.02,
          az + a.nz * csA.roadRight,
          ax + a.nx * deckRA,
          yAtA(deckRA) + 0.02,
          az + a.nz * deckRA,
          bx + b.nx * csB.roadRight,
          yAtB(csB.roadRight) + 0.02,
          bz + b.nz * csB.roadRight,
          bx + b.nx * deckRB,
          yAtB(deckRB) + 0.02,
          bz + b.nz * deckRB,
          0,
          1,
          0,
          0,
          0,
          1,
          1
        );
      }

      // Piers strictly under highway/ramp decks with clearance > 3.0m, every ~32m, zero piers on non-highways
      if (isHighwayOrRamp && clearanceMid > 3.0 && i % 3 === 1) {
        const pierWorldX = (a.x + b.x) * 0.5;
        const pierWorldZ = (a.z + b.z) * 0.5;
        const pierLocalX = (ax + bx) * 0.5;
        const pierLocalZ = (az + bz) * 0.5;
        const pierTopY = (ay + by) * 0.5 + deckBotOff;
        const pierH = Math.max(4.5, clearanceMid + 1.8);

        if (edge.tier === 'highway') {
          const offsets = [0, -(baseRoadHalf + 1.4), baseRoadHalf + 1.4];
          let placedPier = false;
          for (const off of offsets) {
            const wpx = pierWorldX + a.nx * off;
            const wpz = pierWorldZ + a.nz * off;
            if (!isPierBlockedByOtherRoad(wpx, wpz, (ay + by) * 0.5, edge, graph)) {
              pushBox(
                concreteAcc,
                pierLocalX + a.nx * off,
                pierTopY - pierH * 0.5,
                pierLocalZ + a.nz * off,
                1.05,
                pierH * 0.5,
                1.05
              );
              placedPier = true;
              if (off === 0) break;
            }
          }
          if (!placedPier) {
            const wpx = pierWorldX - a.nx * (baseRoadHalf + 3.2);
            const wpz = pierWorldZ - a.nz * (baseRoadHalf + 3.2);
            if (!isPierBlockedByOtherRoad(wpx, wpz, (ay + by) * 0.5, edge, graph)) {
              pushBox(
                concreteAcc,
                pierLocalX - a.nx * (baseRoadHalf + 3.2),
                pierTopY - pierH * 0.5,
                pierLocalZ - a.nz * (baseRoadHalf + 3.2),
                1.05,
                pierH * 0.5,
                1.05
              );
            }
          }
        } else {
          if (!isPierBlockedByOtherRoad(pierWorldX, pierWorldZ, (ay + by) * 0.5, edge, graph)) {
            pushBox(concreteAcc, pierLocalX, pierTopY - pierH * 0.5, pierLocalZ, 1.0, pierH * 0.5, 1.0);
          } else {
            const straddleOff = baseRoadHalf + 1.8;
            if (!isPierBlockedByOtherRoad(pierWorldX - a.nx * straddleOff, pierWorldZ - a.nz * straddleOff, (ay + by) * 0.5, edge, graph)) {
              pushBox(concreteAcc, pierLocalX - a.nx * straddleOff, pierTopY - pierH * 0.5, pierLocalZ - a.nz * straddleOff, 0.9, pierH * 0.5, 0.9);
            }
            if (!isPierBlockedByOtherRoad(pierWorldX + a.nx * straddleOff, pierWorldZ + a.nz * straddleOff, (ay + by) * 0.5, edge, graph)) {
              pushBox(concreteAcc, pierLocalX + a.nx * straddleOff, pierTopY - pierH * 0.5, pierLocalZ + a.nz * straddleOff, 0.9, pierH * 0.5, 0.9);
            }
          }
        }
      }
    } else {
      // Ground-level 1:2 Sloped Embankment or flush Shoulder Apron
      const dropH = isHighwayOrRamp
        ? Math.max(0.65, clearanceMid + 0.55)
        : clamp(clearanceMid + 0.35, 0.35, 2.1);
      const slopeSpread = isHighwayOrRamp
        ? clamp(dropH * 2.0, 1.6, 8.0)
        : clamp(dropH * 1.5, 0.8, 3.0);
      pushSurfaceQuadSafe(
        embankmentAcc,
        ax - a.nx * (csA.outerLeft + slopeSpread),
        yAtA(-csA.outerLeft) - dropH,
        az - a.nz * (csA.outerLeft + slopeSpread),
        ax - a.nx * csA.outerLeft,
        yAtA(-csA.outerLeft),
        az - a.nz * csA.outerLeft,
        bx - b.nx * (csB.outerLeft + slopeSpread),
        yAtB(-csB.outerLeft) - dropH,
        bz - b.nz * (csB.outerLeft + slopeSpread),
        bx - b.nx * csB.outerLeft,
        yAtB(-csB.outerLeft),
        bz - b.nz * csB.outerLeft,
        -a.nx * 0.45,
        0.89,
        -a.nz * 0.45,
        0,
        0,
        1,
        1
      );
      pushSurfaceQuadSafe(
        embankmentAcc,
        ax + a.nx * csA.outerRight,
        yAtA(csA.outerRight),
        az + a.nz * csA.outerRight,
        ax + a.nx * (csA.outerRight + slopeSpread),
        yAtA(csA.outerRight) - dropH,
        az + a.nz * (csA.outerRight + slopeSpread),
        bx + b.nx * csB.outerRight,
        yAtB(csB.outerRight),
        bz + b.nz * csB.outerRight,
        bx + b.nx * (csB.outerRight + slopeSpread),
        yAtB(csB.outerRight) - dropH,
        bz + b.nz * (csB.outerRight + slopeSpread),
        a.nx * 0.45,
        0.89,
        a.nz * 0.45,
        0,
        0,
        1,
        1
      );

      const isCut = (a.cutDepth ?? 0) > 0.85 || (b.cutDepth ?? 0) > 0.85;
      if (isCut && a.retainingWallSide) {
        const segL = Math.max(0.5, Math.hypot(bx - ax, bz - az));
        const tSegX = (bx - ax) / segL;
        const tSegZ = (bz - az) / segL;
        const cutMid = Math.max(a.cutDepth ?? 0, b.cutDepth ?? 0, 1.2);
        const wallH = clamp(cutMid + 0.85, 2.6, 22.0);
        const wallCy = (ay + by) * 0.5 + wallH * 0.5 - 0.35;
        if (a.retainingWallSide === 1 || a.retainingWallSide === 2) {
          const rx = (ax + bx) * 0.5 + a.nx * (csA.outerRight + 0.55);
          const rz = (az + bz) * 0.5 + a.nz * (csA.outerRight + 0.55);
          pushOrientedBoxXZ(concreteAcc, rx, wallCy, rz, tSegX, tSegZ, a.nx, a.nz, segL * 0.52, wallH * 0.5, 0.42);
          pushOrientedBoxXZ(concreteAcc, rx, wallCy + wallH * 0.5 + 0.1, rz, tSegX, tSegZ, a.nx, a.nz, segL * 0.52, 0.12, 0.56);
        }
        if (a.retainingWallSide === -1 || a.retainingWallSide === 2) {
          const lx = (ax + bx) * 0.5 - a.nx * (csA.outerLeft + 0.55);
          const lz = (az + bz) * 0.5 - a.nz * (csA.outerLeft + 0.55);
          pushOrientedBoxXZ(concreteAcc, lx, wallCy, lz, tSegX, tSegZ, a.nx, a.nz, segL * 0.52, wallH * 0.5, 0.42);
          pushOrientedBoxXZ(concreteAcc, lx, wallCy + wallH * 0.5 + 0.1, lz, tSegX, tSegZ, a.nx, a.nz, segL * 0.52, 0.12, 0.56);
        }
      }
    }

    // Grass median strip in open countryside on dual-carriageway highways
    if (edge.tier === 'highway' && !isTunnelSeg && Math.hypot(mx, mz) > 2400) {
      pushSurfaceQuadSafe(
        medianAcc,
        ax - a.nx * 0.85,
        yAtA(-0.85) + 0.08,
        az - a.nz * 0.85,
        ax + a.nx * 0.85,
        yAtA(0.85) + 0.08,
        az + a.nz * 0.85,
        bx - b.nx * 0.85,
        yAtB(-0.85) + 0.08,
        bz - b.nz * 0.85,
        bx + b.nx * 0.85,
        yAtB(0.85) + 0.08,
        bz + b.nz * 0.85,
        0,
        1,
        0,
        0,
        0,
        1,
        1
      );
    }

  }

  // 4. Street lights are rendered globally by StreetLightRenderer across all 8 road classes.

  // 5. MergeZone Chevron Gores, Yellow Crash Cushions & Overhead Green Exit Gantries
  for (const mz of edge.mergeZones) {
    const nosePose = evaluateEdgeAtS(edge, mz.noseS);
    if (acceptWorldPoint(nosePose.x, nosePose.z)) {
      const [p0, p1, p2] = mz.goreTriangle;
      pushUpwardTriangleXZ(
        goreAcc,
        p0.x - originX,
        p0.z - originZ,
        0.5,
        0,
        p1.x - originX,
        p1.z - originZ,
        0,
        1,
        p2.x - originX,
        p2.z - originZ,
        1,
        1,
        nosePose.y + 0.175
      );

      const cushX = (p0.x + p2.x) * 0.5 - originX;
      const cushZ = (p0.z + p2.z) * 0.5 - originZ;
      pushOrientedBoxXZ(
        cushionAcc,
        cushX,
        nosePose.y + 0.65,
        cushZ,
        nosePose.tx,
        nosePose.tz,
        nosePose.nx,
        nosePose.nz,
        1.35,
        0.5,
        0.7
      );
    }

    if (mz.kind === 'off_ramp' && mz.gantryS !== undefined) {
      const gp = evaluateEdgeAtS(edge, mz.gantryS);
      if (acceptWorldPoint(gp.x, gp.z)) {
        const gCs = evaluateEdgeCrossSectionAtS(edge, mz.gantryS);
        const gcx = gp.x - originX;
        const gcz = gp.z - originZ;
        const spanLeft = gCs.outerLeft + 1.2;
        const spanRight = gCs.outerRight + 1.2;
        const spanMid = (spanRight - spanLeft) * 0.5;
        const spanHalf = (spanLeft + spanRight) * 0.5;

        pushBox(
          gantrySteelAcc,
          gcx - gp.nx * spanLeft,
          gp.y + 3.8,
          gcz - gp.nz * spanLeft,
          0.24,
          3.8,
          0.24
        );
        pushBox(
          gantrySteelAcc,
          gcx + gp.nx * spanRight,
          gp.y + 3.8,
          gcz + gp.nz * spanRight,
          0.24,
          3.8,
          0.24
        );
        pushOrientedBoxXZ(
          gantrySteelAcc,
          gcx + gp.nx * spanMid,
          gp.y + 7.2,
          gcz + gp.nz * spanMid,
          gp.tx,
          gp.tz,
          gp.nx,
          gp.nz,
          0.24,
          0.28,
          spanHalf
        );
        const signOffset = mz.side * (baseRoadHalf * 0.65);
        pushOrientedBoxXZ(
          gantrySignAcc,
          gcx + gp.nx * signOffset,
          gp.y + 6.9,
          gcz + gp.nz * signOffset,
          gp.tx,
          gp.tz,
          gp.nx,
          gp.nz,
          0.16,
          1.1,
          3.2
        );
      }
    }
  }
}

export interface ChunkRoadAccumulators {
  buckets: Record<RoadTier, MeshAccumulator>;
  patchAcc: MeshAccumulator;
  concreteAcc: MeshAccumulator;
  goreAcc: MeshAccumulator;
  markingAcc: MeshAccumulator;
  infieldAcc: MeshAccumulator;
  embankmentAcc: MeshAccumulator;
  cushionAcc: MeshAccumulator;
  gantrySteelAcc: MeshAccumulator;
  gantrySignAcc: MeshAccumulator;
  tunnelWallAcc: MeshAccumulator;
  tunnelLightAcc: MeshAccumulator;
  medianAcc: MeshAccumulator;
  lampTransforms: Array<{ x: number; y: number; z: number; yaw: number }>;
  meshIssues: number;
}

/**
 * Pure DOM-free road geometry accumulator builder for a single 128 m chunk.
 * Skips `isGlobalCorridorEdge` edges (highways, ramps, bridges, overpasses, viaducts, tunnels)
 * so global corridors NEVER clip at 128 m chunk borders!
 */
export function buildChunkRoadAccumulators(
  cx: number,
  cz: number,
  graph: RoadGraph,
  space: WorldSpace = worldSpace,
  sampleGroundY?: (wx: number, wz: number) => number
): ChunkRoadAccumulators | null {
  const edgeIndices = graph.chunkEdgeIndex.get(space.chunkKey(cx, cz));
  const hasPatchesHere = graph.junctionPatches.some((jp) => {
    const c = space.worldToChunk(jp.x, jp.z);
    return c.cx === cx && c.cz === cz;
  });
  if ((!edgeIndices || edgeIndices.length === 0) && !hasPatchesHere) {
    return null;
  }

  const origin = space.chunkToWorldOrigin(cx, cz);
  const buckets: Record<RoadTier, MeshAccumulator> = {
    highway: createAcc(),
    arterial: createAcc(),
    collector: createAcc(),
    local: createAcc(),
    ramp: createAcc(),
  };
  const patchAcc = createAcc();
  const concreteAcc = createAcc();
  const goreAcc = createAcc();
  const markingAcc = createAcc();
  const infieldAcc = createAcc();
  const embankmentAcc = createAcc();
  const cushionAcc = createAcc();
  const gantrySteelAcc = createAcc();
  const gantrySignAcc = createAcc();
  const tunnelWallAcc = createAcc();
  const tunnelLightAcc = createAcc();
  const medianAcc = createAcc();
  const lampTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const tmpChunk = { cx: 0, cz: 0 };

  const acceptMid = (mx: number, mz: number): boolean => {
    space.worldToChunk(mx, mz, tmpChunk);
    return tmpChunk.cx === cx && tmpChunk.cz === cz;
  };
  const acceptPoint = (wx: number, wz: number): boolean => {
    space.worldToChunk(wx, wz, tmpChunk);
    return tmpChunk.cx === cx && tmpChunk.cz === cz;
  };

  if (edgeIndices) {
    for (let ei = 0; ei < edgeIndices.length; ei++) {
      const edge: RoadEdge = graph.edges[edgeIndices[ei]];
      if (isGlobalCorridorEdge(edge)) continue; // Rendered seamlessly via GlobalRoadRenderer!
      accumulateRoadEdgeGeometry(
        edge,
        origin.x,
        origin.z,
        graph,
        {
          buckets,
          patchAcc,
          concreteAcc,
          goreAcc,
          markingAcc,
          embankmentAcc,
          cushionAcc,
          gantrySteelAcc,
          gantrySignAcc,
          tunnelWallAcc,
          tunnelLightAcc,
          medianAcc,
          lampTransforms,
        },
        acceptMid,
        acceptPoint,
        sampleGroundY
      );
    }
  }

  // 6. JUNCTION PATCHES, OUTWARD SIDEWALK CURBS, MEDIAN ISLANDS, ZEBRA CROSSWALKS & DEDUPED STOP BARS (BUG 1, 2, 5)
  const placedMarkings: Array<{ x: number; z: number }> = [];
  const acceptMarkingSpot = (wx: number, wz: number, minGap = 0.72): boolean => {
    for (let k = placedMarkings.length - 1; k >= Math.max(0, placedMarkings.length - 48); k--) {
      if (dist2D(placedMarkings[k].x, placedMarkings[k].z, wx, wz) < minGap) return false;
    }
    placedMarkings.push({ x: wx, z: wz });
    return true;
  };

  for (const jp of graph.junctionPatches) {
    space.worldToChunk(jp.x, jp.z, tmpChunk);
    if (tmpChunk.cx !== cx || tmpChunk.cz !== cz) continue;

    const poly = jp.patchVertices ?? jp.polygon;
    const jcx = jp.x - origin.x;
    const jcz = jp.z - origin.z;
    const jy = jp.y + 0.145;
    const useV2 = FEATURE_FLAGS.junctionSolverV2 && Boolean(jp.triangles && jp.triangles.length >= 3);

    if (useV2 && jp.triangles) {
      for (let ti = 0; ti + 2 < jp.triangles.length; ti += 3) {
        const p0 = poly[jp.triangles[ti]];
        const p1 = poly[jp.triangles[ti + 1]];
        const p2 = poly[jp.triangles[ti + 2]];
        if (!p0 || !p1 || !p2) continue;
        pushUpwardTriangleXZ(
          patchAcc,
          p0.x - origin.x,
          p0.z - origin.z,
          (p0.x - jp.x) * 0.05 + 0.5,
          (p0.z - jp.z) * 0.05 + 0.5,
          p1.x - origin.x,
          p1.z - origin.z,
          (p1.x - jp.x) * 0.05 + 0.5,
          (p1.z - jp.z) * 0.05 + 0.5,
          p2.x - origin.x,
          p2.z - origin.z,
          (p2.x - jp.x) * 0.05 + 0.5,
          (p2.z - jp.z) * 0.05 + 0.5,
          jy
        );
      }

      if (jp.sidewalkRibbons) {
        for (const rib of jp.sidewalkRibbons) {
          for (let i = 0; i < rib.inner.length - 1; i++) {
            const i0 = rib.inner[i];
            const i1 = rib.inner[i + 1];
            const o0 = rib.outer[i];
            const o1 = rib.outer[i + 1];
            if (!i0 || !i1 || !o0 || !o1) continue;
            pushUpwardTriangleXZ(
              concreteAcc,
              i0.x - origin.x, i0.z - origin.z, 0, 0,
              o0.x - origin.x, o0.z - origin.z, 1, 0,
              i1.x - origin.x, i1.z - origin.z, 0, 1,
              jy + 0.16
            );
            pushUpwardTriangleXZ(
              concreteAcc,
              o0.x - origin.x, o0.z - origin.z, 1, 0,
              o1.x - origin.x, o1.z - origin.z, 1, 1,
              i1.x - origin.x, i1.z - origin.z, 0, 1,
              jy + 0.16
            );
          }
        }
      }

      if (jp.medianIslands) {
        for (const island of jp.medianIslands) {
          if (island.length < 3) continue;
          let icx = 0;
          let icz = 0;
          for (const pt of island) {
            icx += pt.x;
            icz += pt.z;
          }
          icx = icx / island.length - origin.x;
          icz = icz / island.length - origin.z;
          const accTarget = island.length >= 8 ? medianAcc : concreteAcc;
          for (let k = 0; k < island.length; k++) {
            const p0 = island[k];
            const p1 = island[(k + 1) % island.length];
            pushUpwardTriangleXZ(
              accTarget,
              icx, icz, 0.5, 0.5,
              p0.x - origin.x, p0.z - origin.z, 0, 1,
              p1.x - origin.x, p1.z - origin.z, 1, 1,
              jy + 0.18
            );
            if (island.length >= 8) {
              // Concrete curb rim around roundabout center island
              const d0 = Math.hypot(p0.x - origin.x - icx, p0.z - origin.z - icz) || 1;
              const d1 = Math.hypot(p1.x - origin.x - icx, p1.z - origin.z - icz) || 1;
              const ox0 = p0.x - origin.x + ((p0.x - origin.x - icx) / d0) * 1.1;
              const oz0 = p0.z - origin.z + ((p0.z - origin.z - icz) / d0) * 1.1;
              const ox1 = p1.x - origin.x + ((p1.x - origin.x - icx) / d1) * 1.1;
              const oz1 = p1.z - origin.z + ((p1.z - origin.z - icz) / d1) * 1.1;
              pushUpwardTriangleXZ(concreteAcc, p0.x - origin.x, p0.z - origin.z, 0, 0, ox0, oz0, 1, 0, p1.x - origin.x, p1.z - origin.z, 0, 1, jy + 0.19);
              pushUpwardTriangleXZ(concreteAcc, ox0, oz0, 1, 0, ox1, oz1, 1, 1, p1.x - origin.x, p1.z - origin.z, 0, 1, jy + 0.19);
            }
          }
        }
      }
    } else {
      for (let k = 0; k < poly.length; k++) {
        const p0 = poly[k];
        const p1 = poly[(k + 1) % poly.length];
        pushUpwardTriangleXZ(
          patchAcc,
          jcx,
          jcz,
          0.5,
          0.5,
          p0.x - origin.x,
          p0.z - origin.z,
          (p0.x - jp.x) * 0.05 + 0.5,
          (p0.z - jp.z) * 0.05 + 0.5,
          p1.x - origin.x,
          p1.z - origin.z,
          (p1.x - jp.x) * 0.05 + 0.5,
          (p1.z - jp.z) * 0.05 + 0.5,
          jy
        );
      }

      for (const arc of jp.curbCorners) {
        for (let i = 0; i < arc.length - 1; i++) {
          const a = arc[i];
          const b = arc[i + 1];
          const dax = a.x - jp.x;
          const daz = a.z - jp.z;
          const la = Math.hypot(dax, daz) || 1;
          const dbx = b.x - jp.x;
          const dbz = b.z - jp.z;
          const lb = Math.hypot(dbx, dbz) || 1;
          const curbW = 1.9;
          const p0x = a.x - origin.x;
          const p0z = a.z - origin.z;
          const p1x = p0x + (dax / la) * curbW;
          const p1z = p0z + (daz / la) * curbW;
          const p2x = b.x - origin.x;
          const p2z = b.z - origin.z;
          const p3x = p2x + (dbx / lb) * curbW;
          const p3z = p2z + (dbz / lb) * curbW;
          pushUpwardTriangleXZ(concreteAcc, p0x, p0z, 0, 0, p1x, p1z, 1, 0, p2x, p2z, 0, 1, jy + 0.16);
          pushUpwardTriangleXZ(concreteAcc, p1x, p1z, 1, 0, p3x, p3z, 1, 1, p2x, p2z, 0, 1, jy + 0.16);
        }
      }
    }

    for (const cw of jp.crosswalks) {
      const cwY = (cw.y ?? jp.y) + 0.170;
      const stripes = Math.max(3, Math.floor(cw.halfWidth / 1.25));
      for (let si = -stripes; si <= stripes; si += 2) {
        const off = (si / Math.max(1, stripes)) * (cw.halfWidth - 0.5);
        const mxW = cw.cx + cw.nx * off;
        const mzW = cw.cz + cw.nz * off;
        if (useV2 && !acceptMarkingSpot(mxW, mzW, 0.72)) continue;
        pushOrientedBoxXZ(
          markingAcc,
          mxW - origin.x,
          cwY,
          mzW - origin.z,
          cw.tx,
          cw.tz,
          cw.nx,
          cw.nz,
          1.15,
          0.02,
          0.34
        );
      }
    }

    for (const sb of jp.stopBars) {
      const sbY = (sb.y ?? jp.y) + 0.172;
      const sbWx = useV2 ? sb.cx : sb.cx + sb.nx * (sb.halfWidth * 0.45);
      const sbWz = useV2 ? sb.cz : sb.cz + sb.nz * (sb.halfWidth * 0.45);
      const sbHalf = useV2 ? sb.halfWidth : sb.halfWidth * 0.45;
      if (useV2 && !acceptMarkingSpot(sbWx, sbWz, 0.6)) continue;
      pushOrientedBoxXZ(
        markingAcc,
        sbWx - origin.x,
        sbY,
        sbWz - origin.z,
        sb.tx,
        sb.tz,
        sb.nx,
        sb.nz,
        0.26,
        0.02,
        sbHalf
      );
    }

    if (useV2 && jp.laneMarkings) {
      for (const lm of jp.laneMarkings) {
        const lmY = (lm.y ?? jp.y) + 0.172;
        if (!acceptMarkingSpot(lm.cx, lm.cz, 0.6)) continue;
        pushOrientedBoxXZ(
          markingAcc,
          lm.cx - origin.x,
          lmY,
          lm.cz - origin.z,
          lm.tx,
          lm.tz,
          lm.nx,
          lm.nz,
          lm.halfLen,
          0.018,
          lm.halfWidth
        );
      }
    }
  }

  // 7. CUL-DE-SAC 12m TURNAROUND BULBS
  for (const node of graph.nodes.values()) {
    if (node.kind !== 'cul_de_sac') continue;
    space.worldToChunk(node.x, node.z, tmpChunk);
    if (tmpChunk.cx !== cx || tmpChunk.cz !== cz) continue;

    const ncx = node.x - origin.x;
    const ncz = node.z - origin.z;
    const ny = node.elevation + 0.145;
    const innerR = 10.4;
    const outerR = 12.0;
    const segs = 14;
    for (let k = 0; k < segs; k++) {
      const a0 = (k / segs) * Math.PI * 2;
      const a1 = ((k + 1) / segs) * Math.PI * 2;
      const x0 = ncx + Math.cos(a0) * innerR;
      const z0 = ncz + Math.sin(a0) * innerR;
      const x1 = ncx + Math.cos(a1) * innerR;
      const z1 = ncz + Math.sin(a1) * innerR;
      pushUpwardTriangleXZ(patchAcc, ncx, ncz, 0.5, 0.5, x0, z0, 0, 1, x1, z1, 1, 1, ny);

      const ox0 = ncx + Math.cos(a0) * outerR;
      const oz0 = ncz + Math.sin(a0) * outerR;
      const ox1 = ncx + Math.cos(a1) * outerR;
      const oz1 = ncz + Math.sin(a1) * outerR;
      pushUpwardTriangleXZ(concreteAcc, x0, z0, 0, 0, ox0, oz0, 1, 0, x1, z1, 0, 1, ny + 0.16);
      pushUpwardTriangleXZ(concreteAcc, ox0, oz0, 1, 0, ox1, oz1, 1, 1, x1, z1, 0, 1, ny + 0.16);
    }
  }

  // 8. INTERCHANGE INFIELD GRASS TRIANGLES (REF 3 & REF 4)
  for (const ic of graph.interchanges) {
    for (const poly of ic.infields) {
      if (poly.length < 3) continue;
      const [p0, p1, p2] = poly;
      const icx = (p0.x + p1.x + p2.x) / 3;
      const icz = (p0.z + p1.z + p2.z) / 3;
      space.worldToChunk(icx, icz, tmpChunk);
      if (tmpChunk.cx !== cx || tmpChunk.cz !== cz) continue;

      pushUpwardTriangleXZ(
        infieldAcc,
        p0.x - origin.x,
        p0.z - origin.z,
        0,
        0,
        p1.x - origin.x,
        p1.z - origin.z,
        1,
        0,
        p2.x - origin.x,
        p2.z - origin.z,
        0.5,
        1,
        ic.baseElevation + 0.08
      );
    }
  }

  const allAccs: MeshAccumulator[] = [
    buckets.highway,
    buckets.arterial,
    buckets.collector,
    buckets.local,
    buckets.ramp,
    patchAcc,
    concreteAcc,
    goreAcc,
    markingAcc,
    infieldAcc,
    embankmentAcc,
    cushionAcc,
    gantrySteelAcc,
    gantrySignAcc,
    tunnelWallAcc,
    tunnelLightAcc,
    medianAcc,
  ];
  let meshIssues = 0;
  for (const acc of allAccs) {
    meshIssues += countMeshGeometryIssues(acc.positions, acc.indices, acc.normals);
  }

  return {
    buckets,
    patchAcc,
    concreteAcc,
    goreAcc,
    markingAcc,
    infieldAcc,
    embankmentAcc,
    cushionAcc,
    gantrySteelAcc,
    gantrySignAcc,
    tunnelWallAcc,
    tunnelLightAcc,
    medianAcc,
    lampTransforms,
    meshIssues,
  };
}

/**
 * Node-safe geometry integrity check across all generated road triangles in a chunk.
 */
export function measureChunkRoadMeshIssues(
  cx: number,
  cz: number,
  graph: RoadGraph,
  space: WorldSpace = worldSpace,
  sampleGroundY?: (wx: number, wz: number) => number
): number {
  const built = buildChunkRoadAccumulators(cx, cz, graph, space, sampleGroundY);
  return built ? built.meshIssues : 0;
}

/**
 * Builds merged per-chunk road, single-surface merge lanes, junction patches, embankments, bridges,
 * tunnels, retaining walls, medians, gores, infields, overhead exit gantries, cul-de-sac turnarounds, and street lamps.
 */
export function buildChunkRoadGroup(
  cx: number,
  cz: number,
  graph: RoadGraph,
  materials: RoadSharedMaterials,
  space: WorldSpace = worldSpace,
  sampleGroundY?: (wx: number, wz: number) => number
): { group: THREE.Group; geometries: THREE.BufferGeometry[]; meshIssues: number } | null {
  const built = buildChunkRoadAccumulators(cx, cz, graph, space, sampleGroundY);
  if (!built) return null;

  const group = new THREE.Group();
  const geometries: THREE.BufferGeometry[] = [];

  const attachBucket = (acc: MeshAccumulator, mat: THREE.Material, renderOrder = 0) => {
    const geo = finalizeGeometry(acc);
    if (!geo) return;
    geometries.push(geo);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.renderOrder = renderOrder;
    group.add(mesh);
  };

  attachBucket(built.buckets.highway, materials.highwayMat, 0);
  attachBucket(built.buckets.arterial, materials.arterialMat, 0);
  attachBucket(built.buckets.collector, materials.streetMat, 0);
  attachBucket(built.buckets.local, materials.streetMat, 0);
  attachBucket(built.buckets.ramp, materials.rampMat, 0);
  attachBucket(built.patchAcc, materials.patchMat, 1);
  attachBucket(built.goreAcc, materials.goreMat, 2);
  attachBucket(built.concreteAcc, materials.concreteMat, 3);
  attachBucket(built.markingAcc, materials.markingMat, 4);
  attachBucket(built.infieldAcc, materials.infieldMat, 0);
  attachBucket(built.embankmentAcc, materials.embankmentMat, 0);
  attachBucket(built.cushionAcc, materials.cushionMat, 5);
  attachBucket(built.gantrySteelAcc, materials.gantrySteelMat, 3);
  attachBucket(built.gantrySignAcc, materials.gantrySignMat, 4);
  attachBucket(built.tunnelWallAcc, materials.tunnelWallMat, 2);
  attachBucket(built.tunnelLightAcc, materials.tunnelLightMat, 4);
  attachBucket(built.medianAcc, materials.medianMat, 4);

  if (built.lampTransforms.length > 0) {
    const poles = new THREE.InstancedMesh(
      materials.poleGeo,
      materials.poleMat,
      built.lampTransforms.length
    );
    const heads = new THREE.InstancedMesh(
      materials.lampHeadGeo,
      materials.lampHeadMat,
      built.lampTransforms.length
    );
    const mat4 = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const euler = new THREE.Euler();
    const scale = new THREE.Vector3(1, 1, 1);

    for (let i = 0; i < built.lampTransforms.length; i++) {
      const t = built.lampTransforms[i];
      pos.set(t.x, t.y, t.z);
      euler.set(0, t.yaw, 0);
      quat.setFromEuler(euler);
      mat4.compose(pos, quat, scale);
      poles.setMatrixAt(i, mat4);

      pos.set(t.x, t.y + 7.45, t.z);
      mat4.compose(pos, quat, scale);
      heads.setMatrixAt(i, mat4);
    }
    poles.instanceMatrix.needsUpdate = true;
    heads.instanceMatrix.needsUpdate = true;
    group.add(poles, heads);
  }

  if (geometries.length === 0 && built.lampTransforms.length === 0) {
    return null;
  }

  return { group, geometries, meshIssues: built.meshIssues };
}

/**
 * Pure DOM-free builder producing continuous Global Road Corridor specs for every highway, ramp,
 * bridge, overpass, viaduct, and tunnel so zero chunk-border cuts can ever occur.
 */
export function buildGlobalCorridorSpecs(
  graph: RoadGraph,
  sampleGroundY?: (wx: number, wz: number) => number,
  edgeFilter?: (edge: RoadEdge) => boolean
): GlobalRoadCorridorSpec[] {
  const specs: GlobalRoadCorridorSpec[] = [];
  const alwaysTrue = () => true;

  for (const edge of graph.edges) {
    if (!isGlobalCorridorEdge(edge) || edge.samples.length < 2) continue;
    if (edgeFilter && !edgeFilter(edge)) continue;

    const centerX = (edge.minX + edge.maxX) * 0.5;
    const centerZ = (edge.minZ + edge.maxZ) * 0.5;
    const boundingRadius =
      Math.hypot((edge.maxX - edge.minX) * 0.5, (edge.maxZ - edge.minZ) * 0.5) + 45;

    const buckets: Record<RoadTier, MeshAccumulator> = {
      highway: createAcc(),
      arterial: createAcc(),
      collector: createAcc(),
      local: createAcc(),
      ramp: createAcc(),
    };
    const patchAcc = createAcc();
    const concreteAcc = createAcc();
    const goreAcc = createAcc();
    const markingAcc = createAcc();
    const embankmentAcc = createAcc();
    const cushionAcc = createAcc();
    const gantrySteelAcc = createAcc();
    const gantrySignAcc = createAcc();
    const tunnelWallAcc = createAcc();
    const tunnelLightAcc = createAcc();
    const medianAcc = createAcc();
    const lampTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];

    accumulateRoadEdgeGeometry(
      edge,
      centerX,
      centerZ,
      graph,
      {
        buckets,
        patchAcc,
        concreteAcc,
        goreAcc,
        markingAcc,
        embankmentAcc,
        cushionAcc,
        gantrySteelAcc,
        gantrySignAcc,
        tunnelWallAcc,
        tunnelLightAcc,
        medianAcc,
        lampTransforms,
      },
      alwaysTrue,
      alwaysTrue,
      sampleGroundY
    );

    const allAccs: MeshAccumulator[] = [
      buckets.highway,
      buckets.arterial,
      buckets.collector,
      buckets.local,
      buckets.ramp,
      patchAcc,
      concreteAcc,
      goreAcc,
      markingAcc,
      embankmentAcc,
      cushionAcc,
      gantrySteelAcc,
      gantrySignAcc,
      tunnelWallAcc,
      tunnelLightAcc,
      medianAcc,
    ];
    let meshIssues = 0;
    for (const acc of allAccs) {
      meshIssues += countMeshGeometryIssues(acc.positions, acc.indices, acc.normals);
    }

    specs.push({
      id: edge.id,
      centerX,
      centerZ,
      boundingRadius,
      tier: edge.tier,
      buckets,
      patchAcc,
      concreteAcc,
      goreAcc,
      markingAcc,
      embankmentAcc,
      cushionAcc,
      gantrySteelAcc,
      gantrySignAcc,
      tunnelWallAcc,
      tunnelLightAcc,
      medianAcc,
      lampTransforms,
      meshIssues,
    });
  }

  return specs;
}

/**
 * Node-safe geometry integrity check across ALL continuous global road corridor splines.
 */
export function measureGlobalRoadMeshIssues(
  graph: RoadGraph,
  sampleGroundY?: (wx: number, wz: number) => number
): number {
  const specs = buildGlobalCorridorSpecs(graph, sampleGroundY);
  let total = 0;
  for (const s of specs) {
    total += s.meshIssues;
  }
  return total;
}

/**
 * Builds Three.js Groups for every global corridor spline, localized at (centerX, centerZ)
 * for crisp floating-origin rendering and frustum/distance culling with zero chunk cuts.
 */
export function buildGlobalRoadMeshGroups(
  graph: RoadGraph,
  materials: RoadSharedMaterials,
  sampleGroundY?: (wx: number, wz: number) => number,
  edgeFilter?: (edge: RoadEdge) => boolean
): GlobalRoadMeshGroup[] {
  const specs = buildGlobalCorridorSpecs(graph, sampleGroundY, edgeFilter);
  const groups: GlobalRoadMeshGroup[] = [];

  for (const sp of specs) {
    const group = new THREE.Group();
    const geometries: THREE.BufferGeometry[] = [];

    const attachBucket = (acc: MeshAccumulator, mat: THREE.Material, renderOrder = 0) => {
      const geo = finalizeGeometry(acc);
      if (!geo) return;
      geometries.push(geo);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      mesh.renderOrder = renderOrder;
      group.add(mesh);
    };

    attachBucket(sp.buckets.highway, materials.highwayMat, 0);
    attachBucket(sp.buckets.arterial, materials.arterialMat, 0);
    attachBucket(sp.buckets.collector, materials.streetMat, 0);
    attachBucket(sp.buckets.local, materials.streetMat, 0);
    attachBucket(sp.buckets.ramp, materials.rampMat, 0);
    attachBucket(sp.patchAcc, materials.patchMat, 1);
    attachBucket(sp.goreAcc, materials.goreMat, 2);
    attachBucket(sp.concreteAcc, materials.concreteMat, 3);
    attachBucket(sp.markingAcc, materials.markingMat, 4);
    attachBucket(sp.embankmentAcc, materials.embankmentMat, 0);
    attachBucket(sp.cushionAcc, materials.cushionMat, 5);
    attachBucket(sp.gantrySteelAcc, materials.gantrySteelMat, 3);
    attachBucket(sp.gantrySignAcc, materials.gantrySignMat, 4);
    attachBucket(sp.tunnelWallAcc, materials.tunnelWallMat, 2);
    attachBucket(sp.tunnelLightAcc, materials.tunnelLightMat, 4);
    attachBucket(sp.medianAcc, materials.medianMat, 4);

    if (sp.lampTransforms.length > 0) {
      const poles = new THREE.InstancedMesh(
        materials.poleGeo,
        materials.poleMat,
        sp.lampTransforms.length
      );
      const heads = new THREE.InstancedMesh(
        materials.lampHeadGeo,
        materials.lampHeadMat,
        sp.lampTransforms.length
      );
      const mat4 = new THREE.Matrix4();
      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const euler = new THREE.Euler();
      const scale = new THREE.Vector3(1, 1, 1);

      for (let i = 0; i < sp.lampTransforms.length; i++) {
        const t = sp.lampTransforms[i];
        pos.set(t.x, t.y, t.z);
        euler.set(0, t.yaw, 0);
        quat.setFromEuler(euler);
        mat4.compose(pos, quat, scale);
        poles.setMatrixAt(i, mat4);

        pos.set(t.x, t.y + 7.45, t.z);
        mat4.compose(pos, quat, scale);
        heads.setMatrixAt(i, mat4);
      }
      poles.instanceMatrix.needsUpdate = true;
      heads.instanceMatrix.needsUpdate = true;
      group.add(poles, heads);
    }

    if (geometries.length > 0 || sp.lampTransforms.length > 0) {
      groups.push({
        id: sp.id,
        centerX: sp.centerX,
        centerZ: sp.centerZ,
        boundingRadius: sp.boundingRadius,
        tier: sp.tier,
        group,
        geometries,
        meshIssues: sp.meshIssues,
      });
    }
  }

  return groups;
}

