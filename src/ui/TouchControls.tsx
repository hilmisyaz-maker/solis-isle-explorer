import React, { useEffect, useRef, useState } from 'react';
import { ExplorerMode } from '../player/ExplorerController';
import { DriveableVehicleClass } from '../vehicles/DriveableVehicleConfig';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  LogOut,
  Plane,
  Volume2,
  Zap,
} from 'lucide-react';

export type TouchButtonId =
  | 'sprint'
  | 'jump'
  | 'descend'
  | 'left'
  | 'right'
  | 'forward'
  | 'brake';

interface TouchControlsProps {
  visible: boolean;
  mode: ExplorerMode;
  drivingVehicle: {
    kind: DriveableVehicleClass;
    label: string;
    domain: 'land' | 'water' | 'air';
    airborne: boolean;
  } | null;
  leftHanded: boolean;
  scale: number;
  opacity: number;
  alwaysShowTouch: boolean;
  onStickMove: (x: number, z: number) => void;
  onLookDelta: (dx: number, dy: number) => void;
  onButtonState: (button: TouchButtonId, pressed: boolean) => void;
  onToggleFly: () => void;
  onExitVehicle: () => void;
  onHorn: () => void;
}

function pulseHaptic(ms = 10): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(ms);
    }
  } catch {
    // Ignore haptic errors on desktop/restricted browsers
  }
}

