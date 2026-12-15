import React from 'react';
import { QualityPresetId, detectRecommendedQuality } from '../config/WorldConfig';
import { Sliders, X } from 'lucide-react';

export interface GameSettings {
  leftHanded: boolean;
  touchScale: number;
  touchOpacity: number;
  alwaysShowTouch: boolean;
  qualityChoice: 'auto' | QualityPresetId;
  fpsCap30: boolean;
  laneAssist: boolean;
  lookSensitivity: number;
  audioVolume: number;
}

const SETTINGS_STORAGE_KEY = 'solis_settings_v1';

export const DEFAULT_SETTINGS: GameSettings = {
  leftHanded: false,
  touchScale: 1.0,
  touchOpacity: 0.9,
  alwaysShowTouch: false,
  qualityChoice: 'auto',
  fpsCap30: false,
  laneAssist: true,
  lookSensitivity: 1.0,
  audioVolume: 0.7,
};

export function loadSettings(): GameSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<GameSettings>;
    return {
      leftHanded: typeof parsed.leftHanded === 'boolean' ? parsed.leftHanded : DEFAULT_SETTINGS.leftHanded,
      touchScale:
        typeof parsed.touchScale === 'number'
          ? Math.max(0.8, Math.min(1.4, parsed.touchScale))
          : DEFAULT_SETTINGS.touchScale,
      touchOpacity:
        typeof parsed.touchOpacity === 'number'
          ? Math.max(0.4, Math.min(1.0, parsed.touchOpacity))
          : DEFAULT_SETTINGS.touchOpacity,
      alwaysShowTouch:
        typeof parsed.alwaysShowTouch === 'boolean'
          ? parsed.alwaysShowTouch
          : DEFAULT_SETTINGS.alwaysShowTouch,
      qualityChoice:
        parsed.qualityChoice === 'auto' ||
        parsed.qualityChoice === 'low' ||
        parsed.qualityChoice === 'medium' ||
        parsed.qualityChoice === 'high'
          ? parsed.qualityChoice
          : DEFAULT_SETTINGS.qualityChoice,
      fpsCap30: typeof parsed.fpsCap30 === 'boolean' ? parsed.fpsCap30 : DEFAULT_SETTINGS.fpsCap30,
      laneAssist:
        typeof parsed.laneAssist === 'boolean' ? parsed.laneAssist : DEFAULT_SETTINGS.laneAssist,
      lookSensitivity:
        typeof parsed.lookSensitivity === 'number'
          ? Math.max(0.4, Math.min(2.0, parsed.lookSensitivity))
          : DEFAULT_SETTINGS.lookSensitivity,
      audioVolume:
        typeof parsed.audioVolume === 'number'
          ? Math.max(0, Math.min(1, parsed.audioVolume))
          : DEFAULT_SETTINGS.audioVolume,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: GameSettings): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors in restricted contexts
  }
}

export function resolveEffectiveQuality(choice: GameSettings['qualityChoice']): QualityPresetId {
  return choice === 'auto' ? detectRecommendedQuality() : choice;
}

