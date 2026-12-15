import * as THREE from 'three';
import { worldEvents } from '../core/EventBus';
import { worldSpace } from '../core/WorldSpace';
import { RoadGraph } from '../roads/RoadGraph';
import { RegionPlan } from '../world/RegionPlan';
import { BUILDING_PALETTE_HEX, SkylineLandmarkSpec } from './BuildingTypes';
import { collectSkylineLandmarkSpecs } from './LotPlanner';

interface MountainImpostorSpec {
  wx: number;
  wy: number;
  wz: number;
  radius: number;
  height: number;
  cx: number;
  cz: number;
}

/**
 * Single-draw-call InstancedMeshes rendering distant city skyline towers/landmarks AND distant
 * mountain ridge peaks beyond the loaded chunk ring. Automatically hides any impostor whose
 * owning 128 m chunk is currently loaded so there is zero overlap or Z-fighting.
 */
export class SkylineImpostors {
  private readonly scene: THREE.Scene;
  private geometry: THREE.BufferGeometry | null = null;
  private material: THREE.MeshStandardMaterial | null = null;
  private mountainGeometry: THREE.BufferGeometry | null = null;
  private mountainMaterial: THREE.MeshStandardMaterial | null = null;
  private facadeTex: THREE.CanvasTexture | null = null;
  private mesh: THREE.InstancedMesh | null = null;
  private mountainMesh: THREE.InstancedMesh | null = null;
  private specs: SkylineLandmarkSpec[] = [];
  private mountainSpecs: MountainImpostorSpec[] = [];
  private loadedChunkKeys = new Set<string>();

  private readonly tmpMatrix = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpColor = new THREE.Color();
  private readonly tmpRenderPos = { x: 0, y: 0, z: 0 };

  private unsubOrigin: (() => void) | null = null;
  private unsubLoaded: (() => void) | null = null;
  private unsubUnloaded: (() => void) | null = null;

  constructor(scene: THREE.Scene, plan: RegionPlan, roadGraph: RoadGraph) {
    this.scene = scene;
    if (roadGraph.edges.length > 0) {
      this.rebuild(plan, roadGraph);
    }

    this.unsubOrigin = worldEvents.on('originRecentered', () => this.syncAllMatrices());
    this.unsubLoaded = worldEvents.on('chunkLoaded', ({ cx, cz }) => {
      this.loadedChunkKeys.add(worldSpace.chunkKey(cx, cz));
      this.syncVisibilityByChunks();
    });
    this.unsubUnloaded = worldEvents.on('chunkUnloaded', ({ cx, cz }) => {
      this.loadedChunkKeys.delete(worldSpace.chunkKey(cx, cz));
      this.syncVisibilityByChunks();
    });
  }

