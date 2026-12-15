import {
  RegionPlan,
  StreetPatternId,
  SuburbClusterPlan,
  evaluateCoastSignedDist,
} from '../world/RegionPlan';
import { Point2D, clamp, dist2D, mulberry32 } from '../world/Noise';

export interface SuburbStreetSegment {
  points: Point2D[];
  tier: 'collector' | 'local';
  isLoopOrCulDeSac: boolean;
  deadEndKind?: 'culdesac' | 'hammerhead' | 'gate';
}

export interface SuburbLotPlacement {
  wx: number;
  wz: number;
  yawRad: number;
  width: number;
  depth: number;
  styleIdx: number; // 0..31 (32 house styles)
  roofColorIdx: number;
  colorIdx: number;
  hasGarage: boolean;
  drivewayLen: number;
  patternId: StreetPatternId;
  clusterId: string;
  isParkPad?: boolean;
  isClubhouse?: boolean;
  isTownhouse?: boolean;
}

export interface SuburbClusterLayout {
  clusterId: string;
  patternId: StreetPatternId;
  entryPoint: Point2D;
  streets: SuburbStreetSegment[];
  lots: SuburbLotPlacement[];
  totalStreetLength: number;
  loopAndCulDeSacLength: number;
  loopAndCulDeSacRatio: number;
}

export const STREET_PATTERN_LABELS: Record<StreetPatternId, string> = {
  rectilinear_grid: 'Rectilinear Grid w/ Alleys',
  offset_grid: 'Offset Grid w/ T-Junctions',
  fused_grid: 'Fused Grid + Greenway',
  herringbone: 'Herringbone Collector Spurs',
  linear_ribbon: 'Linear Corridor Ribbon',
  waterfront_comb: 'Waterfront Comb (REF 5)',
  radial_spoke: 'Radial Spoke & Roundabout',
  contour_hillside: 'Contour Hillside Switchbacks',
  loop_lollipop: 'Loop-and-Lollipop + Paths',
  gated_resort: 'Gated Resort Loop',
  garden_city_crescent: 'Garden-City Crescents',
  townhouse_court: 'Townhouse & Apt Courts',
  rural_estates: 'Rural Estates & Farm Lanes',
  planned_new_town: 'Planned New-Town Boulevards',
};

const ALL_PATTERN_IDS: StreetPatternId[] = Object.keys(
  STREET_PATTERN_LABELS
) as StreetPatternId[];

/**
 * Checks whether a point inside a cluster is dry and safely clear of coast/water.
 */
function isDryLotPoint(wx: number, wz: number, plan: RegionPlan, minMargin = 48): boolean {
  const isCompact = plan.worldSizeMeters < 12000;
  const scale = isCompact ? plan.worldSizeMeters / 16000 : 1;
  const edgePad = isCompact ? 56 : 120;
  const half = plan.worldSizeMeters * 0.5 - edgePad;
  if (Math.abs(wx) > half || Math.abs(wz) > half) return false;
  return evaluateCoastSignedDist(wx, wz, plan) < -minMargin * scale;
}

/**
 * Generates streets, intersections/loops, and street-aligned house lots with exact driveways
 * for one SuburbClusterPlan using its assigned StreetPatternId (strictly <= 35% loops/cul-de-sacs).
 */
