import * as THREE from 'three';
import { WORLD_CONFIG } from '../config/WorldConfig';
import { worldEvents } from '../core/EventBus';
import { worldSpace } from '../core/WorldSpace';
import { InputSnapshot } from '../input/InputManager';
import { RoadGraph, evaluateEdgeAtS, queryNearestRoadAt } from '../roads/RoadGraph';
import { mulberry32 } from '../world/Noise';
import { RegionPlan, evaluateLakeSignedDist } from '../world/RegionPlan';
import { sampleTerrainFull } from '../world/TerrainGenerator';
import {
  DRIVEABLE_VEHICLE_CONFIG,
  DriveableVehicleClass,
} from './DriveableVehicleConfig';
import {
  clampToTunnelBoreWall,
  computeAirportRunwayPose,
  computeAlignedLaneAssistDelta,
  resolveDriveSurfaceY,
  resolveWaterCorridorStep,
  stepAircraftVertical,
  stepHorizontalKinematics,
} from './VehiclePhysics';

export interface ParkedOrActiveVehicle {
  id: string;
  kind: DriveableVehicleClass;
  label: string;
  domain: 'land' | 'water' | 'air';
  wx: number;
  wy: number;
  wz: number;
  yawRad: number;
  pitchRad: number;
  rollRad: number;
  speedMps: number;
  steerAngle: number;
  colorHex: string;
  mesh: THREE.Group;
  airborne: boolean;
}

export interface VehicleCollisionResolver {
  (wx: number, wz: number, wy: number, radius: number): {
    wx: number;
    wz: number;
    collided: boolean;
  };
}

export interface VehicleTelemetry {
  activeVehicle: ParkedOrActiveVehicle | null;
  nearestEnterable: ParkedOrActiveVehicle | null;
  nearestDistMeters: number;
}

function createContactShadowTexture(): THREE.CanvasTexture {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(32, 32, 4, 32, 32, 30);
    grad.addColorStop(0, 'rgba(0, 0, 0, 0.52)');
    grad.addColorStop(0.65, 'rgba(0, 0, 0, 0.2)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const SHARED_BOX_GEO = new Map<string, THREE.BoxGeometry>();
const SHARED_WHEEL_GEO = new Map<string, THREE.CylinderGeometry>();
const SHARED_PLANE_GEO = new Map<string, THREE.PlaneGeometry>();
const SHARED_BODY_MATS = new Map<string, THREE.MeshStandardMaterial>();
let SHARED_VEHICLE_STATIC_MATS: {
  glass: THREE.MeshStandardMaterial;
  trim: THREE.MeshStandardMaterial;
  accent: THREE.MeshStandardMaterial;
  headlight: THREE.MeshStandardMaterial;
  tail: THREE.MeshStandardMaterial;
} | null = null;

function getSharedBoxGeo(w: number, h: number, d: number): THREE.BoxGeometry {
  const k = `${w}:${h}:${d}`;
  let g = SHARED_BOX_GEO.get(k);
  if (!g) {
    g = new THREE.BoxGeometry(w, h, d);
    SHARED_BOX_GEO.set(k, g);
  }
  return g;
}

function getSharedWheelGeo(r: number, width: number, radial = 12): THREE.CylinderGeometry {
  const k = `${r}:${width}:${radial}`;
  let g = SHARED_WHEEL_GEO.get(k);
  if (!g) {
    g = new THREE.CylinderGeometry(r, r, width, radial);
    g.rotateZ(Math.PI / 2);
    SHARED_WHEEL_GEO.set(k, g);
  }
  return g;
}

function getSharedPlaneGeo(w: number, h: number): THREE.PlaneGeometry {
  const k = `${w}:${h}`;
  let g = SHARED_PLANE_GEO.get(k);
  if (!g) {
    g = new THREE.PlaneGeometry(w, h);
    SHARED_PLANE_GEO.set(k, g);
  }
  return g;
}

function getBodyMaterial(colorHex: string): THREE.MeshStandardMaterial {
  let m = SHARED_BODY_MATS.get(colorHex);
  if (!m) {
    m = new THREE.MeshStandardMaterial({
      color: colorHex,
      roughness: 0.32,
      metalness: 0.42,
    });
    SHARED_BODY_MATS.set(colorHex, m);
  }
  return m;
}

function getStaticVehicleMaterials() {
  if (!SHARED_VEHICLE_STATIC_MATS) {
    SHARED_VEHICLE_STATIC_MATS = {
      glass: new THREE.MeshStandardMaterial({ color: '#25394d', roughness: 0.15, metalness: 0.65 }),
      trim: new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.78, metalness: 0.15 }),
      accent: new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.35, metalness: 0.25 }),
      headlight: new THREE.MeshStandardMaterial({
        color: '#fef3c7',
        emissive: '#fef08a',
        emissiveIntensity: 0.9,
        roughness: 0.2,
      }),
      tail: new THREE.MeshStandardMaterial({
        color: '#ef4444',
        emissive: '#dc2626',
        emissiveIntensity: 0.6,
        roughness: 0.25,
      }),
    };
  }
  return SHARED_VEHICLE_STATIC_MATS;
}

