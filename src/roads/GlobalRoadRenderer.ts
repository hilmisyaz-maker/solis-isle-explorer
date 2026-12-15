import * as THREE from 'three';
import { worldEvents } from '../core/EventBus';
import { worldSpace } from '../core/WorldSpace';
import { RoadEdge, RoadGraph, isGlobalCorridorEdge } from './RoadGraph';
import {
  GlobalRoadMeshGroup,
  RoadSharedMaterials,
  buildGlobalRoadMeshGroups,
} from './RoadMeshBuilder';

export interface GlobalRoadRebuildOptions {
  priorityCenter?: { x: number; z: number };
  priorityRadiusMeters?: number;
}

/**
 * Renders continuous Global Road Corridor meshes (highways, ramps, bridges, overpasses,
 * viaducts, tunnels) outside 128 m chunk slicing so elevated decks and highway splines
 * never clip, dangle, or show chunk-border seams at any LOD.
 */
export class GlobalRoadRenderer {
  readonly rootGroup = new THREE.Group();
  private readonly materials: RoadSharedMaterials;
  private groups: GlobalRoadMeshGroup[] = [];
  private builtEdgeIds = new Set<string>();
  private pendingCorridorEdgeIds: string[] = [];
  private currentGraph: RoadGraph | null = null;
  private currentSampleGroundY: ((wx: number, wz: number) => number) | undefined;
  private unsubOrigin: (() => void) | null = null;
  private lastPlayerX = 0;
  private lastPlayerZ = 0;
  private lastRenderDist = 3400;
  private readonly tmpOrigin = { x: 0, y: 0, z: 0 };

  constructor(scene: THREE.Scene, materials: RoadSharedMaterials) {
    this.rootGroup.name = 'GlobalRoadCorridors';
    this.materials = materials;
    scene.add(this.rootGroup);

    this.unsubOrigin = worldEvents.on('originRecentered', () => {
      this.syncFloatingOrigin();
    });
  }

  rebuild(
    graph: RoadGraph,
    sampleGroundY?: (wx: number, wz: number) => number,
    options?: GlobalRoadRebuildOptions
  ): void {
    this.clearMeshes();
    this.currentGraph = graph;
    this.currentSampleGroundY = sampleGroundY;
    this.builtEdgeIds.clear();
    this.pendingCorridorEdgeIds = [];

    const pCenter = options?.priorityCenter;
    const pRadius = options?.priorityRadiusMeters;
    if (pCenter && typeof pRadius === 'number') {
      const immediateSet = new Set<string>();
      const deferred: Array<{ id: string; distSq: number }> = [];
      for (const edge of graph.edges) {
        if (!isGlobalCorridorEdge(edge) || edge.samples.length < 2) continue;
        const cx = (edge.minX + edge.maxX) * 0.5;
        const cz = (edge.minZ + edge.maxZ) * 0.5;
        const dx = cx - pCenter.x;
        const dz = cz - pCenter.z;
        const halfDiag = Math.hypot((edge.maxX - edge.minX) * 0.5, (edge.maxZ - edge.minZ) * 0.5);
        const distSq = dx * dx + dz * dz;
        if (Math.sqrt(distSq) - halfDiag <= pRadius) {
          immediateSet.add(edge.id);
        } else {
          deferred.push({ id: edge.id, distSq });
        }
      }
      deferred.sort((a, b) => a.distSq - b.distSq);
      this.pendingCorridorEdgeIds = deferred.map((d) => d.id);
      this.appendBuiltGroups(
        buildGlobalRoadMeshGroups(graph, this.materials, sampleGroundY, (e: RoadEdge) => immediateSet.has(e.id))
      );
      this.lastPlayerX = pCenter.x;
      this.lastPlayerZ = pCenter.z;
    } else {
      this.appendBuiltGroups(buildGlobalRoadMeshGroups(graph, this.materials, sampleGroundY));
    }
    this.updateVisibility(this.lastPlayerX, this.lastPlayerZ, this.lastRenderDist);
  }

