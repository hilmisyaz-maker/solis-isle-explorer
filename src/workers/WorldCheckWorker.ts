import {
  auditSettlementGapFillAsync,
  LightEdgeSegmentInput,
} from '../city/SettlementGapFiller';
import type {
  ChunkGeometryAuditSummary,
  GapFillAuditSummary,
  GapFillSettlementEntry,
} from '../core/EventBus';
import { WorldSpace } from '../core/WorldSpace';
import {
  auditHighwayAlignmentsAsync,
  type HighwayAlignmentAudit,
} from '../roads/HighwayAlignment';
import type {
  JunctionPatchSpec,
  InterchangeSpec,
  RoadEdge,
  RoadGraph,
  RoadNode,
} from '../roads/RoadGraph';
import { auditChunksGeometryAsync } from '../testing/ChunkGeometryAudit';
import type { RegionPlan } from '../world/RegionPlan';

export interface WorldCheckStartMessage {
  type: 'start';
  runId: number;
  plan: RegionPlan;
  lightEdges: LightEdgeSegmentInput[];
  graphSummary: {
    connectedComponents: number;
    danglingEdges: number;
    gapFillStreetsAdded: number;
  };
  hwInput: {
    nodes: RoadNode[];
    edges: RoadEdge[];
    interchanges: InterchangeSpec[];
    junctionPatches: JunctionPatchSpec[];
    compactScale: number;
  };
}

export interface WorldCheckCancelMessage {
  type: 'cancel';
  runId: number;
}

export type WorldCheckWorkerRequest = WorldCheckStartMessage | WorldCheckCancelMessage;

export type WorldCheckWorkerResponse =
  | {
      type: 'progress';
      runId: number;
      pct: number;
      currentStep: number;
      totalSteps: number;
      label: string;
      partialSettlement?: GapFillSettlementEntry;
      timeouts: string[];
    }
  | {
      type: 'done';
      runId: number;
      aborted: boolean;
      timeouts: string[];
      gapFillAudit: GapFillAuditSummary;
      highwayAlignmentAudit: HighwayAlignmentAudit;
      chunkGeometryAudit?: ChunkGeometryAuditSummary;
    }
  | {
      type: 'error';
      runId: number;
      message: string;
    };

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<WorldCheckWorkerRequest>) => void) | null;
  postMessage: (message: WorldCheckWorkerResponse) => void;
}

const workerScope = globalThis as unknown as WorkerScopeLike;

let activeRunId = 0;
let activeSignal: { aborted: boolean } | null = null;

workerScope.onmessage = (event: MessageEvent<WorldCheckWorkerRequest>) => {
  const msg = event.data;
  if (msg.type === 'cancel') {
    if (msg.runId === activeRunId && activeSignal) {
      activeSignal.aborted = true;
    }
    return;
  }

  if (msg.type === 'start') {
    if (activeSignal) activeSignal.aborted = true;
    activeRunId = msg.runId;
    const signal = { aborted: false };
    activeSignal = signal;
    void runWorkerChecks(msg, signal);
  }
};