function buildCompositeVehicleMesh(
  kind: DriveableVehicleClass,
  colorHex: string,
  shadowMat: THREE.MeshBasicMaterial
): THREE.Group {
  const root = new THREE.Group();
  const bodyMat = getBodyMaterial(colorHex);
  const { glass: glassMat, trim: trimMat, accent: accentMat, headlight: headlightMat, tail: tailMat } =
    getStaticVehicleMaterials();

  const addPart = (
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    x: number,
    y: number,
    z: number,
    rx = 0,
    ry = 0,
    rz = 0
  ) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.rotation.set(rx, ry, rz);
    m.castShadow = false;
    m.receiveShadow = true;
    root.add(m);
    return m;
  };

  if (kind === 'car' || kind === 'taxi') {
    addPart(getSharedBoxGeo(1.9, 0.56, 4.4), bodyMat, 0, 0.56, 0);
    addPart(getSharedBoxGeo(1.62, 0.52, 2.2), glassMat, 0, 1.08, -0.2);
    addPart(getSharedBoxGeo(1.56, 0.08, 1.85), bodyMat, 0, 1.36, -0.24);
    addPart(getSharedBoxGeo(1.94, 0.18, 0.22), trimMat, 0, 0.34, 2.16);
    addPart(getSharedBoxGeo(1.94, 0.18, 0.22), trimMat, 0, 0.34, -2.16);
    addPart(getSharedBoxGeo(0.36, 0.15, 0.08), headlightMat, -0.62, 0.6, 2.22);
    addPart(getSharedBoxGeo(0.36, 0.15, 0.08), headlightMat, 0.62, 0.6, 2.22);
    addPart(getSharedBoxGeo(0.4, 0.14, 0.08), tailMat, -0.62, 0.62, -2.22);
    addPart(getSharedBoxGeo(0.4, 0.14, 0.08), tailMat, 0.62, 0.62, -2.22);
    const wheelGeo = getSharedWheelGeo(0.34, 0.26, 12);
    for (const [wx, wz] of [
      [-0.92, 1.35],
      [0.92, 1.35],
      [-0.92, -1.35],
      [0.92, -1.35],
    ]) {
      addPart(wheelGeo, trimMat, wx, 0.34, wz);
    }
    if (kind === 'taxi') {
      addPart(getSharedBoxGeo(0.62, 0.2, 0.28), headlightMat, 0, 1.5, -0.15);
      addPart(getSharedBoxGeo(1.92, 0.12, 3.8), trimMat, 0, 0.66, 0);
    }
    addPart(getSharedPlaneGeo(3.2, 5.4), shadowMat, 0, 0.03, 0, -Math.PI / 2);
  } else if (kind === 'motorbike') {
    addPart(getSharedBoxGeo(0.36, 0.42, 1.45), bodyMat, 0, 0.68, 0);
    addPart(getSharedBoxGeo(0.3, 0.24, 0.58), trimMat, 0, 0.86, -0.35);
    addPart(getSharedBoxGeo(0.34, 0.32, 0.52), glassMat, 0, 0.98, 0.48, -0.45, 0, 0);
    addPart(getSharedBoxGeo(0.82, 0.07, 0.1), trimMat, 0, 1.02, 0.48);
    addPart(getSharedBoxGeo(0.22, 0.14, 0.08), headlightMat, 0, 0.82, 0.78);
    addPart(getSharedBoxGeo(0.18, 0.1, 0.08), tailMat, 0, 0.76, -0.82);
    const wGeo = getSharedWheelGeo(0.32, 0.18, 12);
    addPart(wGeo, trimMat, 0, 0.32, 0.72);
    addPart(wGeo, trimMat, 0, 0.32, -0.72);
    addPart(getSharedPlaneGeo(1.4, 2.5), shadowMat, 0, 0.03, 0, -Math.PI / 2);
  } else if (kind === 'bus') {
    addPart(getSharedBoxGeo(2.42, 2.15, 9.2), bodyMat, 0, 1.56, 0);
    addPart(getSharedBoxGeo(2.45, 0.5, 9.24), accentMat, 0, 2.48, 0);
    addPart(getSharedBoxGeo(2.44, 0.72, 7.8), glassMat, 0, 1.82, 0.32);
    addPart(getSharedBoxGeo(1.3, 0.24, 1.1), trimMat, 0, 2.82, -1.6);
    addPart(getSharedBoxGeo(1.3, 0.24, 1.1), trimMat, 0, 2.82, 1.4);
    addPart(getSharedBoxGeo(0.42, 0.2, 0.08), headlightMat, -0.82, 0.82, 4.62);
    addPart(getSharedBoxGeo(0.42, 0.2, 0.08), headlightMat, 0.82, 0.82, 4.62);
    addPart(getSharedBoxGeo(0.42, 0.24, 0.08), tailMat, -0.84, 0.86, -4.62);
    addPart(getSharedBoxGeo(0.42, 0.24, 0.08), tailMat, 0.84, 0.86, -4.62);
    const wGeo = getSharedWheelGeo(0.46, 0.3, 12);
    for (const [wx, wz] of [
      [-1.16, 2.95],
      [1.16, 2.95],
      [-1.16, -2.5],
      [1.16, -2.5],
    ]) {
      addPart(wGeo, trimMat, wx, 0.46, wz);
    }
    addPart(getSharedPlaneGeo(3.8, 10.6), shadowMat, 0, 0.03, 0, -Math.PI / 2);
  } else if (kind === 'boat') {
    addPart(getSharedBoxGeo(2.6, 0.78, 6.8), bodyMat, 0, 0.45, -0.2);
    addPart(getSharedBoxGeo(1.75, 0.65, 2.2), accentMat, 0, 0.42, 3.3, 0, 0, 0);
    addPart(getSharedBoxGeo(2.35, 0.16, 6.2), accentMat, 0, 0.88, -0.1);
    addPart(getSharedBoxGeo(2.0, 0.56, 2.1), glassMat, 0, 1.18, 0.5);
    addPart(getSharedBoxGeo(1.9, 0.1, 1.8), accentMat, 0, 1.5, 0.2);
    addPart(getSharedBoxGeo(0.58, 0.82, 0.66), trimMat, 0, 0.82, -3.72);
    addPart(getSharedBoxGeo(0.32, 0.16, 0.1), headlightMat, 0, 0.96, 3.9);
  } else {
    addPart(getSharedBoxGeo(1.55, 1.45, 9.6), accentMat, 0, 1.45, 0);
    addPart(getSharedBoxGeo(1.3, 1.0, 1.8), bodyMat, 0, 1.38, 5.1);
    addPart(getSharedBoxGeo(11.8, 0.22, 1.95), bodyMat, 0, 1.52, 0.55);
    addPart(getSharedBoxGeo(4.2, 0.16, 1.1), bodyMat, 0, 1.62, -4.15);
    addPart(getSharedBoxGeo(0.2, 2.15, 1.35), bodyMat, 0, 2.7, -4.1);
    addPart(getSharedBoxGeo(1.32, 0.58, 2.3), glassMat, 0, 2.15, 2.05);
    addPart(getSharedBoxGeo(0.75, 0.72, 1.85), trimMat, -2.55, 1.38, 1.2);
    addPart(getSharedBoxGeo(0.75, 0.72, 1.85), trimMat, 2.55, 1.38, 1.2);
    addPart(getSharedBoxGeo(0.32, 0.2, 0.1), headlightMat, 0, 1.25, 6.02);
    const wGeo = getSharedWheelGeo(0.36, 0.24, 10);
    addPart(wGeo, trimMat, 0, 0.38, 3.2);
    addPart(wGeo, trimMat, -1.4, 0.38, -0.5);
    addPart(wGeo, trimMat, 1.4, 0.38, -0.5);
    addPart(getSharedPlaneGeo(11.5, 10.5), shadowMat, 0, 0.03, 0, -Math.PI / 2);
  }

  return root;
}

