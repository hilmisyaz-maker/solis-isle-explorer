import * as THREE from 'three';
import { WORLD_CONFIG } from '../config/WorldConfig';
import { worldSpace } from '../core/WorldSpace';
import { RegionPlan, evaluateLakeSignedDist } from './RegionPlan';

const WATER_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorldPos;
  varying vec2 vUv;
  uniform float uTime;
  uniform float uWaveScale;

  void main() {
    vUv = uv;
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    float w1 = sin(worldPos.x * 0.045 + uTime * 1.15) * cos(worldPos.z * 0.038 + uTime * 0.9);
    float w2 = sin((worldPos.x + worldPos.z) * 0.08 - uTime * 1.55);
    worldPos.y += (w1 * 0.14 + w2 * 0.07) * uWaveScale;
    vWorldPos = worldPos.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const WATER_FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vWorldPos;
  varying vec2 vUv;
  uniform float uTime;
  uniform vec3 uSunDir;
  uniform vec3 uFogColor;
  uniform float uFogNear;
  uniform float uFogFar;
  uniform float uFoamIntensity;
  uniform vec3 uSkyReflectColor;
  uniform float uNightFactor;

  void main() {
    vec3 viewDir = normalize(cameraPosition - vWorldPos);

    // Dual-frequency normal perturbation for glistening sun/moon sparkles
    float nx = cos(vWorldPos.x * 0.14 + uTime * 1.4) * 0.08 + cos(vWorldPos.z * 0.22 - uTime * 1.8) * 0.05;
    float nz = sin(vWorldPos.z * 0.13 - uTime * 1.2) * 0.08 + sin(vWorldPos.x * 0.19 + uTime * 1.5) * 0.05;
    vec3 n = normalize(vec3(nx, 1.0, nz));

    float fresnel = pow(1.0 - max(dot(viewDir, n), 0.0), 3.2);
    float dayScale = mix(1.0, 0.24, uNightFactor);
    vec3 shallowCol = vec3(0.11, 0.56, 0.65) * dayScale;
    vec3 deepCol = vec3(0.03, 0.22, 0.38) * mix(1.0, 0.32, uNightFactor);
    vec3 skyReflect = uSkyReflectColor;

    float waveBand = sin(vWorldPos.x * 0.06 + vWorldPos.z * 0.05 + uTime * 1.3) * 0.5 + 0.5;
    vec3 waterCol = mix(deepCol, shallowCol, 0.42 + waveBand * 0.24);
    waterCol = mix(waterCol, skyReflect, fresnel * 0.58);

    // Sun / moon specular highlight
    vec3 halfVec = normalize(uSunDir + viewDir);
    float spec = pow(max(dot(n, halfVec), 0.0), 96.0);
    vec3 specCol = mix(vec3(1.0, 0.95, 0.82), vec3(0.55, 0.72, 1.0), uNightFactor);
    waterCol += specCol * spec * mix(0.85, 0.36, uNightFactor);

    // Subtle crest foam shimmer
    float crest = smoothstep(0.76, 0.98, waveBand) * uFoamIntensity;
    waterCol = mix(waterCol, vec3(0.92, 0.97, 1.0) * dayScale, crest * 0.25);

    // Distance fog matching scene
    float dist = length(cameraPosition - vWorldPos);
    float fogFactor = smoothstep(uFogNear, uFogFar, dist);
    vec3 finalCol = mix(waterCol, uFogColor, fogFactor);

    gl_FragColor = vec4(finalCol, 0.93);
  }
`;

const SKY_VERTEX_SHADER = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const SKY_FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vDir;
  uniform vec3 uZenithColor;
  uniform vec3 uHorizonColor;
  uniform vec3 uSunDir;
  uniform float uNightFactor;

  void main() {
    vec3 dir = normalize(vDir);
    float h = clamp(dir.y, 0.0, 1.0);
    vec3 sky = mix(uHorizonColor, uZenithColor, pow(h, 0.55));
    float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
    float disc = smoothstep(0.9975, 0.9993, sunDot);
    float halo = pow(sunDot, 22.0) * mix(0.28, 0.08, uNightFactor);
    vec3 celestialCol = mix(vec3(1.0, 0.93, 0.78), vec3(0.78, 0.86, 1.0), uNightFactor);
    sky += celestialCol * (halo + disc * mix(1.4, 0.85, uNightFactor));
    if (uNightFactor > 0.25 && h > 0.08) {
      float cell = fract(sin(dot(floor(dir * 260.0), vec3(12.9898, 78.233, 37.719))) * 43758.5453);
      float star = step(0.9955, cell) * smoothstep(0.08, 0.45, h) * uNightFactor;
      sky += vec3(0.75, 0.84, 1.0) * star * 0.65;
    }
    gl_FragColor = vec4(sky, 1.0);
  }
`;

export class WaterAndSkySystem {
  readonly group = new THREE.Group();
  readonly sunLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;
  readonly oceanMaterial: THREE.ShaderMaterial;
  readonly inlandWaterMaterial: THREE.ShaderMaterial;
  readonly skyMesh: THREE.Mesh;

  private readonly sunDirection = new THREE.Vector3(0.55, 0.68, 0.48).normalize();
  private readonly daySunDir = new THREE.Vector3(0.55, 0.68, 0.48).normalize();
  private readonly duskSunDir = new THREE.Vector3(-0.38, 0.54, -0.56).normalize();
  private readonly fogColor = new THREE.Color('#b8dbf2');
  private readonly dayFogColor = new THREE.Color('#b8dbf2');
  private readonly duskFogColor = new THREE.Color('#0a142a');
  private readonly dayZenith = new THREE.Color('#2563eb');
  private readonly duskZenith = new THREE.Color('#04091a');
  private readonly dayHorizon = new THREE.Color('#b8dbf2');
  private readonly duskHorizon = new THREE.Color('#132446');
  private readonly dayReflect = new THREE.Color(0.66, 0.84, 0.97);
  private readonly duskReflect = new THREE.Color(0.08, 0.14, 0.25);
  private readonly dayHemiSky = new THREE.Color('#bfe4ff');
  private readonly duskHemiSky = new THREE.Color('#1d315c');
  private readonly dayHemiGround = new THREE.Color('#3a4d35');
  private readonly duskHemiGround = new THREE.Color('#0b111c');
  private readonly daySunColor = new THREE.Color('#fff5e0');
  private readonly duskSunColor = new THREE.Color('#8cb2ec');
  private readonly skyMat: THREE.ShaderMaterial;
  private readonly oceanMesh: THREE.Mesh;
  private lakeMesh: THREE.Mesh | null = null;
  private riverMesh: THREE.Mesh | null = null;
  private waterGeoGroup = new THREE.Group();
  private duskTarget = false;
  private duskFactor = 0;
  private baseFogNear: number;
  private baseFogFar: number;
  private effectiveFogNear: number;
  private effectiveFogFar: number;
  private sceneRef: THREE.Scene;

  private readonly tmpTargetRender = { x: 0, y: 0, z: 0 };

  constructor(scene: THREE.Scene, fogNear: number, fogFar: number, enableShadows: boolean, shadowSize: number) {
    this.group.name = 'WaterAndSkySystem';
    this.sceneRef = scene;
    this.baseFogNear = fogNear;
    this.baseFogFar = fogFar;
    this.effectiveFogNear = fogNear;
    this.effectiveFogFar = fogFar;
    scene.background = this.fogColor;
    scene.fog = new THREE.Fog(this.fogColor, fogNear, fogFar);

    // Sky dome sized for 24km camera far plane & distant mountain fog
    const skyGeo = new THREE.SphereGeometry(7800, 24, 16);
    this.skyMat = new THREE.ShaderMaterial({
      vertexShader: SKY_VERTEX_SHADER,
      fragmentShader: SKY_FRAGMENT_SHADER,
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uZenithColor: { value: new THREE.Color('#2563eb') },
        uHorizonColor: { value: new THREE.Color('#b8dbf2') },
        uSunDir: { value: this.sunDirection },
        uNightFactor: { value: 0 },
      },
    });
    this.skyMesh = new THREE.Mesh(skyGeo, this.skyMat);
    this.skyMesh.renderOrder = -10;
    this.group.add(this.skyMesh);

    // Lighting rig: hemisphere fill + key sun/moon directional light
    this.hemiLight = new THREE.HemisphereLight('#bfe4ff', '#3a4d35', 0.56);
    this.group.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight('#fff5e0', 1.38);
    this.sunLight.position.copy(this.sunDirection).multiplyScalar(280);
    this.sunLight.castShadow = enableShadows;
    this.sunLight.shadow.mapSize.set(Math.min(1024, shadowSize), Math.min(1024, shadowSize));
    this.sunLight.shadow.camera.near = 20;
    this.sunLight.shadow.camera.far = 520;
    const frustum = 90;
    this.sunLight.shadow.camera.left = -frustum;
    this.sunLight.shadow.camera.right = frustum;
    this.sunLight.shadow.camera.top = frustum;
    this.sunLight.shadow.camera.bottom = -frustum;
    this.sunLight.shadow.bias = -0.0008;
    this.sunLight.shadow.normalBias = 0.035;
    this.group.add(this.sunLight);
    this.group.add(this.sunLight.target);

    // Ocean shader material
    this.oceanMaterial = new THREE.ShaderMaterial({
      vertexShader: WATER_VERTEX_SHADER,
      fragmentShader: WATER_FRAGMENT_SHADER,
      transparent: true,
      uniforms: {
        uTime: { value: 0 },
        uWaveScale: { value: 1.0 },
        uSunDir: { value: this.sunDirection },
        uFogColor: { value: this.fogColor },
        uFogNear: { value: fogNear },
        uFogFar: { value: fogFar },
        uFoamIntensity: { value: 1.0 },
        uSkyReflectColor: { value: this.dayReflect.clone() },
        uNightFactor: { value: 0 },
      },
    });

    this.inlandWaterMaterial = new THREE.ShaderMaterial({
      vertexShader: WATER_VERTEX_SHADER,
      fragmentShader: WATER_FRAGMENT_SHADER,
      transparent: true,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uWaveScale: { value: 0.22 },
        uSunDir: { value: this.sunDirection },
        uFogColor: { value: this.fogColor },
        uFogNear: { value: fogNear },
        uFogFar: { value: fogFar },
        uFoamIntensity: { value: 0.3 },
        uSkyReflectColor: { value: this.dayReflect.clone() },
        uNightFactor: { value: 0 },
      },
    });

    // Global ocean plane centered continuously around player render position
    const oceanSize = (WORLD_CONFIG.WORLD_SIZE_METERS + WORLD_CONFIG.OCEAN_SKIRT_METERS * 2);
    const oceanGeo = new THREE.PlaneGeometry(oceanSize, oceanSize, 64, 64);
    oceanGeo.rotateX(-Math.PI / 2);
    this.oceanMesh = new THREE.Mesh(oceanGeo, this.oceanMaterial);
    this.oceanMesh.position.y = WORLD_CONFIG.SEA_LEVEL_METERS;
    this.oceanMesh.receiveShadow = false;
    this.waterGeoGroup.add(this.oceanMesh);

    this.group.add(this.waterGeoGroup);
    scene.add(this.group);
  }

  setDuskMode(enabled: boolean): void {
    this.duskTarget = enabled;
  }

  isDuskMode(): boolean {
    return this.duskTarget;
  }

  getDuskFactor(): number {
    return this.duskFactor;
  }

  getEffectiveFogFar(): number {
    return this.effectiveFogFar;
  }

  /**
   * Builds/rebuilds inland Lake + River Ribbon meshes matching the RegionPlan hydrology.
   */
  rebuildInlandHydrology(plan: RegionPlan): void {
    if (this.lakeMesh) {
      this.waterGeoGroup.remove(this.lakeMesh);
      this.lakeMesh.geometry.dispose();
      this.lakeMesh = null;
    }
    if (this.riverMesh) {
      this.waterGeoGroup.remove(this.riverMesh);
      this.riverMesh.geometry.dispose();
      this.riverMesh = null;
    }

    // Remove any previously added extra inland hydrology meshes
    const toRemove: THREE.Object3D[] = [];
    for (const child of this.waterGeoGroup.children) {
      if (child !== this.oceanMesh) toRemove.push(child);
    }
    for (const obj of toRemove) {
      this.waterGeoGroup.remove(obj);
      if (obj instanceof THREE.Mesh) obj.geometry.dispose();
    }

    // 1. Interior Lake meshes clipped tightly to each lake shoreline
    const lakes = plan.lakes && plan.lakes.length > 0 ? plan.lakes : [plan.lake];
    for (let li = 0; li < lakes.length; li++) {
      const lake = lakes[li];
      const lakePts: THREE.Vector2[] = [];
      const segs = 48;
      for (let i = 0; i < segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const cosA = Math.cos(a);
        const sinA = Math.sin(a);
        const cR = Math.cos(lake.angleRad);
        const sR = Math.sin(lake.angleRad);
        let lo = 0.72;
        let hi = 1.18;
        for (let it = 0; it < 7; it++) {
          const mid = (lo + hi) * 0.5;
          const lx = cosA * lake.radiusX * mid;
          const lz = sinA * lake.radiusZ * mid;
          const wx = lake.centerX + lx * cR - lz * sR;
          const wz = lake.centerZ + lx * sR + lz * cR;
          const sd = evaluateLakeSignedDist(wx, wz, lake, plan.seed);
          if (sd < 18) lo = mid;
          else hi = mid;
        }
        const rScale = (lo + hi) * 0.5;
        const lx = cosA * lake.radiusX * rScale;
        const lz = sinA * lake.radiusZ * rScale;
        const wx = lake.centerX + lx * cR - lz * sR;
        const wz = lake.centerZ + lx * sR + lz * cR;
        lakePts.push(new THREE.Vector2(wx - lake.centerX, -(wz - lake.centerZ)));
      }

      const lakeShape = new THREE.Shape(lakePts);
      const lakeGeo = new THREE.ShapeGeometry(lakeShape, 12);
      lakeGeo.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(lakeGeo, this.inlandWaterMaterial);
      mesh.userData.worldX = lake.centerX;
      mesh.userData.worldY = lake.waterLevel;
      mesh.userData.worldZ = lake.centerZ;
      this.waterGeoGroup.add(mesh);
      if (li === 0) this.lakeMesh = mesh;
    }

    // 2. River Ribbon meshes following all plan.rivers centerlines
    const rivers = plan.rivers && plan.rivers.length > 0 ? plan.rivers : [plan.river];
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    for (const pts of rivers) {
      const baseVertex = positions.length / 3;
      for (let i = 0; i < pts.length; i++) {
        const curr = pts[i];
        const prev = pts[Math.max(0, i - 1)];
        const next = pts[Math.min(pts.length - 1, i + 1)];
        const tx = next.x - prev.x;
        const tz = next.z - prev.z;
        const len = Math.hypot(tx, tz) || 1;
        const nx = -tz / len;
        const nz = tx / len;
        const halfW = curr.width * 0.72;

        positions.push(
          curr.x - nx * halfW,
          curr.waterElevation,
          curr.z - nz * halfW,
          curr.x + nx * halfW,
          curr.waterElevation,
          curr.z + nz * halfW
        );
        const vCoord = i / Math.max(1, pts.length - 1);
        uvs.push(0, vCoord, 1, vCoord);

        if (i < pts.length - 1) {
          const b = baseVertex + i * 2;
          indices.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
        }
      }
    }

    const riverGeo = new THREE.BufferGeometry();
    riverGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    riverGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    riverGeo.setIndex(indices);
    riverGeo.computeVertexNormals();

    this.riverMesh = new THREE.Mesh(riverGeo, this.inlandWaterMaterial);
    this.riverMesh.userData.worldX = 0;
    this.riverMesh.userData.worldY = 0;
    this.riverMesh.userData.worldZ = 0;
    this.waterGeoGroup.add(this.riverMesh);

    this.syncFloatingOrigin();
  }

  applyQualitySettings(fogNear: number, fogFar: number, enableShadows: boolean, shadowSize: number, scene: THREE.Scene): void {
    this.sceneRef = scene;
    this.baseFogNear = fogNear;
    this.baseFogFar = fogFar;
    const nightFogScale = 1 - this.duskFactor * 0.42;
    this.effectiveFogNear = fogNear * nightFogScale;
    this.effectiveFogFar = fogFar * nightFogScale;

    if (scene.fog instanceof THREE.Fog) {
      scene.fog.near = this.effectiveFogNear;
      scene.fog.far = this.effectiveFogFar;
    }
    this.oceanMaterial.uniforms.uFogNear.value = this.effectiveFogNear;
    this.oceanMaterial.uniforms.uFogFar.value = this.effectiveFogFar;
    this.inlandWaterMaterial.uniforms.uFogNear.value = this.effectiveFogNear;
    this.inlandWaterMaterial.uniforms.uFogFar.value = this.effectiveFogFar;

    const clampedShadowSize = Math.min(1024, shadowSize);
    this.sunLight.castShadow = enableShadows;
    if (this.sunLight.shadow.mapSize.x !== clampedShadowSize) {
      this.sunLight.shadow.mapSize.set(clampedShadowSize, clampedShadowSize);
      if (this.sunLight.shadow.map) {
        this.sunLight.shadow.map.dispose();
        this.sunLight.shadow.map = null;
      }
    }
  }

  /**
   * Aligns ocean, inland lake, and river ribbon positions with WorldSpace floating origin.
   */
  syncFloatingOrigin(): void {
    worldSpace.worldToRender(0, WORLD_CONFIG.SEA_LEVEL_METERS, 0, this.tmpTargetRender);
    this.oceanMesh.position.set(this.tmpTargetRender.x, this.tmpTargetRender.y, this.tmpTargetRender.z);

    for (const child of this.waterGeoGroup.children) {
      if (child === this.oceanMesh || child === this.riverMesh) continue;
      const ux = child.userData.worldX as number | undefined;
      const uy = child.userData.worldY as number | undefined;
      const uz = child.userData.worldZ as number | undefined;
      if (ux !== undefined && uy !== undefined && uz !== undefined) {
        worldSpace.worldToRender(ux, uy, uz, this.tmpTargetRender);
        child.position.set(this.tmpTargetRender.x, this.tmpTargetRender.y, this.tmpTargetRender.z);
      }
    }

    if (this.riverMesh) {
      worldSpace.worldToRender(0, 0, 0, this.tmpTargetRender);
      this.riverMesh.position.set(this.tmpTargetRender.x, this.tmpTargetRender.y, this.tmpTargetRender.z);
    }
  }

  update(elapsedSec: number, playerWorldX: number, playerWorldY: number, playerWorldZ: number, dt = 0.016): void {
    const target = this.duskTarget ? 1 : 0;
    const step = Math.min(1, Math.max(dt * 4.5, 0.34));
    this.duskFactor += (target - this.duskFactor) * step;
    if (Math.abs(target - this.duskFactor) < 0.01) {
      this.duskFactor = target;
    }

    const d = this.duskFactor;
    const nightFogScale = 1 - d * 0.42;
    this.effectiveFogNear = this.baseFogNear * nightFogScale;
    this.effectiveFogFar = this.baseFogFar * nightFogScale;
    if (this.sceneRef.fog instanceof THREE.Fog) {
      this.sceneRef.fog.near = this.effectiveFogNear;
      this.sceneRef.fog.far = this.effectiveFogFar;
    }
    this.oceanMaterial.uniforms.uFogNear.value = this.effectiveFogNear;
    this.oceanMaterial.uniforms.uFogFar.value = this.effectiveFogFar;
    this.oceanMaterial.uniforms.uNightFactor.value = d;
    this.inlandWaterMaterial.uniforms.uFogNear.value = this.effectiveFogNear;
    this.inlandWaterMaterial.uniforms.uFogFar.value = this.effectiveFogFar;
    this.inlandWaterMaterial.uniforms.uNightFactor.value = d;
    this.skyMat.uniforms.uNightFactor.value = d;

    this.sunDirection.lerpVectors(this.daySunDir, this.duskSunDir, d).normalize();
    this.fogColor.lerpColors(this.dayFogColor, this.duskFogColor, d);
    (this.skyMat.uniforms.uZenithColor.value as THREE.Color).lerpColors(this.dayZenith, this.duskZenith, d);
    (this.skyMat.uniforms.uHorizonColor.value as THREE.Color).lerpColors(this.dayHorizon, this.duskHorizon, d);
    (this.oceanMaterial.uniforms.uSkyReflectColor.value as THREE.Color).lerpColors(this.dayReflect, this.duskReflect, d);
    (this.inlandWaterMaterial.uniforms.uSkyReflectColor.value as THREE.Color).lerpColors(this.dayReflect, this.duskReflect, d);

    this.sunLight.color.lerpColors(this.daySunColor, this.duskSunColor, d);
    this.sunLight.intensity = 1.38 - d * 1.14;
    this.hemiLight.color.lerpColors(this.dayHemiSky, this.duskHemiSky, d);
    this.hemiLight.groundColor.lerpColors(this.dayHemiGround, this.duskHemiGround, d);
    this.hemiLight.intensity = 0.56 - d * 0.42;
    this.sceneRef.environmentIntensity = 0.24 - d * 0.205;

    this.oceanMaterial.uniforms.uTime.value = elapsedSec;
    this.inlandWaterMaterial.uniforms.uTime.value = elapsedSec;

    worldSpace.worldToRender(playerWorldX, playerWorldY, playerWorldZ, this.tmpTargetRender);
    this.skyMesh.position.set(this.tmpTargetRender.x, this.tmpTargetRender.y, this.tmpTargetRender.z);

    // Move near-player shadow frustum cleanly
    this.sunLight.target.position.set(this.tmpTargetRender.x, this.tmpTargetRender.y, this.tmpTargetRender.z);
    this.sunLight.position
      .set(
        this.tmpTargetRender.x + this.sunDirection.x * 220,
        this.tmpTargetRender.y + this.sunDirection.y * 220,
        this.tmpTargetRender.z + this.sunDirection.z * 220
      );
  }
}