function buildWorkerRoadGraph(msg: WorldCheckStartMessage): RoadGraph {
  const space = new WorldSpace(undefined, msg.plan.worldSizeMeters);
  const nodes = new Map<string, RoadNode>();
  for (const nd of msg.hwInput.nodes) nodes.set(nd.id, nd);

  const chunkEdgeIndex = new Map<string, number[]>();
  const chunkSets = new Map<string, Set<number>>();
  for (let ei = 0; ei < msg.hwInput.edges.length; ei++) {
    const ed = msg.hwInput.edges[ei];
    for (const sp of ed.samples) {
      const c = space.worldToChunk(sp.x, sp.z);
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const key = space.chunkKey(c.cx + dx, c.cz + dz);
          let set = chunkSets.get(key);
          if (!set) {
            set = new Set<number>();
            chunkSets.set(key, set);
          }
          set.add(ei);
        }
      }
    }
  }
  for (const [k, s] of chunkSets) chunkEdgeIndex.set(k, Array.from(s));

  return {
    seed: msg.plan.seed,
    nodes,
    edges: msg.hwInput.edges,
    interchanges: msg.hwInput.interchanges,
    junctionPatches: msg.hwInput.junctionPatches,
    tunnels: [],
    viaducts: [],
    suburbLayouts: new Map(),
    cutCount: 0,
    fillCount: 0,
    switchbackCount: 0,
    bridgeCount: 0,
    connectedComponents: msg.graphSummary.connectedComponents,
    audit: {
      danglingEdges: msg.graphSummary.danglingEdges,
      overlappingUnconnectedRoads: 0,
      junctionCount: msg.hwInput.junctionPatches.length,
      junctionsWithPatch: msg.hwInput.junctionPatches.length,
      mergeZoneCount: 0,
      singleSurfaceMerges: 0,
      waterOrCliffDeadEnds: 0,
      minRadiusViolations: 0,
      carTraversalPassed: true,
      interchangeCount: msg.hwInput.interchanges.length,
      parcloCount: 0,
      terrainClearanceViolations: 0,
      simulatedCarMaxBumpCmPerM: 0,
      maxGradesByTier: { arterial: 0, collector: 0, highway: 0, local: 0, ramp: 0 },
      clearanceConflicts: [],
      endCapViolations: 0,
      continuityViolations: 0,
      coplanarDeckViolations: 0,
      floatingDeckViolations: 0,
      urbanStreetsOnStilts: 0,
      interchangeMovementRatePct: 100,
      partialInterchanges: 0,
      liftedNonHighwayRoads: 0,
      nonHighwayPiers: 0,
      rootCauseAudit: [],
      problems: [],
    },
    chunkEdgeIndex,
  };
}

