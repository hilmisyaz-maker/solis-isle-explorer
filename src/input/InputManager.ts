export interface InputSnapshot {
  moveX: number;
  moveZ: number;
  lookDeltaX: number;
  lookDeltaY: number;
  zoomDelta: number;
  sprint: boolean;
  jumpOrAscend: boolean;
  descend: boolean;
}

export type InputActionName =
  | 'toggleFly'
  | 'toggleMap'
  | 'togglePause'
  | 'toggleDebugPanel'
  | 'toggleValidation'
  | 'toggleZ'
  | 'toggleE'
  | 'toggleI'
  | 'toggleR'
  | 'toggleJ'
  | 'toggleB'
  | 'toggleT'
  | 'toggleH'
  | 'toggleP'
  | 'toggleS'
  | 'toggleF'
  | 'toggleK'
  | 'toggleViolations'
  | 'toggleDusk'
  | 'toggleProfiler'
  | 'toggleVehicle'
  | 'horn'
  | 'teleportLab';

type ActionCallback = (action: InputActionName) => void;

/**
 * Unified Desktop + Android Chrome multi-touch InputManager.
 * Zero per-frame allocations in readSnapshot().
 */
export class InputManager {
  private readonly keys = new Set<string>();
  private readonly onAction: ActionCallback;

  // Touch virtual joystick & multi-touch driving controls
  private touchMoveX = 0;
  private touchMoveZ = 0;
  private touchLeft = false;
  private touchRight = false;
  private touchForward = false;
  private touchBrake = false;
  private touchSprint = false;
  private touchJump = false;
  private touchDescend = false;
  private lookSensitivity = 1.0;

  private lookDeltaX = 0;
  private lookDeltaY = 0;
  private zoomDelta = 0;

  private isMouseDragging = false;
  private lastMouseX = 0;
  private lastMouseY = 0;

  private readonly snapshot: InputSnapshot = {
    moveX: 0,
    moveZ: 0,
    lookDeltaX: 0,
    lookDeltaY: 0,
    zoomDelta: 0,
    sprint: false,
    jumpOrAscend: false,
    descend: false,
  };

  private canvas: HTMLCanvasElement | null = null;

  constructor(onAction: ActionCallback) {
    this.onAction = onAction;
  }

