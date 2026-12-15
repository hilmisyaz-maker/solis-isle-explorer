import * as THREE from 'three';
import { worldEvents } from '../core/EventBus';
import { worldSpace } from '../core/WorldSpace';
import { evaluateEdgeCrossSectionAtS } from './RoadGeometryMath';
import { RoadGraph, RoadNodeKind } from './RoadGraph';

const NODE_MARKER_COLORS: Record<RoadNodeKind, string> = {
  interchange: '#38bdf8',
  intersection: '#22c55e',
  roundabout: '#a855f7',
  merge: '#f59e0b',
  cul_de_sac: '#22d3ee',
  destination: '#fb7185',
  endpoint: '#ef4444',
};

/**
 * RoadPlannerOverlay visualizes the Part 1 RoadGraph debug layers:
 *  - R: Road graph tier centerlines, color-coded node types, and bright red dangling-end highlights
 *  - E: Highway & ramp clear envelopes (lanes + shoulders + aux lanes + 3 m buffer)
 *  - I: Interchange levels, merge/diverge zones & infield/gore outlines
 *  - J: Junction patch polygons & edge trim boundaries
 */
export class RoadPlannerOverlay {
  readonly rootGroup = new THREE.Group();
  private readonly roadLinesGroup = new THREE.Group();
  private readonly envelopeGroup = new THREE.Group();
  private readonly interchangeGroup = new THREE.Group();
  private readonly junctionGroup = new THREE.Group();
  private readonly terrainGroup = new THREE.Group();
  private readonly highwayLevelsGroup = new THREE.Group();
  private readonly rampTopologyGroup = new THREE.Group();
  private readonly chunkSeamsGroup = new THREE.Group();
  private readonly errorsGroup = new THREE.Group();
  private readonly violationsGroup = new THREE.Group();

  private readonly tierMats = {
    highway: new THREE.LineBasicMaterial({ color: '#facc15' }),
    arterial: new THREE.LineBasicMaterial({ color: '#38bdf8' }),
    collector: new THREE.LineBasicMaterial({ color: '#4ade80' }),
    local: new THREE.LineBasicMaterial({ color: '#a3e635' }),
    ramp: new THREE.LineBasicMaterial({ color: '#fb923c' }),
    dangling: new THREE.LineBasicMaterial({ color: '#ff1744' }),
  };

