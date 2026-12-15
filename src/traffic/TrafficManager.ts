import * as THREE from 'three';
import { FEATURE_FLAGS, QualityPresetConfig, TRAFFIC_SIGNAL_CONFIG } from '../config/WorldConfig';
import { worldEvents } from '../core/EventBus';
import { worldSpace } from '../core/WorldSpace';
import { RoadGraph } from '../roads/RoadGraph';
import {
  PedSignalHeadSpec,
  SignalHeadSpec,
  StopSignSpec,
  evaluateIntersectionSignalTiming,
} from './TrafficSignalSystem';
import { SignalLightSpec, TrafficSimulation } from './TrafficSimulation';
import {
  PEDESTRIAN_COAT_HEX,
  TRAFFIC_PAINT_HEX,
  TrafficStats,
  TrafficVehicleKind,
} from './TrafficTypes';

interface ColoredBoxSpec {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  d: number;
  rgb: [number, number, number];
}

function mergeColoredBoxes(boxes: ColoredBoxSpec[]): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIdx = 0;
  const parts: Array<{ geo: THREE.BoxGeometry; rgb: [number, number, number] }> = [];

  for (const b of boxes) {
    const geo = new THREE.BoxGeometry(b.w, b.h, b.d);
    geo.translate(b.x, b.y, b.z);
    totalVerts += geo.getAttribute('position').count;
    totalIdx += geo.index ? geo.index.count : geo.getAttribute('position').count;
    parts.push({ geo, rgb: b.rgb });
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 3);
  const indices = new Uint32Array(totalIdx);

  let vOffset = 0;
  let iOffset = 0;
  for (const { geo, rgb } of parts) {
    const pos = geo.getAttribute('position');
    const norm = geo.getAttribute('normal');
    for (let i = 0; i < pos.count; i++) {
      positions[(vOffset + i) * 3] = pos.getX(i);
      positions[(vOffset + i) * 3 + 1] = pos.getY(i);
      positions[(vOffset + i) * 3 + 2] = pos.getZ(i);
      normals[(vOffset + i) * 3] = norm.getX(i);
      normals[(vOffset + i) * 3 + 1] = norm.getY(i);
      normals[(vOffset + i) * 3 + 2] = norm.getZ(i);
      colors[(vOffset + i) * 3] = rgb[0];
      colors[(vOffset + i) * 3 + 1] = rgb[1];
      colors[(vOffset + i) * 3 + 2] = rgb[2];
    }
    if (geo.index) {
      for (let i = 0; i < geo.index.count; i++) {
        indices[iOffset + i] = geo.index.getX(i) + vOffset;
      }
      iOffset += geo.index.count;
    }
    vOffset += pos.count;
    geo.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  return out;
}