  attach(canvas: HTMLCanvasElement): void {
    this.canvas = canvas;
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.handleBlur);
    canvas.addEventListener('mousedown', this.handleMouseDown);
    window.addEventListener('mousemove', this.handleMouseMove);
    window.addEventListener('mouseup', this.handleMouseUp);
    canvas.addEventListener('wheel', this.handleWheel, { passive: true });
  }

  detach(): void {
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('blur', this.handleBlur);
    if (this.canvas) {
      this.canvas.removeEventListener('mousedown', this.handleMouseDown);
      this.canvas.removeEventListener('wheel', this.handleWheel);
    }
    window.removeEventListener('mousemove', this.handleMouseMove);
    window.removeEventListener('mouseup', this.handleMouseUp);
    this.canvas = null;
  }

  setLookSensitivity(sens: number): void {
    this.lookSensitivity = Math.max(0.3, Math.min(2.5, sens));
  }

  setTouchStick(x: number, z: number): void {
    this.touchMoveX = x;
    this.touchMoveZ = z;
  }

  addTouchLookDelta(dx: number, dy: number): void {
    this.lookDeltaX += dx * this.lookSensitivity;
    this.lookDeltaY += dy * this.lookSensitivity;
  }

  setTouchButton(
    button: 'sprint' | 'jump' | 'descend' | 'left' | 'right' | 'forward' | 'brake',
    pressed: boolean
  ): void {
    if (button === 'sprint') this.touchSprint = pressed;
    else if (button === 'jump') this.touchJump = pressed;
    else if (button === 'descend') this.touchDescend = pressed;
    else if (button === 'left') this.touchLeft = pressed;
    else if (button === 'right') this.touchRight = pressed;
    else if (button === 'forward') this.touchForward = pressed;
    else if (button === 'brake') this.touchBrake = pressed;
  }

  readSnapshot(): Readonly<InputSnapshot> {
    let kx = 0;
    let kz = 0;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) kx -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) kx += 1;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) kz -= 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) kz += 1;

    const kLen = Math.hypot(kx, kz);
    if (kLen > 1) {
      kx /= kLen;
      kz /= kLen;
    }

    const tSteer = (this.touchRight ? 1 : 0) - (this.touchLeft ? 1 : 0);
    const tDrive = (this.touchBrake ? 1 : 0) - (this.touchForward ? 1 : 0);
    const mx = Math.abs(this.touchMoveX) > 0.05 ? this.touchMoveX : tSteer !== 0 ? tSteer : kx;
    const mz = Math.abs(this.touchMoveZ) > 0.05 ? this.touchMoveZ : tDrive !== 0 ? tDrive : kz;

    this.snapshot.moveX = Math.max(-1, Math.min(1, mx));
    this.snapshot.moveZ = Math.max(-1, Math.min(1, mz));
    this.snapshot.lookDeltaX = this.lookDeltaX;
    this.snapshot.lookDeltaY = this.lookDeltaY;
    this.snapshot.zoomDelta = this.zoomDelta;
    this.snapshot.sprint =
      this.touchSprint || this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
    this.snapshot.jumpOrAscend = this.touchJump || this.keys.has('Space');
    this.snapshot.descend = this.touchDescend || this.keys.has('KeyC');

    this.lookDeltaX = 0;
    this.lookDeltaY = 0;
    this.zoomDelta = 0;
    return this.snapshot;
  }

  clearTouchControls(): void {
    this.touchMoveX = 0;
    this.touchMoveZ = 0;
    this.touchLeft = false;
    this.touchRight = false;
    this.touchForward = false;
    this.touchBrake = false;
    this.touchSprint = false;
    this.touchJump = false;
    this.touchDescend = false;
  }

  clearAll(): void {
    this.keys.clear();
    this.clearTouchControls();
    this.lookDeltaX = 0;
    this.lookDeltaY = 0;
    this.zoomDelta = 0;
    this.isMouseDragging = false;
  }

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

    this.keys.add(e.code);

    if (e.repeat) return;
    switch (e.code) {
      case 'KeyG':
        this.onAction('toggleFly');
        break;
      case 'KeyM':
        this.onAction('toggleMap');
        break;
      case 'Escape':
        this.onAction('togglePause');
        break;
      case 'Backquote':
        this.onAction('toggleDebugPanel');
        break;
      case 'KeyV':
        this.onAction(e.shiftKey ? 'toggleValidation' : 'toggleViolations');
        break;
      case 'KeyZ':
        this.onAction('toggleZ');
        break;
      case 'KeyE':
        this.onAction('toggleE');
        break;
      case 'KeyI':
        this.onAction('toggleI');
        break;
      case 'KeyR':
        this.onAction('toggleR');
        break;
      case 'KeyJ':
        this.onAction('toggleJ');
        break;
      case 'KeyB':
        this.onAction('toggleB');
        break;
      case 'KeyT':
        this.onAction('toggleT');
        break;
      case 'KeyH':
        this.onAction('toggleH');
        break;
      case 'KeyP':
        this.onAction('toggleP');
        break;
      case 'KeyU':
        this.onAction('toggleS');
        break;
      case 'KeyF':
        this.onAction('toggleF');
        break;
      case 'KeyK':
        this.onAction('toggleK');
        break;
      case 'KeyN':
        this.onAction('toggleDusk');
        break;
      case 'KeyO':
        this.onAction('toggleProfiler');
        break;
      case 'KeyQ':
        this.onAction('toggleVehicle');
        break;
      case 'KeyX':
        this.onAction('horn');
        break;
      case 'KeyL':
        this.onAction('teleportLab');
        break;
    }
  };

  private readonly handleKeyUp = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };

  private readonly handleBlur = (): void => {
    this.clearAll();
  };

  private readonly handleMouseDown = (e: MouseEvent): void => {
    if (e.button === 0 || e.button === 2) {
      this.isMouseDragging = true;
      this.lastMouseX = e.clientX;
      this.lastMouseY = e.clientY;
    }
  };

  private readonly handleMouseMove = (e: MouseEvent): void => {
    if (!this.isMouseDragging) return;
    const dx = e.clientX - this.lastMouseX;
    const dy = e.clientY - this.lastMouseY;
    this.lastMouseX = e.clientX;
    this.lastMouseY = e.clientY;
    this.lookDeltaX += dx;
    this.lookDeltaY += dy;
  };

  private readonly handleMouseUp = (): void => {
    this.isMouseDragging = false;
  };

  private readonly handleWheel = (e: WheelEvent): void => {
    this.zoomDelta += e.deltaY * 0.015;
  };
}