  private readonly envelopeMat = new THREE.MeshBasicMaterial({
    color: '#ef4444',
    transparent: true,
    opacity: 0.32,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  private readonly stackMat = new THREE.MeshBasicMaterial({
    color: '#38bdf8',
    transparent: true,
    opacity: 0.65,
  });

  private readonly parcloMat = new THREE.MeshBasicMaterial({
    color: '#22c55e',
    transparent: true,
    opacity: 0.65,
  });

  private readonly diamondMat = new THREE.MeshBasicMaterial({
    color: '#facc15',
    transparent: true,
    opacity: 0.6,
  });

  private readonly trumpetMat = new THREE.MeshBasicMaterial({
    color: '#fb923c',
    transparent: true,
    opacity: 0.6,
  });

  private readonly junctionValidMat = new THREE.MeshBasicMaterial({
    color: '#22c55e',
    transparent: true,
    opacity: 0.45,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  private readonly junctionInvalidMat = new THREE.MeshBasicMaterial({
    color: '#ef4444',
    transparent: true,
    opacity: 0.68,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  private readonly terrainOkMat = new THREE.LineBasicMaterial({ color: '#22c55e' });
  private readonly terrainTunnelMat = new THREE.LineBasicMaterial({ color: '#22d3ee' });
  private readonly terrainViaductMat = new THREE.LineBasicMaterial({ color: '#f59e0b' });
  private readonly terrainConflictMat = new THREE.MeshBasicMaterial({ color: '#ff1744' });

  private readonly level0Mat = new THREE.LineBasicMaterial({ color: '#22c55e' });
  private readonly level1Mat = new THREE.LineBasicMaterial({ color: '#22d3ee' });
  private readonly level2Mat = new THREE.LineBasicMaterial({ color: '#f59e0b' });
  private readonly rampTopoMat = new THREE.LineBasicMaterial({ color: '#fb7185' });
  private readonly seamGridMat = new THREE.LineBasicMaterial({ color: '#38bdf8' });
  private readonly errorBeaconMat = new THREE.MeshBasicMaterial({ color: '#ff1744' });

  private readonly junctionValidLineMat = new THREE.LineBasicMaterial({ color: '#4ade80' });
  private readonly junctionInvalidLineMat = new THREE.LineBasicMaterial({ color: '#ff1744' });
  private readonly mergeZoneLineMat = new THREE.LineBasicMaterial({ color: '#f43f5e' });

  private chunkAuditViolations: Array<{ wx: number; wz: number; label: string }> = [];

  private readonly chunkViolationsGroup = new THREE.Group();

  private unsubOrigin: (() => void) | null = null;
  private readonly tmpOrigin = { x: 0, y: 0, z: 0 };

  constructor(scene: THREE.Scene) {
    this.rootGroup.name = 'RoadPlannerOverlay';
    this.roadLinesGroup.visible = false;
    this.envelopeGroup.visible = false;
    this.interchangeGroup.visible = false;
    this.junctionGroup.visible = false;
    this.terrainGroup.visible = false;
    this.highwayLevelsGroup.visible = false;
    this.rampTopologyGroup.visible = false;
    this.chunkSeamsGroup.visible = false;
    this.errorsGroup.visible = false;
    this.violationsGroup.visible = false;
    this.violationsGroup.add(this.chunkViolationsGroup);

    this.rootGroup.add(
      this.roadLinesGroup,
      this.envelopeGroup,
      this.interchangeGroup,
      this.junctionGroup,
      this.terrainGroup,
      this.highwayLevelsGroup,
      this.rampTopologyGroup,
      this.chunkSeamsGroup,
      this.errorsGroup,
      this.violationsGroup
    );
    scene.add(this.rootGroup);

    this.unsubOrigin = worldEvents.on('originRecentered', () => {
      this.syncFloatingOrigin();
    });
  }

  rebuildFromGraph(graph: RoadGraph): void {
    this.clearChildren(this.roadLinesGroup);
    this.clearChildren(this.envelopeGroup);
    this.clearChildren(this.interchangeGroup);
    this.clearChildren(this.junctionGroup);
    this.clearChildren(this.terrainGroup);
    this.clearChildren(this.highwayLevelsGroup);
    this.clearChildren(this.rampTopologyGroup);
    this.clearChildren(this.chunkSeamsGroup);
    this.clearChildren(this.errorsGroup);
    this.clearChildren(this.violationsGroup);
    this.clearChildren(this.chunkViolationsGroup);
    this.violationsGroup.add(this.chunkViolationsGroup);

    for (const edge of graph.edges) {
      const pts: THREE.Vector3[] = [];
      const envPos: number[] = [];
      const envIdx: number[] = [];
      const showEnvelope = edge.tier === 'highway' || edge.tier === 'ramp';

      const sNode = graph.nodes.get(edge.startNodeId);
      const eNode = graph.nodes.get(edge.endNodeId);
      const isDangling =
        (sNode && sNode.edgeIds.length === 1 && sNode.kind !== 'cul_de_sac' && sNode.kind !== 'destination') ||
        (eNode && eNode.edgeIds.length === 1 && eNode.kind !== 'cul_de_sac' && eNode.kind !== 'destination');

      for (let i = 0; i < edge.samples.length; i++) {
        const s = edge.samples[i];
        const y = s.y + 0.9;
        pts.push(new THREE.Vector3(s.x, y, s.z));

        if (showEnvelope) {
          const cs = evaluateEdgeCrossSectionAtS(edge, s.s);
          const envL = Math.max(edge.envelopeHalfWidth, cs.roadLeft + 3.0);
          const envR = Math.max(edge.envelopeHalfWidth, cs.roadRight + 3.0);
          envPos.push(
            s.x - s.nx * envL,
            y - 0.35,
            s.z - s.nz * envL,
            s.x + s.nx * envR,
            y - 0.35,
            s.z + s.nz * envR
          );
          if (i < edge.samples.length - 1) {
            const b = i * 2;
            envIdx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
          }
        }
      }

      const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
      this.roadLinesGroup.add(
        new THREE.Line(lineGeo, isDangling ? this.tierMats.dangling : this.tierMats[edge.tier])
      );

      if (showEnvelope && envIdx.length > 0) {
        const envGeo = new THREE.BufferGeometry();
        envGeo.setAttribute('position', new THREE.Float32BufferAttribute(envPos, 3));
        envGeo.setIndex(envIdx);
        this.envelopeGroup.add(new THREE.Mesh(envGeo, this.envelopeMat));
      }

      // Highlight continuous merge zones on I layer
      for (const mz of edge.mergeZones) {
        const mPts: THREE.Vector3[] = [];
        for (const sp of edge.samples) {
          if (sp.s >= mz.sStart && sp.s <= mz.sEnd) {
            const cs = evaluateEdgeCrossSectionAtS(edge, sp.s);
            const w = mz.side === 1 ? cs.roadRight : -cs.roadLeft;
            mPts.push(new THREE.Vector3(sp.x + sp.nx * w, sp.y + 1.25, sp.z + sp.nz * w));
          }
        }
        if (mPts.length >= 2) {
          this.interchangeGroup.add(
            new THREE.Line(new THREE.BufferGeometry().setFromPoints(mPts), this.mergeZoneLineMat)
          );
        }
      }
    }

    // Color-coded node type markers on R layer
    const markerGeo = new THREE.CylinderGeometry(2.2, 2.2, 3.6, 8);
    const mat4 = new THREE.Matrix4();
    const byKind = new Map<RoadNodeKind | 'dangling', Array<{ x: number; y: number; z: number }>>();
    for (const node of graph.nodes.values()) {
      const isBadDangling =
        node.edgeIds.length === 1 && node.kind !== 'cul_de_sac' && node.kind !== 'destination';
      const key = isBadDangling ? 'dangling' : node.kind;
      let list = byKind.get(key);
      if (!list) {
        list = [];
        byKind.set(key, list);
      }
      list.push({ x: node.x, y: node.elevation + 2.1, z: node.z });
    }
    for (const [kind, list] of byKind) {
      if (list.length === 0) continue;
      const color = kind === 'dangling' ? '#ff1744' : NODE_MARKER_COLORS[kind];
      const mat = new THREE.MeshBasicMaterial({ color });
      const inst = new THREE.InstancedMesh(markerGeo, mat, list.length);
      for (let i = 0; i < list.length; i++) {
        mat4.makeTranslation(list[i].x, list[i].y, list[i].z);
        inst.setMatrixAt(i, mat4);
      }
      inst.instanceMatrix.needsUpdate = true;
      this.roadLinesGroup.add(inst);
    }
    markerGeo.dispose();

    // Interchange beacons & perimeter rings (I key) — Stack / Parclo (REF 5) / Diamond / Trumpet / Roundabout
    const stackBeaconGeo = new THREE.CylinderGeometry(1.1, 1.4, 34, 10);
    const diamondBeaconGeo = new THREE.CylinderGeometry(0.9, 1.2, 26, 8);
    for (const ic of graph.interchanges) {
      const isStack = ic.kind === 'stack';
      const isParclo = ic.kind === 'parclo';
      const isTrumpet = ic.kind === 'trumpet';
      const mat = isStack
        ? this.stackMat
        : isParclo
        ? this.parcloMat
        : isTrumpet
        ? this.trumpetMat
        : this.diamondMat;
      const mesh = new THREE.Mesh(
        isStack || isParclo ? stackBeaconGeo.clone() : diamondBeaconGeo.clone(),
        mat
      );
      mesh.position.set(ic.centerX, ic.baseElevation + (isStack ? 24 : 18), ic.centerZ);
      this.interchangeGroup.add(mesh);

      const ringPts: THREE.Vector3[] = [];
      const radius = isStack ? 340 : isParclo ? 290 : 220;
      for (let k = 0; k <= 36; k++) {
        const a = (k / 36) * Math.PI * 2;
        ringPts.push(
          new THREE.Vector3(
            ic.centerX + Math.cos(a) * radius,
            ic.baseElevation + (isStack ? 12.0 : 8.5),
            ic.centerZ + Math.sin(a) * radius
          )
        );
      }
      this.interchangeGroup.add(
        new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(ringPts),
          isStack
            ? this.tierMats.arterial
            : isParclo
            ? this.tierMats.collector
            : this.tierMats.highway
        )
      );
    }
    stackBeaconGeo.dispose();
    diamondBeaconGeo.dispose();

    // Part B Terrain Clearance Heatmap (T key): tunnels, viaducts, cuts/fills, and clearance conflict spikes
    for (const edge of graph.edges) {
      const hasCutFill = edge.samples.some((s) => (s.cutDepth ?? 0) > 1.5 || (s.fillHeight ?? 0) > 1.5);
      const hasTunnel = edge.samples.some((s) => s.isTunnel);
      const hasViaduct = edge.samples.some((s) => s.isViaduct);
      if (!hasCutFill && !hasTunnel && !hasViaduct) continue;

      const tPts = edge.samples.map((s) => new THREE.Vector3(s.x, s.y + 1.4, s.z));
      if (tPts.length >= 2) {
        const mat = hasTunnel
          ? this.terrainTunnelMat
          : hasViaduct
          ? this.terrainViaductMat
          : this.terrainOkMat;
        this.terrainGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(tPts), mat));
      }
    }
    for (const tun of graph.tunnels) {
      const pPts = tun.samples.map((s) => new THREE.Vector3(s.x, s.y + tun.boreHeight + 1.2, s.z));
      if (pPts.length >= 2) {
        this.terrainGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pPts), this.terrainTunnelMat));
      }
    }
    if (graph.audit.clearanceConflicts.length > 0) {
      const spikeGeo = new THREE.CylinderGeometry(1.4, 2.2, 32, 6);
      for (const cc of graph.audit.clearanceConflicts) {
        const m = new THREE.Mesh(spikeGeo, this.terrainConflictMat);
        m.position.set(cc.wx, 35, cc.wz);
        this.terrainGroup.add(m);
      }
    }

    // Junction patch boundaries (J key)
    for (const jp of graph.junctionPatches) {
      if (jp.polygon.length < 3) continue;
      const pos: number[] = [jp.x, jp.y + 0.75, jp.z];
      const idx: number[] = [];
      const ring: THREE.Vector3[] = [];
      for (let k = 0; k < jp.polygon.length; k++) {
        const p = jp.polygon[k];
        pos.push(p.x, jp.y + 0.75, p.z);
        ring.push(new THREE.Vector3(p.x, jp.y + 0.9, p.z));
        const nextK = (k + 1) % jp.polygon.length;
        idx.push(0, nextK + 1, k + 1);
      }
      ring.push(ring[0].clone());

      const pGeo = new THREE.BufferGeometry();
      pGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      pGeo.setIndex(idx);
      const isValidPatch = jp.patchValid !== false;
      this.junctionGroup.add(
        new THREE.Mesh(pGeo, isValidPatch ? this.junctionValidMat : this.junctionInvalidMat)
      );
      this.junctionGroup.add(
        new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(ring),
          isValidPatch ? this.junctionValidLineMat : this.junctionInvalidLineMat
        )
      );
    }

