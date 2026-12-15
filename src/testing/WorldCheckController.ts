import { extractLightEdgeInputs } from '../city/SettlementGapFiller';
import type {
  ChunkGeometryAuditSummary,
  GapFillAuditSummary,
  GapFillSettlementEntry,
} from '../core/EventBus';
import type { HighwayAlignmentAudit } from '../roads/HighwayAlignment';
import type { RoadEdge, RoadGraph, RoadNode } from '../roads/RoadGraph';
import type { RegionPlan } from '../world/RegionPlan';
import type {
  WorldCheckWorkerRequest,
  WorldCheckWorkerResponse,
} from '../workers/WorldCheckWorker';

export type WorldCheckPhaseState = 'idle' | 'running' | 'done' | 'cancelled' | 'timeout' | 'error';

export interface WorldCheckStatus {
  state: WorldCheckPhaseState;
  progressPct: number;
  currentStep: number;
  totalSteps: number;
  label: string;
  partialSettlements: GapFillSettlementEntry[];
  timeouts: string[];
  gapFillAudit?: GapFillAuditSummary;
  highwayAlignmentAudit?: HighwayAlignmentAudit;
  chunkGeometryAudit?: ChunkGeometryAuditSummary;
  error?: string;
}

export const INITIAL_WORLD_CHECK_STATUS: WorldCheckStatus = {
  state: 'idle',
  progressPct: 0,
  currentStep: 0,
  totalSteps: 0,
  label: 'Full-world check idle (runs in Web Worker on demand)',
  partialSettlements: [],
  timeouts: [],
};

const STEP_STALL_WATCHDOG_MS = 20_500;

export class WorldCheckController {
  private worker: Worker | null = null;
  private runSeq = 0;
  private stallTimer: number | null = null;
  private currentStepLabel = 'WorldCheckWorker';
  private onStatus: (status: WorldCheckStatus) => void;
  private onComplete?: (
    gapFillAudit: GapFillAuditSummary,
    highwayAlignmentAudit: HighwayAlignmentAudit,
    timeouts: string[],
    chunkGeometryAudit?: ChunkGeometryAuditSummary
  ) => void;

  private status: WorldCheckStatus = INITIAL_WORLD_CHECK_STATUS;

  constructor(
    onStatus: (status: WorldCheckStatus) => void,
    onComplete?: (
      gapFillAudit: GapFillAuditSummary,
      highwayAlignmentAudit: HighwayAlignmentAudit,
      timeouts: string[],
      chunkGeometryAudit?: ChunkGeometryAuditSummary
    ) => void
  ) {
    this.onStatus = onStatus;
    this.onComplete = onComplete;
  }

  getStatus(): WorldCheckStatus {
    return this.status;
  }

  private emit(next: WorldCheckStatus): void {
    this.status = next;
    this.onStatus(next);
  }

