import * as THREE from 'three';
import { worldEvents } from '../core/EventBus';
import { worldSpace } from '../core/WorldSpace';
import { RegionPlan } from '../world/RegionPlan';
import { sampleTerrainHeight } from '../world/TerrainGenerator';

/**
 * ZonePreviewOverlay renders Phase 1 buildable district & airport footprint rings (B debug key).
 */
export class ZonePreviewOverlay {
  readonly rootGroup = new THREE.Group();
  private readonly lineMat = new THREE.LineBasicMaterial({ color: '#c084fc' });
  private readonly airportMat = new THREE.LineBasicMaterial({ color: '#38bdf8' });
  private unsubOrigin: (() => void) | null = null;
  private readonly tmpOrigin = { x: 0, y: 0, z: 0 };
  private pendingPlan: RegionPlan | null = null;
  private dirty = false;

  constructor(scene: THREE.Scene) {
    this.rootGroup.name = 'ZonePreviewOverlay';
    this.rootGroup.visible = false;
    scene.add(this.rootGroup);
    this.unsubOrigin = worldEvents.on('originRecentered', () => this.syncFloatingOrigin());
  }

  rebuildFromPlan(plan: RegionPlan, force = false): void {
    this.pendingPlan = plan;
    this.dirty = true;
    if (!force && !this.rootGroup.visible) {
      return;
    }
    this.buildNow(plan);
  }

  private buildNow(plan: RegionPlan): void {
    this.dirty = false;
    while (this.rootGroup.children.length > 0) {
      const ch = this.rootGroup.children[this.rootGroup.children.length - 1];
      this.rootGroup.remove(ch);
      if (ch instanceof THREE.Line) ch.geometry.dispose();
    }

    const circles: Array<{ x: number; z: number; radius: number }> = [
      { x: plan.cbd.x, z: plan.cbd.z, radius: plan.cbd.radius },
      { x: plan.mall.centerX, z: plan.mall.centerZ, radius: plan.mall.radius },
      { x: plan.port.containerZone.x, z: plan.port.containerZone.z, radius: plan.port.containerZone.radius },
      { x: plan.port.industrialZone.x, z: plan.port.industrialZone.z, radius: plan.port.industrialZone.radius },
      { x: plan.satelliteCity.x, z: plan.satelliteCity.z, radius: plan.satelliteCity.radius },
      ...plan.cities.map((c) => ({ x: c.x, z: c.z, radius: c.radius })),
      ...plan.suburbs.map((s) => ({ x: s.x, z: s.z, radius: s.radius })),
      ...plan.towns.map((t) => ({ x: t.x, z: t.z, radius: t.radius })),
      ...plan.suburbClusters.map((c) => ({ x: c.x, z: c.z, radius: c.radius })),
      ...(plan.coastalCity ? [{ x: plan.coastalCity.x, z: plan.coastalCity.z, radius: 2800 }] : []),
      ...(plan.interchangeLab
        ? [{ x: plan.interchangeLab.centerX, z: plan.interchangeLab.centerZ, radius: plan.interchangeLab.radius }]
        : []),
    ];

    for (const c of circles) {
      const pts: THREE.Vector3[] = [];
      const segs = 32;
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const wx = c.x + Math.cos(a) * c.radius;
        const wz = c.z + Math.sin(a) * c.radius;
        const y = Math.max(1.5, sampleTerrainHeight(wx, wz, plan)) + 2.8;
        pts.push(new THREE.Vector3(wx, y, wz));
      }
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      this.rootGroup.add(new THREE.Line(geo, this.lineMat));
    }

    // CBD block grid footprints
    const cosC = Math.cos(plan.harborAngle);
    const sinC = Math.sin(plan.harborAngle);
    const blockY = sampleTerrainHeight(plan.cbd.x, plan.cbd.z, plan) + 2.6;
    for (let g = -3; g <= 3; g++) {
      const off = g * 120;
      const p1x = plan.cbd.x + -360 * cosC - off * sinC;
      const p1z = plan.cbd.z + -360 * sinC + off * cosC;
      const p2x = plan.cbd.x + 360 * cosC - off * sinC;
      const p2z = plan.cbd.z + 360 * sinC + off * cosC;
      const gH = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(p1x, blockY, p1z),
        new THREE.Vector3(p2x, blockY, p2z),
      ]);
      this.rootGroup.add(new THREE.Line(gH, this.lineMat));

      const q1x = plan.cbd.x + off * cosC - -360 * sinC;
      const q1z = plan.cbd.z + off * sinC + -360 * cosC;
      const q2x = plan.cbd.x + off * cosC - 360 * sinC;
      const q2z = plan.cbd.z + off * sinC + 360 * cosC;
      const gV = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(q1x, blockY, q1z),
        new THREE.Vector3(q2x, blockY, q2z),
      ]);
      this.rootGroup.add(new THREE.Line(gV, this.lineMat));
    }

    // Airport runway rectangular footprint
    const cosA = Math.cos(plan.airport.angleRad);
    const sinA = Math.sin(plan.airport.angleRad);
    const hl = plan.airport.runwayLength * 0.5;
    const hw = plan.airport.runwayWidth * 0.5;
    const corners: Array<[number, number]> = [
      [-hl, -hw],
      [hl, -hw],
      [hl, hw],
      [-hl, hw],
      [-hl, -hw],
    ];
    const airPts = corners.map(([lx, lz]) => {
      const wx = plan.airport.centerX + lx * cosA - lz * sinA;
      const wz = plan.airport.centerZ + lx * sinA + lz * cosA;
      return new THREE.Vector3(wx, plan.airport.elevation + 2.8, wz);
    });
    const airGeo = new THREE.BufferGeometry().setFromPoints(airPts);
    this.rootGroup.add(new THREE.Line(airGeo, this.airportMat));

    this.syncFloatingOrigin();
  }

  setVisible(visible: boolean): void {
    this.rootGroup.visible = visible;
    if (visible && this.dirty && this.pendingPlan) {
      this.buildNow(this.pendingPlan);
    }
  }

  private syncFloatingOrigin(): void {
    worldSpace.worldToRender(0, 0, 0, this.tmpOrigin);
    this.rootGroup.position.set(this.tmpOrigin.x, this.tmpOrigin.y, this.tmpOrigin.z);
  }

  dispose(): void {
    this.unsubOrigin?.();
    while (this.rootGroup.children.length > 0) {
      const ch = this.rootGroup.children[this.rootGroup.children.length - 1];
      this.rootGroup.remove(ch);
      if (ch instanceof THREE.Line) ch.geometry.dispose();
    }
    this.lineMat.dispose();
    this.airportMat.dispose();
  }
}