export const TouchControls: React.FC<TouchControlsProps> = ({
  visible,
  mode,
  drivingVehicle,
  leftHanded,
  scale,
  opacity,
  alwaysShowTouch,
  onStickMove,
  onLookDelta,
  onButtonState,
  onToggleFly,
  onExitVehicle,
  onHorn,
}) => {
  const [knobOffset, setKnobOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isTouchEnv, setIsTouchEnv] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return (
      window.matchMedia('(pointer: coarse)').matches ||
      navigator.maxTouchPoints > 0 ||
      window.innerWidth < 768
    );
  });

  const stickPointerId = useRef<number | null>(null);
  const stickOrigin = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const lookPointerId = useRef<number | null>(null);
  const lastLookPos = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  useEffect(() => {
    const check = () => {
      setIsTouchEnv(
        window.matchMedia('(pointer: coarse)').matches ||
          navigator.maxTouchPoints > 0 ||
          window.innerWidth < 768
      );
    };
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  const isDrivingNow = Boolean(drivingVehicle);
  useEffect(() => {
    stickPointerId.current = null;
    lookPointerId.current = null;
    setKnobOffset({ x: 0, y: 0 });
    onStickMove(0, 0);
  }, [visible, isDrivingNow, onStickMove]);

  if (!visible || (!alwaysShowTouch && !isTouchEnv)) return null;

  const maxRadius = 42;

  const handleStickDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (stickPointerId.current !== null) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic/non-capturable pointer events
    }
    stickPointerId.current = e.pointerId;
    pulseHaptic(8);
    const rect = e.currentTarget.getBoundingClientRect();
    stickOrigin.current = { x: rect.left + rect.width * 0.5, y: rect.top + rect.height * 0.5 };
    updateStick(e.clientX, e.clientY);
  };

  const handleStickMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (stickPointerId.current !== e.pointerId) return;
    updateStick(e.clientX, e.clientY);
  };

  const handleStickUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (stickPointerId.current !== e.pointerId) return;
    stickPointerId.current = null;
    setKnobOffset({ x: 0, y: 0 });
    onStickMove(0, 0);
  };

  const updateStick = (clientX: number, clientY: number) => {
    const dx = clientX - stickOrigin.current.x;
    const dy = clientY - stickOrigin.current.y;
    const dist = Math.hypot(dx, dy);
    const clamped = Math.min(maxRadius, dist);
    const nx = dist > 1e-4 ? (dx / dist) * (clamped / maxRadius) : 0;
    const ny = dist > 1e-4 ? (dy / dist) * (clamped / maxRadius) : 0;
    setKnobOffset({ x: nx * maxRadius, y: ny * maxRadius });
    onStickMove(nx, ny);
  };

  const handleLookDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (lookPointerId.current !== null) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic/non-capturable pointer events
    }
    lookPointerId.current = e.pointerId;
    lastLookPos.current = { x: e.clientX, y: e.clientY };
  };

  const handleLookMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (lookPointerId.current !== e.pointerId) return;
    const dx = e.clientX - lastLookPos.current.x;
    const dy = e.clientY - lastLookPos.current.y;
    lastLookPos.current = { x: e.clientX, y: e.clientY };
    onLookDelta(dx * 1.45, dy * 1.45);
  };

  const handleLookUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (lookPointerId.current !== e.pointerId) return;
    lookPointerId.current = null;
  };

  const leftSidePos = leftHanded ? 'right-4' : 'left-4';
  const rightSidePos = leftHanded ? 'left-4' : 'right-4';
  const lookZonePos = leftHanded ? 'left-0 right-1/2' : 'left-1/2 right-0';
  const leftOrigin = leftHanded ? 'bottom right' : 'bottom left';
  const rightOrigin = leftHanded ? 'bottom left' : 'bottom right';

  return (
    <div
      data-testid="touch-controls"
      className="pointer-events-none fixed inset-0 z-20 select-none"
      style={{ opacity, touchAction: 'none' }}
    >
      {/* Multi-touch camera look drag zone */}
      <div
        onPointerDown={handleLookDown}
        onPointerMove={handleLookMove}
        onPointerUp={handleLookUp}
        onPointerCancel={handleLookUp}
        style={{ touchAction: 'none' }}
        className={`pointer-events-auto absolute top-20 bottom-44 ${lookZonePos}`}
      />

      {drivingVehicle ? (
        <>
          {/* Steering Cluster (Big LEFT + RIGHT hold buttons, multi-touch) */}
          <div
            data-testid="vehicle-steer-cluster"
            className={`pointer-events-auto absolute bottom-5 ${leftSidePos} flex items-center gap-3`}
            style={{
              transform: `scale(${scale})`,
              transformOrigin: leftOrigin,
              paddingBottom: 'env(safe-area-inset-bottom)',
              touchAction: 'none',
            }}
          >
            <MultiTouchHoldButton
              testId="touch-steer-left"
              label="Steer Left"
              onActiveChange={(p) => onButtonState('left', p)}
              className="flex h-[70px] w-[70px] items-center justify-center rounded-2xl border-2 border-slate-500/80 bg-slate-950/80 text-white active:border-sky-400 active:bg-sky-500 active:text-slate-950"
            >
              <ArrowLeft className="h-8 w-8" />
            </MultiTouchHoldButton>

            <MultiTouchHoldButton
              testId="touch-steer-right"
              label="Steer Right"
              onActiveChange={(p) => onButtonState('right', p)}
              className="flex h-[70px] w-[70px] items-center justify-center rounded-2xl border-2 border-slate-500/80 bg-slate-950/80 text-white active:border-sky-400 active:bg-sky-500 active:text-slate-950"
            >
              <ArrowRight className="h-8 w-8" />
            </MultiTouchHoldButton>
          </div>

          {/* Throttle / Brake / Horn / Exit / Aircraft UP-DOWN Cluster */}
          <div
            data-testid="vehicle-drive-cluster"
            className={`pointer-events-auto absolute bottom-5 ${rightSidePos} flex flex-col items-end gap-2.5`}
            style={{
              transform: `scale(${scale})`,
              transformOrigin: rightOrigin,
              paddingBottom: 'env(safe-area-inset-bottom)',
              touchAction: 'none',
            }}
          >
            <div className="flex items-center gap-2">
              {drivingVehicle.domain === 'air' && (
                <>
                  <MultiTouchHoldButton
                    testId="touch-plane-down"
                    label="Dive"
                    onActiveChange={(p) => onButtonState('descend', p)}
                    className="flex h-16 w-16 items-center justify-center rounded-xl border border-slate-500 bg-slate-900/90 text-slate-100 active:bg-sky-500 active:text-slate-950"
                  >
                    <ArrowDown className="h-6 w-6" />
                  </MultiTouchHoldButton>
                  <MultiTouchHoldButton
                    testId="touch-plane-up"
                    label="Climb"
                    onActiveChange={(p) => onButtonState('jump', p)}
                    className="flex h-16 w-16 items-center justify-center rounded-xl border border-sky-400 bg-slate-900/90 text-sky-300 active:bg-sky-500 active:text-slate-950"
                  >
                    <ArrowUp className="h-6 w-6" />
                  </MultiTouchHoldButton>
                </>
              )}

              <button
                type="button"
                onPointerDown={(e) => {
                  e.preventDefault();
                  pulseHaptic(12);
                  onHorn();
                }}
                data-testid="touch-horn"
                className="flex h-16 w-16 items-center justify-center rounded-xl border border-amber-400/70 bg-slate-900/90 text-amber-300 active:bg-amber-500 active:text-slate-950"
                aria-label="Horn"
              >
                <Volume2 className="h-6 w-6" />
              </button>

              <button
                type="button"
                onPointerDown={(e) => {
                  e.preventDefault();
                  pulseHaptic(12);
                  onExitVehicle();
                }}
                data-testid="touch-exit-vehicle"
                className="flex h-16 w-16 items-center justify-center rounded-xl border border-red-400/70 bg-slate-900/90 text-red-300 active:bg-red-500 active:text-slate-950"
                aria-label="Exit Vehicle"
              >
                <LogOut className="h-6 w-6" />
              </button>
            </div>

            <div className="flex items-center gap-3">
              <MultiTouchHoldButton
                testId="touch-brake"
                label="Brake or Reverse"
                onActiveChange={(p) => onButtonState('brake', p)}
                className="flex h-16 w-16 items-center justify-center rounded-2xl border-2 border-red-400/75 bg-slate-950/85 text-xs font-bold text-red-300 active:bg-red-500 active:text-slate-950"
              >
                REV
              </MultiTouchHoldButton>

              <MultiTouchHoldButton
                testId="touch-forward"
                label="Accelerate Forward"
                onActiveChange={(p) => onButtonState('forward', p)}
                className="flex h-[76px] w-[76px] items-center justify-center rounded-2xl border-2 border-emerald-400/85 bg-slate-950/85 text-emerald-300 active:bg-emerald-500 active:text-slate-950"
              >
                <ArrowUp className="h-9 w-9" />
              </MultiTouchHoldButton>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* Left floating virtual joystick */}
          <div
            onPointerDown={handleStickDown}
            onPointerMove={handleStickMove}
            onPointerUp={handleStickUp}
            onPointerCancel={handleStickUp}
            className={`pointer-events-auto absolute bottom-5 ${leftSidePos} flex h-28 w-28 items-center justify-center rounded-full border-2 border-slate-400/45 bg-slate-950/65`}
            style={{
              transform: `scale(${scale})`,
              transformOrigin: leftOrigin,
              touchAction: 'none',
            }}
          >
            <div
              className="h-12 w-12 rounded-full border-2 border-sky-300 bg-sky-500/80 shadow-lg"
              style={{ transform: `translate(${knobOffset.x}px, ${knobOffset.y}px)` }}
            />
          </div>

          {/* Right thumb cluster (Android >= 64px primary buttons) */}
          <div
            className={`pointer-events-auto absolute bottom-5 ${rightSidePos} grid grid-cols-2 gap-2.5`}
            style={{
              transform: `scale(${scale})`,
              transformOrigin: rightOrigin,
              touchAction: 'none',
            }}
          >
            <button
              type="button"
              onPointerDown={(e) => {
                e.preventDefault();
                pulseHaptic(10);
                onToggleFly();
              }}
              className={`flex h-16 w-16 items-center justify-center rounded-xl border text-xs font-bold ${
                mode === 'survey_fly'
                  ? 'border-emerald-300 bg-emerald-500/85 text-slate-950'
                  : 'border-slate-600 bg-slate-900/85 text-slate-100'
              }`}
              aria-label="Toggle Survey Flight"
            >
              <Plane className="h-6 w-6" />
            </button>

            <MultiTouchHoldButton
              testId="touch-sprint"
              label="Boost Speed"
              onActiveChange={(p) => onButtonState('sprint', p)}
              className="flex h-16 w-16 items-center justify-center rounded-xl border border-amber-400/60 bg-slate-900/85 text-amber-300 active:bg-amber-500 active:text-slate-950"
            >
              <Zap className="h-6 w-6" />
            </MultiTouchHoldButton>

            <MultiTouchHoldButton
              testId="touch-descend"
              label="Descend"
              onActiveChange={(p) => onButtonState('descend', p)}
              className="flex h-16 w-16 items-center justify-center rounded-xl border border-slate-600 bg-slate-900/85 text-slate-100 active:bg-sky-500 active:text-slate-950"
            >
              <ArrowDown className="h-6 w-6" />
            </MultiTouchHoldButton>

            <MultiTouchHoldButton
              testId="touch-jump"
              label="Jump or Ascend"
              onActiveChange={(p) => onButtonState('jump', p)}
              className="flex h-16 w-16 items-center justify-center rounded-xl border border-sky-400/70 bg-slate-900/85 text-sky-300 active:bg-sky-500 active:text-slate-950"
            >
              <ArrowUp className="h-6 w-6" />
            </MultiTouchHoldButton>
          </div>
        </>
      )}
    </div>
  );
};

