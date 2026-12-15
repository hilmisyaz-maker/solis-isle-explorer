import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FEATURE_FLAGS,
  JUNCTION_SOLVER_CONFIG,
  TRAFFIC_SIGNAL_CONFIG,
} from '../config/WorldConfig';
import { auditChunksGeometryAsync } from '../testing/ChunkGeometryAudit';
import { getCompactTestFixture } from '../testing/TestWorldFixture';
import { planTrafficSignalsAndSigns } from '../traffic/TrafficSignalSystem';
import { sampleTerrainHeight } from '../world/TerrainGenerator';
import {
  SolverIncidentRay,
  solveJunctionPatchV2,
  triangulatePolygonEarClipXZ,
} from './JunctionSolver';
import { RoadEdge, RoadNode, evaluateEdgeAtS } from './RoadGraph';
import { STREET_LIGHT_STYLE_CONFIG, planStreetLights } from './StreetLightPlanner';

function makeSyntheticEdge(
  id: string,
  nodeA: RoadNode,
  nodeB: RoadNode,
  tier: 'arterial' | 'collector' | 'local' = 'local'
): RoadEdge {
  const dx = nodeB.x - nodeA.x;
  const dz = nodeB.z - nodeA.z;
  const len = Math.hypot(dx, dz) || 1;
  const tx = dx / len;
  const tz = dz / len;
  const nx = -tz;
  const nz = tx;
  const halfWidth = tier === 'arterial' ? 7.2 : tier === 'collector' ? 5.2 : 4.2;
  const shoulderWidth = tier === 'arterial' ? 1.5 : 0.8;
  const sidewalkWidth = 2.0;
  const samples = [];
  const steps = 6;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    samples.push({
      x: nodeA.x + dx * t,
      y: nodeA.elevation,
      z: nodeA.z + dz * t,
      tx,
      tz,
      nx,
      nz,
      s: len * t,
      isBridge: false,
      isOverpass: false,
    });
  }
  return {
    id,
    tier,
    roadClass: tier,
    lanes: tier === 'arterial' ? 4 : 2,
    halfWidth,
    shoulderWidth,
    sidewalkWidth,
    envelopeHalfWidth: halfWidth + shoulderWidth + sidewalkWidth + 2,
    oneWay: false,
    startNodeId: nodeA.id,
    endNodeId: nodeB.id,
    samples,
    totalLength: len,
    trimStart: 0,
    trimEnd: 0,
    mergeZones: [],
    minX: Math.min(nodeA.x, nodeB.x) - 12,
    maxX: Math.max(nodeA.x, nodeB.x) + 12,
    minZ: Math.min(nodeA.z, nodeB.z) - 12,
    maxZ: Math.max(nodeA.z, nodeB.z) + 12,
    isElevatedStructure: false,
  };
}

function buildSyntheticJunction(
  anglesDeg: number[],
  tier: 'arterial' | 'collector' | 'local' = 'local'
) {
  const center: RoadNode = {
    id: 'n-center',
    x: 0,
    z: 0,
    elevation: 10,
    kind: 'intersection',
    edgeIds: [],
  };
  const rays: SolverIncidentRay[] = [];
  anglesDeg.forEach((deg, idx) => {
    const rad = (deg * Math.PI) / 180;
    const endNode: RoadNode = {
      id: `n-end-${idx}`,
      x: Math.cos(rad) * 60,
      z: Math.sin(rad) * 60,
      elevation: 10,
      kind: 'endpoint',
      edgeIds: [`e-${idx}`],
    };
    const edge = makeSyntheticEdge(`e-${idx}`, center, endNode, tier);
    center.edgeIds.push(edge.id);
    rays.push({
      edge,
      isStart: true,
      dirX: Math.cos(rad),
      dirZ: Math.sin(rad),
      angle: rad,
      halfWidth: edge.halfWidth,
      halfTotalWidth: edge.halfWidth + edge.shoulderWidth,
      elevAtNode: center.elevation,
    });
  });
  return { center, rays };
}