  enqueueMissingCorridors(graph: RoadGraph): void {
    this.currentGraph = graph;
    for (const edge of graph.edges) {
      if (!isGlobalCorridorEdge(edge) || edge.samples.length < 2) continue;
      if (this.builtEdgeIds.has(edge.id)) continue;
      if (!this.pendingCorridorEdgeIds.includes(edge.id)) {
        this.pendingCorridorEdgeIds.push(edge.id);
      }
    }
  }

  hasPendingCorridors(): boolean {
    return this.pendingCorridorEdgeIds.length > 0;
  }

  stepPendingCorridors(budgetMs = 8): boolean {
    if (!this.currentGraph || this.pendingCorridorEdgeIds.length === 0) return true;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    while (this.pendingCorridorEdgeIds.length > 0) {
      const batchSet = new Set<string>();
      const batchCount = Math.min(4, this.pendingCorridorEdgeIds.length);
      for (let i = 0; i < batchCount; i++) {
        const id = this.pendingCorridorEdgeIds.shift()!;
        if (!this.builtEdgeIds.has(id)) batchSet.add(id);
      }
      if (batchSet.size > 0) {
        const nextGroups = buildGlobalRoadMeshGroups(
          this.currentGraph,
          this.materials,
          this.currentSampleGroundY,
          (e) => batchSet.has(e.id)
        );
        this.appendBuiltGroups(nextGroups);
      }
      if (now() - t0 >= budgetMs) break;
    }
    this.updateVisibility(this.lastPlayerX, this.lastPlayerZ, this.lastRenderDist);
    return this.pendingCorridorEdgeIds.length === 0;
  }

  private appendBuiltGroups(built: GlobalRoadMeshGroup[]): void {
    for (let i = 0; i < built.length; i++) {
      this.groups.push(built[i]);
      this.builtEdgeIds.add(built[i].id);
      this.rootGroup.add(built[i].group);
    }
  }

  updateVisibility(
    playerWorldX: number,
    playerWorldZ: number,
    maxRenderDistMeters = 3400
  ): void {
    this.lastPlayerX = playerWorldX;
    this.lastPlayerZ = playerWorldZ;
    this.lastRenderDist = maxRenderDistMeters;

    const origin = worldSpace.getOrigin();
    for (let i = 0; i < this.groups.length; i++) {
      const g = this.groups[i];
      g.group.position.set(g.centerX - origin.x, -origin.y, g.centerZ - origin.z);
      const dist = Math.hypot(g.centerX - playerWorldX, g.centerZ - playerWorldZ);
      g.group.visible = dist <= maxRenderDistMeters + g.boundingRadius;
    }
  }

  syncFloatingOrigin(): void {
    worldSpace.worldToRender(0, 0, 0, this.tmpOrigin);
    const origin = worldSpace.getOrigin();
    for (let i = 0; i < this.groups.length; i++) {
      const g = this.groups[i];
      g.group.position.set(g.centerX - origin.x, -origin.y, g.centerZ - origin.z);
    }
  }

  getActiveGroupCount(): number {
    let count = 0;
    for (let i = 0; i < this.groups.length; i++) {
      if (this.groups[i].group.visible) count++;
    }
    return count;
  }

  getTotalGroupCount(): number {
    return this.groups.length;
  }

  getTotalMeshIssues(): number {
    let total = 0;
    for (let i = 0; i < this.groups.length; i++) {
      total += this.groups[i].meshIssues;
    }
    return total;
  }

  private clearMeshes(): void {
    for (let i = 0; i < this.groups.length; i++) {
      const g = this.groups[i];
      this.rootGroup.remove(g.group);
      for (const geo of g.geometries) {
        geo.dispose();
      }
    }
    this.groups = [];
  }

  dispose(): void {
    this.unsubOrigin?.();
    this.unsubOrigin = null;
    this.clearMeshes();
    this.rootGroup.parent?.remove(this.rootGroup);
  }
}