  private clearWatchdog(): void {
    if (this.stallTimer !== null) {
      window.clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  private armWatchdog(runId: number): void {
    this.clearWatchdog();
    this.stallTimer = window.setTimeout(() => {
      if (runId !== this.runSeq || this.status.state !== 'running') return;
      const timeoutMsg = `TIMEOUT (${this.currentStepLabel})`;
      this.terminateWorker();
      this.emit({
        ...this.status,
        state: 'timeout',
        label: timeoutMsg,
        timeouts: [...this.status.timeouts, timeoutMsg],
      });
    }, STEP_STALL_WATCHDOG_MS);
  }

  private terminateWorker(): void {
    this.clearWatchdog();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  startCheck(plan: RegionPlan, roadGraph: RoadGraph): void {
    this.terminateWorker();
    const runId = ++this.runSeq;
    const isCompact = plan.worldSizeMeters < 12000;
    const compactScale = isCompact ? plan.worldSizeMeters / 16000 : 1.0;

    this.currentStepLabel = 'WorldCheckWorker:init';
    this.emit({
      state: 'running',
      progressPct: 1,
      currentStep: 0,
      totalSteps: plan.settlements.length + 1,
      label: 'Spawning Web Worker for 8m coarse & corridor check...',
      partialSettlements: [],
      timeouts: [],
    });

    const worker = new Worker(
      new URL('../workers/WorldCheckWorker.ts', import.meta.url),
      { type: 'module' }
    );
    this.worker = worker;

    worker.onmessage = (event: MessageEvent<WorldCheckWorkerResponse>) => {
      const msg = event.data;
      if (msg.runId !== runId) return;

      if (msg.type === 'progress') {
        this.currentStepLabel = msg.label;
        this.armWatchdog(runId);
        const partialSettlements = msg.partialSettlement
          ? [
              ...this.status.partialSettlements.filter((s) => s.id !== msg.partialSettlement!.id),
              msg.partialSettlement,
            ]
          : this.status.partialSettlements;
        this.emit({
          ...this.status,
          state: 'running',
          progressPct: msg.pct,
          currentStep: msg.currentStep,
          totalSteps: msg.totalSteps,
          label: msg.label,
          partialSettlements,
          timeouts: msg.timeouts,
        });
        return;
      }

      if (msg.type === 'done') {
        this.terminateWorker();
        if (msg.aborted) {
          this.emit({
            ...this.status,
            state: 'cancelled',
            label: 'Check cancelled by user',
            timeouts: msg.timeouts,
          });
          return;
        }
        const timedOut = msg.timeouts.length > 0;
        const geomViol = msg.chunkGeometryAudit?.totalViolations ?? 0;
        const ok =
          !timedOut &&
          msg.gapFillAudit.totalEmptyGapCount === 0 &&
          msg.highwayAlignmentAudit.corridorOverlaps === 0 &&
          geomViol === 0 &&
          msg.gapFillAudit.passed &&
          msg.highwayAlignmentAudit.passed;
        this.emit({
          state: timedOut ? 'timeout' : 'done',
          progressPct: 100,
          currentStep: this.status.totalSteps,
          totalSteps: this.status.totalSteps,
          label: timedOut
            ? msg.timeouts[0]
            : ok
              ? `PASS • 0 gaps • 0 corridor overlaps • 0 chunk geom errors (${msg.chunkGeometryAudit?.chunksChecked ?? 0} chunks)`
              : `FAIL • ${msg.gapFillAudit.totalEmptyGapCount} gaps • ${msg.highwayAlignmentAudit.corridorOverlaps} overlaps • ${geomViol} geom`,
          partialSettlements: msg.gapFillAudit.settlements,
          timeouts: msg.timeouts,
          gapFillAudit: msg.gapFillAudit,
          highwayAlignmentAudit: msg.highwayAlignmentAudit,
          chunkGeometryAudit: msg.chunkGeometryAudit,
        });
        this.onComplete?.(msg.gapFillAudit, msg.highwayAlignmentAudit, msg.timeouts, msg.chunkGeometryAudit);
        return;
      }

      if (msg.type === 'error') {
        this.terminateWorker();
        this.emit({
          ...this.status,
          state: 'error',
          label: `Worker error: ${msg.message}`,
          error: msg.message,
        });
      }
    };

    worker.onerror = (err) => {
      if (runId !== this.runSeq) return;
      this.terminateWorker();
      this.emit({
        ...this.status,
        state: 'error',
        label: `Worker error: ${err.message || 'Unknown worker failure'}`,
        error: err.message || 'Unknown worker failure',
      });
    };

    const lightEdges = extractLightEdgeInputs(roadGraph.edges);
    const lightNodes: RoadNode[] = Array.from(roadGraph.nodes.values()).map((nd) => ({
      id: nd.id,
      x: nd.x,
      z: nd.z,
      elevation: nd.elevation,
      kind: nd.kind,
      terminusKind: nd.terminusKind,
      edgeIds: nd.edgeIds,
    }));
    const lightHwEdges: RoadEdge[] = roadGraph.edges.map((e) => ({
      id: e.id,
      tier: e.tier,
      roadClass: e.roadClass,
      lanes: e.lanes,
      halfWidth: e.halfWidth,
      shoulderWidth: e.shoulderWidth,
      sidewalkWidth: e.sidewalkWidth,
      envelopeHalfWidth: e.envelopeHalfWidth,
      oneWay: e.oneWay,
      startNodeId: e.startNodeId,
      endNodeId: e.endNodeId,
      samples: e.samples,
      totalLength: e.totalLength,
      trimStart: e.trimStart,
      trimEnd: e.trimEnd,
      mergeZones: e.mergeZones,
      minX: e.minX,
      maxX: e.maxX,
      minZ: e.minZ,
      maxZ: e.maxZ,
      isElevatedStructure: e.isElevatedStructure,
      goreTriangle: e.goreTriangle,
      terminalKind: e.terminalKind,
      nameHint: e.nameHint,
    }));

    const payload: WorldCheckWorkerRequest = {
      type: 'start',
      runId,
      plan,
      lightEdges,
      graphSummary: {
        connectedComponents: roadGraph.connectedComponents,
        danglingEdges: roadGraph.audit.danglingEdges,
        gapFillStreetsAdded: roadGraph.gapFillStreetsAdded ?? 0,
      },
      hwInput: {
        nodes: lightNodes,
        edges: lightHwEdges,
        interchanges: roadGraph.interchanges,
        junctionPatches: roadGraph.junctionPatches,
        compactScale,
      },
    };

    this.armWatchdog(runId);
    // Defer postMessage by a frame so React paints "running" immediately before structured clone
    requestAnimationFrame(() => {
      if (runId !== this.runSeq || !this.worker) return;
      this.worker.postMessage(payload);
    });
  }

  cancelCheck(): void {
    if (this.status.state !== 'running') return;
    const runId = this.runSeq;
    this.runSeq++;
    try {
      this.worker?.postMessage({ type: 'cancel', runId } satisfies WorldCheckWorkerRequest);
    } catch {
      // Ignore if terminating immediately
    }
    this.terminateWorker();
    this.emit({
      ...this.status,
      state: 'cancelled',
      label: 'Check cancelled',
    });
  }

  dispose(): void {
    this.runSeq++;
    this.terminateWorker();
  }
}