export class DriveableVehicleManager {
  readonly rootGroup = new THREE.Group();
  private plan: RegionPlan;
  private roadGraph: RoadGraph;
  private vehicles: ParkedOrActiveVehicle[] = [];
  private activeVehicleId: string | null = null;
  private laneAssistEnabled = false;
  private collisionResolver: VehicleCollisionResolver | null = null;
  private audioVolume = 0.7;

  private audioCtx: AudioContext | null = null;
  private hornCooldownSec = 0;

  private shadowTex: THREE.CanvasTexture | null = null;
  private shadowMat: THREE.MeshBasicMaterial | null = null;
  private remotePopulated = false;
  private readonly tmpRender = { x: 0, y: 0, z: 0 };
  private readonly tmpRoadChunk = { cx: 0, cz: 0 };
  private readonly clampedPos = { x: 0, z: 0 };

  // Chase camera tracking state
  private chaseCamPos = new THREE.Vector3();
  private chaseLookPos = new THREE.Vector3();
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();
  private camBlend = 0;
  private camYawOffset = 0;
  private camPitchOffset = 0.2;
  private inTunnel = false;
  private manualSteerCooldownSec = 0;
  private unsubOrigin: (() => void) | null = null;

  constructor(scene: THREE.Scene, plan: RegionPlan, roadGraph: RoadGraph) {
    this.rootGroup.name = 'DriveableVehicles';
    this.plan = plan;
    this.roadGraph = roadGraph;
    scene.add(this.rootGroup);
    this.unsubOrigin = worldEvents.on('originRecentered', () => {
      this.syncAllTransforms();
    });
  }

  private ensureShadowMat(): THREE.MeshBasicMaterial {
    if (!this.shadowMat) {
      this.shadowTex = createContactShadowTexture();
      this.shadowMat = new THREE.MeshBasicMaterial({
        map: this.shadowTex,
        transparent: true,
        opacity: 0.45,
        depthWrite: false,
      });
    }
    return this.shadowMat;
  }

  setLaneAssist(enabled: boolean): void {
    this.laneAssistEnabled = enabled;
  }

  setAudioVolume(volume: number): void {
    this.audioVolume = Math.max(0, Math.min(1, volume));
  }

  setCollisionResolver(resolver: VehicleCollisionResolver | null): void {
    this.collisionResolver = resolver;
  }

  getActiveVehicle(): ParkedOrActiveVehicle | null {
    if (!this.activeVehicleId) return null;
    return this.vehicles.find((v) => v.id === this.activeVehicleId) ?? null;
  }

