import type { ToolSettings, PenMode } from './types';

export function modeOf(s: ToolSettings): PenMode {
  return s.penMode ?? (s.pressureSensitivityEnabled === false ? 'basic' : 'pressure');
}
export function highlighterPressure(s: Partial<ToolSettings>): boolean {
  return s.highlighterPressureEnabled ?? s.pressureSensitivityEnabled ?? true;
}

export function changeMode(s: ToolSettings, mode: PenMode): Partial<ToolSettings> {
  const current = modeOf(s);
  if (mode === current) return {};
  const presets = { ...s.penPresets, [current]: { width: s.penWidth, opacity: s.penOpacity ?? 1 } };
  return {
    penMode: mode,
    penPresets: presets,
    penWidth: presets[mode]?.width ?? (mode === 'calligraphy' ? 10 : 3),
    penOpacity: presets[mode]?.opacity ?? 1,
  };
}
