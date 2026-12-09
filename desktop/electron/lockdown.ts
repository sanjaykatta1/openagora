import type { MenuItemConstructorOptions } from "electron";

// What pages in OpenAgora may do, kept free of Electron so tests can load it.

// Permissions any page (OpenAgora's own, apps' tabs, Sunday's chat) gets:
// what an app needs to work. Reading the clipboard, location, devices (USB,
// serial, HID, MIDI), idle detection, window placement and the rest are
// refused. Camera, microphone and screen are decided by the capture page.
const PAGE_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen", "notifications"]);

// Links that may open another app on this computer: mail, and the code
// editors coding agents link to. Any other scheme (for example `ms-msdt:`)
// is refused.
const EXTERNAL_SCHEMES = new Set([
  "mailto:", "vscode:", "vscode-insiders:", "cursor:", "windsurf:", "zed:", "jetbrains:",
]);

export function pagePermission(permission: string, externalUrl?: string): boolean {
  if (PAGE_PERMISSIONS.has(permission)) return true;
  if (permission !== "openExternal" || !externalUrl) return false;
  try {
    return EXTERNAL_SCHEMES.has(new URL(externalUrl).protocol);
  } catch {
    return false;
  }
}

// The application menu. Electron's default one reloads the window on
// Ctrl+R / Cmd+R, which closes every open app, and opens developer tools;
// installed builds leave both out. macOS keeps the menus its shortcuts need
// (quit, close, copy and paste, minimize); Windows and Linux need none.
export function appMenuTemplate(platform: string, packaged: boolean): MenuItemConstructorOptions[] | null {
  const developer: MenuItemConstructorOptions[] = packaged ? [] : [{ role: "viewMenu" }];
  if (platform === "darwin") {
    return [{ role: "appMenu" }, { role: "fileMenu" }, { role: "editMenu" }, ...developer, { role: "windowMenu" }];
  }
  return packaged ? null : [{ role: "editMenu" }, ...developer];
}