  isDriving(): boolean {
    return this.activeVehicleId !== null;
  }

  private getWaterSurfaceAt(
    wx: number,
    wz: number,
    riverDist: number,
    riverElev: number,
    lakeDist: number
  ): number {
    if (lakeDist < 12) {
      const lakes = this.plan.lakes && this.plan.lakes.length > 0 ? this.plan.lakes : [this.plan.lake];
      for (const lk of lakes) {
        if (evaluateLakeSignedDist(wx, wz, lk, this.plan.seed) < 16) return lk.waterLevel;
      }
      return this.plan.lake.waterLevel;
    }
    if (riverDist < 110) return Math.max(WORLD_CONFIG.SEA_LEVEL_METERS, riverElev);
    return WORLD_CONFIG.SEA_LEVEL_METERS;
  }

  private clearVehicles(): void {
    this.activeVehicleId = null;
    this.inTunnel = false;
    this.manualSteerCooldownSec = 0;
    this.remotePopulated = false;
    for (const v of this.vehicles) {
      this.rootGroup.remove(v.mesh);
    }
    this.vehicles = [];
  }

  private spawnVehicleEntity(
    id: string,
    kind: DriveableVehicleClass,
    wx: number,
    wz: number,
    yawRad: number,
    colorIndex = 0
  ): ParkedOrActiveVehicle {
    const cfg = DRIVEABLE_VEHICLE_CONFIG[kind];
    const colorHex = cfg.colors[Math.abs(colorIndex) % cfg.colors.length];
    const t = sampleTerrainFull(wx, wz, this.plan, this.roadGraph);
    const waterY = this.getWaterSurfaceAt(wx, wz, t.riverDist, t.riverWaterElevation, t.lakeSignedDist);
    const roadHit = queryNearestRoadAt(wx, wz, this.roadGraph, this.tmpRoadChunk);
    let wy = t.height;
    if (kind === 'boat') {
      wy = Math.max(waterY, t.height);
    } else if (roadHit && roadHit.insideRoad) {
      wy = Math.max(t.height, roadHit.y + 0.08);
    }

    const mesh = buildCompositeVehicleMesh(kind, colorHex, this.ensureShadowMat());
    this.rootGroup.add(mesh);
    const entry: ParkedOrActiveVehicle = {
      id,
      kind,
      label: cfg.label,
      domain: cfg.domain,
      wx,
      wy,
      wz,
      yawRad,
      pitchRad: 0,
      rollRad: 0,
      speedMps: 0,
      steerAngle: 0,
      colorHex,
      mesh,
      airborne: false,
    };
    this.vehicles.push(entry);
    this.syncSingleTransform(entry);
    return entry;
  }

  rebuild(plan: RegionPlan, roadGraph: RoadGraph, options?: { spawnOnly?: boolean }): void {
    this.plan = plan;
    this.roadGraph = roadGraph;
    this.clearVehicles();

    // 1. Spawn convenient vehicles right near player spawn on safe roadside spots
    const sp = plan.spawnPoint;
    const roadOffsets: Array<{ kind: DriveableVehicleClass; dist: number; side: number }> = [
      { kind: 'car', dist: 4.5, side: 2.0 },
      { kind: 'taxi', dist: 16, side: -4.5 },
      { kind: 'motorbike', dist: 11, side: 6.5 },
      { kind: 'bus', dist: 28, side: 5.2 },
    ];
    for (let i = 0; i < roadOffsets.length; i++) {
      const ro = roadOffsets[i];
      const fx = -Math.sin(sp.yawRad);
      const fz = -Math.cos(sp.yawRad);
      const rx = Math.cos(sp.yawRad);
      const rz = -Math.sin(sp.yawRad);
      const px = sp.x + fx * ro.dist + rx * ro.side;
      const pz = sp.z + fz * ro.dist + rz * ro.side;
      this.spawnVehicleEntity(`spawn-${ro.kind}-${i}`, ro.kind, px, pz, sp.yawRad + Math.PI, i);
    }

    if (!options?.spawnOnly) {
      this.populateRemoteVehicles(roadGraph);
    }
  }

