import * as THREE from 'three';
import { LandUseZoneId, WORLD_CONFIG } from '../config/WorldConfig';
import { worldSpace } from '../core/WorldSpace';
import { InputSnapshot } from '../input/InputManager';
import { RoadGraph, RoadQueryHit, queryNearestRoadAt } from '../roads/RoadGraph';
import { clampToTunnelBoreWall, resolveDriveSurfaceY } from '../vehicles/VehiclePhysics';
import { classifyLandUseZone } from '../world/DensityAndZoning';
import {
  RegionPlan,
  describeNearestRegion,
  evaluateLakeSignedDist,
} from '../world/RegionPlan';
import { sampleTerrainFull } from '../world/TerrainGenerator';

export type ExplorerMode = 'ground' | 'swim' | 'survey_fly';

export interface ExplorerTelemetry {
  worldX: number;
  worldY: number;
  worldZ: number;
  yawRad: number;
  speedMps: number;
  mode: ExplorerMode;
  regionName: string;
  zone: LandUseZoneId;
  elevationMeters: number;
}

export type BuildingCollisionResolver = (
  wx: number,
  wz: number,
  playerY: number,
  radius: number
) => { wx: number; wz: number; roofY: number | null };

/**
 * Third-person articulated ExplorerController with floating-origin integration,
 * swimming at water datum, and aerial Survey Flight mode for 24 km world inspection.
 */
export class ExplorerController {
  readonly rootGroup = new THREE.Group();
  private readonly leftArmPivot = new THREE.Group();
  private readonly rightArmPivot = new THREE.Group();
  private readonly leftLegPivot = new THREE.Group();
  private readonly rightLegPivot = new THREE.Group();
  private readonly bodyGroup = new THREE.Group();

  private plan: RegionPlan;
  private roadGraph: RoadGraph;
  private worldX = 0;
  private worldY = 20;
  private worldZ = 0;
  private velX = 0;
  private velY = 0;
  private velZ = 0;

  private yawRad = 0;
  private cameraYaw = 0;
  private cameraPitch = 0.2;
  private cameraDistance = 13;
  private mode: ExplorerMode = 'ground';
  private grounded = true;
  private stridePhase = 0;

  private readonly clampedPos = { x: 0, z: 0 };
  private readonly renderPos = { x: 0, y: 0, z: 0 };
  private readonly desiredCamPos = new THREE.Vector3();
  private readonly lookTarget = new THREE.Vector3();
  private readonly camCurrentPos = new THREE.Vector3();
  private camInitialized = false;

  private readonly tmpRoadChunk = { cx: 0, cz: 0 };
  private inTunnel = false;
  private collisionResolver: BuildingCollisionResolver | null = null;

  constructor(scene: THREE.Scene, plan: RegionPlan, roadGraph: RoadGraph) {
    this.plan = plan;
    this.roadGraph = roadGraph;
    this.buildAvatarMesh();
    scene.add(this.rootGroup);
    this.spawnAtDefault(plan);
  }

