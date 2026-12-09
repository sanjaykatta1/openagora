import { bridge } from "./api";

export type ThemeScheme = "light" | "dark";
export type ThemeSource = "system" | ThemeScheme;

const STORAGE_KEY = "openagora.color-scheme";
const THEME_EVENT = "openagora-theme-change";

function readStored(): ThemeScheme | null {
  try {
    const val = window.localStorage.getItem(STORAGE_KEY);
    return val === "light" || val === "dark" ? val : null;
  } catch {
    return null;
  }
}

function osScheme(): ThemeScheme {
  return window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
}

function applyScheme(stored: ThemeScheme | null): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) {
    meta.content = stored ?? "light dark";
  }
  const source: ThemeSource = stored ?? "system";
  void bridge?.setTheme?.(source).catch(() => {});
}

export function initTheme(): void {
  applyScheme(readStored());
}

export function getResolvedTheme(): ThemeScheme {
  return readStored() ?? osScheme();
}

export function toggleTheme(): ThemeScheme {
  const current = getResolvedTheme();
  const target: ThemeScheme = current === "dark" ? "light" : "dark";
  const system = osScheme();
  // Divergence rule: store explicit override only when different from OS; otherwise clear to follow system.
  const stored: ThemeScheme | null = target === system ? null : target;
  try {
    if (stored === null) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, stored);
    }
  } catch {
    // Even if storage is unavailable, apply in-memory for the active document.
  }
  applyScheme(stored);
  window.dispatchEvent(new CustomEvent(THEME_EVENT));
  return target;
}

export function subscribeTheme(onChange: (theme: ThemeScheme) => void): () => void {
  const notify = () => {
    applyScheme(readStored());
    onChange(getResolvedTheme());
  };
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === STORAGE_KEY) notify();
  };
  const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
  window.addEventListener(THEME_EVENT, notify);
  window.addEventListener("storage", onStorage);
  mq?.addEventListener?.("change", notify);
  return () => {
    window.removeEventListener(THEME_EVENT, notify);
    window.removeEventListener("storage", onStorage);
    mq?.removeEventListener?.("change", notify);
  };
}