  populateRemoteVehicles(roadGraph: RoadGraph): void {
    this.roadGraph = roadGraph;
    if (this.remotePopulated) return;
    this.remotePopulated = true;
    const plan = this.plan;
    const rng = mulberry32(plan.seed + 9127);

    // 2. Parked vehicles along urban & coastal collector/arterial roads around cities
    const landClasses: DriveableVehicleClass[] = ['car', 'taxi', 'motorbike', 'bus'];
    let parkedIdx = 0;
    for (const edge of roadGraph.edges) {
      if ((edge.tier !== 'arterial' && edge.tier !== 'collector') || edge.totalLength < 90) continue;
      if (parkedIdx >= 38) break;
      if (rng() > 0.24) continue;
      const mid = edge.samples[Math.floor(edge.samples.length * (0.25 + rng() * 0.5))];
      if (mid.isBridge || mid.isTunnel || mid.isOverpass || mid.isViaduct) continue;
      const prev = edge.samples[Math.max(0, Math.floor(edge.samples.length * 0.45) - 1)];
      const next = edge.samples[Math.min(edge.samples.length - 1, Math.floor(edge.samples.length * 0.45) + 1)];
      const yaw = Math.atan2(next.x - prev.x, next.z - prev.z);
      const side = edge.halfWidth + 0.8;
      const kind = landClasses[parkedIdx % landClasses.length];
      this.spawnVehicleEntity(
        `road-${parkedIdx}`,
        kind,
        mid.x + mid.nx * side,
        mid.z + mid.nz * side,
        yaw,
        parkedIdx
      );
      parkedIdx++;
    }

    // 3. Boats at Port City, Second Harbor, Marina / Solis Bay, and Lakes
    const boatAnchors: Array<{ x: number; z: number; yaw: number }> = [
      { x: plan.port.centerX + 165, z: plan.port.centerZ + 125, yaw: 0.4 },
      { x: plan.port.centerX + 210, z: plan.port.centerZ - 95, yaw: 1.2 },
      ...(plan.secondHarbor
        ? [{ x: plan.secondHarbor.x + 115, z: plan.secondHarbor.z + 90, yaw: -0.6 }]
        : []),
      ...(plan.coastalCity
        ? [{ x: plan.coastalCity.x + 280, z: plan.coastalCity.z + 180, yaw: 0.9 }]
        : []),
      { x: plan.lake.centerX + 25, z: plan.lake.centerZ, yaw: 0 },
    ];
    for (let i = 0; i < boatAnchors.length; i++) {
      let bx = boatAnchors[i].x;
      let bz = boatAnchors[i].z;
      const checkDeep = (wx: number, wz: number) => {
        const t = sampleTerrainFull(wx, wz, plan, roadGraph);
        const waterY = this.getWaterSurfaceAt(wx, wz, t.riverDist, t.riverWaterElevation, t.lakeSignedDist);
        return t.height < waterY - 0.8;
      };
      if (!checkDeep(bx, bz)) {
        outer: for (let r = 30; r <= 240; r += 30) {
          for (let a = 0; a < 12; a++) {
            const ang = boatAnchors[i].yaw + (a / 12) * Math.PI * 2;
            const cx = boatAnchors[i].x + Math.sin(ang) * r;
            const cz = boatAnchors[i].z + Math.cos(ang) * r;
            if (checkDeep(cx, cz)) {
              bx = cx;
              bz = cz;
              break outer;
            }
          }
        }
      }
      this.spawnVehicleEntity(`boat-${i}`, 'boat', bx, bz, boatAnchors[i].yaw, i);
    }

    // 4. Aircraft aligned directly along Airport runway & clear apron
    const ap = plan.airport;
    const runwayPose0 = computeAirportRunwayPose(ap.centerX, ap.centerZ, ap.angleRad, -260, 0);
    this.spawnVehicleEntity('aircraft-0', 'aircraft', runwayPose0.x, runwayPose0.z, runwayPose0.yawRad, 0);
    const runwayPose1 = computeAirportRunwayPose(ap.centerX, ap.centerZ, ap.angleRad, 140, 42);
    this.spawnVehicleEntity('aircraft-1', 'aircraft', runwayPose1.x, runwayPose1.z, runwayPose1.yawRad, 1);
  }