  private buildAvatarMesh(): void {
    const suitMat = new THREE.MeshStandardMaterial({ color: '#0ea5e9', roughness: 0.45 });
    const trimMat = new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.35 });
    const darkMat = new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.7 });
    const visorMat = new THREE.MeshStandardMaterial({
      color: '#38bdf8',
      roughness: 0.15,
      metalness: 0.6,
    });

    // Legs
    const legGeo = new THREE.BoxGeometry(0.26, 0.78, 0.28);
    legGeo.translate(0, -0.39, 0);
    const leftLeg = new THREE.Mesh(legGeo, darkMat);
    const rightLeg = new THREE.Mesh(legGeo, darkMat);
    leftLeg.castShadow = true;
    rightLeg.castShadow = true;
    this.leftLegPivot.position.set(-0.18, 0.78, 0);
    this.rightLegPivot.position.set(0.18, 0.78, 0);
    this.leftLegPivot.add(leftLeg);
    this.rightLegPivot.add(rightLeg);

    // Torso & survey pack
    const torso = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.82, 0.38), suitMat);
    torso.position.set(0, 1.2, 0);
    torso.castShadow = true;

    const pack = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.56, 0.24), trimMat);
    pack.position.set(0, 1.24, 0.26);
    pack.castShadow = true;

    // Arms
    const armGeo = new THREE.BoxGeometry(0.22, 0.72, 0.24);
    armGeo.translate(0, -0.32, 0);
    const leftArm = new THREE.Mesh(armGeo, trimMat);
    const rightArm = new THREE.Mesh(armGeo, trimMat);
    leftArm.castShadow = true;
    rightArm.castShadow = true;
    this.leftArmPivot.position.set(-0.46, 1.54, 0);
    this.rightArmPivot.position.set(0.46, 1.54, 0);
    this.leftArmPivot.add(leftArm);
    this.rightArmPivot.add(rightArm);

    // Head + visor
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.42, 0.42), trimMat);
    head.position.set(0, 1.85, 0);
    head.castShadow = true;

    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.16, 0.08), visorMat);
    visor.position.set(0, 1.87, -0.2);

    this.bodyGroup.add(
      this.leftLegPivot,
      this.rightLegPivot,
      torso,
      pack,
      this.leftArmPivot,
      this.rightArmPivot,
      head,
      visor
    );
    this.rootGroup.add(this.bodyGroup);
  }

  setPlan(plan: RegionPlan, roadGraph: RoadGraph): void {
    this.plan = plan;
    this.roadGraph = roadGraph;
    this.spawnAtDefault(plan);
  }

  spawnAtDefault(plan: RegionPlan): void {
    this.plan = plan;
    this.teleportTo(plan.spawnPoint.x, plan.spawnPoint.z, plan.spawnPoint.yawRad);
  }

  private sampleWalkableElevation(
    wx: number,
    wz: number,
    terrainHeight: number,
    roadHit?: RoadQueryHit | null,
    refY = this.worldY
  ): number {
    const hit = roadHit ?? queryNearestRoadAt(wx, wz, this.roadGraph, this.tmpRoadChunk, 18, refY);
    return resolveDriveSurfaceY(terrainHeight, refY, hit, this.inTunnel) + (hit?.insideRoad ? 0.12 : 0);
  }

  teleportTo(
    worldX: number,
    worldZ: number,
    yawOverride?: number,
    extraAltitude?: number,
    preferredY?: number
  ): void {
    worldSpace.clampToPlayableBounds(worldX, worldZ, 48, this.clampedPos);
    this.worldX = this.clampedPos.x;
    this.worldZ = this.clampedPos.z;
    const t = sampleTerrainFull(this.worldX, this.worldZ, this.plan, this.roadGraph);
    const hit = queryNearestRoadAt(this.worldX, this.worldZ, this.roadGraph, this.tmpRoadChunk, 18, preferredY);
    if (
      typeof preferredY === 'number' &&
      hit?.isTunnel &&
      Math.abs(preferredY - hit.y) < 10.5
    ) {
      this.inTunnel = true;
      this.worldY = hit.y + 0.16 + (extraAltitude ?? 0.2);
    } else {
      this.inTunnel = false;
      const ground =
        hit && hit.insideRoad && !hit.isTunnel
          ? Math.max(t.height, hit.y + 0.16)
          : t.height;
      const waterSurface = this.getWaterSurfaceAt(this.worldX, this.worldZ, t.riverDist, t.riverWaterElevation, t.lakeSignedDist);
      const defaultOffset = this.mode === 'survey_fly' ? 45 : 0.2;
      this.worldY = Math.max(ground, waterSurface) + (extraAltitude ?? defaultOffset);
    }
    this.velX = 0;
    this.velY = 0;
    this.velZ = 0;
    if (typeof yawOverride === 'number') {
      this.yawRad = yawOverride;
      this.cameraYaw = yawOverride;
    }
    worldSpace.maybeRecenterOrigin(this.worldX, this.worldY, this.worldZ);
    this.camInitialized = false;
    this.syncAvatarTransform();
  }

  setCollisionResolver(resolver: BuildingCollisionResolver | null): void {
    this.collisionResolver = resolver;
  }

  setVisible(visible: boolean): void {
    this.rootGroup.visible = visible;
  }

  setSurveyFly(enabled: boolean): ExplorerMode {
    if (enabled && this.mode !== 'survey_fly') {
      this.mode = 'survey_fly';
      this.velY = 4;
    } else if (!enabled && this.mode === 'survey_fly') {
      this.mode = 'ground';
    }
    return this.mode;
  }

  toggleSurveyFly(): ExplorerMode {
    if (this.mode === 'survey_fly') {
      this.mode = 'ground';
    } else {
      this.mode = 'survey_fly';
      this.velY = 6;
    }
    return this.mode;
  }

  getMode(): ExplorerMode {
    return this.mode;
  }

  getWorldPosition(): { x: number; y: number; z: number } {
    return { x: this.worldX, y: this.worldY, z: this.worldZ };
  }

  setDrivingPose(wx: number, wy: number, wz: number, yawRad: number, speedMps: number): void {
    this.worldX = wx;
    this.worldY = wy;
    this.worldZ = wz;
    this.yawRad = yawRad;
    this.cameraYaw = yawRad + Math.PI;
    this.velX = Math.sin(yawRad) * speedMps;
    this.velZ = Math.cos(yawRad) * speedMps;
    this.velY = 0;
    const hit = queryNearestRoadAt(wx, wz, this.roadGraph, this.tmpRoadChunk, 18, wy);
    this.inTunnel = Boolean(hit?.isTunnel && Math.abs(wy - hit.y) < 10.5);
    this.camInitialized = false;
  }

  private getWaterSurfaceAt(
    wx: number,
    wz: number,
    riverDist: number,
    riverWaterElev: number,
    lakeSignedDist: number
  ): number {
    if (lakeSignedDist < 12) {
      const lakes = this.plan.lakes && this.plan.lakes.length > 0 ? this.plan.lakes : [this.plan.lake];
      for (const lk of lakes) {
        if (evaluateLakeSignedDist(wx, wz, lk, this.plan.seed) < 16) {
          return lk.waterLevel;
        }
      }
      return this.plan.lake.waterLevel;
    }
    if (riverDist < 110) return Math.max(WORLD_CONFIG.SEA_LEVEL_METERS, riverWaterElev);
    return WORLD_CONFIG.SEA_LEVEL_METERS;
  }

  update(dt: number, input: Readonly<InputSnapshot>, camera: THREE.PerspectiveCamera): void {
    // Camera orbit
    this.cameraYaw -= input.lookDeltaX * 0.0055;
    this.cameraPitch = Math.max(-0.22, Math.min(1.22, this.cameraPitch + input.lookDeltaY * 0.0045));
    this.cameraDistance = Math.max(6, Math.min(95, this.cameraDistance + input.zoomDelta * 3.5));

    // Horizontal movement vector relative to camera yaw
    const sinY = Math.sin(this.cameraYaw);
    const cosY = Math.cos(this.cameraYaw);
    // Forward is (-sinY, -cosY) when camera looks toward player forward
    const forwardX = -sinY;
    const forwardZ = -cosY;
    const rightX = cosY;
    const rightZ = -sinY;

    const desiredDirX = rightX * input.moveX + forwardX * -input.moveZ;
    const desiredDirZ = rightZ * input.moveX + forwardZ * -input.moveZ;
    const hasMove = Math.hypot(desiredDirX, desiredDirZ) > 0.02;

    const terrain = sampleTerrainFull(this.worldX, this.worldZ, this.plan, this.roadGraph);
    const waterY = this.getWaterSurfaceAt(
      this.worldX,
      this.worldZ,
      terrain.riverDist,
      terrain.riverWaterElevation,
      terrain.lakeSignedDist
    );

    const preHit = queryNearestRoadAt(this.worldX, this.worldZ, this.roadGraph, this.tmpRoadChunk, 18, this.worldY);
    const currentlyInTunnel = Boolean(
      preHit &&
        preHit.isTunnel &&
        Math.abs(this.worldY - preHit.y) < 10.5 &&
        (preHit.insideRoad || (this.inTunnel && preHit.dist <= preHit.surfaceHalf + 3.5))
    );
    if (this.mode !== 'survey_fly') {
      const inWater = !currentlyInTunnel && terrain.height < waterY - 0.85 && this.worldY <= waterY + 0.35;
      this.mode = inWater ? 'swim' : 'ground';
    }

    let speedTarget: number = WORLD_CONFIG.PLAYER_WALK_SPEED;
    if (this.mode === 'survey_fly') {
      speedTarget = input.sprint
        ? WORLD_CONFIG.PLAYER_FLY_BOOST_SPEED
        : WORLD_CONFIG.PLAYER_FLY_SPEED;
    } else if (this.mode === 'swim') {
      speedTarget = input.sprint
        ? WORLD_CONFIG.PLAYER_SWIM_SPEED * 1.8
        : WORLD_CONFIG.PLAYER_SWIM_SPEED;
    } else if (input.sprint) {
      speedTarget = WORLD_CONFIG.PLAYER_SPRINT_SPEED;
    }

    const targetVx = desiredDirX * speedTarget;
    const targetVz = desiredDirZ * speedTarget;
    const accel = this.mode === 'survey_fly' ? 8 : 14;
    const blend = 1 - Math.exp(-accel * dt);
    this.velX += (targetVx - this.velX) * blend;
    this.velZ += (targetVz - this.velZ) * blend;

    this.worldX += this.velX * dt;
    this.worldZ += this.velZ * dt;
    worldSpace.clampToPlayableBounds(this.worldX, this.worldZ, 24, this.clampedPos);
    this.worldX = this.clampedPos.x;
    this.worldZ = this.clampedPos.z;

    if (this.mode !== 'survey_fly') {
      const stepHit = queryNearestRoadAt(this.worldX, this.worldZ, this.roadGraph, this.tmpRoadChunk, 18, this.worldY);
      const nextInTunnel = Boolean(
        stepHit &&
          stepHit.isTunnel &&
          Math.abs(this.worldY - stepHit.y) < 10.5 &&
          (stepHit.insideRoad || (this.inTunnel && stepHit.dist <= stepHit.surfaceHalf + 3.5))
      );
      if (nextInTunnel && stepHit) {
        const clampedWall = clampToTunnelBoreWall(this.worldX, this.worldZ, stepHit, 0.65);
        this.worldX = clampedWall.wx;
        this.worldZ = clampedWall.wz;
      }
    }

    let roofY: number | null = null;
    if (this.collisionResolver) {
      const col = this.collisionResolver(this.worldX, this.worldZ, this.worldY, 0.62);
      if (this.mode !== 'survey_fly') {
        this.worldX = col.wx;
        this.worldZ = col.wz;
      }
      roofY = col.roofY;
    }

    if (hasMove) {
      const targetYaw = Math.atan2(-desiredDirX, -desiredDirZ);
      let diff = targetYaw - this.yawRad;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      this.yawRad += diff * Math.min(1, 14 * dt);
    }

    // Vertical physics (using graded terrain + road/bridge surface deck + walkable rooftops + tunnel bore)
    const groundAtNext = sampleTerrainFull(this.worldX, this.worldZ, this.plan, this.roadGraph);
    const nextRoadHit = queryNearestRoadAt(this.worldX, this.worldZ, this.roadGraph, this.tmpRoadChunk, 18, this.worldY);
    let walkableY = this.sampleWalkableElevation(
      this.worldX,
      this.worldZ,
      groundAtNext.height,
      nextRoadHit,
      this.worldY
    );
    const wasInTunnel = this.inTunnel;
    this.inTunnel = Boolean(
      this.mode !== 'survey_fly' &&
        nextRoadHit &&
        nextRoadHit.isTunnel &&
        Math.abs(walkableY - nextRoadHit.y) < 10.5 &&
        (nextRoadHit.insideRoad || (wasInTunnel && nextRoadHit.dist <= nextRoadHit.surfaceHalf + 3.5))
    );
    if (roofY !== null && !this.inTunnel && roofY > walkableY) {
      walkableY = roofY;
    }
    const nextWaterY = this.getWaterSurfaceAt(
      this.worldX,
      this.worldZ,
      groundAtNext.riverDist,
      groundAtNext.riverWaterElevation,
      groundAtNext.lakeSignedDist
    );

    if (this.mode === 'survey_fly') {
      let targetVy = 0;
      const climbSpeed = input.sprint ? 75 : 34;
      if (input.jumpOrAscend) targetVy += climbSpeed;
      if (input.descend) targetVy -= climbSpeed;
      this.velY += (targetVy - this.velY) * (1 - Math.exp(-10 * dt));
      this.worldY += this.velY * dt;
      const minClearance = Math.max(walkableY, nextWaterY) + 1.5;
      if (this.worldY < minClearance) {
        this.worldY = minClearance;
        this.velY = Math.max(0, this.velY);
      }
      if (this.worldY > 850) this.worldY = 850;
    } else if (this.mode === 'swim') {
      const targetSwimY = nextWaterY - 0.9;
      this.velY += (targetSwimY - this.worldY) * 6 * dt;
      this.velY *= Math.exp(-4 * dt);
      if (input.jumpOrAscend && this.worldY >= nextWaterY - 1.1) {
        this.velY = 6.5;
      }
      this.worldY += this.velY * dt;
      if (this.worldY < walkableY) {
        this.worldY = walkableY;
        this.velY = 0;
      }
    } else {
      if (this.grounded && input.jumpOrAscend) {
        this.velY = WORLD_CONFIG.PLAYER_JUMP_VELOCITY;
        this.grounded = false;
      }
      this.velY -= WORLD_CONFIG.GRAVITY * dt;
      this.worldY += this.velY * dt;
      if (this.worldY <= walkableY) {
        this.worldY = walkableY;
        this.velY = 0;
        this.grounded = true;
      } else {
        if (this.inTunnel && this.worldY > walkableY + 4.8) {
          this.worldY = walkableY + 4.8;
          this.velY = Math.min(0, this.velY);
        }
        this.grounded = false;
      }
    }

    // Re-center floating origin when player travels far from render origin
    worldSpace.maybeRecenterOrigin(this.worldX, this.worldY, this.worldZ);

    // Animate avatar limbs
    const horizSpeed = Math.hypot(this.velX, this.velZ);
    if (horizSpeed > 0.6 && this.mode !== 'survey_fly') {
      this.stridePhase += dt * (this.mode === 'swim' ? 6.5 : 3.2 + horizSpeed * 0.25);
      const swing = Math.sin(this.stridePhase) * 0.65;
      this.leftLegPivot.rotation.x = swing;
      this.rightLegPivot.rotation.x = -swing;
      this.leftArmPivot.rotation.x = -swing * 0.85;
      this.rightArmPivot.rotation.x = swing * 0.85;
      this.bodyGroup.position.y = Math.abs(Math.sin(this.stridePhase * 2)) * 0.08;
    } else if (this.mode === 'survey_fly') {
      this.leftLegPivot.rotation.x = 0.18;
      this.rightLegPivot.rotation.x = -0.1;
      this.leftArmPivot.rotation.x = 0.25;
      this.rightArmPivot.rotation.x = 0.25;
      this.bodyGroup.position.y = Math.sin(performance.now() * 0.004) * 0.15;
    } else {
      this.leftLegPivot.rotation.x *= 0.8;
      this.rightLegPivot.rotation.x *= 0.8;
      this.leftArmPivot.rotation.x *= 0.8;
      this.rightArmPivot.rotation.x *= 0.8;
      this.bodyGroup.position.y = 0;
    }

    this.syncAvatarTransform();
    this.updateCamera(dt, camera);
  }

  private syncAvatarTransform(): void {
    worldSpace.worldToRender(this.worldX, this.worldY, this.worldZ, this.renderPos);
    this.rootGroup.position.set(this.renderPos.x, this.renderPos.y, this.renderPos.z);
    this.rootGroup.rotation.y = this.yawRad;
  }

  private updateCamera(dt: number, camera: THREE.PerspectiveCamera): void {
    worldSpace.worldToRender(this.worldX, this.worldY + 1.65, this.worldZ, this.renderPos);
    this.lookTarget.set(this.renderPos.x, this.renderPos.y, this.renderPos.z);

    const roadHit = queryNearestRoadAt(this.worldX, this.worldZ, this.roadGraph, this.tmpRoadChunk, 18, this.worldY);
    const effDist =
      this.mode === 'survey_fly'
        ? Math.max(this.cameraDistance, 22)
        : this.inTunnel
          ? Math.min(this.cameraDistance, 6.8)
          : this.cameraDistance;
    const effPitch = this.inTunnel ? Math.min(this.cameraPitch, 0.12) : this.cameraPitch;
    const cosP = Math.cos(effPitch);
    const sinP = Math.sin(effPitch);
    const offsetX = Math.sin(this.cameraYaw) * cosP * effDist;
    const offsetZ = Math.cos(this.cameraYaw) * cosP * effDist;
    const offsetY = sinP * effDist;

    let camWorldX = this.worldX + offsetX;
    let camWorldZ = this.worldZ + offsetZ;
    const camHit = queryNearestRoadAt(camWorldX, camWorldZ, this.roadGraph, this.tmpRoadChunk, 18, this.worldY);
    const camInTunnel = Boolean(
      this.mode !== 'survey_fly' &&
        camHit?.isTunnel &&
        Math.abs(this.worldY - camHit.y) < 10.5 &&
        (this.inTunnel || camHit.dist <= camHit.surfaceHalf + 3.5)
    );
    if (camInTunnel && camHit) {
      const clampedCam = clampToTunnelBoreWall(camWorldX, camWorldZ, camHit, 0.9);
      camWorldX = clampedCam.wx;
      camWorldZ = clampedCam.wz;
    }
    const camGround = sampleTerrainFull(camWorldX, camWorldZ, this.plan, this.roadGraph).height;
    const minCamWorldY = Math.max(WORLD_CONFIG.SEA_LEVEL_METERS + 1.4, camGround + 1.8);
    const tunnelCeilingRefY = roadHit?.isTunnel ? roadHit.y : (camHit?.isTunnel ? camHit.y : this.worldY);
    const targetCamWorldY =
      this.inTunnel || camInTunnel
        ? Math.min(tunnelCeilingRefY + 5.0, this.worldY + Math.min(2.4, Math.max(1.2, offsetY + 1.45)))
        : Math.max(minCamWorldY, this.worldY + 1.65 + offsetY);

    worldSpace.worldToRender(camWorldX, targetCamWorldY, camWorldZ, this.renderPos);
    this.desiredCamPos.set(this.renderPos.x, this.renderPos.y, this.renderPos.z);

    if (!this.camInitialized) {
      this.camCurrentPos.copy(this.desiredCamPos);
      this.camInitialized = true;
    } else {
      const followT = 1 - Math.exp(-12 * dt);
      this.camCurrentPos.lerp(this.desiredCamPos, followT);
    }

    camera.position.copy(this.camCurrentPos);
    camera.lookAt(this.lookTarget);
    if (Math.abs(camera.fov - 62) > 0.1) {
      camera.fov += (62 - camera.fov) * Math.min(1, 6 * dt);
      camera.updateProjectionMatrix();
    }
  }

  getTelemetry(): ExplorerTelemetry {
    const terrain = sampleTerrainFull(this.worldX, this.worldZ, this.plan, this.roadGraph);
    const zoneRes = classifyLandUseZone(this.worldX, this.worldZ, this.plan, terrain);
    return {
      worldX: this.worldX,
      worldY: this.worldY,
      worldZ: this.worldZ,
      yawRad: this.yawRad,
      speedMps: Math.hypot(this.velX, this.velZ),
      mode: this.mode,
      regionName: describeNearestRegion(this.worldX, this.worldZ, this.plan),
      zone: zoneRes.zone,
      elevationMeters: terrain.height,
    };
  }
}