  private ensureAssets(): void {
    if (this.geometry && this.material && this.mountainGeometry && this.mountainMaterial && this.facadeTex) return;
    this.geometry = createSteppedImpostorGeometry();
    this.mountainGeometry = new THREE.ConeGeometry(1.0, 1.0, 7);
    this.mountainGeometry.translate(0, 0.5, 0);

    this.facadeTex = createImpostorFacadeAtlas();
    this.material = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: this.facadeTex,
      emissive: '#ffd58a',
      emissiveMap: this.facadeTex,
      emissiveIntensity: 0.08,
      roughness: 0.45,
      metalness: 0.35,
    });
    this.mountainMaterial = new THREE.MeshStandardMaterial({
      color: '#6b7e76',
      roughness: 0.92,
      metalness: 0.02,
      flatShading: true,
    });
  }

  rebuild(plan: RegionPlan, roadGraph: RoadGraph): void {
    this.ensureAssets();
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.dispose();
      this.mesh = null;
    }
    if (this.mountainMesh) {
      this.scene.remove(this.mountainMesh);
      this.mountainMesh.dispose();
      this.mountainMesh = null;
    }

    this.loadedChunkKeys.clear();
    this.specs = collectSkylineLandmarkSpecs(plan, roadGraph, worldSpace);
    if (this.specs.length > 0 && this.geometry && this.material) {
      const inst = new THREE.InstancedMesh(this.geometry, this.material, this.specs.length);
      inst.name = 'SkylineImpostors';
      inst.frustumCulled = false;
      inst.castShadow = false;
      inst.receiveShadow = false;

      for (let i = 0; i < this.specs.length; i++) {
        const hex = BUILDING_PALETTE_HEX[this.specs[i].colorIdx % BUILDING_PALETTE_HEX.length];
        this.tmpColor.set(hex);
        inst.setColorAt(i, this.tmpColor);
      }
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;

      this.mesh = inst;
      this.scene.add(inst);
    }

    this.mountainSpecs = [];
    const tmpC = { cx: 0, cz: 0 };
    for (const mr of plan.mountainRanges) {
      for (let i = 0; i < mr.spine.length; i++) {
        const pt = mr.spine[i];
        worldSpace.worldToChunk(pt.x, pt.z, tmpC);
        this.mountainSpecs.push({
          wx: pt.x,
          wy: 14,
          wz: pt.z,
          radius: mr.halfWidth * 0.65,
          height: mr.peakHeight * 0.78,
          cx: tmpC.cx,
          cz: tmpC.cz,
        });
      }
    }
    if (this.mountainSpecs.length > 0 && this.mountainGeometry && this.mountainMaterial) {
      const mInst = new THREE.InstancedMesh(
        this.mountainGeometry,
        this.mountainMaterial,
        this.mountainSpecs.length
      );
      mInst.name = 'MountainImpostors';
      mInst.frustumCulled = false;
      mInst.castShadow = false;
      mInst.receiveShadow = false;
      this.mountainMesh = mInst;
      this.scene.add(mInst);
    }

    this.syncAllMatrices();
  }

  private syncAllMatrices(): void {
    if (this.mesh) {
      for (let i = 0; i < this.specs.length; i++) {
        this.writeSpecMatrix(i);
      }
      this.mesh.instanceMatrix.needsUpdate = true;
    }
    if (this.mountainMesh) {
      for (let i = 0; i < this.mountainSpecs.length; i++) {
        this.writeMountainMatrix(i);
      }
      this.mountainMesh.instanceMatrix.needsUpdate = true;
    }
  }

  private syncVisibilityByChunks(): void {
    this.syncAllMatrices();
  }

  private writeSpecMatrix(index: number): void {
    if (!this.mesh) return;
    const s = this.specs[index];
    const chunkLoaded = this.loadedChunkKeys.has(worldSpace.chunkKey(s.cx, s.cz));
    if (chunkLoaded) {
      this.tmpPos.set(0, -1000, 0);
      this.tmpScale.set(0, 0, 0);
      this.tmpQuat.identity();
      this.tmpMatrix.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.mesh.setMatrixAt(index, this.tmpMatrix);
      return;
    }

    worldSpace.worldToRender(s.wx, s.wy - 1.0, s.wz, this.tmpRenderPos);
    this.tmpPos.set(this.tmpRenderPos.x, this.tmpRenderPos.y, this.tmpRenderPos.z);
    this.tmpEuler.set(0, s.yawRad, 0);
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.tmpScale.set(s.width * 0.88, s.height + 1.0, s.depth * 0.88);
    this.tmpMatrix.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
    this.mesh.setMatrixAt(index, this.tmpMatrix);
  }

  private writeMountainMatrix(index: number): void {
    if (!this.mountainMesh) return;
    const m = this.mountainSpecs[index];
    // Hide mountain peak impostor if center or immediate neighbor chunk is loaded
    let anyLoaded = false;
    for (let dz = -2; dz <= 2 && !anyLoaded; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (this.loadedChunkKeys.has(worldSpace.chunkKey(m.cx + dx, m.cz + dz))) {
          anyLoaded = true;
          break;
        }
      }
    }
    if (anyLoaded) {
      this.tmpPos.set(0, -1000, 0);
      this.tmpScale.set(0, 0, 0);
      this.tmpQuat.identity();
      this.tmpMatrix.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.mountainMesh.setMatrixAt(index, this.tmpMatrix);
      return;
    }
    worldSpace.worldToRender(m.wx, m.wy, m.wz, this.tmpRenderPos);
    this.tmpPos.set(this.tmpRenderPos.x, this.tmpRenderPos.y, this.tmpRenderPos.z);
    this.tmpQuat.identity();
    this.tmpScale.set(m.radius, m.height, m.radius);
    this.tmpMatrix.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
    this.mountainMesh.setMatrixAt(index, this.tmpMatrix);
  }

  setDuskFactor(duskFactor: number): void {
    if (this.material) {
      this.material.emissiveIntensity = 0.08 + duskFactor * 0.65;
    }
  }

  dispose(): void {
    this.unsubOrigin?.();
    this.unsubLoaded?.();
    this.unsubUnloaded?.();
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.dispose();
      this.mesh = null;
    }
    if (this.mountainMesh) {
      this.scene.remove(this.mountainMesh);
      this.mountainMesh.dispose();
      this.mountainMesh = null;
    }
    this.geometry?.dispose();
    this.material?.dispose();
    this.facadeTex?.dispose();
    this.mountainGeometry?.dispose();
    this.mountainMaterial?.dispose();
  }
}