interface SettingsModalProps {
  open: boolean;
  settings: GameSettings;
  onChange: (next: GameSettings) => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  settings,
  onChange,
  onClose,
}) => {
  if (!open) return null;

  const update = <K extends keyof GameSettings>(key: K, val: GameSettings[K]) => {
    const next = { ...settings, [key]: val };
    saveSettings(next);
    onChange(next);
  };

  return (
    <div
      data-testid="settings-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/82 p-3"
    >
      <div className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 p-4 text-slate-100 shadow-2xl sm:p-5">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Sliders className="h-4 w-4 text-sky-400" />
            <h2 className="font-display text-base font-bold tracking-wider text-white">
              CONTROLS &amp; SETTINGS
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-11 w-11 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
            aria-label="Close Settings"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 space-y-4 text-xs">
          {/* Quality & Frame Cap */}
          <div>
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Graphics Quality
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {(['auto', 'low', 'medium', 'high'] as const).map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => update('qualityChoice', q)}
                  className={`min-h-[44px] rounded-lg border text-xs font-bold uppercase ${
                    settings.qualityChoice === q
                      ? 'border-sky-400 bg-sky-500/25 text-sky-200'
                      : 'border-slate-700 bg-slate-800 text-slate-300'
                  }`}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>

          <ToggleRow
            label="30 FPS Battery-Saver Cap"
            description="Caps frame pacing at 30 FPS to reduce heat and battery drain on phones."
            checked={settings.fpsCap30}
            onToggle={() => update('fpsCap30', !settings.fpsCap30)}
          />

          <ToggleRow
            label="Vehicle Lane Assist"
            description="Gently centers land vehicles along the active road lane when steering is neutral."
            checked={settings.laneAssist}
            onToggle={() => update('laneAssist', !settings.laneAssist)}
          />

          <ToggleRow
            label="Left-Handed Touch Layout"
            description="Swaps steering/joystick and throttle/action clusters for left-handed play."
            checked={settings.leftHanded}
            onToggle={() => update('leftHanded', !settings.leftHanded)}
          />

          <ToggleRow
            label="Always Show Touch Controls"
            description="Forces on-screen touch buttons on desktop or hybrid tablets."
            checked={settings.alwaysShowTouch}
            onToggle={() => update('alwaysShowTouch', !settings.alwaysShowTouch)}
          />

          {/* Sliders */}
          <SliderRow
            label="Touch Button Scale"
            valueLabel={`${Math.round(settings.touchScale * 100)}%`}
            min={0.8}
            max={1.4}
            step={0.05}
            value={settings.touchScale}
            onChange={(v) => update('touchScale', v)}
          />

          <SliderRow
            label="Touch Button Opacity"
            valueLabel={`${Math.round(settings.touchOpacity * 100)}%`}
            min={0.4}
            max={1.0}
            step={0.05}
            value={settings.touchOpacity}
            onChange={(v) => update('touchOpacity', v)}
          />

          <SliderRow
            label="Look Sensitivity"
            valueLabel={`${settings.lookSensitivity.toFixed(1)}x`}
            min={0.4}
            max={2.0}
            step={0.1}
            value={settings.lookSensitivity}
            onChange={(v) => update('lookSensitivity', v)}
          />

          <SliderRow
            label="Audio & Horn Volume"
            valueLabel={`${Math.round(settings.audioVolume * 100)}%`}
            min={0}
            max={1}
            step={0.05}
            value={settings.audioVolume}
            onChange={(v) => update('audioVolume', v)}
          />

          <div className="flex gap-2 border-t border-slate-800 pt-3">
            <button
              type="button"
              onClick={() => {
                saveSettings(DEFAULT_SETTINGS);
                onChange({ ...DEFAULT_SETTINGS });
              }}
              className="min-h-[44px] flex-1 rounded-lg border border-slate-700 bg-slate-800 font-semibold text-slate-200 hover:bg-slate-700"
            >
              Reset Defaults
            </button>
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] flex-1 rounded-lg bg-sky-500 font-bold text-slate-950 hover:bg-sky-400"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

function ToggleRow(props: {
  label: string;
  description: string;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={props.onToggle}
      className="flex min-h-[52px] w-full items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/75 px-3 py-2 text-left hover:border-slate-700"
    >
      <div>
        <div className="font-semibold text-slate-100">{props.label}</div>
        <div className="text-[10px] text-slate-400">{props.description}</div>
      </div>
      <span
        className={`shrink-0 rounded-md px-2.5 py-1 font-mono-num text-[11px] font-bold ${
          props.checked
            ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-400/50'
            : 'bg-slate-800 text-slate-400 border border-slate-700'
        }`}
      >
        {props.checked ? 'ON' : 'OFF'}
      </span>
    </button>
  );
}

function SliderRow(props: {
  label: string;
  valueLabel: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block rounded-lg border border-slate-800 bg-slate-950/75 px-3 py-2">
      <div className="mb-1 flex items-center justify-between">
        <span className="font-semibold text-slate-200">{props.label}</span>
        <span className="font-mono-num text-[11px] text-sky-300">{props.valueLabel}</span>
      </div>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={(e) => props.onChange(parseFloat(e.target.value))}
        className="h-7 w-full accent-sky-400"
      />
    </label>
  );
}
