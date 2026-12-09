// OpenAgora's own settings on this computer: Sunday's shortcut, and whether
// OpenAgora keeps running in the menu bar or tray after its window is closed.

import fs from "node:fs";
import path from "node:path";

export interface PanelBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopSettings {
  version: 1;
  /** An Electron accelerator, e.g. "CommandOrControl+Shift+Space". */
  shortcut: string;
  keepRunning: boolean;
  panelBounds?: PanelBounds;
}

export const DEFAULT_SHORTCUT = "CommandOrControl+Shift+Space";
export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = { version: 1, shortcut: DEFAULT_SHORTCUT, keepRunning: true };

export function parsePanelBounds(value: unknown): PanelBounds | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const x = typeof raw.x === "number" && Number.isFinite(raw.x) ? Math.round(raw.x) : null;
  const y = typeof raw.y === "number" && Number.isFinite(raw.y) ? Math.round(raw.y) : null;
  const width = typeof raw.width === "number" && Number.isFinite(raw.width) ? Math.round(raw.width) : null;
  const height = typeof raw.height === "number" && Number.isFinite(raw.height) ? Math.round(raw.height) : null;
  if (x === null || y === null || width === null || height === null) return undefined;
  if (width < 320 || height < 360 || width > 2400 || height > 2000) return undefined;
  return { x, y, width, height };
}

export function clampPanelBounds(bounds: PanelBounds, workArea: PanelBounds): PanelBounds {
  const width = Math.max(360, Math.min(bounds.width, Math.max(360, workArea.width)));
  const height = Math.max(420, Math.min(bounds.height, Math.max(420, workArea.height)));
  const minX = workArea.x;
  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const minY = workArea.y;
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  return {
    x: Math.max(minX, Math.min(bounds.x, maxX)),
    y: Math.max(minY, Math.min(bounds.y, maxY)),
    width,
    height,
  };
}

const FILE = "desktop-settings.json";
const MODIFIERS = new Set(["Command", "Cmd", "Control", "Ctrl", "CommandOrControl", "CmdOrCtrl", "Alt", "Option", "AltGr", "Shift", "Super", "Meta"]);
const KEYS = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Escape|Esc|Plus|[`\-=[\];',./\\])$/;

/** A shortcut needs at least one modifier and exactly one key. */
export function validShortcut(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64) return false;
  const parts = value.split("+");
  const key = parts.pop() ?? "";
  return parts.length > 0 && parts.every((p) => MODIFIERS.has(p)) && new Set(parts).size === parts.length && KEYS.test(key);
}

/** Reads saved settings; anything unreadable falls back to the defaults. */
export function parseDesktopSettings(value: unknown): DesktopSettings {
  const saved = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const panelBounds = parsePanelBounds(saved.panelBounds);
  return {
    version: 1,
    shortcut: validShortcut(saved.shortcut) ? saved.shortcut : DEFAULT_SHORTCUT,
    keepRunning: typeof saved.keepRunning === "boolean" ? saved.keepRunning : true,
    ...(panelBounds ? { panelBounds } : {}),
  };
}

export function readDesktopSettings(directory: string): DesktopSettings {
  try {
    return parseDesktopSettings(JSON.parse(fs.readFileSync(path.join(directory, FILE), "utf8")));
  } catch {
    return { ...DEFAULT_DESKTOP_SETTINGS };
  }
}

function writeSettingsFile(directory: string, settings: DesktopSettings): DesktopSettings {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, FILE);
  const temporary = `${file}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(settings) + "\n", { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return settings;
}

/** Saves settings after checking them (preserving existing panelBounds unless supplied). */
export function saveDesktopSettings(directory: string, value: unknown): DesktopSettings {
  const given = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (!given || given.version !== 1 || !validShortcut(given.shortcut) || typeof given.keepRunning !== "boolean") {
    throw new Error("Invalid settings");
  }
  const prev = readDesktopSettings(directory);
  const panelBounds = given.panelBounds === undefined
    ? prev.panelBounds
    : parsePanelBounds(given.panelBounds);
  const settings: DesktopSettings = {
    version: 1,
    shortcut: given.shortcut,
    keepRunning: given.keepRunning,
    ...(panelBounds ? { panelBounds } : {}),
  };
  return writeSettingsFile(directory, settings);
}

/** Persist panel window bounds without touching shortcut or keepRunning preferences. */
export function savePanelBounds(directory: string, bounds: unknown): DesktopSettings {
  const parsed = parsePanelBounds(bounds);
  const prev = readDesktopSettings(directory);
  if (!parsed) return prev;
  const settings: DesktopSettings = { ...prev, panelBounds: parsed };
  return writeSettingsFile(directory, settings);
}