function createImpostorFacadeAtlas(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#364152';
    ctx.fillRect(0, 0, 128, 128);
    for (let y = 4; y < 124; y += 8) {
      for (let x = 4; x < 124; x += 8) {
        const lit = ((x * 13 + y * 29) % 11) > 2;
        ctx.fillStyle = lit ? '#e2c98d' : '#1e293b';
        ctx.fillRect(x, y, 5, 5);
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createSteppedImpostorGeometry(): THREE.BufferGeometry {
  const parts: Array<{ sx: number; sy: number; sz: number; cy: number }> = [
    { sx: 1.04, sy: 0.14, sz: 1.04, cy: 0.07 },
    { sx: 0.88, sy: 0.58, sz: 0.88, cy: 0.43 },
    { sx: 0.66, sy: 0.22, sz: 0.66, cy: 0.83 },
    { sx: 0.38, sy: 0.06, sz: 0.38, cy: 0.97 },
  ];

  const boxes = parts.map((p) => {
    const g = new THREE.BoxGeometry(p.sx, p.sy, p.sz);
    g.translate(0, p.cy, 0);
    return g;
  });

  let totalVerts = 0;
  let totalIdx = 0;
  for (const b of boxes) {
    totalVerts += b.getAttribute('position').count;
    totalIdx += b.index ? b.index.count : b.getAttribute('position').count;
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices = new Uint32Array(totalIdx);

  let vOff = 0;
  let iOff = 0;
  for (const b of boxes) {
    const pos = b.getAttribute('position');
    const norm = b.getAttribute('normal');
    const uv = b.getAttribute('uv');
    for (let i = 0; i < pos.count; i++) {
      positions[(vOff + i) * 3] = pos.getX(i);
      positions[(vOff + i) * 3 + 1] = pos.getY(i);
      positions[(vOff + i) * 3 + 2] = pos.getZ(i);
      normals[(vOff + i) * 3] = norm.getX(i);
      normals[(vOff + i) * 3 + 1] = norm.getY(i);
      normals[(vOff + i) * 3 + 2] = norm.getZ(i);
      uvs[(vOff + i) * 2] = uv.getX(i);
      uvs[(vOff + i) * 2 + 1] = uv.getY(i) * 2.0;
    }
    if (b.index) {
      for (let i = 0; i < b.index.count; i++) {
        indices[iOff + i] = b.index.getX(i) + vOff;
      }
      iOff += b.index.count;
    }
    vOff += pos.count;
    b.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  return merged;
}