function appendRotatedBox(
  target: { pos: number[]; norm: number[]; col: number[]; idx: number[]; vOff: number },
  cx: number,
  cy: number,
  cz: number,
  yawRad: number,
  lx: number,
  ly: number,
  lz: number,
  w: number,
  h: number,
  d: number,
  rgb: [number, number, number]
): void {
  const geo = new THREE.BoxGeometry(w, h, d);
  geo.translate(lx, ly, lz);
  if (Math.abs(yawRad) > 1e-4) geo.rotateY(yawRad);
  geo.translate(cx, cy, cz);

  const posAttr = geo.getAttribute('position');
  const normAttr = geo.getAttribute('normal');
  for (let i = 0; i < posAttr.count; i++) {
    target.pos.push(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
    target.norm.push(normAttr.getX(i), normAttr.getY(i), normAttr.getZ(i));
    target.col.push(rgb[0], rgb[1], rgb[2]);
  }
  if (geo.index) {
    for (let i = 0; i < geo.index.count; i++) {
      target.idx.push(geo.index.getX(i) + target.vOff);
    }
  }
  target.vOff += posAttr.count;
  geo.dispose();
}

/**
 * Draw Call 1: Builds one static merged world-space BufferGeometry containing all mast-arm poles,
 * collector signal poles, black housings, yellow-bordered backplates, visors, ped housings & stop signs.
 */
function buildStaticSignalStructureGeometry(
  heads: readonly SignalHeadSpec[],
  pedHeads: readonly PedSignalHeadSpec[],
  stopSigns: readonly StopSignSpec[]
): THREE.BufferGeometry | null {
  if (heads.length === 0 && pedHeads.length === 0 && stopSigns.length === 0) return null;

  const buf = { pos: [] as number[], norm: [] as number[], col: [] as number[], idx: [] as number[], vOff: 0 };
  const poleRgb: [number, number, number] = [0.35, 0.4, 0.46];
  const darkMetalRgb: [number, number, number] = [0.09, 0.11, 0.14];
  const yellowBorderRgb: [number, number, number] = [0.95, 0.78, 0.1];
  const stopRedRgb: [number, number, number] = [0.85, 0.14, 0.14];

  for (const h of heads) {
    if (h.kind === 'mast_arm') {
      const mastH = Math.min(6.0, Math.max(5.0, h.headY - h.poleY + 0.45));
      // Vertical curb post (5-6 m)
      appendRotatedBox(buf, h.poleX, h.poleY, h.poleZ, h.yawRad, 0, mastH * 0.5, 0, 0.26, mastH, 0.26, poleRgb);
      // Cantilevered horizontal mast arm spanning from pole to head center (0 deg tilt, rigid cross-section)
      const dx = h.headX - h.poleX;
      const dz = h.headZ - h.poleZ;
      const span = Math.hypot(dx, dz);
      if (span > 0.2) {
        const mx = (h.poleX + h.headX) * 0.5;
        const mz = (h.poleZ + h.headZ) * 0.5;
        const armYaw = Math.atan2(dx, dz);
        const armY = h.poleY + mastH - 0.12;
        appendRotatedBox(buf, mx, armY, mz, armYaw, 0, 0, 0, 0.2, 0.22, span + 0.7, poleRgb);
        appendRotatedBox(buf, h.poleX, armY - 0.08, h.poleZ, armYaw, 0, 0, 0, 0.3, 0.34, 0.45, poleRgb);
      }
    } else {
      const postH = h.headY - h.poleY + 0.35;
      appendRotatedBox(buf, h.poleX, h.poleY, h.poleZ, h.yawRad, 0, postH * 0.5, 0, 0.2, postH, 0.2, poleRgb);
    }

    // Yellow-bordered backplate & black vertical 3-aspect housing facing +Z local (`h.yawRad`)
    appendRotatedBox(buf, h.headX, h.headY, h.headZ, h.yawRad, 0, 0, -0.14, 0.56, 1.12, 0.04, yellowBorderRgb);
    appendRotatedBox(buf, h.headX, h.headY, h.headZ, h.yawRad, 0, 0, -0.02, 0.42, 0.96, 0.24, darkMetalRgb);
    // 3 sun visors (Red top, Amber middle, Green bottom)
    for (const ly of [0.28, 0.0, -0.28]) {
      appendRotatedBox(buf, h.headX, h.headY, h.headZ, h.yawRad, 0, ly + 0.12, 0.18, 0.26, 0.04, 0.22, darkMetalRgb);
    }
  }

  for (const ph of pedHeads) {
    // Pedestrian crosswalk signal housing + visor hood
    appendRotatedBox(buf, ph.x, ph.y, ph.z, ph.yawRad, 0, 0, -0.04, 0.3, 0.34, 0.2, darkMetalRgb);
    appendRotatedBox(buf, ph.x, ph.y, ph.z, ph.yawRad, 0, 0.15, 0.11, 0.26, 0.04, 0.14, darkMetalRgb);
  }

  for (const ss of stopSigns) {
    // Near-side stop sign post + red octagonal-look diamond plate
    const signH = TRAFFIC_SIGNAL_CONFIG.stopSignHeightMeters;
    appendRotatedBox(buf, ss.x, ss.y, ss.z, ss.yawRad, 0, signH * 0.5, 0, 0.1, signH, 0.1, poleRgb);
    appendRotatedBox(buf, ss.x, ss.y + signH - 0.15, ss.z, ss.yawRad, 0, 0, 0.07, 0.68, 0.68, 0.05, stopRedRgb);
    appendRotatedBox(buf, ss.x, ss.y + signH - 0.15, ss.z, ss.yawRad, 0, 0, 0.04, 0.74, 0.74, 0.04, [0.96, 0.96, 0.96]);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(buf.pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(buf.norm, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(buf.col, 3));
  geo.setIndex(buf.idx);
  return geo;
}

/**
 * Draw Call 2 shared geometry: unit 3-aspect vehicle lamp stack (slots 0=Red, 1=Amber, 2=Green)
 * plus pedestrian crosswalk lamps (slots 3=Walk, 4=Don't Walk), toggled cleanly in vertex shader.
 */
function buildSignalLampUnitGeometry(): THREE.BufferGeometry {
  const parts: Array<{ geo: THREE.BoxGeometry; slot: number }> = [
    // Vehicle 3-aspect vertical stack facing +Z
    { geo: new THREE.BoxGeometry(0.22, 0.22, 0.06).translate(0, 0.28, 0.12), slot: 0 },
    { geo: new THREE.BoxGeometry(0.22, 0.22, 0.06).translate(0, 0.0, 0.12), slot: 1 },
    { geo: new THREE.BoxGeometry(0.22, 0.22, 0.06).translate(0, -0.28, 0.12), slot: 2 },
    // Pedestrian crosswalk side-by-side icons facing +Z
    { geo: new THREE.BoxGeometry(0.11, 0.16, 0.05).translate(-0.065, 0, 0.08), slot: 3 },
    { geo: new THREE.BoxGeometry(0.11, 0.16, 0.05).translate(0.065, 0, 0.08), slot: 4 },
  ];

  let totalVerts = 0;
  let totalIdx = 0;
  for (const p of parts) {
    totalVerts += p.geo.getAttribute('position').count;
    totalIdx += p.geo.index ? p.geo.index.count : p.geo.getAttribute('position').count;
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const slots = new Float32Array(totalVerts);
  const indices = new Uint32Array(totalIdx);

  let vOff = 0;
  let iOff = 0;
  for (const { geo, slot } of parts) {
    const pos = geo.getAttribute('position');
    const norm = geo.getAttribute('normal');
    for (let i = 0; i < pos.count; i++) {
      positions[(vOff + i) * 3] = pos.getX(i);
      positions[(vOff + i) * 3 + 1] = pos.getY(i);
      positions[(vOff + i) * 3 + 2] = pos.getZ(i);
      normals[(vOff + i) * 3] = norm.getX(i);
      normals[(vOff + i) * 3 + 1] = norm.getY(i);
      normals[(vOff + i) * 3 + 2] = norm.getZ(i);
      slots[vOff + i] = slot;
    }
    if (geo.index) {
      for (let i = 0; i < geo.index.count; i++) {
        indices[iOff + i] = geo.index.getX(i) + vOff;
      }
      iOff += geo.index.count;
    }
    vOff += pos.count;
    geo.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setAttribute('aLampSlot', new THREE.BufferAttribute(slots, 1));
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  return out;
}

function createSignalGlowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
    g.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
    g.addColorStop(0.35, 'rgba(255, 255, 255, 0.52)');
    g.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 64);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function buildSedanGeometry(): THREE.BufferGeometry {
  return mergeColoredBoxes([
    { x: 0, y: 0.56, z: 0, w: 1.86, h: 0.62, d: 4.35, rgb: [1, 1, 1] },
    { x: 0, y: 1.12, z: -0.22, w: 1.58, h: 0.54, d: 2.1, rgb: [0.35, 0.45, 0.58] },
    { x: 0, y: 1.4, z: -0.24, w: 1.52, h: 0.08, d: 1.75, rgb: [0.95, 0.95, 0.95] },
    { x: -0.62, y: 0.62, z: 2.18, w: 0.36, h: 0.16, d: 0.06, rgb: [1.0, 0.98, 0.8] },
    { x: 0.62, y: 0.62, z: 2.18, w: 0.36, h: 0.16, d: 0.06, rgb: [1.0, 0.98, 0.8] },
    { x: -0.64, y: 0.65, z: -2.18, w: 0.4, h: 0.16, d: 0.06, rgb: [0.95, 0.22, 0.2] },
    { x: 0.64, y: 0.65, z: -2.18, w: 0.4, h: 0.16, d: 0.06, rgb: [0.95, 0.22, 0.2] },
    { x: -0.88, y: 0.32, z: 1.32, w: 0.24, h: 0.64, d: 0.64, rgb: [0.14, 0.16, 0.19] },
    { x: 0.88, y: 0.32, z: 1.32, w: 0.24, h: 0.64, d: 0.64, rgb: [0.14, 0.16, 0.19] },
    { x: -0.88, y: 0.32, z: -1.32, w: 0.24, h: 0.64, d: 0.64, rgb: [0.14, 0.16, 0.19] },
    { x: 0.88, y: 0.32, z: -1.32, w: 0.24, h: 0.64, d: 0.64, rgb: [0.14, 0.16, 0.19] },
  ]);
}

function buildSuvGeometry(): THREE.BufferGeometry {
  return mergeColoredBoxes([
    { x: 0, y: 0.68, z: 0, w: 2.02, h: 0.72, d: 4.7, rgb: [1, 1, 1] },
    { x: 0, y: 1.35, z: -0.35, w: 1.8, h: 0.66, d: 2.95, rgb: [0.35, 0.45, 0.58] },
    { x: 0, y: 1.7, z: -0.38, w: 1.74, h: 0.1, d: 2.65, rgb: [0.96, 0.96, 0.96] },
    { x: -0.68, y: 0.75, z: 2.36, w: 0.4, h: 0.18, d: 0.06, rgb: [1.0, 0.98, 0.8] },
    { x: 0.68, y: 0.75, z: 2.36, w: 0.4, h: 0.18, d: 0.06, rgb: [1.0, 0.98, 0.8] },
    { x: -0.7, y: 0.78, z: -2.36, w: 0.38, h: 0.22, d: 0.06, rgb: [0.95, 0.22, 0.2] },
    { x: 0.7, y: 0.78, z: -2.36, w: 0.38, h: 0.22, d: 0.06, rgb: [0.95, 0.22, 0.2] },
    { x: -0.96, y: 0.36, z: 1.48, w: 0.26, h: 0.72, d: 0.72, rgb: [0.14, 0.16, 0.19] },
    { x: 0.96, y: 0.36, z: 1.48, w: 0.26, h: 0.72, d: 0.72, rgb: [0.14, 0.16, 0.19] },
    { x: -0.96, y: 0.36, z: -1.48, w: 0.26, h: 0.72, d: 0.72, rgb: [0.14, 0.16, 0.19] },
    { x: 0.96, y: 0.36, z: -1.48, w: 0.26, h: 0.72, d: 0.72, rgb: [0.14, 0.16, 0.19] },
  ]);
}

function buildHeavyGeometry(): THREE.BufferGeometry {
  return mergeColoredBoxes([
    { x: 0, y: 1.45, z: 2.45, w: 2.26, h: 1.85, d: 2.1, rgb: [1, 1, 1] },
    { x: 0, y: 1.78, z: 3.51, w: 1.98, h: 0.74, d: 0.08, rgb: [0.32, 0.44, 0.56] },
    { x: 0, y: 1.82, z: -1.15, w: 2.34, h: 2.42, d: 4.95, rgb: [0.92, 0.94, 0.96] },
    { x: -0.78, y: 0.85, z: 3.51, w: 0.4, h: 0.2, d: 0.06, rgb: [1.0, 0.98, 0.8] },
    { x: 0.78, y: 0.85, z: 3.51, w: 0.4, h: 0.2, d: 0.06, rgb: [1.0, 0.98, 0.8] },
    { x: -0.82, y: 0.85, z: -3.64, w: 0.38, h: 0.22, d: 0.06, rgb: [0.95, 0.22, 0.2] },
    { x: 0.82, y: 0.85, z: -3.64, w: 0.38, h: 0.22, d: 0.06, rgb: [0.95, 0.22, 0.2] },
    { x: -1.08, y: 0.46, z: 2.55, w: 0.28, h: 0.92, d: 0.92, rgb: [0.14, 0.16, 0.19] },
    { x: 1.08, y: 0.46, z: 2.55, w: 0.28, h: 0.92, d: 0.92, rgb: [0.14, 0.16, 0.19] },
    { x: -1.08, y: 0.46, z: -0.95, w: 0.28, h: 0.92, d: 0.92, rgb: [0.14, 0.16, 0.19] },
    { x: 1.08, y: 0.46, z: -0.95, w: 0.28, h: 0.92, d: 0.92, rgb: [0.14, 0.16, 0.19] },
    { x: -1.08, y: 0.46, z: -2.45, w: 0.28, h: 0.92, d: 0.92, rgb: [0.14, 0.16, 0.19] },
    { x: 1.08, y: 0.46, z: -2.45, w: 0.28, h: 0.92, d: 0.92, rgb: [0.14, 0.16, 0.19] },
  ]);
}

function buildPedestrianGeometry(): THREE.BufferGeometry {
  return mergeColoredBoxes([
    { x: -0.11, y: 0.38, z: 0, w: 0.16, h: 0.76, d: 0.18, rgb: [0.22, 0.25, 0.3] },
    { x: 0.11, y: 0.38, z: 0, w: 0.16, h: 0.76, d: 0.18, rgb: [0.22, 0.25, 0.3] },
    { x: 0, y: 1.08, z: 0, w: 0.46, h: 0.66, d: 0.26, rgb: [1, 1, 1] },
    { x: 0, y: 1.58, z: 0, w: 0.28, h: 0.3, d: 0.28, rgb: [0.95, 0.84, 0.76] },
  ]);
}

/**
 * Instanced renderer + runtime controller for Phase 4 living traffic, sidewalk pedestrians,
 * and <=3 draw-call shader-driven traffic signals & stop signs.
 */
export class TrafficManager {
  readonly rootGroup = new THREE.Group();
  readonly sim: TrafficSimulation;

  private readonly vehicleMat: THREE.MeshStandardMaterial;
  private readonly pedMat: THREE.MeshStandardMaterial;
  private readonly legacySignalMat: THREE.MeshBasicMaterial;
  private readonly signalStructMat: THREE.MeshStandardMaterial;
  private readonly signalLampMat: THREE.MeshStandardMaterial;
  private readonly signalEmissiveUniform = { value: 1.35 };
  private readonly signalGlowTex: THREE.CanvasTexture;
  private readonly signalGlowGeo: THREE.PlaneGeometry;
  private readonly signalGlowMat: THREE.MeshBasicMaterial;

  private readonly sedanGeo: THREE.BufferGeometry;
  private readonly suvGeo: THREE.BufferGeometry;
  private readonly heavyGeo: THREE.BufferGeometry;
  private readonly pedGeo: THREE.BufferGeometry;
  private readonly legacySignalGeo: THREE.BoxGeometry;
  private readonly signalLampGeo: THREE.BufferGeometry;
  private readonly headlightConeGeo: THREE.PlaneGeometry;
  private readonly headlightConeTex: THREE.CanvasTexture;
  private readonly headlightConeMat: THREE.MeshBasicMaterial;

  private sedanMesh!: THREE.InstancedMesh;
  private suvMesh!: THREE.InstancedMesh;
  private heavyMesh!: THREE.InstancedMesh;
  private pedMesh!: THREE.InstancedMesh;
  private headlightConeMesh!: THREE.InstancedMesh;

  private legacySignalMesh: THREE.InstancedMesh | null = null;
  private legacySignalSpecs: readonly SignalLightSpec[] = [];

  // <= 3 draw calls total for full instanced traffic signal system
  private signalStructMesh: THREE.Mesh | null = null;
  private signalStructGeo: THREE.BufferGeometry | null = null;
  private signalLampMesh: THREE.InstancedMesh | null = null;
  private signalStateAttr: THREE.InstancedBufferAttribute | null = null;
  private signalGlowMesh: THREE.InstancedMesh | null = null;

  private duskFactor = 0;
  private frameCounter = 0;
  private lastPlayerX = 0;
  private lastPlayerZ = 0;

  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly tmpColor = new THREE.Color();
  private readonly tmpRender = { x: 0, y: 0, z: 0 };

  private unsubOrigin: (() => void) | null = null;

  constructor(
    scene: THREE.Scene,
    roadGraph: RoadGraph,
    quality: QualityPresetConfig,
    seed: number
  ) {
    this.rootGroup.name = 'TrafficWorldRoot';
    scene.add(this.rootGroup);

    this.sim = new TrafficSimulation(
      roadGraph,
      quality.maxTrafficVehicles,
      quality.maxPedestrians,
      seed
    );

    this.vehicleMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      roughness: 0.34,
      metalness: 0.45,
    });
    this.pedMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      roughness: 0.8,
      metalness: 0.05,
    });
    this.legacySignalMat = new THREE.MeshBasicMaterial({ color: '#ffffff' });

    this.signalStructMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      roughness: 0.48,
      metalness: 0.42,
    });

    this.signalLampMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.25,
      metalness: 0.1,
    });
    const emissiveU = this.signalEmissiveUniform;
    this.signalLampMat.onBeforeCompile = (shader) => {
      shader.uniforms.uSignalEmissive = emissiveU;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
attribute float aLampSlot;
attribute float aSignalState;
attribute float aHeadKind;
varying float vSignalLit;
varying vec3 vLampColor;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
float isPedVert = step(2.5, aLampSlot);
float isPedInst = step(0.5, aHeadKind);
if (abs(isPedVert - isPedInst) > 0.25) {
  transformed *= 0.0;
}
float mGreen = (abs(aLampSlot - 2.0) < 0.25 && abs(aSignalState - 0.0) < 0.25) ? 1.0 : 0.0;
float mAmber = (abs(aLampSlot - 1.0) < 0.25 && abs(aSignalState - 1.0) < 0.25) ? 1.0 : 0.0;
float mRed   = (abs(aLampSlot - 0.0) < 0.25 && abs(aSignalState - 2.0) < 0.25) ? 1.0 : 0.0;
float mPedW  = (abs(aLampSlot - 3.0) < 0.25 && abs(aSignalState - 0.0) < 0.25) ? 1.0 : 0.0;
float mPedS  = (abs(aLampSlot - 4.0) < 0.25 && abs(aSignalState - 0.0) > 0.25) ? 1.0 : 0.0;
vSignalLit = max(max(mGreen, mAmber), max(mRed, max(mPedW, mPedS)));
vLampColor = abs(aLampSlot - 0.0) < 0.25 ? vec3(1.0, 0.16, 0.14) :
             abs(aLampSlot - 1.0) < 0.25 ? vec3(1.0, 0.76, 0.10) :
             abs(aLampSlot - 2.0) < 0.25 ? vec3(0.14, 0.96, 0.44) :
             abs(aLampSlot - 3.0) < 0.25 ? vec3(0.88, 0.96, 1.0) :
                                           vec3(1.0, 0.36, 0.12);`
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform float uSignalEmissive;
varying float vSignalLit;
varying vec3 vLampColor;`
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
diffuseColor.rgb = mix(vLampColor * 0.16, vLampColor, vSignalLit);
totalEmissiveRadiance += vLampColor * (vSignalLit > 0.5 ? uSignalEmissive : 0.02);`
        );
    };

    this.signalGlowTex = createSignalGlowTexture();
    this.signalGlowGeo = new THREE.PlaneGeometry(1.5, 1.5);
    this.signalGlowMat = new THREE.MeshBasicMaterial({
      map: this.signalGlowTex,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    this.sedanGeo = buildSedanGeometry();
    this.suvGeo = buildSuvGeometry();
    this.heavyGeo = buildHeavyGeometry();
    this.pedGeo = buildPedestrianGeometry();
    this.legacySignalGeo = new THREE.BoxGeometry(0.65, 0.65, 0.65);
    this.signalLampGeo = buildSignalLampUnitGeometry();

    // Baked cone sprite for AI vehicle headlights (0 real lights on AI traffic)
    const hCanvas = document.createElement('canvas');
    hCanvas.width = 64;
    hCanvas.height = 64;
    const hCtx = hCanvas.getContext('2d');
    if (hCtx) {
      const grad = hCtx.createLinearGradient(32, 60, 32, 4);
      grad.addColorStop(0.0, 'rgba(255, 248, 210, 0.72)');
      grad.addColorStop(0.5, 'rgba(255, 244, 195, 0.28)');
      grad.addColorStop(1.0, 'rgba(255, 240, 180, 0.0)');
      hCtx.fillStyle = grad;
      hCtx.beginPath();
      hCtx.moveTo(26, 62);
      hCtx.lineTo(38, 62);
      hCtx.lineTo(60, 4);
      hCtx.lineTo(4, 4);
      hCtx.closePath();
      hCtx.fill();
    }
    this.headlightConeTex = new THREE.CanvasTexture(hCanvas);
    this.headlightConeTex.colorSpace = THREE.SRGBColorSpace;
    this.headlightConeMat = new THREE.MeshBasicMaterial({
      map: this.headlightConeTex,
      transparent: true,
      opacity: 0.48,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    this.headlightConeGeo = new THREE.PlaneGeometry(5.2, 11.5);
    this.headlightConeGeo.rotateX(-Math.PI / 2);
    this.headlightConeGeo.translate(0, 0, 7.6);

    this.rebuildInstancedMeshes(quality.maxTrafficVehicles, quality.maxPedestrians);
    this.rebuildSignalLights();

    this.unsubOrigin = worldEvents.on('originRecentered', () => {
      this.syncTransformsToGpu();
    });
  }

  private rebuildInstancedMeshes(maxVehicles: number, maxPedestrians: number): void {
    const oldMeshes = [
      this.sedanMesh,
      this.suvMesh,
      this.heavyMesh,
      this.pedMesh,
      this.headlightConeMesh,
    ];
    for (const m of oldMeshes) {
      if (m) {
        this.rootGroup.remove(m);
        m.dispose();
      }
    }

    const capVeh = Math.max(1, maxVehicles);
    const capPed = Math.max(1, maxPedestrians);

    this.sedanMesh = new THREE.InstancedMesh(this.sedanGeo, this.vehicleMat, capVeh);
    this.suvMesh = new THREE.InstancedMesh(this.suvGeo, this.vehicleMat, capVeh);
    this.heavyMesh = new THREE.InstancedMesh(this.heavyGeo, this.vehicleMat, capVeh);
    this.pedMesh = new THREE.InstancedMesh(this.pedGeo, this.pedMat, capPed);
    this.headlightConeMesh = new THREE.InstancedMesh(this.headlightConeGeo, this.headlightConeMat, capVeh);
    this.headlightConeMesh.frustumCulled = false;
    this.headlightConeMesh.count = 0;
    this.headlightConeMesh.visible = false;
    this.rootGroup.add(this.headlightConeMesh);

    for (const m of [this.sedanMesh, this.suvMesh, this.heavyMesh, this.pedMesh]) {
      m.frustumCulled = false;
      m.count = 0;
      m.castShadow = false;
      m.receiveShadow = true;
      this.rootGroup.add(m);
    }
  }

  private clearSignalMeshes(): void {
    if (this.legacySignalMesh) {
      this.rootGroup.remove(this.legacySignalMesh);
      this.legacySignalMesh.dispose();
      this.legacySignalMesh = null;
    }
    if (this.signalStructMesh) {
      this.rootGroup.remove(this.signalStructMesh);
      this.signalStructMesh = null;
    }
    if (this.signalStructGeo) {
      this.signalStructGeo.dispose();
      this.signalStructGeo = null;
    }
    if (this.signalLampMesh) {
      this.rootGroup.remove(this.signalLampMesh);
      this.signalLampMesh.dispose();
      this.signalLampMesh = null;
      this.signalStateAttr = null;
    }
    if (this.signalGlowMesh) {
      this.rootGroup.remove(this.signalGlowMesh);
      this.signalGlowMesh.dispose();
      this.signalGlowMesh = null;
    }
  }

  private rebuildSignalLights(): void {
    this.clearSignalMeshes();
    const net = this.sim.getControlNetwork();

    if (FEATURE_FLAGS.trafficLights && net.heads.length > 0) {
      try {
        // Draw Call 1: Merged poles, mast arms, backplates, housings, visors, stop signs
        this.signalStructGeo = buildStaticSignalStructureGeometry(net.heads, net.pedHeads, net.stopSigns);
        if (this.signalStructGeo) {
          this.signalStructMesh = new THREE.Mesh(this.signalStructGeo, this.signalStructMat);
          this.signalStructMesh.frustumCulled = false;
          this.signalStructMesh.castShadow = false;
          this.signalStructMesh.receiveShadow = true;
          worldSpace.worldToRender(0, 0, 0, this.tmpRender);
          this.signalStructMesh.position.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
          this.rootGroup.add(this.signalStructMesh);
        }

        // Draw Call 2: Instanced signal lamps (vehicle 3-aspect + pedestrian crosswalk heads)
        const totalLamps = net.heads.length + net.pedHeads.length;
        const lampInstGeo = this.signalLampGeo.clone();
        const stateArr = new Float32Array(totalLamps);
        const kindArr = new Float32Array(totalLamps);
        const stateAttr = new THREE.InstancedBufferAttribute(stateArr, 1);
        const kindAttr = new THREE.InstancedBufferAttribute(kindArr, 1);
        lampInstGeo.setAttribute('aSignalState', stateAttr);
        lampInstGeo.setAttribute('aHeadKind', kindAttr);
        this.signalStateAttr = stateAttr;

        const lampMesh = new THREE.InstancedMesh(lampInstGeo, this.signalLampMat, totalLamps);
        lampMesh.frustumCulled = false;
        lampMesh.castShadow = false;
        lampMesh.receiveShadow = false;

        for (let i = 0; i < net.heads.length; i++) {
          kindArr[i] = 0;
        }
        for (let i = 0; i < net.pedHeads.length; i++) {
          kindArr[net.heads.length + i] = 1;
        }
        kindAttr.needsUpdate = true;

        this.signalLampMesh = lampMesh;
        this.rootGroup.add(lampMesh);

        // Draw Call 3: Night additive glow sprites on active signal lamps
        const glowMesh = new THREE.InstancedMesh(this.signalGlowGeo, this.signalGlowMat, net.heads.length);
        glowMesh.frustumCulled = false;
        glowMesh.castShadow = false;
        glowMesh.receiveShadow = false;
        glowMesh.visible = false;
        this.signalGlowMesh = glowMesh;
        this.rootGroup.add(glowMesh);

        this.syncSignalTransforms();
        return;
      } catch (err) {
        console.warn('[TrafficManager] Instanced signal mesh fallback:', err);
        this.clearSignalMeshes();
      }
    }

    // Fallback: simple signal beacons
    this.legacySignalSpecs = this.sim.getSignalLights();
    if (this.legacySignalSpecs.length === 0) return;

    const mesh = new THREE.InstancedMesh(
      this.legacySignalGeo,
      this.legacySignalMat,
      this.legacySignalSpecs.length
    );
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    this.legacySignalMesh = mesh;
    this.rootGroup.add(mesh);
  }

  getSignalDrawCalls(): number {
    let calls = 0;
    if (this.signalStructMesh && this.signalStructMesh.visible) calls++;
    if (this.signalLampMesh && this.signalLampMesh.visible && this.signalLampMesh.count > 0) calls++;
    if (this.signalGlowMesh && this.signalGlowMesh.visible && this.signalGlowMesh.count > 0) calls++;
    if (this.legacySignalMesh && this.legacySignalMesh.visible) calls++;
    return calls;
  }

  setSpawnScope(scope: { centerX: number; centerZ: number; maxRadiusMeters: number } | null): void {
    this.sim.setSpawnScope(scope);
    this.rebuildSignalLights();
  }

  setGraph(
    roadGraph: RoadGraph,
    seed: number,
    spawnScope: { centerX: number; centerZ: number; maxRadiusMeters: number } | null = null
  ): void {
    this.sim.setSpawnScope(spawnScope);
    this.sim.setGraph(roadGraph, seed);
    this.rebuildSignalLights();
  }

  setQuality(quality: QualityPresetConfig): void {
    this.sim.setCaps(quality.maxTrafficVehicles, quality.maxPedestrians);
    this.rebuildInstancedMeshes(quality.maxTrafficVehicles, quality.maxPedestrians);
  }

  warmup(playerX: number, playerZ: number): void {
    this.lastPlayerX = playerX;
    this.lastPlayerZ = playerZ;
    for (let i = 0; i < 6; i++) {
      this.sim.step(0.05, playerX, playerZ);
    }
    this.syncTransformsToGpu();
  }

  update(dt: number, playerX: number, playerZ: number, duskFactor = 0): void {
    this.frameCounter++;
    this.duskFactor = duskFactor;
    this.lastPlayerX = playerX;
    this.lastPlayerZ = playerZ;
    this.signalEmissiveUniform.value = 1.2 + duskFactor * 1.9;
    this.sim.step(dt, playerX, playerZ);
    if (this.frameCounter % 2 === 0 || dt > 0.03) {
      this.syncTransformsToGpu();
    }
  }

  resolvePlayerVehicleCollision(
    wx: number,
    wz: number,
    playerY: number,
    playerRadius = 0.6
  ): { wx: number; wz: number } {
    let outX = wx;
    let outZ = wz;
    const vehicles = this.sim.getVehicles();
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (!v.active) continue;
      if (playerY > v.wy + 2.4 || playerY + 1.8 < v.wy) continue;
      const dx = outX - v.wx;
      const dz = outZ - v.wz;
      const minSep = (v.kind === TrafficVehicleKind.BUS || v.kind === TrafficVehicleKind.TRUCK ? 2.6 : 1.75) + playerRadius;
      const dSq = dx * dx + dz * dz;
      if (dSq > 0.0001 && dSq < minSep * minSep) {
        const d = Math.sqrt(dSq);
        const push = minSep - d;
        outX += (dx / d) * push;
        outZ += (dz / d) * push;
      }
    }
    return { wx: outX, wz: outZ };
  }

  private syncSignalTransforms(): void {
    const net = this.sim.getControlNetwork();
    const simTime = this.sim.getSimTimeSec();

    if (this.signalStructMesh) {
      worldSpace.worldToRender(0, 0, 0, this.tmpRender);
      this.signalStructMesh.position.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
    }

    if (this.signalLampMesh && this.signalStateAttr) {
      const stateArr = this.signalStateAttr.array as Float32Array;
      const showGlow = Boolean(this.signalGlowMesh && this.duskFactor > 0.12);
      if (this.signalGlowMesh) {
        this.signalGlowMesh.visible = showGlow;
        this.signalGlowMat.opacity = Math.min(0.68, this.duskFactor * 0.65);
      }

      this.tmpScale.set(1, 1, 1);
      for (let i = 0; i < net.heads.length; i++) {
        const h = net.heads[i];
        worldSpace.worldToRender(h.headX, h.headY, h.headZ, this.tmpRender);
        this.tmpPos.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
        this.tmpEuler.set(0, h.yawRad, 0, 'YXZ');
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
        this.signalLampMesh.setMatrixAt(i, this.tmpMat);

        const spec = net.intersectionMap.get(h.nodeId);
        const timing = spec ? evaluateIntersectionSignalTiming(spec, simTime) : null;
        const ph = timing ? (h.axis === 'A' ? timing.phaseA : timing.phaseB) : 'green';
        stateArr[i] = ph === 'green' ? 0.0 : ph === 'amber' ? 1.0 : 2.0;

        if (showGlow && this.signalGlowMesh) {
          const lyOff = ph === 'green' ? -0.28 : ph === 'amber' ? 0.0 : 0.28;
          this.tmpPos.set(
            this.tmpRender.x + h.faceX * 0.2,
            this.tmpRender.y + lyOff,
            this.tmpRender.z + h.faceZ * 0.2
          );
          this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
          this.signalGlowMesh.setMatrixAt(i, this.tmpMat);
          this.tmpColor.set(ph === 'green' ? '#22c55e' : ph === 'amber' ? '#facc15' : '#ef4444');
          this.signalGlowMesh.setColorAt(i, this.tmpColor);
        }
      }

      const pedOffset = net.heads.length;
      for (let i = 0; i < net.pedHeads.length; i++) {
        const ph = net.pedHeads[i];
        worldSpace.worldToRender(ph.x, ph.y, ph.z, this.tmpRender);
        this.tmpPos.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
        this.tmpEuler.set(0, ph.yawRad, 0, 'YXZ');
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
        this.signalLampMesh.setMatrixAt(pedOffset + i, this.tmpMat);

        const spec = net.intersectionMap.get(ph.nodeId);
        const timing = spec ? evaluateIntersectionSignalTiming(spec, simTime) : null;
        const pedState = timing ? (ph.axis === 'A' ? timing.pedA : timing.pedB) : 'walk';
        stateArr[pedOffset + i] = pedState === 'walk' ? 0.0 : 2.0;
      }

      this.signalLampMesh.count = net.heads.length + net.pedHeads.length;
      this.signalLampMesh.instanceMatrix.needsUpdate = true;
      this.signalStateAttr.needsUpdate = true;
      if (showGlow && this.signalGlowMesh) {
        this.signalGlowMesh.count = net.heads.length;
        this.signalGlowMesh.instanceMatrix.needsUpdate = true;
        if (this.signalGlowMesh.instanceColor) this.signalGlowMesh.instanceColor.needsUpdate = true;
      }
      return;
    }

    if (this.legacySignalMesh && this.legacySignalSpecs.length > 0) {
      const phaseA = this.sim.getAxisPhase('A');
      const phaseB = this.sim.getAxisPhase('B');
      this.tmpScale.set(1, 1, 1);
      this.tmpQuat.identity();

      for (let i = 0; i < this.legacySignalSpecs.length; i++) {
        const s = this.legacySignalSpecs[i];
        worldSpace.worldToRender(s.wx, s.wy, s.wz, this.tmpRender);
        this.tmpPos.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
        this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
        this.legacySignalMesh.setMatrixAt(i, this.tmpMat);

        const ph = s.axis === 'A' ? phaseA : phaseB;
        this.tmpColor.set(ph === 'green' ? '#22c55e' : ph === 'amber' ? '#facc15' : '#ef4444');
        this.legacySignalMesh.setColorAt(i, this.tmpColor);
      }
      this.legacySignalMesh.instanceMatrix.needsUpdate = true;
      if (this.legacySignalMesh.instanceColor) this.legacySignalMesh.instanceColor.needsUpdate = true;
    }
  }

  private syncTransformsToGpu(): void {
    const vehicles = this.sim.getVehicles();
    let sedanIdx = 0;
    let suvIdx = 0;
    let heavyIdx = 0;
    let coneIdx = 0;
    const showCones = this.duskFactor > 0.12;
    this.headlightConeMesh.visible = showCones;
    this.headlightConeMat.opacity = Math.min(0.45, this.duskFactor * 0.45);
    const maxConeDistSq = 240 * 240;

    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (!v.active) continue;

      worldSpace.worldToRender(v.wx, v.wy + 0.08, v.wz, this.tmpRender);
      this.tmpPos.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
      this.tmpEuler.set(v.pitchRad, v.yawRad, 0, 'YXZ');
      this.tmpQuat.setFromEuler(this.tmpEuler);

      let targetMesh: THREE.InstancedMesh;
      let idx: number;

      if (v.kind === TrafficVehicleKind.SUV) {
        this.tmpScale.set(1, 1, 1);
        targetMesh = this.suvMesh;
        idx = suvIdx++;
      } else if (v.kind === TrafficVehicleKind.TRUCK || v.kind === TrafficVehicleKind.BUS) {
        this.tmpScale.set(1, v.kind === TrafficVehicleKind.BUS ? 1.02 : 0.96, v.kind === TrafficVehicleKind.BUS ? 1.15 : 1.0);
        targetMesh = this.heavyMesh;
        idx = heavyIdx++;
      } else {
        const scale =
          v.kind === TrafficVehicleKind.COMPACT
            ? 0.9
            : v.kind === TrafficVehicleKind.SPORTS
              ? 1.02
              : 1.0;
        const heightScale = v.kind === TrafficVehicleKind.SPORTS ? 0.86 : 1.0;
        this.tmpScale.set(scale, heightScale, scale);
        targetMesh = this.sedanMesh;
        idx = sedanIdx++;
      }

      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      targetMesh.setMatrixAt(idx, this.tmpMat);
      this.tmpColor.set(TRAFFIC_PAINT_HEX[v.colorIdx % TRAFFIC_PAINT_HEX.length]);
      targetMesh.setColorAt(idx, this.tmpColor);

      if (showCones) {
        const dx = v.wx - this.lastPlayerX;
        const dz = v.wz - this.lastPlayerZ;
        if (dx * dx + dz * dz <= maxConeDistSq) {
          this.tmpPos.y = this.tmpRender.y + 0.07;
          this.tmpScale.set(1, 1, 1);
          this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
          this.headlightConeMesh.setMatrixAt(coneIdx++, this.tmpMat);
        }
      }
    }

    this.sedanMesh.count = sedanIdx;
    this.suvMesh.count = suvIdx;
    this.heavyMesh.count = heavyIdx;
    this.headlightConeMesh.count = coneIdx;
    this.sedanMesh.instanceMatrix.needsUpdate = true;
    this.suvMesh.instanceMatrix.needsUpdate = true;
    this.heavyMesh.instanceMatrix.needsUpdate = true;
    this.headlightConeMesh.instanceMatrix.needsUpdate = true;
    if (this.sedanMesh.instanceColor) this.sedanMesh.instanceColor.needsUpdate = true;
    if (this.suvMesh.instanceColor) this.suvMesh.instanceColor.needsUpdate = true;
    if (this.heavyMesh.instanceColor) this.heavyMesh.instanceColor.needsUpdate = true;

    const peds = this.sim.getPedestrians();
    let pedIdx = 0;
    for (let i = 0; i < peds.length; i++) {
      const p = peds[i];
      if (!p.active) continue;
      const bounce = Math.abs(Math.sin(p.stridePhase)) * 0.08;
      const lean = Math.sin(p.stridePhase) * 0.08;
      worldSpace.worldToRender(p.wx, p.wy + bounce, p.wz, this.tmpRender);
      this.tmpPos.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
      this.tmpEuler.set(0.05, p.yawRad, lean, 'YXZ');
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.tmpScale.set(1, 1, 1);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);

      this.pedMesh.setMatrixAt(pedIdx, this.tmpMat);
      this.tmpColor.set(PEDESTRIAN_COAT_HEX[p.colorIdx % PEDESTRIAN_COAT_HEX.length]);
      this.pedMesh.setColorAt(pedIdx, this.tmpColor);
      pedIdx++;
    }
    this.pedMesh.count = pedIdx;
    this.pedMesh.instanceMatrix.needsUpdate = true;
    if (this.pedMesh.instanceColor) this.pedMesh.instanceColor.needsUpdate = true;

    this.syncSignalTransforms();
  }

  getStats(): TrafficStats {
    return this.sim.getStats();
  }

  dispose(): void {
    this.unsubOrigin?.();
    this.clearSignalMeshes();
    this.sedanMesh.dispose();
    this.suvMesh.dispose();
    this.heavyMesh.dispose();
    this.pedMesh.dispose();
    this.headlightConeMesh.dispose();
    this.sedanGeo.dispose();
    this.suvGeo.dispose();
    this.heavyGeo.dispose();
    this.pedGeo.dispose();
    this.legacySignalGeo.dispose();
    this.signalLampGeo.dispose();
    this.signalGlowGeo.dispose();
    this.signalGlowTex.dispose();
    this.signalGlowMat.dispose();
    this.headlightConeGeo.dispose();
    this.headlightConeTex.dispose();
    this.headlightConeMat.dispose();
    this.vehicleMat.dispose();
    this.pedMat.dispose();
    this.legacySignalMat.dispose();
    this.signalStructMat.dispose();
    this.signalLampMat.dispose();
  }
}
