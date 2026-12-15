/**
 * Deterministic seeded PRNG, 2D noise, fBm, ridged noise, and geometry distance helpers.
 * Pure TypeScript with zero DOM/Three.js dependencies so it runs identically in Workers & Node tests.
 */

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hash2D(ix: number, iz: number, seed: number): number {
  let h = Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041);
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0 || 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
}

function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/**
 * Deterministic 2D gradient-style noise returning values in [-1, 1].
 */
export function noise2D(x: number, z: number, seed: number): number {
  const x0 = Math.floor(x);
  const z0 = Math.floor(z);
  const fx = x - x0;
  const fz = z - z0;

  const u = fade(fx);
  const v = fade(fz);

  const grad = (ix: number, iz: number, dx: number, dz: number): number => {
    const angle = hash2D(ix, iz, seed) * Math.PI * 2;
    return Math.cos(angle) * dx + Math.sin(angle) * dz;
  };

  const n00 = grad(x0, z0, fx, fz);
  const n10 = grad(x0 + 1, z0, fx - 1, fz);
  const n01 = grad(x0, z0 + 1, fx, fz - 1);
  const n11 = grad(x0 + 1, z0 + 1, fx - 1, fz - 1);

  const nx0 = lerp(n00, n10, u);
  const nx1 = lerp(n01, n11, u);
  return clamp(lerp(nx0, nx1, v) * 1.414, -1, 1);
}

export function fbm2D(
  x: number,
  z: number,
  seed: number,
  octaves = 4,
  lacunarity = 2.02,
  gain = 0.5
): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += noise2D(x * freq, z * freq, seed + i * 1013) * amp;
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? sum / norm : 0;
}

export function ridged2D(
  x: number,
  z: number,
  seed: number,
  octaves = 4,
  lacunarity = 2.08,
  gain = 0.52
): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let weight = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    let signal = 1 - Math.abs(noise2D(x * freq, z * freq, seed + i * 1997));
    signal = signal * signal * weight;
    weight = clamp(signal * 1.8, 0.15, 1.0);
    sum += signal * amp;
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? sum / norm : 0;
}

export interface Point2D {
  x: number;
  z: number;
}

export function dist2D(ax: number, az: number, bx: number, bz: number): number {
  return Math.hypot(ax - bx, az - bz);
}

export function distToSegment2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number
): { dist: number; t: number; closestX: number; closestZ: number } {
  const vx = bx - ax;
  const vz = bz - az;
  const lenSq = vx * vx + vz * vz;
  if (lenSq < 1e-8) {
    return { dist: Math.hypot(px - ax, pz - az), t: 0, closestX: ax, closestZ: az };
  }
  const t = clamp(((px - ax) * vx + (pz - az) * vz) / lenSq, 0, 1);
  const cx = ax + vx * t;
  const cz = az + vz * t;
  return { dist: Math.hypot(px - cx, pz - cz), t, closestX: cx, closestZ: cz };
}

export function distToPolyline2D(
  px: number,
  pz: number,
  points: readonly Point2D[]
): { dist: number; segIndex: number; t: number; closestX: number; closestZ: number } {
  let bestDist = Infinity;
  let bestSeg = 0;
  let bestT = 0;
  let bestX = 0;
  let bestZ = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const hit = distToSegment2D(px, pz, a.x, a.z, b.x, b.z);
    if (hit.dist < bestDist) {
      bestDist = hit.dist;
      bestSeg = i;
      bestT = hit.t;
      bestX = hit.closestX;
      bestZ = hit.closestZ;
    }
  }
  return { dist: bestDist, segIndex: bestSeg, t: bestT, closestX: bestX, closestZ: bestZ };
}

/**
 * Signed distance to an oriented rectangle centered at (cx, cz) with heading angle `angleRad`,
 * halfLength along forward vector, halfWidth along perpendicular right vector.
 */
export function sdOrientedBox2D(
  px: number,
  pz: number,
  cx: number,
  cz: number,
  angleRad: number,
  halfLength: number,
  halfWidth: number
): number {
  const dx = px - cx;
  const dz = pz - cz;
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const localL = dx * cosA + dz * sinA;
  const localW = -dx * sinA + dz * cosA;
  const qx = Math.abs(localL) - halfLength;
  const qz = Math.abs(localW) - halfWidth;
  return Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0);
}