test('JunctionSolver V2 builds valid ear-clipped patches across 3/4/5-way, skewed, Y-median, and 6-leg roundabout', () => {
  assert.equal(FEATURE_FLAGS.junctionSolverV2, true, 'junctionSolverV2 default on');

  const cases: Array<{
    name: string;
    angles: number[];
    tier?: 'arterial' | 'local';
    expectRoundabout?: boolean;
    expectIsland?: boolean;
  }> = [
    { name: '3-way', angles: [0, 90, 180] },
    { name: '4-way', angles: [0, 90, 180, 270], tier: 'arterial' },
    { name: '5-way', angles: [0, 72, 144, 216, 288] },
    { name: 'skewed', angles: [0, 48, 180, 228] },
    { name: 'y-median', angles: [0, 21, 180], expectIsland: true },
    { name: 'roundabout-6', angles: [0, 60, 120, 180, 240, 300], expectRoundabout: true },
  ];

  for (const c of cases) {
    const { center, rays } = buildSyntheticJunction(c.angles, c.tier ?? 'local');
    const jp = solveJunctionPatchV2(center, rays, center.elevation, evaluateEdgeAtS, true);
    assert.ok(jp, `${c.name}: expected patch`);
    assert.equal(jp.patchValid, true, `${c.name}: expected patchValid=true (${jp.patchReason})`);
    assert.ok(jp.triangles && jp.triangles.length >= 3, `${c.name}: expected ear-clipped triangles`);

    if (c.expectRoundabout) {
      assert.equal(jp.isRoundabout, true, `${c.name}: >5 approaches converted to roundabout`);
      assert.ok((jp.medianIslands?.length ?? 0) >= 1, `${c.name}: roundabout center island generated`);
    }
    if (c.expectIsland) {
      assert.ok((jp.medianIslands?.length ?? 0) >= 1, `${c.name}: acute angle <25° gets Y-median island`);
    }

    for (const sb of jp.stopBars) {
      assert.ok(sb.halfWidth <= 4.5, `${c.name}: stopBar spans incoming lane only (hw=${sb.halfWidth})`);
    }
  }

  // Direct ear-clipping test on a concave polygon
  const concave = [
    { x: -10, z: -10 },
    { x: 0, z: -4 },
    { x: 10, z: -10 },
    { x: 4, z: 0 },
    { x: 10, z: 10 },
    { x: 0, z: 4 },
    { x: -10, z: 10 },
    { x: -4, z: 0 },
  ];
  const ear = triangulatePolygonEarClipXZ(concave);
  assert.equal(ear.valid, true, 'concave polygon ear-clips cleanly');
  assert.ok(ear.minAreaSqM >= 0.1, 'ear tris >= 0.1 m2');
  assert.ok(ear.minAngleDeg >= 20, `ear minAngleDeg ${ear.minAngleDeg.toFixed(1)} >= 20`);
});

test('Compact 4 km fixture passes per-chunk geometry audit, signal mast dimensions, pole heights, and gentle cut slopes', async () => {
  const fixture = getCompactTestFixture();
  const { plan, roadGraph } = fixture;

  const sigNet = planTrafficSignalsAndSigns(roadGraph);
  for (const hd of sigNet.heads) {
    if (hd.kind === 'mast_arm') {
      assert.ok(
        hd.armSpanMeters >= TRAFFIC_SIGNAL_CONFIG.mastArmMinMeters &&
          hd.armSpanMeters <= TRAFFIC_SIGNAL_CONFIG.mastArmMaxMeters,
        `mastArm ${hd.armSpanMeters}m within 6-8m`
      );
      assert.ok(hd.headY - hd.poleY >= 4.5, 'signal head elevated on mast');
    }
  }

  const lights = planStreetLights(roadGraph, plan);
  for (const lt of lights) {
    const cfg = STREET_LIGHT_STYLE_CONFIG[lt.style];
    if (lt.style === 'local_lantern' || lt.style === 'cbd_decorative' || lt.style === 'promenade') {
      assert.ok(cfg.heightMeters <= 6.0, `${lt.style} height <= 6m`);
    } else if (lt.style === 'arterial_single') {
      assert.ok(cfg.heightMeters <= 10.0, `arterial height <= 10m`);
    } else if (lt.style === 'freeway_double') {
      assert.ok(cfg.heightMeters <= 12.0, `highway height <= 12m`);
    } else if (lt.style === 'high_mast') {
      assert.ok(cfg.heightMeters >= 25 && cfg.heightMeters <= 30, 'high_mast 25-30m');
    }
  }

  const auditRes = await auditChunksGeometryAsync(plan, roadGraph, {
    yieldEveryMs: 8,
    maxAutoFixPasses: 3,
    maxChunksToAudit: 90,
  });
  const s = auditRes.summary;
  assert.equal(s.curbLaneOverlaps, 0, '0 sidewalk/curb lane overlaps');
  assert.equal(s.markingOverlaps, 0, '0 overlapping crosswalks/stop bars');
  assert.equal(s.unreadableTextDecals, 0, '0 unreadable text decals');
  assert.equal(s.steepTerrainCraters, 0, '0 steep (>1:1.5) terrain craters');
  assert.equal(s.thickDeckSkirts, 0, '0 thick (>0.6m) deck skirts');
  assert.equal(s.cutoffDeckEnds, 0, '0 cut-off deck ends');
  assert.equal(s.tiltedSignals, 0, '0 tilted/oversized signal masts');
  assert.equal(s.poleViolations, 0, '0 pole height/building clearance violations');
  assert.equal(
    s.smallOrSliverTris,
    0,
    `0 sliver junction patch triangles (<0.1m2 or <20deg): ${JSON.stringify(s.violationPoints?.slice(0, 4))}`
  );

  const hCbd = sampleTerrainHeight(plan.cbd.x, plan.cbd.z, plan, roadGraph);
  assert.ok(Number.isFinite(hCbd), 'finite graded terrain height at CBD');
});