interface MultiTouchHoldButtonProps {
  testId: string;
  label: string;
  className: string;
  onActiveChange: (pressed: boolean) => void;
  children: React.ReactNode;
}

const MultiTouchHoldButton: React.FC<MultiTouchHoldButtonProps> = ({
  testId,
  label,
  className,
  onActiveChange,
  children,
}) => {
  const activeIds = useRef<Set<number>>(new Set());
  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;

  useEffect(() => {
    const ids = activeIds.current;
    return () => {
      if (ids.size > 0) {
        ids.clear();
        onActiveChangeRef.current(false);
      }
    };
  }, []);

  const releasePointer = (pointerId: number) => {
    if (!activeIds.current.has(pointerId)) return;
    activeIds.current.delete(pointerId);
    if (activeIds.current.size === 0) onActiveChangeRef.current(false);
  };

  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      style={{ touchAction: 'none' }}
      onPointerDown={(e) => {
        e.preventDefault();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Ignore synthetic/non-capturable pointer events
        }
        const wasEmpty = activeIds.current.size === 0;
        activeIds.current.add(e.pointerId);
        if (wasEmpty) {
          pulseHaptic(8);
          onActiveChangeRef.current(true);
        }
      }}
      onPointerUp={(e) => releasePointer(e.pointerId)}
      onPointerCancel={(e) => releasePointer(e.pointerId)}
      onLostPointerCapture={(e) => releasePointer(e.pointerId)}
      className={className}
    >
      {children}
    </button>
  );
};