  getNearestEnterableVehicle(
    playerX: number,
    playerY: number,
    playerZ: number,
    maxDistMeters = 3.0
  ): { vehicle: ParkedOrActiveVehicle | null; dist: number } {
    if (this.activeVehicleId) {
      const act = this.getActiveVehicle();
      return { vehicle: act, dist: 0 };
    }

    let best: ParkedOrActiveVehicle | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      const d = Math.hypot(v.wx - playerX, v.wz - playerZ);
      const radiusBonus = v.kind === 'bus' || v.kind === 'aircraft' || v.kind === 'boat' ? 1.6 : 0;
      if (d <= maxDistMeters + radiusBonus && Math.abs(v.wy - playerY) < 4.5 && d < bestDist) {
        best = v;
        bestDist = d;
      }
    }
    return { vehicle: best, dist: bestDist };
  }

  tryEnterNearest(playerX: number, playerY: number, playerZ: number): ParkedOrActiveVehicle | null {
    if (this.activeVehicleId) return this.getActiveVehicle();
    const { vehicle } = this.getNearestEnterableVehicle(playerX, playerY, playerZ, 3.0);
    if (!vehicle) return null;
    this.activeVehicleId = vehicle.id;
    const hit = queryNearestRoadAt(vehicle.wx, vehicle.wz, this.roadGraph, this.tmpRoadChunk, 18, vehicle.wy);
    this.inTunnel = Boolean(hit?.isTunnel && Math.abs(vehicle.wy - hit.y) < 10.5 && hit.insideRoad);
    this.manualSteerCooldownSec = 0;
    this.camBlend = 0;
    this.camYawOffset = 0;
    this.camPitchOffset = 0.2;
    return vehicle;
  }

  exitActiveVehicle(): { wx: number; wy: number; wz: number; yawRad: number } | null {
    const active = this.getActiveVehicle();
    if (!active) return null;
    active.speedMps *= 0.2;
    const cfg = DRIVEABLE_VEHICLE_CONFIG[active.kind];
    const sideDist = cfg.collisionRadius + 1.1;
    let exitX = active.wx - Math.cos(active.yawRad) * sideDist;
    let exitZ = active.wz + Math.sin(active.yawRad) * sideDist;
    const activeHit = queryNearestRoadAt(active.wx, active.wz, this.roadGraph, this.tmpRoadChunk, 18, active.wy);
    const activeInTunnel = Boolean(
      activeHit?.isTunnel &&
        Math.abs(active.wy - activeHit.y) < 10.5 &&
        (activeHit.insideRoad || this.inTunnel)
    );
    if (activeInTunnel && activeHit) {
      const clamped = clampToTunnelBoreWall(exitX, exitZ, activeHit, 0.7);
      exitX = clamped.wx;
      exitZ = clamped.wz;
    }
    const exitHit = queryNearestRoadAt(exitX, exitZ, this.roadGraph, this.tmpRoadChunk, 18, active.wy);
    let wy: number;
    if (exitHit?.isTunnel && Math.abs(active.wy - exitHit.y) < 10.5) {
      wy = exitHit.y + 0.16;
    } else {
      const t = sampleTerrainFull(exitX, exitZ, this.plan, this.roadGraph);
      wy = Math.max(t.height, active.wy);
    }
    this.activeVehicleId = null;
    this.inTunnel = false;
    return { wx: exitX, wy, wz: exitZ, yawRad: active.yawRad };
  }

  triggerHorn(): void {
    if (this.hornCooldownSec > 0 || this.audioVolume <= 0.01) return;
    const active = this.getActiveVehicle();
    const cfg = DRIVEABLE_VEHICLE_CONFIG[active?.kind ?? 'car'];
    this.hornCooldownSec = 0.28;

    try {
      const AudioCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) return;
      if (!this.audioCtx) this.audioCtx = new AudioCtor();
      if (this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume();
      }
      const now = this.audioCtx.currentTime;
      const gain = this.audioCtx.createGain();
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.14 * this.audioVolume, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.26);
      gain.connect(this.audioCtx.destination);

      for (const freq of [cfg.hornHzA, cfg.hornHzB]) {
        const osc = this.audioCtx.createOscillator();
        osc.type = cfg.id === 'bus' || cfg.id === 'boat' ? 'sawtooth' : 'triangle';
        osc.frequency.setValueAtTime(freq, now);
        osc.connect(gain);
        osc.start(now);
        osc.stop(now + 0.27);
      }
    } catch {
      // Audio playback blocked before interaction or unsupported
    }
  }

  update(
    dt: number,
    input: Readonly<InputSnapshot>,
    camera: THREE.PerspectiveCamera,
    headlightSpot: THREE.SpotLight,
    duskFactor: number
  ): void {
    if (this.hornCooldownSec > 0) this.hornCooldownSec = Math.max(0, this.hornCooldownSec - dt);

    const active = this.getActiveVehicle();
    if (!active) {
      headlightSpot.intensity = 0;
      this.camBlend = Math.max(0, this.camBlend - dt * 3);
      return;
    }

    const cfg = DRIVEABLE_VEHICLE_CONFIG[active.kind];
    const prevWx = active.wx;
    const prevWz = active.wz;

    if (Math.abs(input.moveX) >= 0.08) {
      this.manualSteerCooldownSec = 0.55;
    } else if (this.manualSteerCooldownSec > 0) {
      this.manualSteerCooldownSec = Math.max(0, this.manualSteerCooldownSec - dt);
    }

    // 1. Optional critically damped lane-assist delta (only when coasting straight along a road)
    let laneAssistDelta = 0;
    if (
      this.laneAssistEnabled &&
      cfg.domain === 'land' &&
      this.manualSteerCooldownSec <= 0 &&
      active.speedMps > 5
    ) {
      const roadHit = queryNearestRoadAt(active.wx, active.wz, this.roadGraph, this.tmpRoadChunk, 18, active.wy);
      if (roadHit && roadHit.insideRoad) {
        const seg = evaluateEdgeAtS(roadHit.edge, roadHit.s);
        laneAssistDelta = computeAlignedLaneAssistDelta(
          active.wx,
          active.wz,
          active.yawRad,
          roadHit.closestX,
          roadHit.closestZ,
          seg.tx,
          seg.tz,
          active.speedMps
        );
      }
    }

    // 2. Horizontal kinematics & bounds clamp
    const step = stepHorizontalKinematics(
      active,
      cfg,
      {
        moveX: input.moveX,
        moveZ: input.moveZ,
        jumpOrAscend: input.jumpOrAscend,
        descend: input.descend,
      },
      dt,
      laneAssistDelta
    );
    const dirX = step.dirX;
    const dirZ = step.dirZ;
    const speedFactor = step.speedFactor;

    worldSpace.clampToPlayableBounds(step.nextWx, step.nextWz, 24, this.clampedPos);
    active.wx = this.clampedPos.x;
    active.wz = this.clampedPos.z;

    if (this.collisionResolver && !(cfg.domain === 'air' && active.airborne)) {
      const col = this.collisionResolver(active.wx, active.wz, active.wy, cfg.collisionRadius);
      if (col.collided) {
        active.wx = col.wx;
        active.wz = col.wz;
        active.speedMps *= 0.45;
      }
    }

    // 3. Domain-specific water corridor, vertical & stabilization physics
    let roadHit: ReturnType<typeof queryNearestRoadAt> = null;
    if (cfg.domain === 'water') {
      this.inTunnel = false;
      const waterStep = resolveWaterCorridorStep(
        prevWx,
        prevWz,
        active.wx,
        active.wz,
        active.speedMps,
        (wx, wz) => {
          const wt = sampleTerrainFull(wx, wz, this.plan, this.roadGraph);
          const wy = this.getWaterSurfaceAt(wx, wz, wt.riverDist, wt.riverWaterElevation, wt.lakeSignedDist);
          return wt.height <= wy - 0.25;
        }
      );
      active.wx = waterStep.wx;
      active.wz = waterStep.wz;
      active.speedMps = waterStep.speedMps;

      const t = sampleTerrainFull(active.wx, active.wz, this.plan, this.roadGraph);
      const waterY = this.getWaterSurfaceAt(active.wx, active.wz, t.riverDist, t.riverWaterElevation, t.lakeSignedDist);
      const targetWaveY = waterY + Math.sin(performance.now() * 0.003 + active.wx * 0.05) * 0.1;
      active.wy += (targetWaveY - active.wy) * Math.min(1, 10 * dt);
      active.pitchRad += (-Math.min(0.12, Math.max(-0.04, active.speedMps * 0.003)) - active.pitchRad) * Math.min(1, 6 * dt);
      active.rollRad += (-active.steerAngle * 0.22 - active.rollRad) * Math.min(1, 6 * dt);
    } else if (cfg.domain === 'air') {
      this.inTunnel = false;
      const t = sampleTerrainFull(active.wx, active.wz, this.plan, this.roadGraph);
      const waterY = this.getWaterSurfaceAt(active.wx, active.wz, t.riverDist, t.riverWaterElevation, t.lakeSignedDist);
      roadHit = queryNearestRoadAt(active.wx, active.wz, this.roadGraph, this.tmpRoadChunk);
      const surfaceY = resolveDriveSurfaceY(t.height, active.wy, roadHit);
      const groundY = Math.max(waterY, surfaceY);
      stepAircraftVertical(
        active,
        {
          moveX: input.moveX,
          moveZ: input.moveZ,
          jumpOrAscend: input.jumpOrAscend,
          descend: input.descend,
        },
        groundY,
        dt
      );
    } else {
      // Land vehicles snap cleanly to road/tunnel/bridge deck or terrain + pitch/roll auto-stabilize
      let preHit = queryNearestRoadAt(active.wx, active.wz, this.roadGraph, this.tmpRoadChunk, 18, active.wy);
      const wasInTunnel = this.inTunnel;
      const insideTunnelCorridor = Boolean(
        preHit &&
          preHit.isTunnel &&
          Math.abs(active.wy - preHit.y) < 10.5 &&
          (preHit.insideRoad || (wasInTunnel && preHit.dist <= preHit.surfaceHalf + 3.5))
      );
      if (insideTunnelCorridor && preHit) {
        const clampedWall = clampToTunnelBoreWall(
          active.wx,
          active.wz,
          preHit,
          Math.max(0.75, cfg.collisionRadius * 0.55)
        );
        if (clampedWall.hitWall) {
          active.wx = clampedWall.wx;
          active.wz = clampedWall.wz;
          active.speedMps *= 0.92;
          preHit = queryNearestRoadAt(active.wx, active.wz, this.roadGraph, this.tmpRoadChunk, 18, active.wy);
        }
      }
      roadHit = preHit;
      const t = sampleTerrainFull(active.wx, active.wz, this.plan, this.roadGraph);
      const groundY = resolveDriveSurfaceY(t.height, active.wy, roadHit, wasInTunnel);
      this.inTunnel = Boolean(
        roadHit &&
          roadHit.isTunnel &&
          Math.abs(groundY - roadHit.y) < 10.5 &&
          (roadHit.insideRoad || (wasInTunnel && roadHit.dist <= roadHit.surfaceHalf + 3.5))
      );

      const aheadX = active.wx + dirX * 1.8;
      const aheadZ = active.wz + dirZ * 1.8;
      const aheadT = sampleTerrainFull(aheadX, aheadZ, this.plan, this.roadGraph);
      const aheadHit = queryNearestRoadAt(aheadX, aheadZ, this.roadGraph, this.tmpRoadChunk, 18, active.wy);
      let aheadY = resolveDriveSurfaceY(aheadT.height, active.wy, aheadHit, this.inTunnel);
      if (this.inTunnel && Math.abs(aheadY - groundY) > 4.0) {
        aheadY = groundY;
      }
      const slopePitch = Math.max(-0.4, Math.min(0.4, -Math.atan2(aheadY - groundY, 1.8)));

      active.wy += (groundY + cfg.seatOffsetY - active.wy) * Math.min(1, 18 * dt);
      active.pitchRad += (slopePitch - active.pitchRad) * Math.min(1, 10 * dt);
      const leanRoll =
        active.kind === 'motorbike'
          ? -active.steerAngle * speedFactor * 0.28
          : active.steerAngle * speedFactor * 0.05;
      active.rollRad += (leanRoll - active.rollRad) * Math.min(1, 8 * dt);
    }

    worldSpace.maybeRecenterOrigin(active.wx, active.wy, active.wz);
    this.syncSingleTransform(active);

    // 4. Update pooled player vehicle SpotLight at dusk/night (and inside tunnels)
    const lightPower = this.inTunnel ? Math.max(duskFactor, 0.85) : duskFactor;
    if (lightPower > 0.08) {
      worldSpace.worldToRender(
        active.wx + dirX * 2.2,
        active.wy + 1.05,
        active.wz + dirZ * 2.2,
        this.tmpRender
      );
      headlightSpot.position.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
      worldSpace.worldToRender(
        active.wx + dirX * 24,
        active.wy - 0.6,
        active.wz + dirZ * 24,
        this.tmpRender
      );
      headlightSpot.target.position.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
      headlightSpot.intensity = Math.min(45, lightPower * 38);
    } else {
      headlightSpot.intensity = 0;
    }

    // 5. Smooth chase camera + speed-based FOV + tunnel clearance
    this.camBlend = Math.min(1, this.camBlend + dt * 2.4);
    this.camYawOffset = this.camYawOffset * Math.exp(-2.2 * dt) - input.lookDeltaX * 0.004;
    this.camPitchOffset = Math.max(
      0.04,
      Math.min(0.65, this.camPitchOffset + input.lookDeltaY * 0.0035)
    );

    const chaseYaw = active.yawRad + Math.PI + this.camYawOffset;
    const effDist = this.inTunnel ? Math.min(cfg.chaseDistance, 7.2) : cfg.chaseDistance;
    let camX = active.wx + Math.sin(chaseYaw) * effDist;
    let camZ = active.wz + Math.cos(chaseYaw) * effDist;
    const camHit = queryNearestRoadAt(camX, camZ, this.roadGraph, this.tmpRoadChunk, 18, active.wy);
    const camInTunnel = Boolean(
      camHit?.isTunnel &&
        Math.abs(active.wy - camHit.y) < 10.5 &&
        (this.inTunnel || camHit.dist <= camHit.surfaceHalf + 3.5)
    );
    if (camInTunnel && camHit) {
      const clampedCam = clampToTunnelBoreWall(camX, camZ, camHit, 0.9);
      camX = clampedCam.wx;
      camZ = clampedCam.wz;
    }
    const camT = sampleTerrainFull(camX, camZ, this.plan, this.roadGraph);
    const minCamY = Math.max(WORLD_CONFIG.SEA_LEVEL_METERS + 1.5, camT.height + 1.8);
    const tunnelDeckRefY = roadHit?.isTunnel ? roadHit.y : (camHit?.isTunnel ? camHit.y : active.wy);
    const camY =
      this.inTunnel || camInTunnel
        ? Math.min(tunnelDeckRefY + 5.1, active.wy + Math.min(2.6, cfg.chaseHeight * 0.68))
        : Math.max(minCamY, active.wy + cfg.chaseHeight + Math.sin(this.camPitchOffset) * 3.0);

    worldSpace.worldToRender(camX, camY, camZ, this.tmpRender);
    this.tmpVecA.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
    const followRate = 1 - Math.exp(-(6 + this.camBlend * 6) * dt);
    if (this.camBlend < 0.08) {
      this.chaseCamPos.copy(camera.position);
      this.chaseLookPos.copy(this.tmpVecA);
    }
    this.chaseCamPos.lerp(this.tmpVecA, followRate);

    worldSpace.worldToRender(
      active.wx + dirX * 4.5,
      active.wy + 1.5,
      active.wz + dirZ * 4.5,
      this.tmpRender
    );
    this.tmpVecB.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
    this.chaseLookPos.lerp(this.tmpVecB, followRate);

    camera.position.copy(this.chaseCamPos);
    camera.lookAt(this.chaseLookPos);

    const speedRatio = Math.min(1, Math.abs(active.speedMps) / 42);
    const desiredFov = 62 + speedRatio * 16;
    if (Math.abs(camera.fov - desiredFov) > 0.1) {
      camera.fov += (desiredFov - camera.fov) * Math.min(1, 5 * dt);
      camera.updateProjectionMatrix();
    }
  }

  private syncSingleTransform(v: ParkedOrActiveVehicle): void {
    worldSpace.worldToRender(v.wx, v.wy, v.wz, this.tmpRender);
    v.mesh.position.set(this.tmpRender.x, this.tmpRender.y, this.tmpRender.z);
    v.mesh.rotation.order = 'YXZ';
    v.mesh.rotation.set(v.pitchRad, v.yawRad, v.rollRad);
  }

  private syncAllTransforms(): void {
    for (let i = 0; i < this.vehicles.length; i++) {
      this.syncSingleTransform(this.vehicles[i]);
    }
  }

  dispose(): void {
    this.unsubOrigin?.();
    this.clearVehicles();
    this.shadowTex?.dispose();
    this.shadowTex = null;
    this.shadowMat?.dispose();
    this.shadowMat = null;
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
  }
}
