import * as THREE from 'three';
import { QualityPresetId } from '../config/WorldConfig';
import { worldEvents } from '../core/EventBus';
import { worldSpace } from '../core/WorldSpace';
import {
  PlannedStreetLight,
  STREET_LIGHT_STYLE_CONFIG,
  StreetLightStyleId,
} from './StreetLightPlanner';

const ALL_STYLES: StreetLightStyleId[] = [
  'freeway_double',
  'arterial_single',
  'local_lantern',
  'cbd_decorative',
  'tunnel_strip',
  'bridge_parapet',
  'high_mast',
  'promenade',
];

function createRadialGlowTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(size * 0.5, size * 0.5, 1, size * 0.5, size * 0.5, size * 0.5);
    grad.addColorStop(0.0, 'rgba(255,255,255,1.0)');
    grad.addColorStop(0.28, 'rgba(255,244,214,0.65)');
    grad.addColorStop(0.65, 'rgba(255,220,160,0.18)');
    grad.addColorStop(1.0, 'rgba(255,200,120,0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

interface StyleBatchMeshes {
  style: StreetLightStyleId;
  lights: PlannedStreetLight[];
  poleInst: THREE.InstancedMesh | null;
  armInst: THREE.InstancedMesh | null;
  bulbInst: THREE.InstancedMesh;
  bulbMat: THREE.MeshStandardMaterial;
  haloInst: THREE.InstancedMesh;
  poolInst: THREE.InstancedMesh;
}

/**
 * Instanced renderer for all 8 street light styles across the 24 km island,
 * keeping total draw calls compact (<= 28) plus pooled dynamic PointLights around player.
 */
export class StreetLightRenderer {
  readonly group = new THREE.Group();
  private readonly batches: StyleBatchMeshes[] = [];
  private readonly pointLights: THREE.PointLight[] = [];
  private allLights: PlannedStreetLight[] = [];

  private readonly poleGeos: THREE.BufferGeometry[] = [];
  private readonly poleMats: THREE.Material[] = [];
  private readonly glowTex: THREE.CanvasTexture;
  private readonly haloMat: THREE.MeshBasicMaterial;
  private readonly poolMat: THREE.MeshBasicMaterial;

  private readonly originUnsub: () => void;
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpColor = new THREE.Color();
  private readonly tmpRender = { x: 0, y: 0, z: 0 };
  private lastDuskBucket = -1;
  private lastCamYawBucket = -999;
  private lastAnchorX = 1e9;
  private lastAnchorZ = 1e9;
  private frameCounter = 0;
  private activePointLightCount = 0;
  private readonly nearestIdx: number[] = [];
  private readonly nearestDist: number[] = [];

  constructor(scene: THREE.Scene) {
    this.group.name = 'StreetLightRenderer';
    this.glowTex = createRadialGlowTexture();
    this.haloMat = new THREE.MeshBasicMaterial({
      map: this.glowTex,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.poolMat = new THREE.MeshBasicMaterial({
      map: this.glowTex,
      transparent: true,
      opacity: 0.4,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });

    // Fixed 4-lamp PointLight pool: keep visible=true permanently so Three.js never recompiles shaders at runtime
    for (let i = 0; i < 4; i++) {
      const pl = new THREE.PointLight(0xffe1aa, 0, 48, 1.6);
      pl.castShadow = false;
      pl.visible = true;
      this.group.add(pl);
      this.pointLights.push(pl);
    }

    this.originUnsub = worldEvents.on('originRecentered', () => {
      this.syncFloatingOrigin();
    });

    scene.add(this.group);
  }

  getActivePointLightCount(): number {
    return this.activePointLightCount;
  }

  rebuild(lights: PlannedStreetLight[]): void {
    this.clearBatches();
    this.allLights = lights;
    this.lastDuskBucket = -1;
    this.lastCamYawBucket = -999;
    this.lastAnchorX = 1e9;
    this.lastAnchorZ = 1e9;

    const byStyle = new Map<StreetLightStyleId, PlannedStreetLight[]>();
    for (const s of ALL_STYLES) byStyle.set(s, []);
    for (const l of lights) {
      byStyle.get(l.style)?.push(l);
    }

    const origin = worldSpace.getOrigin();

    for (const style of ALL_STYLES) {
      const list = byStyle.get(style) ?? [];
      if (list.length === 0) continue;

      const spec = STREET_LIGHT_STYLE_CONFIG[style];
      const count = list.length;

      let poleInst: THREE.InstancedMesh | null = null;
      let armInst: THREE.InstancedMesh | null = null;

      const poleMat = new THREE.MeshStandardMaterial({
        color: spec.poleColorHex,
        roughness: 0.55,
        metalness: 0.45,
      });
      this.poleMats.push(poleMat);

      if (!spec.ceilingMounted) {
        const poleGeo = new THREE.CylinderGeometry(
          spec.poleRadiusMeters * 0.72,
          spec.poleRadiusMeters,
          spec.heightMeters,
          style === 'high_mast' ? 8 : 6
        );
        poleGeo.translate(0, spec.heightMeters * 0.5, 0);
        this.poleGeos.push(poleGeo);
        poleInst = new THREE.InstancedMesh(poleGeo, poleMat, count);
        poleInst.frustumCulled = false;
        poleInst.castShadow = false;
        this.group.add(poleInst);
      }

      if (spec.armLengthMeters > 0.1) {
        let armGeo: THREE.BufferGeometry;
        if (spec.ceilingMounted) {
          armGeo = new THREE.BoxGeometry(spec.armLengthMeters, 0.18, 0.46);
        } else if (style === 'freeway_double' || style === 'high_mast') {
          armGeo = new THREE.BoxGeometry(spec.armLengthMeters * 2, 0.16, 0.22);
        } else {
          armGeo = new THREE.BoxGeometry(spec.armLengthMeters, 0.14, 0.18);
          armGeo.translate(spec.armLengthMeters * 0.42, 0, 0);
        }
        this.poleGeos.push(armGeo);
        armInst = new THREE.InstancedMesh(armGeo, poleMat, count);
        armInst.frustumCulled = false;
        armInst.castShadow = false;
        this.group.add(armInst);
      }

      const bulbGeo =
        style === 'tunnel_strip'
          ? new THREE.BoxGeometry(spec.armLengthMeters * 0.92, 0.18, 0.36)
          : style === 'high_mast'
            ? new THREE.CylinderGeometry(spec.bulbRadiusMeters * 1.4, spec.bulbRadiusMeters * 1.6, 0.55, 8)
            : style === 'local_lantern' || style === 'cbd_decorative' || style === 'promenade'
              ? new THREE.SphereGeometry(spec.bulbRadiusMeters, 8, 6)
              : new THREE.BoxGeometry(spec.bulbRadiusMeters * 2.1, 0.18, spec.bulbRadiusMeters * 1.15);
      this.poleGeos.push(bulbGeo);

      const bulbMat = new THREE.MeshStandardMaterial({
        color: spec.bulbColorHex,
        emissive: new THREE.Color(spec.bulbColorHex),
        emissiveIntensity: 0.2,
        roughness: 0.25,
        metalness: 0.1,
      });
      this.poleMats.push(bulbMat);

      const bulbCount = spec.doubleArm ? count * 2 : count;
      const bulbInst = new THREE.InstancedMesh(bulbGeo, bulbMat, bulbCount);
      bulbInst.frustumCulled = false;
      bulbInst.castShadow = false;
      this.group.add(bulbInst);

      const haloGeo = new THREE.PlaneGeometry(spec.haloScaleMeters, spec.haloScaleMeters);
      this.poleGeos.push(haloGeo);
      const haloInst = new THREE.InstancedMesh(haloGeo, this.haloMat, bulbCount);
      haloInst.frustumCulled = false;
      haloInst.castShadow = false;
      this.group.add(haloInst);

      const poolGeo = new THREE.PlaneGeometry(spec.poolRadiusMeters * 2, spec.poolRadiusMeters * 2);
      poolGeo.rotateX(-Math.PI / 2);
      this.poleGeos.push(poolGeo);
      const poolInst = new THREE.InstancedMesh(poolGeo, this.poolMat, count);
      poolInst.frustumCulled = false;
      poolInst.castShadow = false;
      this.group.add(poolInst);

      for (let i = 0; i < count; i++) {
        const l = list[i];
        const rx = l.x - origin.x;
        const ry = l.y - origin.y;
        const rz = l.z - origin.z;

        const armYaw = Math.atan2(-l.armDirZ, l.armDirX);
        if (poleInst) {
          this.tmpEuler.set(0, armYaw, 0);
          this.tmpQuat.setFromEuler(this.tmpEuler);
          this.tmpPos.set(rx, ry, rz);
          this.tmpScale.set(1, 1, 1);
          this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
          poleInst.setMatrixAt(i, this.tmpMat);
        }

        if (armInst) {
          this.tmpEuler.set(0, armYaw, 0);
          this.tmpQuat.setFromEuler(this.tmpEuler);
          this.tmpPos.set(rx, ry + spec.heightMeters, rz);
          this.tmpScale.set(1, 1, 1);
          this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
          armInst.setMatrixAt(i, this.tmpMat);
        }

        if (spec.doubleArm) {
          const offsetMag = spec.armLengthMeters * 0.88;
          for (let side = 0; side < 2; side++) {
            const sgn = side === 0 ? 1 : -1;
            const bx = rx + l.armDirX * offsetMag * sgn;
            const by = ry + spec.heightMeters - 0.14;
            const bz = rz + l.armDirZ * offsetMag * sgn;
            this.tmpEuler.set(0, armYaw, 0);
            this.tmpQuat.setFromEuler(this.tmpEuler);
            this.tmpPos.set(bx, by, bz);
            this.tmpScale.set(1, 1, 1);
            this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
            bulbInst.setMatrixAt(i * 2 + side, this.tmpMat);
          }
        } else {
          this.tmpEuler.set(0, armYaw, 0);
          this.tmpQuat.setFromEuler(this.tmpEuler);
          this.tmpPos.set(l.headX - origin.x, l.headY - origin.y - (spec.ceilingMounted ? 0 : 0.08), l.headZ - origin.z);
          this.tmpScale.set(1, 1, 1);
          this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
          bulbInst.setMatrixAt(i, this.tmpMat);
        }
      }

      if (poleInst) poleInst.instanceMatrix.needsUpdate = true;
      if (armInst) armInst.instanceMatrix.needsUpdate = true;
      bulbInst.instanceMatrix.needsUpdate = true;

      this.batches.push({
        style,
        lights: list,
        poleInst,
        armInst,
        bulbInst,
        bulbMat,
        haloInst,
        poolInst,
      });
    }

    this.group.position.set(0, 0, 0);
    this.syncGlowAndPools(0, 0, 0, 0, 0, 0, 'medium');
  }

  private clearBatches(): void {
    for (const b of this.batches) {
      if (b.poleInst) this.group.remove(b.poleInst);
      if (b.armInst) this.group.remove(b.armInst);
      this.group.remove(b.bulbInst, b.haloInst, b.poolInst);
    }
    this.batches.length = 0;

    for (const g of this.poleGeos) g.dispose();
    this.poleGeos.length = 0;
    for (const m of this.poleMats) m.dispose();
    this.poleMats.length = 0;
  }

  private syncFloatingOrigin(): void {
    if (this.allLights.length > 0) {
      this.rebuild(this.allLights);
    }
  }

  private syncGlowAndPools(
    duskFactor: number,
    playerWorldX: number,
    playerWorldZ: number,
    camYawX: number,
    camYawZ: number,
    qualityScale: number,
    quality: QualityPresetId
  ): void {
    const origin = worldSpace.getOrigin();
    const billboardYaw = Math.atan2(camYawX, camYawZ);
    const maxGlowDist = quality === 'low' ? 320 : quality === 'medium' ? 460 : 600;
    const maxGlowDistSq = maxGlowDist * maxGlowDist;
    const maxPoolDistSq = (maxGlowDist * 0.78) ** 2;

    for (const b of this.batches) {
      const spec = STREET_LIGHT_STYLE_CONFIG[b.style];
      const isTunnel = b.style === 'tunnel_strip';
      const baseGlow = isTunnel ? Math.max(0.88, duskFactor) : duskFactor;
      b.bulbMat.emissiveIntensity = 0.16 + baseGlow * Math.min(spec.emissiveIntensity, 2.2);
      b.haloInst.visible = baseGlow > 0.05;
      b.poolInst.visible = baseGlow > 0.05;
      if (baseGlow <= 0.05) continue;

      this.tmpColor.setHex(spec.bulbColorHex);

      for (let i = 0; i < b.lights.length; i++) {
        const l = b.lights[i];
        const dx = l.x - playerWorldX;
        const dz = l.z - playerWorldZ;
        const dSq = dx * dx + dz * dz;

        const localGlow = isTunnel
          ? 0.92
          : Math.max(0, Math.min(1, (duskFactor - l.staggerPhase * 0.55) / 0.45));

        // Distance-bucket cull overdraw: zero-scale additive quads beyond active bucket
        const distFade = dSq > maxGlowDistSq ? 0 : dSq > maxGlowDistSq * 0.55 ? 0.55 : 1.0;
        const poolFade = dSq > maxPoolDistSq ? 0 : distFade;
        const poolScale = localGlow * qualityScale * poolFade;

        this.tmpEuler.set(0, 0, 0);
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.tmpPos.set(l.x - origin.x, l.poolY - origin.y + 0.06, l.z - origin.z);
        this.tmpScale.set(poolScale, poolScale > 0 ? 1 : 0, poolScale);
        this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
        b.poolInst.setMatrixAt(i, this.tmpMat);
        b.poolInst.setColorAt(i, this.tmpColor);

        const hScale = localGlow * qualityScale * distFade;
        if (spec.doubleArm) {
          const offsetMag = spec.armLengthMeters * 0.88;
          for (let side = 0; side < 2; side++) {
            const sgn = side === 0 ? 1 : -1;
            this.tmpEuler.set(0, billboardYaw, 0);
            this.tmpQuat.setFromEuler(this.tmpEuler);
            this.tmpPos.set(
              l.x - origin.x + l.armDirX * offsetMag * sgn,
              l.y - origin.y + spec.heightMeters - 0.2,
              l.z - origin.z + l.armDirZ * offsetMag * sgn
            );
            this.tmpScale.set(hScale, hScale, hScale);
            this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
            b.haloInst.setMatrixAt(i * 2 + side, this.tmpMat);
            b.haloInst.setColorAt(i * 2 + side, this.tmpColor);
          }
        } else {
          this.tmpEuler.set(0, billboardYaw, 0);
          this.tmpQuat.setFromEuler(this.tmpEuler);
          this.tmpPos.set(l.headX - origin.x, l.headY - origin.y - 0.14, l.headZ - origin.z);
          this.tmpScale.set(hScale, hScale, hScale);
          this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
          b.haloInst.setMatrixAt(i, this.tmpMat);
          b.haloInst.setColorAt(i, this.tmpColor);
        }
      }

      b.poolInst.instanceMatrix.needsUpdate = true;
      if (b.poolInst.instanceColor) b.poolInst.instanceColor.needsUpdate = true;
      b.haloInst.instanceMatrix.needsUpdate = true;
      if (b.haloInst.instanceColor) b.haloInst.instanceColor.needsUpdate = true;
    }
  }

  update(
    duskFactor: number,
    playerWorldX: number,
    playerWorldY: number,
    playerWorldZ: number,
    camDirX: number,
    camDirZ: number,
    quality: QualityPresetId
  ): void {
    this.frameCounter++;
    const duskBucket = Math.round(duskFactor * 20);
    const camYawBucket = Math.round((Math.atan2(camDirX, camDirZ) * 180) / Math.PI / 8);
    const movedSinceSync = Math.hypot(playerWorldX - this.lastAnchorX, playerWorldZ - this.lastAnchorZ);

    // Distance-bucket throttled glow/pool upload: only when dusk changes, camera yaw > 8 deg, or player moved > 24m
    if (
      duskBucket !== this.lastDuskBucket ||
      (duskFactor > 0.05 && (movedSinceSync > 24 || (camYawBucket !== this.lastCamYawBucket && this.frameCounter % 3 === 0)))
    ) {
      this.lastDuskBucket = duskBucket;
      this.lastCamYawBucket = camYawBucket;
      this.lastAnchorX = playerWorldX;
      this.lastAnchorZ = playerWorldZ;
      this.syncGlowAndPools(
        duskFactor,
        playerWorldX,
        playerWorldZ,
        camDirX,
        camDirZ,
        quality === 'low' ? 0.78 : 1.0,
        quality
      );
    }

    // 0 active lamp PointLights on Low; 4 nearest lamps on Medium/High (never toggle .visible!)
    const maxPointLights = quality === 'low' ? 0 : 4;
    if (maxPointLights === 0 || this.allLights.length === 0) {
      this.activePointLightCount = 0;
      for (let p = 0; p < this.pointLights.length; p++) {
        this.pointLights[p].intensity = 0;
      }
      return;
    }

    // Re-pick nearest 4 lamps every 2 frames to save CPU on 2000+ lights
    if (this.frameCounter % 2 === 0 || this.nearestIdx.length === 0) {
      const maxDistSq = 150 * 150;
      this.nearestIdx.length = 0;
      this.nearestDist.length = 0;

      for (let i = 0; i < this.allLights.length; i++) {
        const l = this.allLights[i];
        if (duskFactor <= 0.05 && l.style !== 'tunnel_strip') continue;
        const dx = l.headX - playerWorldX;
        const dz = l.headZ - playerWorldZ;
        const dSq = dx * dx + dz * dz;
        if (dSq > maxDistSq || Math.abs(l.y - playerWorldY) > 45) continue;

        if (this.nearestIdx.length < maxPointLights) {
          this.nearestIdx.push(i);
          this.nearestDist.push(dSq);
        } else {
          let worstPos = 0;
          for (let k = 1; k < this.nearestDist.length; k++) {
            if (this.nearestDist[k] > this.nearestDist[worstPos]) worstPos = k;
          }
          if (dSq < this.nearestDist[worstPos]) {
            this.nearestIdx[worstPos] = i;
            this.nearestDist[worstPos] = dSq;
          }
        }
      }
    }

    let activeCount = 0;
    for (let p = 0; p < this.pointLights.length; p++) {
      const pl = this.pointLights[p];
      if (p >= this.nearestIdx.length) {
        pl.intensity = 0;
        continue;
      }
      const l = this.allLights[this.nearestIdx[p]];
      const spec = STREET_LIGHT_STYLE_CONFIG[l.style];
      const activeFactor =
        l.style === 'tunnel_strip'
          ? 1.0
          : duskFactor >= 0.78
            ? 1.0
            : Math.max(0, Math.min(1, (duskFactor - l.staggerPhase * 0.4) / 0.45));

      if (activeFactor <= 0.02) {
        pl.intensity = 0;
        continue;
      }

      worldSpace.worldToRender(l.headX, l.headY - 0.35, l.headZ, this.tmpRender);
      pl.position.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
      pl.color.setHex(spec.bulbColorHex);
      pl.distance = spec.poolRadiusMeters * 2.3;
      pl.intensity = activeFactor * (l.style === 'high_mast' ? 5.2 : 3.0);
      activeCount++;
    }
    this.activePointLightCount = activeCount;
  }

  dispose(): void {
    this.originUnsub();
    this.clearBatches();
    this.glowTex.dispose();
    this.haloMat.dispose();
    this.poolMat.dispose();
  }
}
