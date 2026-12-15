import React, { useEffect, useRef, useState } from 'react';
import { LAND_USE_ZONES } from '../config/WorldConfig';
import { GapFillAuditSummary } from '../core/EventBus';
import { worldSpace } from '../core/WorldSpace';
import { RoadGraph } from '../roads/RoadGraph';
import { OverviewMapImage } from '../world/OverviewMapData';
import { RegionPlan } from '../world/RegionPlan';
import { AlertTriangle, MapPin, Navigation, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';

interface FullMapModalProps {
  open: boolean;
  overviewImage: OverviewMapImage;
  plan: RegionPlan;
  roadGraph: RoadGraph;
  gapFillAudit?: GapFillAuditSummary;
  playerX: number;
  playerZ: number;
  showViolations?: boolean;
  onToggleViolations?: () => void;
  onClose: () => void;
  onTeleport: (wx: number, wz: number) => void;
}

const LEGEND_ITEMS: Array<keyof typeof LAND_USE_ZONES> = [
  'cbd',
  'inner_city',
  'inner_suburbs',
  'outer_suburbs',
  'port',
  'industrial',
  'airport',
  'parks',
  'farmland',
  'wilderness',
  'beach',
  'water',
];

export const FullMapModal: React.FC<FullMapModalProps> = ({
  open,
  overviewImage,
  plan,
  roadGraph,
  gapFillAudit,
  playerX,
  playerZ,
  showViolations,
  onToggleViolations,
  onClose,
  onTeleport,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [localViolations, setLocalViolations] = useState(false);
  const [showConnections, setShowConnections] = useState(false);
  const [showOverlaps, setShowOverlaps] = useState(false);
  const [showGaps, setShowGaps] = useState(false);
  const violationsVisible = showViolations ?? localViolations;
  const resolvedGapAudit = gapFillAudit;
  const [panUv, setPanUv] = useState<{ u: number; v: number }>({ u: 0.5, v: 0.5 });
  const dragRef = useRef<{ active: boolean; startX: number; startY: number; startU: number; startV: number; moved: boolean }>({
    active: false,
    startX: 0,
    startY: 0,
    startU: 0.5,
    startV: 0.5,
    moved: false,
  });

  const onToggleViolationsRef = useRef(onToggleViolations);
  onToggleViolationsRef.current = onToggleViolations;
  const wasOpenRef = useRef(open);

  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        setZoom(1);
        setPanUv({ u: 0.5, v: 0.5 });
      }
      return;
    }
    wasOpenRef.current = true;
    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'KeyK' && !e.repeat) {
        e.preventDefault();
        e.stopPropagation();
        if (onToggleViolationsRef.current) onToggleViolationsRef.current();
        else setLocalViolations((p) => !p);
      } else if (e.code === 'KeyC' && !e.repeat) {
        e.preventDefault();
        e.stopPropagation();
        setShowConnections((p) => !p);
      } else if (e.code === 'KeyO' && !e.repeat) {
        e.preventDefault();
        e.stopPropagation();
        setShowOverlaps((p) => !p);
      } else if (e.code === 'KeyG' && !e.repeat) {
        e.preventDefault();
        e.stopPropagation();
        setShowGaps((p) => !p);
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const size = 560;
    canvas.width = size;
    canvas.height = size;

    const uvToPx = (u: number, v: number) => ({
      x: (u - panUv.u) * zoom * size + size * 0.5,
      y: (v - panUv.v) * zoom * size + size * 0.5,
    });

    const off = document.createElement('canvas');
    off.width = overviewImage.size;
    off.height = overviewImage.size;
    const offCtx = off.getContext('2d');
    if (!offCtx) return;

    const imgData = new ImageData(
      new Uint8ClampedArray(overviewImage.rgba),
      overviewImage.size,
      overviewImage.size
    );
    offCtx.putImageData(imgData, 0, 0);

    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, size, size);
    ctx.imageSmoothingEnabled = true;
    const topLeft = uvToPx(0, 0);
    ctx.drawImage(off, topLeft.x, topLeft.y, size * zoom, size * zoom);

    const uv = { u: 0, v: 0 };

    // Connected RoadGraph hierarchy (local -> collector -> arterial -> ramp -> highway)
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const lwScale = Math.sqrt(zoom);
    const tierStyles: Array<{ tier: 'local' | 'collector' | 'arterial' | 'ramp' | 'highway'; color: string; width: number }> = [
      { tier: 'local', color: '#94a3b8', width: 0.9 * lwScale },
      { tier: 'collector', color: '#cbd5e1', width: 1.25 * lwScale },
      { tier: 'arterial', color: '#f1f5f9', width: 1.95 * lwScale },
      { tier: 'ramp', color: '#fb923c', width: 1.65 * lwScale },
      { tier: 'highway', color: '#facc15', width: 3.0 * lwScale },
    ];

    for (const style of tierStyles) {
      ctx.strokeStyle = style.color;
      ctx.lineWidth = style.width;
      for (const edge of roadGraph.edges) {
        if (edge.tier !== style.tier || edge.samples.length < 2) continue;
        ctx.beginPath();
        for (let i = 0; i < edge.samples.length; i++) {
          worldSpace.worldToMapUv(edge.samples[i].x, edge.samples[i].z, uv);
          const pt = uvToPx(uv.u, uv.v);
          if (i === 0) ctx.moveTo(pt.x, pt.y);
          else ctx.lineTo(pt.x, pt.y);
        }
        ctx.stroke();
      }
    }

    // Tunnel splines along real curved path samples (cyan dashed)
    ctx.save();
    ctx.setLineDash([5, 3]);
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 2.4 * lwScale;
    for (const tun of roadGraph.tunnels) {
      ctx.beginPath();
      if (tun.samples && tun.samples.length >= 2) {
        for (let i = 0; i < tun.samples.length; i++) {
          worldSpace.worldToMapUv(tun.samples[i].x, tun.samples[i].z, uv);
          const pt = uvToPx(uv.u, uv.v);
          if (i === 0) ctx.moveTo(pt.x, pt.y);
          else ctx.lineTo(pt.x, pt.y);
        }
      } else {
        const p0 = worldSpace.worldToMapUv(tun.startX, tun.startZ);
        const p1 = worldSpace.worldToMapUv(tun.endX, tun.endZ);
        const px0 = uvToPx(p0.u, p0.v);
        const px1 = uvToPx(p1.u, p1.v);
        ctx.moveTo(px0.x, px0.y);
        ctx.lineTo(px1.x, px1.y);
      }
      ctx.stroke();
    }
    ctx.restore();

    // Interchange rings
    for (const ic of roadGraph.interchanges) {
      worldSpace.worldToMapUv(ic.centerX, ic.centerZ, uv);
      const pt = uvToPx(uv.u, uv.v);
      ctx.strokeStyle =
        ic.kind === 'stack'
          ? '#38bdf8'
          : ic.kind === 'parclo'
            ? '#22c55e'
            : ic.kind === 'trumpet'
              ? '#fb923c'
              : '#f59e0b';
      ctx.lineWidth = (ic.kind === 'stack' || ic.kind === 'parclo' ? 2.2 : 1.7) * lwScale;
      ctx.beginPath();
      ctx.arc(
        pt.x,
        pt.y,
        (ic.kind === 'stack' ? 7.5 : ic.kind === 'parclo' ? 6.5 : 5.2) * lwScale,
        0,
        Math.PI * 2
      );
      ctx.stroke();
    }

    // Airport runway strip indicator
    worldSpace.worldToMapUv(plan.airport.centerX, plan.airport.centerZ, uv);
    const airPx = uvToPx(uv.u, uv.v);
    ctx.save();
    ctx.translate(airPx.x, airPx.y);
    ctx.rotate(plan.airport.angleRad);
    const rwPx = (plan.airport.runwayLength / worldSpace.worldSize) * size * zoom;
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(-rwPx * 0.45, 0);
    ctx.lineTo(rwPx * 0.45, 0);
    ctx.stroke();
    ctx.restore();

    // Settlement urban core & suburban belt boundary rings on zoning map
    const pxPerMeter = (size * zoom) / worldSpace.worldSize;
    ctx.save();
    for (const st of plan.settlements ?? []) {
      worldSpace.worldToMapUv(st.x, st.z, uv);
      const pt = uvToPx(uv.u, uv.v);
      if (st.sizeClass === 'metropolis' || st.sizeClass === 'city') {
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = 'rgba(250, 204, 21, 0.52)';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, st.suburbRingRadius * pxPerMeter, 0, Math.PI * 2);
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.strokeStyle = st.id === 'city-solisbay' ? 'rgba(56, 189, 248, 0.85)' : 'rgba(248, 113, 113, 0.72)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, st.coreRadius * pxPerMeter, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.restore();

    // Marker dots for neighborhood suburbs & villages (always visible)
    for (const nsub of plan.neighborhoodSuburbs) {
      worldSpace.worldToMapUv(nsub.x, nsub.z, uv);
      const pt = uvToPx(uv.u, uv.v);
      ctx.fillStyle = '#a3e635';
      ctx.strokeStyle = '#020617';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 2.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    for (const vil of plan.villages) {
      worldSpace.worldToMapUv(vil.x, vil.z, uv);
      const pt = uvToPx(uv.u, uv.v);
      ctx.fillStyle = '#84cc16';
      ctx.strokeStyle = '#020617';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Keys K (Corners), C (Connections), O (Overlaps): Map Debug Overlays
    const hwViolations = roadGraph.highwayAlignmentAudit?.violations ?? [];

    if (violationsVisible) {
      const geomViolations = roadGraph.geometryAudit?.violations ?? [];
      const cornerHw = hwViolations.filter((v) => v.category === 'corner');
      ctx.save();
      ctx.strokeStyle = '#ff1744';
      ctx.fillStyle = 'rgba(255, 23, 68, 0.25)';
      ctx.lineWidth = 2.4 * lwScale;
      for (const v of geomViolations) {
        if (v.segment) {
          const p0 = worldSpace.worldToMapUv(v.segment[0].x, v.segment[0].z);
          const p1 = worldSpace.worldToMapUv(v.segment[1].x, v.segment[1].z);
          const px0 = uvToPx(p0.u, p0.v);
          const px1 = uvToPx(p1.u, p1.v);
          ctx.beginPath();
          ctx.moveTo(px0.x, px0.y);
          ctx.lineTo(px1.x, px1.y);
          ctx.stroke();
        }
        worldSpace.worldToMapUv(v.wx, v.wz, uv);
        const pt = uvToPx(uv.u, uv.v);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 6.5 * lwScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      for (const v of cornerHw) {
        if (v.segment) {
          const p0 = worldSpace.worldToMapUv(v.segment[0].x, v.segment[0].z);
          const p1 = worldSpace.worldToMapUv(v.segment[1].x, v.segment[1].z);
          const px0 = uvToPx(p0.u, p0.v);
          const px1 = uvToPx(p1.u, p1.v);
          ctx.beginPath();
          ctx.moveTo(px0.x, px0.y);
          ctx.lineTo(px1.x, px1.y);
          ctx.stroke();
        }
        worldSpace.worldToMapUv(v.wx, v.wz, uv);
        const pt = uvToPx(uv.u, uv.v);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 7.0 * lwScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    if (showConnections) {
      const connHw = hwViolations.filter((v) => v.category === 'connection');
      const roadProblems = roadGraph.audit.problems ?? [];
      ctx.save();
      ctx.strokeStyle = '#e879f9';
      ctx.fillStyle = 'rgba(232, 121, 249, 0.25)';
      ctx.lineWidth = 2.4 * lwScale;
      for (const v of connHw) {
        worldSpace.worldToMapUv(v.wx, v.wz, uv);
        const pt = uvToPx(uv.u, uv.v);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 7.2 * lwScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      for (const pr of roadProblems) {
        worldSpace.worldToMapUv(pr.wx, pr.wz, uv);
        const pt = uvToPx(uv.u, uv.v);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 6.0 * lwScale, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (showOverlaps) {
      const overlapHw = hwViolations.filter((v) => v.category === 'overlap');
      ctx.save();
      ctx.strokeStyle = '#f59e0b';
      ctx.fillStyle = 'rgba(245, 158, 11, 0.28)';
      ctx.lineWidth = 2.4 * lwScale;
      for (const v of overlapHw) {
        if (v.segment) {
          const p0 = worldSpace.worldToMapUv(v.segment[0].x, v.segment[0].z);
          const p1 = worldSpace.worldToMapUv(v.segment[1].x, v.segment[1].z);
          const px0 = uvToPx(p0.u, p0.v);
          const px1 = uvToPx(p1.u, p1.v);
          ctx.beginPath();
          ctx.moveTo(px0.x, px0.y);
          ctx.lineTo(px1.x, px1.y);
          ctx.stroke();
        }
        worldSpace.worldToMapUv(v.wx, v.wz, uv);
        const pt = uvToPx(uv.u, uv.v);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 7.0 * lwScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    if (showGaps && resolvedGapAudit && resolvedGapAudit.gapRects.length > 0) {
      ctx.save();
      ctx.strokeStyle = '#ef4444';
      ctx.fillStyle = 'rgba(239, 68, 68, 0.34)';
      ctx.lineWidth = 1.8 * lwScale;
      for (const gr of resolvedGapAudit.gapRects) {
        const p0 = worldSpace.worldToMapUv(gr.x, gr.z);
        const p1 = worldSpace.worldToMapUv(gr.x + gr.w, gr.z + gr.h);
        const px0 = uvToPx(p0.u, p0.v);
        const px1 = uvToPx(p1.u, p1.v);
        const rw = Math.max(4, Math.abs(px1.x - px0.x));
        const rh = Math.max(4, Math.abs(px1.y - px0.y));
        ctx.fillRect(Math.min(px0.x, px1.x), Math.min(px0.y, px1.y), rw, rh);
        ctx.strokeRect(Math.min(px0.x, px1.x), Math.min(px0.y, px1.y), rw, rh);
      }
      ctx.restore();
    }

    // Priority-ordered Label Collision Avoidance (Interchange Lab intentionally omitted from world map)
    interface LabelCandidate {
      wx: number;
      wz: number;
      text: string;
      color: string;
      priority: number;
      minZoom: number;
      fontSize: number;
    }
    const candidates: LabelCandidate[] = [
      { wx: plan.cbd.x, wz: plan.cbd.z, text: 'CBD', color: '#ef4444', priority: 100, minZoom: 1, fontSize: 12 },
      ...plan.cities.map((ct) => ({
        wx: ct.x,
        wz: ct.z,
        text: ct.name,
        color: ct.id === 'city-solisbay' ? '#38bdf8' : '#fb923c',
        priority: ct.id === 'city-solisbay' ? 96 : 94,
        minZoom: 1,
        fontSize: 11,
      })),
      { wx: plan.port.centerX, wz: plan.port.centerZ, text: 'PORT CITY', color: '#60a5fa', priority: 90, minZoom: 1, fontSize: 11 },
      { wx: plan.airport.centerX, wz: plan.airport.centerZ, text: 'AIRPORT', color: '#e2e8f0', priority: 89, minZoom: 1, fontSize: 11 },
      { wx: plan.mall.centerX, wz: plan.mall.centerZ, text: 'MALL', color: '#ec4899', priority: 85, minZoom: 1.2, fontSize: 10 },
      ...(plan.secondHarbor
        ? [{ wx: plan.secondHarbor.x, wz: plan.secondHarbor.z, text: plan.secondHarbor.name, color: '#38bdf8', priority: 84, minZoom: 1, fontSize: 11 }]
        : []),
      { wx: plan.lake.centerX, wz: plan.lake.centerZ, text: 'Emerald Lake', color: '#38bdf8', priority: 80, minZoom: 1, fontSize: 10 },
      ...(plan.lakes[1]
        ? [{ wx: plan.lakes[1].centerX, wz: plan.lakes[1].centerZ, text: 'Alpine Lake', color: '#38bdf8', priority: 78, minZoom: 1, fontSize: 10 }]
        : []),
      ...plan.towns.map((tn) => ({
        wx: tn.x,
        wz: tn.z,
        text: tn.name,
        color: '#facc15',
        priority: 72,
        minZoom: 1,
        fontSize: 10,
      })),
      ...plan.suburbs.map((sub) => ({
        wx: sub.x,
        wz: sub.z,
        text: sub.name,
        color: '#eab308',
        priority: 68,
        minZoom: 1,
        fontSize: 10,
      })),
      ...plan.suburbClusters.map((sc) => ({
        wx: sc.x,
        wz: sc.z,
        text: sc.name,
        color: sc.parentId === 'city-solisbay' ? '#7dd3fc' : '#bef264',
        priority: sc.parentId === 'city-solisbay' ? 54 : 46,
        minZoom: sc.parentId === 'city-solisbay' ? 1.25 : 1.55,
        fontSize: 9,
      })),
      ...plan.villages.map((vil) => ({
        wx: vil.x,
        wz: vil.z,
        text: vil.name,
        color: '#84cc16',
        priority: 40,
        minZoom: 1.5,
        fontSize: 9,
      })),
    ];

    candidates.sort((a, b) => b.priority - a.priority);
    const placedBoxes: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];

    for (const c of candidates) {
      worldSpace.worldToMapUv(c.wx, c.wz, uv);
      const pt = uvToPx(uv.u, uv.v);
      if (pt.x < -20 || pt.x > size + 20 || pt.y < -20 || pt.y > size + 20) continue;

      if (c.priority >= 65) {
        ctx.fillStyle = c.color;
        ctx.strokeStyle = '#020617';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 4.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      if (zoom < c.minZoom) continue;

      ctx.font = `600 ${c.fontSize}px "Plus Jakarta Sans", sans-serif`;
      const textW = ctx.measureText(c.text).width;
      const padX = 4;
      const boxH = c.fontSize + 4;
      const box = {
        x0: pt.x - textW * 0.5 - padX,
        y0: pt.y - 8 - boxH,
        x1: pt.x + textW * 0.5 + padX,
        y1: pt.y - 6,
      };
      if (box.x0 < 2 || box.x1 > size - 2 || box.y0 < 2 || box.y1 > size - 2) continue;

      const collides = placedBoxes.some(
        (b) => !(box.x1 < b.x0 || box.x0 > b.x1 || box.y1 < b.y0 || box.y0 > b.y1)
      );
      if (collides) continue;
      placedBoxes.push(box);

      ctx.textAlign = 'center';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(2, 6, 23, 0.92)';
      ctx.strokeText(c.text, pt.x, pt.y - 8);
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(c.text, pt.x, pt.y - 8);
    }

    // Player marker
    worldSpace.worldToMapUv(playerX, playerZ, uv);
    const pPx = uvToPx(uv.u, uv.v);
    ctx.fillStyle = '#22d3ee';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(pPx.x, pPx.y, 6.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }, [open, overviewImage, plan, roadGraph, playerX, playerZ, zoom, panUv, violationsVisible, showConnections, showOverlaps, showGaps, resolvedGapAudit]);

  if (!open) return null;

  const clampPan = (u: number, v: number, z: number) => {
    const halfSpan = 0.5 / z;
    return {
      u: z <= 1.01 ? 0.5 : Math.max(halfSpan, Math.min(1 - halfSpan, u)),
      v: z <= 1.01 ? 0.5 : Math.max(halfSpan, Math.min(1 - halfSpan, v)),
    };
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const nextZoom = Math.max(1, Math.min(4, zoom * (e.deltaY < 0 ? 1.25 : 0.8)));
    setZoom(nextZoom);
    setPanUv((p) => clampPan(p.u, p.v, nextZoom));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      startU: panUv.u,
      startV: panUv.v,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (Math.hypot(dx, dy) > 6) dragRef.current.moved = true;
    const rect = e.currentTarget.getBoundingClientRect();
    const du = -dx / (rect.width * zoom);
    const dv = -dy / (rect.height * zoom);
    setPanUv(clampPan(dragRef.current.startU + du, dragRef.current.startV + dv, zoom));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current.active) return;
    const wasMoved = dragRef.current.moved;
    dragRef.current.active = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!wasMoved) {
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = (e.clientX - rect.left) / rect.width;
      const sy = (e.clientY - rect.top) / rect.height;
      const u = Math.max(0, Math.min(1, panUv.u + (sx - 0.5) / zoom));
      const v = Math.max(0, Math.min(1, panUv.v + (sy - 0.5) / zoom));
      const target = worldSpace.mapUvToWorld(u, v);
      onTeleport(target.x, target.z);
      onClose();
    }
  };

  const handlePointerCancel = () => {
    dragRef.current.active = false;
  };

  const stackIc = roadGraph.interchanges.find((ic) => ic.kind === 'stack');
  const parcloIc = roadGraph.interchanges.find((ic) => ic.kind === 'parclo');
  const firstTunnel = roadGraph.tunnels[0];
  const firstViaduct = roadGraph.viaducts[0];
  const secondCity = plan.cities[1] ?? plan.cities[0] ?? plan.satelliteCity;
  const satSuburb = plan.suburbClusters.find((n) => n.parentId === plan.satelliteCity.id) ?? plan.suburbClusters[0];
  const km = Math.round(plan.worldSizeMeters / 1000);

  const solisBayCity = plan.coastalCity;
  const quickSpots = [
    { label: 'CBD', x: plan.cbd.x, z: plan.cbd.z },
    ...(solisBayCity ? [{ label: solisBayCity.name, x: solisBayCity.x, z: solisBayCity.z }] : []),
    { label: plan.satelliteCity.name, x: plan.satelliteCity.x, z: plan.satelliteCity.z },
    { label: secondCity.name, x: secondCity.x, z: secondCity.z },
    { label: 'Suburb', x: satSuburb ? satSuburb.x : plan.suburbs[0].x, z: satSuburb ? satSuburb.z : plan.suburbs[0].z },
    { label: 'Parclo IC', x: parcloIc ? parcloIc.centerX : plan.suburbs[0].x, z: parcloIc ? parcloIc.centerZ : plan.suburbs[0].z },
    { label: 'Stack IC', x: stackIc ? stackIc.centerX : plan.cbd.x, z: stackIc ? stackIc.centerZ : plan.cbd.z - 1200 },
    ...(firstTunnel ? [{ label: 'Tunnel', x: firstTunnel.midX, z: firstTunnel.midZ }] : []),
    ...(firstViaduct ? [{ label: 'Viaduct', x: firstViaduct.midX, z: firstViaduct.midZ }] : []),
    { label: 'Port City', x: plan.port.centerX, z: plan.port.centerZ },
    { label: 'Airport', x: plan.airport.centerX, z: plan.airport.centerZ },
  ];

  const hwAudit = roadGraph.highwayAlignmentAudit;
  const cornerViolationCount =
    (roadGraph.geometryAudit?.sharpCorners ?? 0) +
    (roadGraph.geometryAudit?.zigzags ?? 0) +
    (roadGraph.geometryAudit?.curvatureViolations ?? 0) +
    (hwAudit?.sharpCorners ?? 0) +
    (hwAudit?.headingRateViolations ?? 0);
  const connectionViolationCount =
    (hwAudit?.joinErrors ?? 0) +
    (hwAudit?.illegalHighwayEnds ?? 0) +
    (hwAudit?.stubRoads ?? 0) +
    (hwAudit?.disconnectedHighwayComponents ?? 0) +
    (roadGraph.audit.problems?.length ?? 0);
  const overlapViolationCount =
    (roadGraph.geometryAudit?.duplicateRoads ?? 0) +
    (hwAudit?.corridorOverlaps ?? 0) +
    (hwAudit?.atGradeCrossings ?? 0);

  return (
    <div
      data-testid="full-map-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-3 sm:p-6"
    >
      <div className="flex max-h-[94vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
          <div>
            <h2 className="font-display text-base font-bold tracking-wider text-slate-100 sm:text-lg">
              SOLIS ISLE — {km} KM × {km} KM ZONING &amp; CORRIDOR MAP
            </h2>
            <p className="text-[11px] text-slate-400">
              Scroll to zoom ({zoom.toFixed(1)}x), drag to pan, or click anywhere to deploy explorer
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="map-violations-toggle"
              onClick={() => {
                if (onToggleViolations) onToggleViolations();
                else setLocalViolations((p) => !p);
              }}
              className={`flex h-9 items-center gap-1 rounded-lg border px-2 font-mono-num text-[11px] font-semibold ${
                violationsVisible
                  ? 'border-red-400 bg-red-500/20 text-red-200'
                  : 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
              }`}
              title="Highlight Sharp Corners & Curvature Violations in Red (K)"
            >
              <AlertTriangle className="h-3.5 w-3.5 text-red-400" />
              <span className="hidden sm:inline">[K] Corners</span>
              <span>({cornerViolationCount})</span>
            </button>
            <button
              type="button"
              data-testid="map-connections-toggle"
              onClick={() => setShowConnections((p) => !p)}
              className={`flex h-9 items-center gap-1 rounded-lg border px-2 font-mono-num text-[11px] font-semibold ${
                showConnections
                  ? 'border-fuchsia-400 bg-fuchsia-500/20 text-fuchsia-200'
                  : 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
              }`}
              title="Highlight Highway Connection, Join & Terminus Issues (C)"
            >
              <span className="hidden sm:inline">[C] Connections</span>
              <span>({connectionViolationCount})</span>
            </button>
            <button
              type="button"
              data-testid="map-overlaps-toggle"
              onClick={() => setShowOverlaps((p) => !p)}
              className={`flex h-9 items-center gap-1 rounded-lg border px-2 font-mono-num text-[11px] font-semibold ${
                showOverlaps
                  ? 'border-amber-400 bg-amber-500/20 text-amber-200'
                  : 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
              }`}
              title="Highlight Protected Corridor Overlaps & Crossings (O)"
            >
              <span className="hidden sm:inline">[O] Overlaps</span>
              <span>({overlapViolationCount})</span>
            </button>
            <button
              type="button"
              data-testid="map-gaps-toggle"
              onClick={() => setShowGaps((p) => !p)}
              className={`flex h-9 items-center gap-1 rounded-lg border px-2 font-mono-num text-[11px] font-semibold ${
                showGaps
                  ? 'border-rose-400 bg-rose-500/25 text-rose-200'
                  : 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
              }`}
              title="Highlight Any Remaining Urban Empty Gaps in Red (G)"
            >
              <span className="hidden sm:inline">[G] Gaps</span>
              <span>({resolvedGapAudit?.totalEmptyGapCount ?? 0})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const nz = Math.min(4, zoom * 1.35);
                setZoom(nz);
                setPanUv((p) => clampPan(p.u, p.v, nz));
              }}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
              aria-label="Zoom In Map"
            >
              <ZoomIn className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                const nz = Math.max(1, zoom / 1.35);
                setZoom(nz);
                setPanUv((p) => clampPan(p.u, p.v, nz));
              }}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
              aria-label="Zoom Out Map"
            >
              <ZoomOut className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                setZoom(1);
                setPanUv({ u: 0.5, v: 0.5 });
              }}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
              aria-label="Reset Map View"
            >
              <RotateCcw className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
              aria-label="Close Full Map"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="grid flex-1 grid-cols-1 gap-3 overflow-y-auto p-3 md:grid-cols-[1fr_220px]">
          <div className="flex items-center justify-center rounded-lg border border-slate-800 bg-slate-950 p-2">
            <canvas
              ref={canvasRef}
              onWheel={handleWheel}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerCancel}
              style={{ touchAction: 'none' }}
              className="aspect-square max-h-[62vh] w-full max-w-[520px] cursor-crosshair rounded touch-none"
            />
          </div>

          <div className="flex flex-col justify-between gap-3">
            <div>
              <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
                <MapPin className="h-3.5 w-3.5 text-sky-400" />
                Land-Use Legend
              </div>
              <div className="grid grid-cols-2 gap-1.5 md:grid-cols-1">
                {LEGEND_ITEMS.map((id) => {
                  const meta = LAND_USE_ZONES[id];
                  return (
                    <div key={id} className="flex items-center gap-2 text-[11px] text-slate-300">
                      <span
                        className="h-3 w-3 shrink-0 rounded-sm border border-white/20"
                        style={{ backgroundColor: meta.mapHex }}
                      />
                      <span className="truncate">{meta.label}</span>
                    </div>
                  );
                })}
                <div className="flex items-center gap-2 text-[11px] text-amber-300">
                  <span className="h-1 w-3 shrink-0 bg-yellow-400" />
                  <span>Highways &amp; Interchanges</span>
                </div>
                <div className="flex items-center gap-2 text-[11px] text-slate-200">
                  <span className="h-0.5 w-3 shrink-0 bg-slate-200" />
                  <span>Arterials &amp; Streets</span>
                </div>
              </div>
            </div>

            <div className="border-t border-slate-800 pt-2">
              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
                <Navigation className="h-3.5 w-3.5 text-emerald-400" />
                Quick Deploy
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {quickSpots.map((spot) => (
                  <button
                    key={spot.label}
                    type="button"
                    onClick={() => {
                      onTeleport(spot.x, spot.z);
                      onClose();
                    }}
                    className="min-h-[38px] rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-semibold text-slate-100 hover:border-sky-400 hover:bg-slate-700"
                  >
                    {spot.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
