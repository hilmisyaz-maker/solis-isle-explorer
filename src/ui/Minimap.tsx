import React, { useEffect, useRef } from 'react';
import { worldSpace } from '../core/WorldSpace';
import { RoadGraph } from '../roads/RoadGraph';
import { OverviewMapImage } from '../world/OverviewMapData';
import { RegionPlan } from '../world/RegionPlan';

interface MinimapProps {
  overviewImage: OverviewMapImage;
  plan: RegionPlan;
  roadGraph: RoadGraph;
  playerX: number;
  playerZ: number;
  playerYaw: number;
  onOpenFullMap: () => void;
}

export const Minimap: React.FC<MinimapProps> = ({
  overviewImage,
  plan,
  roadGraph,
  playerX,
  playerZ,
  playerYaw,
  onOpenFullMap,
}) => {
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);

  // Build reusable offscreen canvas with real zone raster + connected RoadGraph hierarchy
  useEffect(() => {
    const off = document.createElement('canvas');
    off.width = overviewImage.size;
    off.height = overviewImage.size;
    const ctx = off.getContext('2d');
    if (!ctx) return;

    const imgData = new ImageData(
      new Uint8ClampedArray(overviewImage.rgba),
      overviewImage.size,
      overviewImage.size
    );
    ctx.putImageData(imgData, 0, 0);

    const uv = { u: 0, v: 0 };
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const tierDrawOrder: Array<{ tier: 'local' | 'collector' | 'arterial' | 'ramp' | 'highway'; color: string; width: number }> = [
      { tier: 'local', color: '#94a3b8', width: 0.7 },
      { tier: 'collector', color: '#cbd5e1', width: 0.9 },
      { tier: 'arterial', color: '#e2e8f0', width: 1.3 },
      { tier: 'ramp', color: '#fb923c', width: 1.2 },
      { tier: 'highway', color: '#facc15', width: 2.1 },
    ];

    for (const style of tierDrawOrder) {
      ctx.strokeStyle = style.color;
      ctx.lineWidth = style.width;
      for (const edge of roadGraph.edges) {
        if (edge.tier !== style.tier || edge.samples.length < 2) continue;
        ctx.beginPath();
        for (let i = 0; i < edge.samples.length; i++) {
          worldSpace.worldToMapUv(edge.samples[i].x, edge.samples[i].z, uv);
          const px = uv.u * overviewImage.size;
          const py = uv.v * overviewImage.size;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
    }

    offscreenRef.current = off;
  }, [overviewImage, plan, roadGraph]);

  // Draw zoomed local window centered on player
  useEffect(() => {
    const canvas = displayCanvasRef.current;
    const off = offscreenRef.current;
    if (!canvas || !off) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#082f49';
    ctx.fillRect(0, 0, w, h);

    const uv = worldSpace.worldToMapUv(playerX, playerZ);
    const cropPixels = off.width * 0.22; // ~5.3 km zoomed window of 24 km map
    const sx = uv.u * off.width - cropPixels * 0.5;
    const sy = uv.v * off.height - cropPixels * 0.5;

    ctx.drawImage(off, sx, sy, cropPixels, cropPixels, 0, 0, w, h);

    // Player chevron at center
    ctx.save();
    ctx.translate(w * 0.5, h * 0.5);
    ctx.rotate(-playerYaw);
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, -8);
    ctx.lineTo(6, 7);
    ctx.lineTo(0, 4);
    ctx.lineTo(-6, 7);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }, [playerX, playerZ, playerYaw, overviewImage, plan]);

  return (
    <button
      type="button"
      onClick={onOpenFullMap}
      data-testid="minimap-button"
      title="Open Full Island Map (M)"
      className="group relative overflow-hidden rounded-lg border-2 border-slate-700 bg-slate-950 shadow-xl transition hover:border-sky-400"
    >
      <canvas
        ref={displayCanvasRef}
        width={132}
        height={132}
        className="block h-[96px] w-[96px] sm:h-[132px] sm:w-[132px]"
      />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-slate-950/85 px-1.5 py-0.5 text-center font-mono-num text-[10px] font-semibold text-slate-200">
        MAP [M]
      </div>
    </button>
  );
};
