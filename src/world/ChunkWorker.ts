import { WorldSpace } from '../core/WorldSpace';
import { RoadGraph, buildRoadGraph } from '../roads/RoadGraph';
import { generateChunkPayload } from './ChunkData';
import { RegionPlan } from './RegionPlan';
import { sampleBaseElevation } from './TerrainGenerator';

export interface ChunkWorkerRequest {
  requestId: number;
  cx: number;
  cz: number;
  lodSegments: number;
  maxInstances: number;
  plan: RegionPlan;
  roadGraph?: RoadGraph;
}

export interface ChunkWorkerResponse {
  requestId: number;
  cx: number;
  cz: number;
  lodSegments: number;
  heights: Float32Array;
  naturalColors: Float32Array;
  zoningColors: Float32Array;
  zoneIds: Uint8Array;
  occupancyUniform: number | null;
  occupancyData: Uint8Array | null;
  scatterInstances: Float32Array;
  buildingSpecs: Float32Array;
  occupiedCount: number;
  error?: string;
}

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<ChunkWorkerRequest>) => void) | null;
  postMessage: (message: ChunkWorkerResponse, transfer?: Transferable[]) => void;
}

const workerScope = globalThis as unknown as WorkerScopeLike;
const workerWorldSpace = new WorldSpace();

let cachedRoadKey = '';
let cachedRoadGraph: RoadGraph | undefined;

function getOrBuildWorkerRoadGraph(plan: RegionPlan, suppliedGraph?: RoadGraph): RoadGraph {
  const key = `${plan.seed}:${plan.repairPass}:${plan.worldSizeMeters}`;
  workerWorldSpace.setWorldSize(plan.worldSizeMeters);
  if (suppliedGraph) {
    cachedRoadGraph = suppliedGraph;
    cachedRoadKey = key;
    return cachedRoadGraph;
  }
  if (cachedRoadGraph && cachedRoadKey === key) {
    return cachedRoadGraph;
  }
  cachedRoadGraph = buildRoadGraph(plan, sampleBaseElevation);
  cachedRoadKey = key;
  return cachedRoadGraph;
}

workerScope.onmessage = (event: MessageEvent<ChunkWorkerRequest>) => {
  const { requestId, cx, cz, lodSegments, maxInstances, plan, roadGraph: suppliedGraph } = event.data;
  try {
    workerWorldSpace.setWorldSize(plan.worldSizeMeters);
    const roadGraph = getOrBuildWorkerRoadGraph(plan, suppliedGraph);
    const payload = generateChunkPayload(
      plan,
      cx,
      cz,
      lodSegments,
      maxInstances,
      workerWorldSpace,
      roadGraph
    );
    const transfers: Transferable[] = [
      payload.heights.buffer,
      payload.naturalColors.buffer,
      payload.zoningColors.buffer,
      payload.zoneIds.buffer,
      payload.scatterInstances.buffer,
      payload.buildingSpecs.buffer,
    ];
    if (payload.occupancyData) {
      transfers.push(payload.occupancyData.buffer);
    }

    workerScope.postMessage(
      {
        requestId,
        ...payload,
      },
      transfers
    );
  } catch (err) {
    const empty = new Float32Array(0);
    workerScope.postMessage({
      requestId,
      cx,
      cz,
      lodSegments,
      heights: empty,
      naturalColors: empty,
      zoningColors: empty,
      zoneIds: new Uint8Array(0),
      occupancyUniform: 0,
      occupancyData: null,
      scatterInstances: empty,
      buildingSpecs: empty,
      occupiedCount: 0,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