async function runWorkerChecks(
  msg: WorldCheckStartMessage,
  signal: { aborted: boolean }
): Promise<void> {
  const { runId, plan, lightEdges, graphSummary, hwInput } = msg;
  try {
    const allTimeouts: string[] = [];
    const totalSettlements = plan.settlements.length;

    const nodeMap = new Map<string, RoadNode>();
    for (const nd of hwInput.nodes) nodeMap.set(nd.id, nd);
    const edgeById = new Map<string, RoadEdge>();
    for (const ed of hwInput.edges) edgeById.set(ed.id, ed);

    // Phase 1: Time-sliced highway alignment & protected-corridor overlap check (0..25%)
    workerScope.postMessage({
      type: 'progress',
      runId,
      pct: 4,
      currentStep: 0,
      totalSteps: totalSettlements + 2,
      label: 'Checking highway alignments & corridors...',
      timeouts: [],
    });

    const hwRes = await auditHighwayAlignmentsAsync(
      nodeMap,
      hwInput.edges,
      edgeById,
      hwInput.interchanges,
      plan,
      hwInput.compactScale,
      1,
      {
        yieldEveryMs: 6,
        timeoutMs: 20_000,
        signal,
        onBatchProgress: (done, total, fnName) => {
          const pct = Math.min(24, 4 + Math.round((done / Math.max(1, total)) * 20));
          workerScope.postMessage({
            type: 'progress',
            runId,
            pct,
            currentStep: 0,
            totalSteps: totalSettlements + 2,
            label: `Checking corridors (${done}/${total}) [${fnName}]`,
            timeouts: [...allTimeouts],
          });
        },
      }
    );

    if (hwRes.timeouts.length > 0) {
      allTimeouts.push(...hwRes.timeouts);
    }
    if (signal.aborted) {
      workerScope.postMessage({
        type: 'done',
        runId,
        aborted: true,
        timeouts: allTimeouts,
        gapFillAudit: {
          passed: false,
          settlements: [],
          minCoveragePct: 0,
          maxGapMeters: 0,
          totalBuildingsAdded: 0,
          totalStreetsAdded: graphSummary.gapFillStreetsAdded,
          totalEmptyGapCount: 0,
          unroadedBuildings: 0,
          streetConnectedPct: 100,
          corridorOverlaps: hwRes.corridorOverlaps,
          gapRects: [],
        },
        highwayAlignmentAudit: hwRes,
      });
      return;
    }

    // Phase 2: Time-sliced 8m coarse typed-array gap check, one settlement at a time (25..65%)
    const gapRes = await auditSettlementGapFillAsync(
      plan,
      lightEdges,
      {
        connectedComponents: graphSummary.connectedComponents,
        danglingEdges: graphSummary.danglingEdges,
        corridorOverlaps: hwRes.corridorOverlaps,
      },
      {
        streetsAdded: graphSummary.gapFillStreetsAdded,
        cellMeters: 8,
        yieldEveryMs: 6,
        settlementTimeoutMs: 20_000,
        signal,
        onSettlementProgress: (ev) => {
          if (ev.timedOut && ev.timeoutFunction) {
            allTimeouts.push(`TIMEOUT (${ev.timeoutFunction})`);
          }
          const pct = Math.min(
            64,
            25 + Math.round((ev.settlementIndex / Math.max(1, ev.settlementCount)) * 39)
          );
          workerScope.postMessage({
            type: 'progress',
            runId,
            pct,
            currentStep: ev.settlementIndex + 1,
            totalSteps: ev.settlementCount + 2,
            label: ev.entry
              ? `Checked ${ev.settlementName} (${ev.entry.coveragePct}% cov, ${ev.entry.emptyGapCount} gaps)`
              : `Scanning ${ev.settlementName} (${ev.settlementIndex + 1}/${ev.settlementCount})...`,
            partialSettlement: ev.entry,
            timeouts: [...allTimeouts],
          });
        },
      }
    );

    if (gapRes.timeouts.length > 0) {
      allTimeouts.push(...gapRes.timeouts);
    }

    let chunkGeometryAudit: ChunkGeometryAuditSummary | undefined;
    if (!signal.aborted && !gapRes.aborted) {
      // Phase 3: Time-sliced per-chunk visual/geometry audit (65..99%)
      const workerGraph = buildWorkerRoadGraph(msg);
      const chunkRes = await auditChunksGeometryAsync(plan, workerGraph, {
        yieldEveryMs: 6,
        batchTimeoutMs: 20_000,
        maxAutoFixPasses: 3,
        signal,
        onChunkProgress: (checked, total, passIdx, label) => {
          const pct = Math.min(99, 65 + Math.round((checked / Math.max(1, total)) * 34));
          workerScope.postMessage({
            type: 'progress',
            runId,
            pct,
            currentStep: totalSettlements + 1,
            totalSteps: totalSettlements + 2,
            label: `${label} [p${passIdx}]`,
            timeouts: [...allTimeouts],
          });
        },
      });
      chunkGeometryAudit = chunkRes.summary;
      if (chunkRes.timeouts.length > 0) allTimeouts.push(...chunkRes.timeouts);
    }

    const combinedTimeouts = Array.from(new Set(allTimeouts));
    workerScope.postMessage({
      type: 'done',
      runId,
      aborted: signal.aborted || gapRes.aborted,
      timeouts: combinedTimeouts,
      gapFillAudit: {
        passed: gapRes.passed && combinedTimeouts.length === 0,
        settlements: gapRes.settlements,
        minCoveragePct: gapRes.minCoveragePct,
        maxGapMeters: gapRes.maxGapMeters,
        totalBuildingsAdded: gapRes.totalBuildingsAdded,
        totalStreetsAdded: gapRes.totalStreetsAdded,
        totalEmptyGapCount: gapRes.totalEmptyGapCount,
        unroadedBuildings: gapRes.unroadedBuildings,
        streetConnectedPct: gapRes.streetConnectedPct,
        corridorOverlaps: hwRes.corridorOverlaps,
        gapRects: gapRes.gapRects,
      },
      highwayAlignmentAudit: hwRes,
      chunkGeometryAudit,
    });
  } catch (err) {
    workerScope.postMessage({
      type: 'error',
      runId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