export function buildSuburbClusterLayout(
  cluster: SuburbClusterPlan,
  plan: RegionPlan,
  seed: number
): SuburbClusterLayout {
  const rng = mulberry32(seed + Math.round(cluster.x * 13 + cluster.z * 29));
  const cos = Math.cos(cluster.collectorAngle);
  const sin = Math.sin(cluster.collectorAngle);
  const toWorld = (lx: number, lz: number): Point2D => ({
    x: cluster.x + lx * cos - lz * sin,
    z: cluster.z + lx * sin + lz * cos,
  });

  const streets: SuburbStreetSegment[] = [];
  const isCompact = plan.worldSizeMeters < 12000;
  const R = clamp(cluster.radius * 0.62, isCompact ? 64 : 165, isCompact ? 110 : 255);
  const p = cluster.patternId;

  const pushStreet = (
    localPts: Array<[number, number]>,
    tier: 'collector' | 'local',
    isLoopOrCulDeSac: boolean,
    deadEndKind?: 'culdesac' | 'hammerhead' | 'gate'
  ): void => {
    const worldPts = localPts.map(([lx, lz]) => toWorld(lx, lz));
    // Keep only segments on dry land
    const dryPts = worldPts.filter((pt) => isDryLotPoint(pt.x, pt.z, plan, 44));
    if (dryPts.length >= 2) {
      streets.push({ points: dryPts, tier, isLoopOrCulDeSac, deadEndKind });
    }
  };

  // Entry anchor is at local (0, -R) so external road planner connects right into the spine!
  let entryLocal: [number, number] = [0, -R];

  switch (p) {
    case 'rectilinear_grid': {
      // Short interconnected city blocks with rear alleys (0% loops/cul-de-sacs)
      pushStreet([[0, -R], [0, R]], 'collector', false);
      for (const lx of [-R * 0.68, R * 0.68]) {
        pushStreet([[lx, -R * 0.85], [lx, R * 0.85]], 'local', false);
      }
      for (const lz of [-R * 0.72, -R * 0.24, R * 0.24, R * 0.72]) {
        pushStreet([[-R * 0.82, lz], [R * 0.82, lz]], 'local', false);
      }
      break;
    }

    case 'offset_grid': {
      // Staggered T-junction grid blocks
      pushStreet([[0, -R], [0, R]], 'collector', false);
      pushStreet([[-R * 0.85, -R * 0.6], [0, -R * 0.6]], 'local', false);
      pushStreet([[-R * 0.85, R * 0.15], [0, R * 0.15]], 'local', false);
      pushStreet([[-R * 0.85, R * 0.75], [0, R * 0.75]], 'local', false);
      pushStreet([[0, -R * 0.3], [R * 0.85, -R * 0.3]], 'local', false);
      pushStreet([[0, R * 0.42], [R * 0.85, R * 0.42]], 'local', false);
      pushStreet([[-R * 0.75, -R * 0.6], [-R * 0.75, R * 0.75]], 'local', false);
      pushStreet([[R * 0.75, -R * 0.72], [R * 0.75, R * 0.78]], 'local', false);
      pushStreet([[-R * 0.85, -R * 0.72], [R * 0.85, -R * 0.72]], 'local', false);
      pushStreet([[-R * 0.85, R * 0.78], [R * 0.85, R * 0.78]], 'local', false);
      break;
    }

    case 'fused_grid': {
      // Perimeter arterial/collector loop + interior cross + short cul-de-sac spurs (< 25%)
      pushStreet([[0, -R], [0, R * 0.82]], 'collector', false);
      pushStreet([[-R * 0.78, -R * 0.75], [R * 0.78, -R * 0.75]], 'local', false);
      pushStreet([[-R * 0.78, R * 0.75], [R * 0.78, R * 0.75]], 'local', false);
      pushStreet([[-R * 0.78, -R * 0.75], [-R * 0.78, R * 0.75]], 'local', false);
      pushStreet([[R * 0.78, -R * 0.75], [R * 0.78, R * 0.75]], 'local', false);
      pushStreet([[-R * 0.78, 0], [R * 0.78, 0]], 'local', false);
      pushStreet([[0, -R * 0.36], [-R * 0.34, -R * 0.36]], 'local', true, 'culdesac');
      pushStreet([[0, R * 0.38], [R * 0.34, R * 0.38]], 'local', true, 'culdesac');
      break;
    }

    case 'herringbone': {
      // Parallel cross streets & short hammerheads off central collector spine
      pushStreet([[0, -R], [0, R * 0.88]], 'collector', false);
      pushStreet([[-R * 0.84, -R * 0.65], [R * 0.84, -R * 0.65]], 'local', false);
      pushStreet([[-R * 0.84, 0], [R * 0.84, 0]], 'local', false);
      pushStreet([[-R * 0.84, R * 0.65], [R * 0.84, R * 0.65]], 'local', false);
      pushStreet([[-R * 0.84, -R * 0.65], [-R * 0.84, R * 0.65]], 'local', false);
      pushStreet([[R * 0.84, -R * 0.65], [R * 0.84, R * 0.65]], 'local', false);
      pushStreet([[-R * 0.42, -R * 0.32], [-R * 0.42, 0]], 'local', true, 'hammerhead');
      pushStreet([[R * 0.42, R * 0.32], [R * 0.42, R * 0.65]], 'local', true, 'hammerhead');
      break;
    }

    case 'linear_ribbon': {
      // Main ribbon road + two parallel frontage lanes
      const ribOff = Math.min(58, R * 0.54);
      entryLocal = [-R, 0];
      pushStreet([[-R, 0], [R, 0]], 'collector', false);
      pushStreet([[-R * 0.85, -ribOff], [R * 0.85, -ribOff]], 'local', false);
      pushStreet([[-R * 0.85, ribOff], [R * 0.85, ribOff]], 'local', false);
      for (const lx of [-R * 0.75, 0, R * 0.75]) {
        pushStreet([[lx, -ribOff], [lx, ribOff]], 'local', false);
      }
      break;
    }

    case 'waterfront_comb': {
      // REF 5 Waterfront Comb: promenade road parallel to shore + straight perpendicular streets ending cleanly
      entryLocal = [0, -R * 0.92];
      pushStreet([[0, -R * 0.92], [-R * 0.85, -R * 0.48]], 'collector', false);
      pushStreet([[-R * 0.85, -R * 0.48], [R * 0.85, -R * 0.48]], 'collector', false);
      pushStreet([[-R * 0.85, R * 0.45], [R * 0.85, R * 0.45]], 'local', false);
      const combCols = [-R * 0.78, -R * 0.39, 0, R * 0.39, R * 0.78];
      for (const lx of combCols) {
        pushStreet([[lx, -R * 0.48], [lx, R * 0.45]], 'local', false);
      }
      break;
    }

    case 'radial_spoke': {
      // Central mini-roundabout ring + 4 radial spokes + outer octagon collector
      const rIn = Math.min(34, R * 0.34);
      const ringIn: Array<[number, number]> = [];
      const ringOut: Array<[number, number]> = [];
      for (let i = 0; i <= 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        ringIn.push([Math.sin(a) * rIn, -Math.cos(a) * rIn]);
        ringOut.push([Math.sin(a) * R * 0.82, -Math.cos(a) * R * 0.82]);
      }
      pushStreet([[0, -R], [0, -rIn]], 'collector', false);
      pushStreet(ringIn, 'collector', false);
      pushStreet(ringOut, 'local', false);
      for (let k = 1; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        if (k % 2 === 0 || k === 4) {
          pushStreet(
            [[Math.sin(a) * rIn, -Math.cos(a) * rIn], [Math.sin(a) * R * 0.82, -Math.cos(a) * R * 0.82]],
            'local',
            false
          );
        }
      }
      break;
    }

    case 'contour_hillside': {
      // S-curve contour terraces + hairpin switchback connector + view lots
      pushStreet([[0, -R], [R * 0.45, -R * 0.6], [-R * 0.45, -R * 0.15], [R * 0.45, R * 0.35], [0, R * 0.8]], 'collector', false);
      pushStreet([[-R * 0.85, -R * 0.45], [0, -R * 0.55], [R * 0.85, -R * 0.42]], 'local', false);
      pushStreet([[-R * 0.85, R * 0.12], [0, R * 0.02], [R * 0.85, R * 0.16]], 'local', false);
      pushStreet([[-R * 0.85, R * 0.65], [0, R * 0.72], [R * 0.85, R * 0.62]], 'local', false);
      pushStreet([[-R * 0.82, -R * 0.45], [-R * 0.82, R * 0.65]], 'local', false);
      pushStreet([[R * 0.82, -R * 0.42], [R * 0.82, R * 0.62]], 'local', false);
      break;
    }

    case 'loop_lollipop': {
      // Connected spine + outer rectangle + 2 lollipop cul-de-sacs (strictly <= 30% length)
      pushStreet([[0, -R], [0, R * 0.78]], 'collector', false);
      pushStreet([[-R * 0.8, -R * 0.68], [R * 0.8, -R * 0.68], [R * 0.8, R * 0.78], [-R * 0.8, R * 0.78], [-R * 0.8, -R * 0.68]], 'local', false);
      pushStreet([[-R * 0.8, 0.05 * R], [R * 0.8, 0.05 * R]], 'local', false);
      pushStreet([[0, -R * 0.32], [-R * 0.36, -R * 0.32]], 'local', true, 'culdesac');
      pushStreet([[0, R * 0.42], [R * 0.36, R * 0.42]], 'local', true, 'culdesac');
      break;
    }

    case 'gated_resort': {
      // Single gated entrance -> main boulevard -> resort loop + clubhouse drive
      pushStreet([[0, -R], [0, -R * 0.45]], 'collector', false);
      pushStreet([[-R * 0.75, -R * 0.45], [R * 0.75, -R * 0.45], [R * 0.75, R * 0.65], [-R * 0.75, R * 0.65], [-R * 0.75, -R * 0.45]], 'local', false);
      pushStreet([[-R * 0.75, R * 0.1], [R * 0.75, R * 0.1]], 'local', false);
      pushStreet([[0, R * 0.65], [0, R * 0.88]], 'local', true, 'gate');
      break;
    }

    case 'garden_city_crescent': {
      // Twin curved crescent avenues around a central Village Green + cross connectors
      pushStreet([[0, -R], [0, R * 0.75]], 'collector', false);
      const c1: Array<[number, number]> = [];
      const c2: Array<[number, number]> = [];
      for (let i = 0; i <= 6; i++) {
        const t = i / 6;
        const z = -R * 0.72 + t * R * 1.44;
        const bow = Math.sin(t * Math.PI) * R * 0.42;
        c1.push([-R * 0.45 - bow, z]);
        c2.push([R * 0.45 + bow, z]);
      }
      pushStreet(c1, 'local', false);
      pushStreet(c2, 'local', false);
      pushStreet([[-R * 0.45, -R * 0.72], [R * 0.45, -R * 0.72]], 'local', false);
      pushStreet([[-R * 0.45, R * 0.72], [R * 0.45, R * 0.72]], 'local', false);
      break;
    }

    case 'townhouse_court': {
      // Dense courtyard streets framing parking courts + perimeter road
      pushStreet([[0, -R], [0, R * 0.78]], 'collector', false);
      for (const lz of [-R * 0.72, -R * 0.24, R * 0.24, R * 0.78]) {
        pushStreet([[-R * 0.76, lz], [R * 0.76, lz]], 'local', false);
      }
      pushStreet([[-R * 0.76, -R * 0.72], [-R * 0.76, R * 0.78]], 'local', false);
      pushStreet([[R * 0.76, -R * 0.72], [R * 0.76, R * 0.78]], 'local', false);
      break;
    }

    case 'rural_estates': {
      // Winding country lane + long farm/estate spurs (hammerheads <= 28%)
      pushStreet([[0, -R], [R * 0.14, -R * 0.3], [-R * 0.12, R * 0.35], [0, R * 0.86]], 'collector', false);
      pushStreet([[-R * 0.78, -R * 0.38], [R * 0.78, -R * 0.24]], 'local', false);
      pushStreet([[-R * 0.78, R * 0.32], [R * 0.78, R * 0.45]], 'local', false);
      pushStreet([[-R * 0.78, -R * 0.38], [-R * 0.78, R * 0.32]], 'local', false);
      pushStreet([[R * 0.78, -R * 0.24], [R * 0.78, R * 0.45]], 'local', false);
      break;
    }

    case 'planned_new_town':
    default: {
      // Formal central avenue + two neighborhood squares + orthogonal cross-streets
      pushStreet([[0, -R], [0, R * 0.85]], 'collector', false);
      for (const lz of [-R * 0.78, -R * 0.26, R * 0.26, R * 0.82]) {
        pushStreet([[-R * 0.84, lz], [R * 0.84, lz]], 'local', false);
      }
      pushStreet([[-R * 0.84, -R * 0.78], [-R * 0.84, R * 0.82]], 'local', false);
      pushStreet([[R * 0.84, -R * 0.78], [R * 0.84, R * 0.82]], 'local', false);
      pushStreet([[-R * 0.42, -R * 0.78], [-R * 0.42, R * 0.82]], 'local', false);
      pushStreet([[R * 0.42, -R * 0.78], [R * 0.42, R * 0.82]], 'local', false);
      break;
    }
  }

  // Enforce <= 35% loop/cul-de-sac length constraint dynamically if terrain clipping tilted ratios
  let totalStreetLength = 0;
  let loopAndCulDeSacLength = 0;
  const segLengths = streets.map((s) => {
    let l = 0;
    for (let i = 1; i < s.points.length; i++) {
      l += dist2D(s.points[i - 1].x, s.points[i - 1].z, s.points[i].x, s.points[i].z);
    }
    totalStreetLength += l;
    if (s.isLoopOrCulDeSac) loopAndCulDeSacLength += l;
    return l;
  });

  if (totalStreetLength > 0 && loopAndCulDeSacLength / totalStreetLength > 0.34) {
    for (let i = streets.length - 1; i >= 0; i--) {
      if (streets[i].isLoopOrCulDeSac && loopAndCulDeSacLength / totalStreetLength > 0.34) {
        loopAndCulDeSacLength -= segLengths[i];
        totalStreetLength -= segLengths[i];
        streets.splice(i, 1);
      }
    }
  }

  // Generate street-aligned house lots strictly perpendicular/facing every local street edge
  const lots: SuburbLotPlacement[] = [];
  const minLotSep = p === 'rural_estates' ? 38 : p === 'townhouse_court' ? 19 : 23;
  const setbackFromCenter = p === 'rural_estates' ? 22 : p === 'townhouse_court' ? 15.5 : 17.5;
  const styleBaseOffset =
    ALL_PATTERN_IDS.indexOf(p) >= 0 ? (ALL_PATTERN_IDS.indexOf(p) * 2) % 32 : 0;

  for (let si = 0; si < streets.length; si++) {
    const seg = streets[si];
    if (seg.tier === 'collector' && p !== 'linear_ribbon' && p !== 'rural_estates') {
      // Place houses mostly on local streets, except linear/rural where houses front main road too
      continue;
    }
    for (let pi = 0; pi < seg.points.length - 1; pi++) {
      const a = seg.points[pi];
      const b = seg.points[pi + 1];
      const len = dist2D(a.x, a.z, b.x, b.z);
      if (len < 24) continue;

      const dx = (b.x - a.x) / len;
      const dz = (b.z - a.z) / len;
      const nx = -dz;
      const nz = dx;
      // Lot stride along block interior (keep 14m corner clearance away from junctions)
      const margin = 15;
      const usable = len - margin * 2;
      if (usable < 8) continue;
      const count = Math.max(1, Math.floor(usable / minLotSep) + 1);

      for (let li = 0; li < count; li++) {
        const sPos = margin + (count === 1 ? usable * 0.5 : (li / (count - 1)) * usable);
        const mx = a.x + dx * sPos;
        const mz = a.z + dz * sPos;

        for (const side of [-1, 1]) {
          const wx = mx + nx * side * setbackFromCenter;
          const wz = mz + nz * side * setbackFromCenter;
          if (!isDryLotPoint(wx, wz, plan, 52)) continue;

          // Ensure house doesn't sit on ANY street of this cluster or neighbor lot
          let tooClose = false;
          for (const otherSeg of streets) {
            for (let k = 0; k < otherSeg.points.length - 1; k++) {
              const oa = otherSeg.points[k];
              const ob = otherSeg.points[k + 1];
              const vx = ob.x - oa.x;
              const vz = ob.z - oa.z;
              const lSq = vx * vx + vz * vz || 1;
              const t = clamp(((wx - oa.x) * vx + (wz - oa.z) * vz) / lSq, 0, 1);
              if (Math.hypot(wx - (oa.x + vx * t), wz - (oa.z + vz * t)) < 11.5) {
                tooClose = true;
                break;
              }
            }
            if (tooClose) break;
          }
          if (tooClose) continue;

          for (const existingLot of lots) {
            if (dist2D(wx, wz, existingLot.wx, existingLot.wz) < (p === 'rural_estates' ? 28 : 16.5)) {
              tooClose = true;
              break;
            }
          }
          if (tooClose) continue;

          // Front (+Z local of building) faces toward the street point (mx, mz)
          // Local +Z rotated by yawRad is (-sin(yawRad), cos(yawRad)) in world XZ -> wait:
          // Check BuildingGenerator pushBox: x' = lx*cos - lz*sin, z' = lx*sin + lz*cos.
          // So local (0, +1) -> world (-sin(yaw), cos(yaw))!
          // Let dirToStreet = (mx - wx, mz - wz) = (-nx*side, -nz*side)
          // We want -sin(yaw) = dirX, cos(yaw) = dirZ => yaw = atan2(-dirX, dirZ)
          const dirX = -nx * side;
          const dirZ = -nz * side;
          const yawRad = Math.atan2(-dirX, dirZ);

          const styleIdx = (styleBaseOffset + Math.floor(rng() * 5) + li + si) % 32;
          const w = p === 'townhouse_court' ? 14.5 : p === 'rural_estates' ? 17.0 : 11.5 + rng() * 4.5;
          const d = p === 'townhouse_court' ? 10.5 : p === 'rural_estates' ? 13.5 : 9.2 + rng() * 3.5;

          lots.push({
            wx,
            wz,
            yawRad,
            width: w,
            depth: d,
            styleIdx,
            roofColorIdx: Math.floor(rng() * 5),
            colorIdx: Math.floor(rng() * 16),
            hasGarage: p !== 'townhouse_court' && (rng() > 0.18 || styleIdx >= 8),
            drivewayLen: Math.max(4.5, setbackFromCenter - d * 0.5 - 3.0),
            patternId: p,
            clusterId: cluster.id,
            isTownhouse: p === 'townhouse_court',
          });
        }
      }
    }
  }

  // Optional centerpiece park / clubhouse pad inside Garden City Crescent, Gated Resort, Planned New Town
  if (
    p === 'garden_city_crescent' ||
    p === 'gated_resort' ||
    p === 'planned_new_town'
  ) {
    const centerPt = toWorld(R * 0.25, 0);
    if (isDryLotPoint(centerPt.x, centerPt.z, plan, 55)) {
      lots.push({
        wx: centerPt.x,
        wz: centerPt.z,
        yawRad: cluster.collectorAngle,
        width: 24,
        depth: 18,
        styleIdx: 0,
        roofColorIdx: 1,
        colorIdx: 4,
        hasGarage: false,
        drivewayLen: 6,
        patternId: p,
        clusterId: cluster.id,
        isParkPad: p !== 'gated_resort',
        isClubhouse: p === 'gated_resort',
      });
    }
  }

  const entryWorld = toWorld(entryLocal[0], entryLocal[1]);

  return {
    clusterId: cluster.id,
    patternId: p,
    entryPoint: entryWorld,
    streets,
    lots,
    totalStreetLength,
    loopAndCulDeSacLength,
    loopAndCulDeSacRatio:
      totalStreetLength > 0 ? loopAndCulDeSacLength / totalStreetLength : 0,
  };
}