    // Part 0 Debug Overlays: H (Highway Levels), P (Ramp Topology), S (128 m Chunk Seams), F (Errors)
    const seamChunksDrawn = new Set<string>();
    const cs = worldSpace.chunkSize;
    for (const edge of graph.edges) {
      if (edge.tier === 'highway' || edge.tier === 'ramp' || edge.isElevatedStructure) {
        // H: Split edge segments by RoadSamplePoint.layer (0 = ground green, 1 = +7.5m cyan, 2 = +15m amber)
        let curLayer: 0 | 1 | 2 = edge.samples[0]?.layer ?? (edge.isElevatedStructure ? 1 : 0);
        let segPts: THREE.Vector3[] = [];
        for (let i = 0; i < edge.samples.length; i++) {
          const sp = edge.samples[i];
          const lyr: 0 | 1 | 2 = sp.layer ?? (sp.isOverpass || sp.isBridge || sp.isViaduct ? 1 : 0);
          const pt = new THREE.Vector3(sp.x, sp.y + 1.35, sp.z);
          if (lyr !== curLayer && segPts.length >= 2) {
            const mat = curLayer === 2 ? this.level2Mat : curLayer === 1 ? this.level1Mat : this.level0Mat;
            this.highwayLevelsGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(segPts), mat));
            segPts = [segPts[segPts.length - 1].clone()];
            curLayer = lyr;
          }
          segPts.push(pt);

          // S: Highlight 128m chunk boundary crossings along global road corridors
          const ch = worldSpace.worldToChunk(sp.x, sp.z);
          const key = `${ch.cx},${ch.cz}`;
          if (!seamChunksDrawn.has(key)) {
            seamChunksDrawn.add(key);
            const ox = ch.cx * cs;
            const oz = ch.cz * cs;
            const cy = sp.y + 0.55;
            const seamGeo = new THREE.BufferGeometry().setFromPoints([
              new THREE.Vector3(ox, cy, oz),
              new THREE.Vector3(ox + cs, cy, oz),
              new THREE.Vector3(ox + cs, cy, oz + cs),
              new THREE.Vector3(ox, cy, oz + cs),
              new THREE.Vector3(ox, cy, oz),
            ]);
            this.chunkSeamsGroup.add(new THREE.Line(seamGeo, this.seamGridMat));
          }
        }
        if (segPts.length >= 2) {
          const mat = curLayer === 2 ? this.level2Mat : curLayer === 1 ? this.level1Mat : this.level0Mat;
          this.highwayLevelsGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(segPts), mat));
        }
      }

      if (edge.tier === 'ramp' && edge.samples.length >= 2) {
        const rPts = edge.samples.map((sp) => new THREE.Vector3(sp.x, sp.y + 1.6, sp.z));
        this.rampTopologyGroup.add(
          new THREE.Line(new THREE.BufferGeometry().setFromPoints(rPts), this.rampTopoMat)
        );
        const midSp = edge.samples[Math.floor(edge.samples.length * 0.5)];
        const chevronPts = [
          new THREE.Vector3(midSp.x - midSp.nx * 3.5, midSp.y + 2.2, midSp.z - midSp.nz * 3.5),
          new THREE.Vector3(midSp.x + midSp.nz * 5.5, midSp.y + 2.2, midSp.z - midSp.nx * 5.5),
          new THREE.Vector3(midSp.x + midSp.nx * 3.5, midSp.y + 2.2, midSp.z + midSp.nz * 3.5),
        ];
        this.rampTopologyGroup.add(
          new THREE.Line(new THREE.BufferGeometry().setFromPoints(chevronPts), this.level1Mat)
        );
      }
    }

    if (graph.audit.problems.length > 0) {
      const errGeo = new THREE.CylinderGeometry(1.6, 2.4, 36, 8);
      for (const prob of graph.audit.problems) {
        const m = new THREE.Mesh(errGeo, this.errorBeaconMat);
        m.position.set(prob.wx, 28, prob.wz);
        this.errorsGroup.add(m);
      }
      errGeo.dispose();
    }

    // Key K: Red 3D beacons & segments for road geometry & highway alignment violations
    const geomViolations = graph.geometryAudit?.violations ?? [];
    const hwViolations = graph.highwayAlignmentAudit?.violations ?? [];
    if (geomViolations.length > 0 || hwViolations.length > 0) {
      const vGeo = new THREE.CylinderGeometry(1.4, 2.2, 42, 8);
      for (const v of geomViolations) {
        const m = new THREE.Mesh(vGeo, this.errorBeaconMat);
        m.position.set(v.wx, 32, v.wz);
        this.violationsGroup.add(m);
        if (v.segment) {
          const segGeo = new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(v.segment[0].x, 22, v.segment[0].z),
            new THREE.Vector3(v.segment[1].x, 22, v.segment[1].z),
          ]);
          this.violationsGroup.add(new THREE.Line(segGeo, this.tierMats.dangling));
        }
      }
      for (const hv of hwViolations) {
        const m = new THREE.Mesh(vGeo, this.errorBeaconMat);
        m.position.set(hv.wx, 36, hv.wz);
        this.violationsGroup.add(m);
      }
      vGeo.dispose();
    }

    this.rebuildChunkViolationBeacons();
    this.syncFloatingOrigin();
  }

  setChunkGeometryViolations(points: Array<{ wx: number; wz: number; label: string }>): void {
    this.chunkAuditViolations = points.slice(0, 60);
    this.rebuildChunkViolationBeacons();
  }

  private rebuildChunkViolationBeacons(): void {
    this.clearChildren(this.chunkViolationsGroup);
    if (this.chunkAuditViolations.length === 0) return;
    const vGeo = new THREE.CylinderGeometry(1.4, 2.2, 42, 8);
    for (const pt of this.chunkAuditViolations) {
      const m = new THREE.Mesh(vGeo, this.errorBeaconMat);
      m.position.set(pt.wx, 34, pt.wz);
      this.chunkViolationsGroup.add(m);
    }
    vGeo.dispose();
  }

  setVisibility(
    roads: boolean,
    envelope: boolean,
    interchanges: boolean,
    junctions = false,
    terrainClearance = false,
    highwayLevels = false,
    rampTopology = false,
    chunkSeams = false,
    errors = false,
    geometryViolations = false
  ): void {
    this.roadLinesGroup.visible = roads;
    this.envelopeGroup.visible = envelope;
    this.interchangeGroup.visible = interchanges;
    this.junctionGroup.visible = junctions;
    this.terrainGroup.visible = terrainClearance;
    this.highwayLevelsGroup.visible = highwayLevels;
    this.rampTopologyGroup.visible = rampTopology;
    this.chunkSeamsGroup.visible = chunkSeams;
    this.errorsGroup.visible = errors;
    this.violationsGroup.visible = geometryViolations;
  }

  private syncFloatingOrigin(): void {
    worldSpace.worldToRender(0, 0, 0, this.tmpOrigin);
    this.rootGroup.position.set(this.tmpOrigin.x, this.tmpOrigin.y, this.tmpOrigin.z);
  }

  private clearChildren(group: THREE.Group): void {
    while (group.children.length > 0) {
      const child = group.children[group.children.length - 1];
      group.remove(child);
      if (child instanceof THREE.InstancedMesh) {
        child.geometry.dispose();
        if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
        else child.material.dispose();
      } else if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
        child.geometry.dispose();
      }
    }
  }

  dispose(): void {
    this.unsubOrigin?.();
    this.clearChildren(this.roadLinesGroup);
    this.clearChildren(this.envelopeGroup);
    this.clearChildren(this.interchangeGroup);
    this.clearChildren(this.junctionGroup);
    this.clearChildren(this.terrainGroup);
    this.clearChildren(this.highwayLevelsGroup);
    this.clearChildren(this.rampTopologyGroup);
    this.clearChildren(this.chunkSeamsGroup);
    this.clearChildren(this.errorsGroup);
    this.clearChildren(this.chunkViolationsGroup);
    this.clearChildren(this.violationsGroup);
    Object.values(this.tierMats).forEach((m) => m.dispose());
    this.envelopeMat.dispose();
    this.stackMat.dispose();
    this.parcloMat.dispose();
    this.diamondMat.dispose();
    this.trumpetMat.dispose();
    this.junctionValidMat.dispose();
    this.junctionInvalidMat.dispose();
    this.terrainOkMat.dispose();
    this.terrainTunnelMat.dispose();
    this.terrainViaductMat.dispose();
    this.terrainConflictMat.dispose();
    this.level0Mat.dispose();
    this.level1Mat.dispose();
    this.level2Mat.dispose();
    this.rampTopoMat.dispose();
    this.seamGridMat.dispose();
    this.errorBeaconMat.dispose();
    this.junctionValidLineMat.dispose();
    this.junctionInvalidLineMat.dispose();
    this.mergeZoneLineMat.dispose();
  }
}
