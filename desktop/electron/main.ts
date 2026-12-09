// OpenAgora desktop: the window, and the bridge from its buttons to the
// `openagora` engine, which does the actual installing and running. Also
// Sunday's shortcut and panel, and the menu bar or tray icon that keeps
// OpenAgora running after its window closes.

import { app, BaseWindow, BrowserWindow, clipboard, ClipboardItem, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, screen, session, shell, systemPreferences, Tray } from "electron";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readAgentPreferences, saveAgentPreferences } from "./preferences";
import { registerUpdater } from "./updater";
import { commandDirectories, launchAgent } from "./agent-launcher";
import { EngineLink, parseBackground, type BackgroundState, type ConfirmAnswer, type ConfirmRequest, type Picture } from "./engine-link";
import { capture, mayCapture, screenAccess } from "./capture";
import { appMenuTemplate, pagePermission } from "./lockdown";
import { readDesktopSettings, saveDesktopSettings, type DesktopSettings } from "./desktop-settings";
import { TRAY_ICON } from "./tray-icon";
import { windowIcon } from "./app-icon";
import { launchAtLogin, refreshLaunchAtLogin, setLaunchAtLogin, startedAtLogin } from "./login-item";
import { bringBack, closeTab, configureTabs, coverTabs, describeTabs, focusedPopout, isCovered, mainClosed, openTab, placeTab, poppedTabs, popouts, popOut, reloadTab, showPopout, shownInMain, tabText } from "./tabs";

const EXE = process.platform === "win32" ? "openagora.exe" : "openagora";
const LOCAL_URL = /^http:\/\/(127\.0\.0\.1|localhost):\d+(\/|$)/;

/** The engine: bundled with the app, or a dev build, or one on PATH. */
function enginePath(): string {
  const candidates = [
    process.env.OPENAGORA_ENGINE,
    path.join(process.resourcesPath ?? "", "bin", EXE),
    path.join(app.getAppPath(), "..", "engine", "target", "release", EXE),
    path.join(app.getAppPath(), "..", "engine", "target", "debug", EXE),
  ];
  return candidates.find((p): p is string => !!p && fs.existsSync(p)) ?? EXE;
}

/** Apps launched from the Dock or Start menu get a minimal PATH; add the
 *  usual places installers put their commands. */
function engineEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: commandDirectories().join(path.delimiter) };
}

interface EngineResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status?: number;
}

type CatalogEntry = { installed?: boolean; destination?: { deliver?: string; url?: string | null } | null };
let cachedCatalog: CatalogEntry[] | null = null;
let cachedCatalogAt = 0;
const CATALOG_FALLBACK_TTL_MS = 15_000;
const inFlightRequests = new Map<string, Promise<unknown>>();

function coalesce<T>(key: string, work: () => Promise<T>): Promise<T> {
  const existing = inFlightRequests.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const next = work().finally(() => {
    if (inFlightRequests.get(key) === next) inFlightRequests.delete(key);
  });
  inFlightRequests.set(key, next);
  return next;
}

function sendToMain(channel: string, ...args: unknown[]): void {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, ...args);
}

function sendToWindows(channel: string, ...args: unknown[]): void {
  for (const window of [mainWin, panelWin]) {
    if (window && !window.isDestroyed()) window.webContents.send(channel, ...args);
  }
}

function invalidateCatalog(): void {
  cachedCatalog = null;
  cachedCatalogAt = 0;
}

async function daemonSupports(method: string): Promise<boolean> {
  if (!link?.connected) return false;
  await link.waitCapabilities(150);
  return link.supports(method);
}

async function fetchCatalog(): Promise<CatalogEntry[]> {
  return coalesce("catalog", async () => {
    const items = (await daemonSupports("catalog/list"))
      ? await link!.request<CatalogEntry[]>("catalog/list", {})
      : await (async () => {
          const r = await runEngine(["catalog", "--json"]);
          if (!r.ok) throw new Error(r.stderr || "could not read the catalog");
          return JSON.parse(r.stdout) as CatalogEntry[];
        })();
    cachedCatalog = items;
    cachedCatalogAt = Date.now();
    return items;
  });
}

async function fetchSundayStatus(): Promise<unknown> {
  return coalesce("sunday-status", async () => {
    if (await daemonSupports("sunday/status")) return link!.request("sunday/status", {});
    const r = await runEngine(["sunday", "status", "--json"]);
    if (!r.ok) throw new Error(r.stderr || "could not read Sunday's status");
    return JSON.parse(r.stdout);
  });
}

/** OPENAGORA_CATALOG points the app at a local catalog folder (development). */
function catalogArgs(): string[] {
  const dir = process.env.OPENAGORA_CATALOG;
  return dir ? ["--catalog", dir] : [];
}

function runEngine(args: string[], onLine?: (line: string) => void): Promise<EngineResult> {
  return new Promise((resolve) => {
    const child = spawn(enginePath(), [...catalogArgs(), ...args], { env: engineEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const feed = (chunk: Buffer, sink: "out" | "err") => {
      const text = chunk.toString();
      if (sink === "out") stdout += text;
      else stderr += text;
      if (onLine) text.split(/\r?\n/).filter(Boolean).forEach(onLine);
    };
    child.stdout.on("data", (c: Buffer) => feed(c, "out"));
    child.stderr.on("data", (c: Buffer) => feed(c, "err"));
    child.on("error", (e) => resolve({ ok: false, stdout, stderr: `could not run the engine: ${e.message}` }));
    child.on("close", (code) => resolve({ ok: code === 0, stdout, stderr: stderr.replace(/^openagora: /gm, "") }));
  });
}

const VALID_ID = /^[a-z][a-z0-9-]*$/;
/** The page's own background, so a new window never flashes the wrong colour. */
const windowBackground = () => (nativeTheme.shouldUseDarkColors ? "#111113" : "#ffffff");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

let mainWin: BrowserWindow | null = null;
let panelWin: BrowserWindow | null = null;
let tray: Tray | null = null;
let link: EngineLink | null = null;
let settings: DesktopSettings;
let shortcutError: string | null = null;
let quitting = false;
/** Background mode, as the engine last said: shown in the tray and the window. */
let background: BackgroundState = { on: false, paused: false, pausedUntil: null, keepDays: 7 };
/** The tray's tooltip, as set (for UI tests). */
let trayTooltip = "";

/** The engine's questions waiting for the user's answer, and the window showing each. */
const pendingConfirms = new Map<string, { window: BrowserWindow; request: ConfirmRequest; finish: (answer: ConfirmAnswer) => void }>();
/** How long a question stays up; the engine itself gives up after 300 s. */
const CONFIRM_TIMEOUT_MS = 290_000;

function mainWindow(): Promise<BrowserWindow> {
  if (mainWin && !mainWin.isDestroyed()) return Promise.resolve(mainWin);
  const window = createWindow();
  return new Promise((resolve) => window.webContents.once("did-finish-load", () => resolve(window)));
}

function showMain(): void {
  void mainWindow().then((window) => {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
}

/** Shows the engine's question in one of OpenAgora's own windows (the Sunday
 *  panel while it's open): the user's choice there is the permission. */
async function askInWindow(request: ConfirmRequest): Promise<ConfirmAnswer> {
  const window = panelWin && !panelWin.isDestroyed() && panelWin.isVisible() ? panelWin : await mainWindow();
  if (window.isDestroyed()) return { allowed: false };
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  return new Promise((resolve) => {
    let settled = false;
    const isPanel = window === panelWin;
    const onDismiss = () => finish({ allowed: false });
    const timer = setTimeout(() => finish({ allowed: false }), CONFIRM_TIMEOUT_MS);
    const finish = (answer: ConfirmAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeListener("closed", onDismiss);
      if (isPanel) window.removeListener("hide", onDismiss);
      pendingConfirms.delete(request.id);
      if (!window.isDestroyed()) window.webContents.send("confirm-done", request.id);
      resolve(answer);
    };
    window.on("closed", onDismiss);
    if (isPanel) window.on("hide", onDismiss);
    pendingConfirms.set(request.id, { window, request, finish });
    window.webContents.send("confirm-ask", request);
  });
}

/** What the engine needs to know about OpenAgora's own windows: which are
 *  ours, which app the main window shows, the apps popped out into windows
 *  of their own, and which of OpenAgora's windows has focus (the engine
 *  can't always ask the OS: Wayland). */
function windowReport(): Record<string, unknown> {
  const id = (window: BrowserWindow | null) => (window && !window.isDestroyed() ? window.getMediaSourceId() : null);
  const front = BaseWindow.getFocusedWindow();
  const is = (window: BrowserWindow | null) => !!front && !!window && !window.isDestroyed() && window.id === front.id;
  const popped = focusedPopout();
  const focused = is(mainWin) ? { window: "main" } : is(panelWin) ? { window: "panel" } : popped ? { window: "popout", app: popped } : null;
  return { pid: process.pid, main: id(mainWin), panel: id(panelWin), tab: shownInMain(), popouts: popouts(), focused };
}

function reportWindows(): void {
  link?.notify("focus/openagora", windowReport());
}

// --- Sunday's panel -------------------------------------------------------

/** Where the shortcut stands, for the panel. */
interface ShortcutState {
  phase: "looking" | "pressed" | "capturing" | "offline" | "error";
  target?: { kind: string; app: string; key: string } | null;
  verdict?: string;
  rule?: string | null;
  unknown?: string | null;
  pick?: boolean;
  item?: { id: string; description: string } | null;
  error?: string | null;
  /** A small copy of the picture Sunday got. */
  picture?: string | null;
}

let shortcutState: ShortcutState | null = null;
let lastPicture: string | null = null;

function sendPanel(state: ShortcutState): void {
  shortcutState = state;
  if (panelWin && !panelWin.isDestroyed()) panelWin.webContents.send("panel-state", state);
}

function createPanel(): BrowserWindow {
  const window = new BrowserWindow({
    width: 440,
    height: 680,
    minWidth: 360,
    minHeight: 420,
    show: false,
    title: "Sunday",
    icon: windowIcon(),
    alwaysOnTop: true,
    skipTaskbar: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: windowBackground(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });
  if (process.platform === "darwin") {
    window.setAlwaysOnTop(true, "floating");
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  // Closing only hides it, so the chat stays where it was.
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  window.on("closed", () => { if (panelWin === window) panelWin = null; });
  window.on("show", reportWindows);
  window.on("hide", reportWindows);
  window.on("focus", reportWindows);
  window.on("blur", reportWindows);
  window.loadFile(path.join(__dirname, "..", "renderer", "index.html"), { hash: "panel" });
  return window;
}

function showPanel(state: ShortcutState): void {
  if (!panelWin || panelWin.isDestroyed()) panelWin = createPanel();
  const window = panelWin;
  // Top right of the screen the pointer is on.
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const [width, height] = window.getSize();
  const fitted = Math.min(height, area.height - 48);
  window.setBounds({ x: area.x + area.width - width - 24, y: area.y + 24, width, height: fitted });
  sendPanel(state);
  window.show();
  window.focus();
}

function hidePanel(): void {
  if (panelWin && !panelWin.isDestroyed()) panelWin.hide();
}

/** Sunday's shortcut: find the window the user is in (before the panel opens
 *  over it), then open the panel and, if the app is allowed, capture it. */
async function onShortcut(): Promise<void> {
  if (panelWin && !panelWin.isDestroyed() && panelWin.isVisible() && panelWin.isFocused()) {
    hidePanel();
    return;
  }
  reportWindows();
  let state: ShortcutState;
  if (!link?.connected) {
    state = { phase: "offline" };
  } else {
    try {
      state = { phase: "pressed", ...(await link.request<Omit<ShortcutState, "phase">>("shortcut/pressed", {}, 15_000)) };
    } catch (e) {
      state = { phase: "error", error: message(e) };
    }
  }
  showPanel(state);
  if (state.phase === "pressed" && state.verdict === "allowed" && state.target) await capturePressed({ key: state.target.key });
}

/** Captures the window the shortcut was pressed over; `allow` records the
 *  user's choice from the panel first, for the app it showed (`key`), and
 *  `pick` asks the system to let the user pick a window where OpenAgora
 *  can't see which one is in front. */
async function capturePressed(params: { allow?: "once" | "always"; key?: string; pick?: boolean }): Promise<ShortcutState> {
  const before = shortcutState ?? { phase: "pressed" as const };
  sendPanel({ ...before, phase: "capturing", error: null });
  let state: ShortcutState;
  try {
    if (!link?.connected) throw new Error("OpenAgora's engine isn't running");
    lastPicture = null;
    const result = await link.request<Omit<ShortcutState, "phase">>("shortcut/capture", params, 150_000);
    state = { phase: result.error ? "error" : "pressed", ...result, picture: result.item ? lastPicture : null };
  } catch (e) {
    state = { ...before, phase: "error", error: message(e) };
  }
  sendPanel(state);
  return state;
}

/** A small copy of a capture, for the panel to show what Sunday got. */
function thumbnail(picture: Picture): string | null {
  try {
    const image = nativeImage.createFromBuffer(Buffer.from(picture.data, "base64"));
    return image.resize({ width: Math.min(360, picture.width) }).toDataURL();
  } catch {
    return null;
  }
}

// --- Apps' approval pages --------------------------------------------------

/** Approval pages open now, by app. */
const approvals = new Map<string, BrowserWindow>();

/** An app's own page for approving OpenAgora (its OAuth sign-in), in a window
 *  of OpenAgora's that uses the app's tab session: an app the user already
 *  signed in to there (T3 Code's paired browser) approves without a code.
 *  Only pages on this computer; the window closes once the app sends the
 *  answer back to the engine. */
async function openApproval(app: string, url: string): Promise<void> {
  if (!VALID_ID.test(app) || !LOCAL_URL.test(url)) throw new Error("that isn't an approval page on this computer");
  approvals.get(app)?.close();
  const window = new BrowserWindow({
    width: 560,
    height: 760,
    title: "Approve OpenAgora",
    icon: windowIcon(),
    autoHideMenuBar: true,
    backgroundColor: windowBackground(),
    webPreferences: { partition: `persist:app-${app}`, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  approvals.set(app, window);
  window.on("closed", () => { if (approvals.get(app) === window) approvals.delete(app); });
  window.webContents.on("will-navigate", (event, next) => { if (!LOCAL_URL.test(next)) event.preventDefault(); });
  window.webContents.on("will-redirect", (event, next) => { if (!LOCAL_URL.test(next)) event.preventDefault(); });
  // The app sends the user back to the engine, which answers with a short
  // page: leave it up for a moment.
  window.webContents.on("did-navigate", (_event, next) => {
    if (/^http:\/\/(127\.0\.0\.1|localhost):\d+\/callback\?/.test(next)) {
      setTimeout(() => { if (!window.isDestroyed()) window.close(); }, 1500);
    }
  });
  void window.loadURL(url).catch(() => { /* The page shows its own error. */ });
  window.show();
  window.focus();
}

/** Opens an app with a URL in its own scheme, for a handoff: only a scheme
 *  that an installed app's listing names for taking files. */
async function openOwnScheme(url: string): Promise<void> {
  const scheme = url.slice(0, url.indexOf(":") + 1).toLowerCase();
  const matchesScheme = (apps: CatalogEntry[]) => apps.some((a) =>
    a.installed && a.destination?.deliver === "url-scheme"
    && typeof a.destination.url === "string" && a.destination.url.toLowerCase().startsWith(scheme),
  );
  const fresh = cachedCatalog && (link?.hasCapabilities || (Date.now() - cachedCatalogAt) < CATALOG_FALLBACK_TTL_MS);
  let apps = fresh ? cachedCatalog! : await fetchCatalog();
  if (!matchesScheme(apps) && fresh && !link?.hasCapabilities) {
    // Without daemon push notifications, refresh once if an external install might have happened.
    apps = await fetchCatalog();
  }
  if (!matchesScheme(apps)) throw new Error("no installed app takes files by that URL scheme");
  await shell.openExternal(url);
}

// --- The global shortcut and the tray ------------------------------------

function registerShortcut(accelerator: string): void {
  globalShortcut.unregisterAll();
  let registered = false;
  try {
    registered = globalShortcut.register(accelerator, () => void onShortcut());
  } catch {
    registered = false;
  }
  shortcutError = registered ? null : `${accelerator.replace("CommandOrControl", process.platform === "darwin" ? "Command" : "Ctrl")} is in use by another app.`;
}

/** A dot in the icon's corner: background mode is capturing. Drawn into the
 *  icon's pixels (BGRA), red where colour shows, the icon's own colour in a
 *  macOS template image. */
function withDot(image: Electron.NativeImage): Electron.NativeImage {
  const { width, height } = image.getSize();
  const pixels = Buffer.from(image.toBitmap());
  const r = width * 0.22;
  const cx = width - r - 0.5;
  const cy = height - r - 0.5;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 > r * r) continue;
      const at = (y * width + x) * 4;
      pixels[at] = 0x30; pixels[at + 1] = 0x3b; pixels[at + 2] = 0xff; pixels[at + 3] = 0xff;
    }
  }
  return nativeImage.createFromBitmap(pixels, { width, height });
}

function trayIcon(capturing: boolean): Electron.NativeImage {
  const mac = process.platform === "darwin";
  const one = (data: string) => {
    const image = nativeImage.createFromDataURL(`data:image/png;base64,${data}`);
    return capturing ? withDot(image) : image;
  };
  const small = one(mac ? TRAY_ICON.template16 : TRAY_ICON.color16);
  const large = one(mac ? TRAY_ICON.template32 : TRAY_ICON.color32);
  const icon = nativeImage.createEmpty();
  icon.addRepresentation({ scaleFactor: 1, width: 16, height: 16, buffer: small.toPNG() });
  icon.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: large.toPNG() });
  if (mac) icon.setTemplateImage(true);
  return icon;
}

/** Background mode's state in words, for the tray. */
function backgroundWords(): string | null {
  if (!background.on) return null;
  if (!background.paused) return "Background capture is on";
  if (background.pausedUntil === null) return "Background capture is paused";
  return `Background capture is paused until ${new Date(background.pausedUntil * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

/** The engine said background mode changed: show it everywhere. */
function setBackground(state: BackgroundState): void {
  background = state;
  updateTray();
  for (const window of [mainWin, panelWin]) {
    if (window && !window.isDestroyed()) window.webContents.send("background-state", state);
  }
}

/** Asks the engine how background mode stands, after a change made here. */
async function refreshBackground(): Promise<Record<string, unknown> | null> {
  return coalesce("background-status", async () => {
    try {
      const status = (await daemonSupports("background/status"))
        ? await link!.request<Record<string, unknown>>("background/status", {})
        : await (async () => {
            const r = await runEngine(["background", "status", "--json"]);
            if (!r.ok) throw new Error(r.stderr);
            return JSON.parse(r.stdout) as Record<string, unknown>;
          })();
      setBackground(parseBackground(status));
      return status;
    } catch {
      return null;
    }
  });
}

/** Runs a background-mode command, then shows the new state. */
async function backgroundCommand(
  method: string,
  params: Record<string, unknown>,
  cliArgs: string[],
): Promise<EngineResult> {
  const result = (await daemonSupports(method))
    ? await link!.request<EngineResult>(method, params)
    : await runEngine(["background", ...cliArgs]);
  await refreshBackground();
  return result;
}

function updateTray(): void {
  if (!settings.keepRunning) {
    tray?.destroy();
    tray = null;
    return;
  }
  try {
    const capturing = background.on && !background.paused;
    if (!tray) {
      tray = new Tray(trayIcon(capturing));
      tray.on("click", () => { if (process.platform !== "darwin") showMain(); });
    } else {
      tray.setImage(trayIcon(capturing));
    }
    const words = backgroundWords();
    trayTooltip = words ? `OpenAgora · ${words}` : "OpenAgora";
    tray.setToolTip(trayTooltip);
    const backgroundItems: Electron.MenuItemConstructorOptions[] = !background.on ? [] : [
      { type: "separator" },
      { label: words ?? "", enabled: false },
      background.paused
        ? { label: "Resume", click: () => void backgroundCommand("background/resume", {}, ["resume"]) }
        : { label: "Pause for an hour", click: () => void backgroundCommand("background/pause", { minutes: 60 }, ["pause", "--minutes", "60"]) },
      { label: "Turn off background mode", click: () => void backgroundCommand("background/turn", { on: false }, ["off"]) },
    ];
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Open Sunday", accelerator: settings.shortcut, registerAccelerator: false, click: () => void onShortcut() },
      { label: "Show OpenAgora", click: showMain },
      ...backgroundItems,
      { type: "separator" },
      { label: "Quit OpenAgora", click: () => { quitting = true; app.quit(); } },
    ]));
  } catch (e) {
    // Some Linux desktops have no tray; OpenAgora still runs, and opening it
    // again shows the window.
    console.error(`openagora: no tray icon: ${message(e)}`);
  }
}

// --- The engine service ---------------------------------------------------

function startEngineLink(): EngineLink {
  const engine = new EngineLink(async () => {
    // Tests point the window at a stand-in for the engine service.
    if (process.env.OPENAGORA_DAEMON_ADDRESS) return process.env.OPENAGORA_DAEMON_ADDRESS;
    const r = await runEngine(["daemon", "start", "--json"]);
    if (!r.ok) throw new Error(r.stderr || "the engine service did not start");
    return JSON.parse(r.stdout).address as string;
  }, {
    confirm: askInWindow,
    openApp: (id) => {
      if (!VALID_ID.test(id)) return;
      void mainWindow().then((window) => { window.show(); window.webContents.send("open-app", id); });
    },
    openApproval,
    capture: async (target, maxEdge, purpose) => {
      const picture = await capture(target, maxEdge);
      // The panel shows what the shortcut captured, not what Sunday did.
      if (purpose === "shortcut") lastPicture = thumbnail(picture);
      return picture;
    },
    readText: tabText,
    writeClipboard: async (content) => {
      if (content.kind === "text") return clipboard.writeText(content.text);
      // The clipboard takes pictures as PNG: a JPEG goes on as one.
      const image = nativeImage.createFromBuffer(Buffer.from(content.data, "base64"));
      if (image.isEmpty()) throw new Error("that picture can't be read");
      const png = content.type === "image/png" ? Buffer.from(content.data, "base64") : image.toPNG();
      await clipboard.write([new ClipboardItem({ "image/png": new Blob([png], { type: "image/png" }) })]);
    },
    openUrl: openOwnScheme,
    backgroundState: setBackground,
    capabilities: () => {
      sendToWindows("daemon-capabilities", true);
    },
    catalogChanged: () => {
      invalidateCatalog();
      sendToMain("catalog-changed");
    },
    sundayChanged: () => {
      sendToWindows("sunday-changed");
    },
    backgroundChanged: () => {
      sendToMain("background-changed");
    },
    appProgress: (event) => {
      sendToMain("progress", event);
    },
    hello: windowReport,
    connected: (connected) => {
      invalidateCatalog();
      sendToWindows("engine-connected", connected);
      if (!connected) sendToWindows("daemon-capabilities", false);
      // Without the engine nothing is captured; it says so again when it's back.
      if (!connected && background.on) setBackground({ ...background, on: false, paused: false, pausedUntil: null });
    },
  });
  engine.start();
  return engine;
}

/** The largest file the desk takes (the engine checks too). */
const DESK_MAX_BYTES = 20 * 1024 * 1024;
const PICTURE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const TEXT_TYPES: Record<string, string> = { ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json", ".csv": "text/csv", ".log": "text/plain", ".pdf": "application/pdf" };

async function addToDesk(params: Record<string, unknown>): Promise<unknown> {
  if (!link?.connected) throw new Error("OpenAgora's engine isn't running");
  return link.request("desk/add", params, 30_000);
}

/** Whether a message comes from OpenAgora's own pages: the main window or
 *  the Sunday panel, never an app's tab or a frame inside them. */
function fromPanelOrMain(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  const ours = [mainWin, panelWin].some((window) => !!window && !window.isDestroyed() && event.sender === window.webContents);
  return ours && event.senderFrame === event.sender.mainFrame;
}

/** Answers OpenAgora's own pages only. */
function handle(channel: string, listener: (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    if (!fromPanelOrMain(event)) throw new Error("only OpenAgora's own windows can do this");
    return listener(event, ...args);
  });
}

/** Plain text for the engine's command line: one line, not an option. */
function argument(value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\r\n\0]/.test(value)) throw new Error(`invalid ${what}`);
  return value.trim();
}

function registerIpc(): void {
  const checkId = (id: unknown): string => {
    if (typeof id !== "string" || !VALID_ID.test(id)) throw new Error("invalid app id");
    return id;
  };
  handle("catalog", () => fetchCatalog());
  handle("agent-preferences", () => readAgentPreferences(app.getPath("userData")));
  handle("save-agent-preferences", (_e, value: unknown) => saveAgentPreferences(app.getPath("userData"), value));
  handle("launch-agent", (_e, id: unknown, action: unknown) => launchAgent(id, action, app.getPath("userData")));
  handle("install", async (event, id: unknown) => {
    const appId = checkId(id);
    invalidateCatalog();
    if (await daemonSupports("app/install")) return link!.request("app/install", { id: appId }, 600_000);
    return runEngine(["install", appId, "--yes"], (line) =>
      !event.sender.isDestroyed() && event.sender.send("progress", { id: appId, line }),
    );
  });
  for (const action of ["uninstall", "start", "stop", "open"] as const) {
    handle(action, async (_e, id: unknown) => {
      const appId = checkId(id);
      invalidateCatalog();
      const method = `app/${action}`;
      if (await daemonSupports(method)) return link!.request(method, { id: appId }, 120_000);
      const args = [action, appId];
      if (action === "uninstall") args.push("--yes");
      return runEngine(args);
    });
  }
  // An app's own update command; the window asks first.
  handle("update-app", async (event, id: unknown) => {
    const appId = checkId(id);
    invalidateCatalog();
    if (await daemonSupports("app/update")) return link!.request("app/update", { id: appId }, 600_000);
    return runEngine(["update", appId, "--yes"], (line) =>
      !event.sender.isDestroyed() && event.sender.send("progress", { id: appId, line }),
    );
  });
  handle("sunday-status", () => fetchSundayStatus());
  handle("confirm-answer", (event, id: unknown, allowed: unknown, choice: unknown) => {
    if (typeof id !== "string") return;
    const pending = pendingConfirms.get(id);
    // Only the window that showed the question can answer it.
    if (!pending || pending.window.isDestroyed() || event.sender !== pending.window.webContents || event.senderFrame !== event.sender.mainFrame) return;
    const choices = pending.request.choices;
    if (allowed !== true) pending.finish({ allowed: false });
    else if (!choices) pending.finish({ allowed: true });
    else if (typeof choice === "string" && choices.some((c) => c.id === choice)) pending.finish({ allowed: true, choice });
    else pending.finish({ allowed: false });
  });
  // The window's own consent card is the confirmation for these.
  handle("sunday-connect", async () => {
    if (await daemonSupports("sunday/connect")) return link!.request("sunday/connect", {});
    return runEngine(["sunday", "connect", "--yes"]);
  });
  handle("sunday-disconnect", async () => {
    if (await daemonSupports("sunday/disconnect")) return link!.request("sunday/disconnect", {});
    return runEngine(["sunday", "disconnect", "--yes"]);
  });
  handle("sunday-setup", async (_e, choice: unknown) => {
    // Only these fixed choices cross into the engine.
    const flags: Record<string, string[]> = {
      default: [],
      fresh: ["--fresh"],
      clone: ["--clone"],
      "clone-channels": ["--clone", "--clone-channels"],
      existing: ["--use-existing"],
    };
    if (typeof choice !== "string" || !Object.hasOwn(flags, choice)) throw new Error("invalid setup choice");
    if (await daemonSupports("sunday/setup")) return link!.request("sunday/setup", { choice }, 120_000);
    return runEngine(["sunday", "setup", ...flags[choice]]);
  });
  handle("logs", async (_e, id: unknown) => {
    const appId = checkId(id);
    if (await daemonSupports("app/logs")) return link!.request("app/logs", { id: appId, lines: 200 });
    return runEngine(["logs", appId, "-n", "200"]);
  });
  handle("daemon-push", async () => daemonSupports("catalog/list"));
  handle("settings-snapshot", async () => {
    if (!(await daemonSupports("settings/snapshot"))) return null;
    return link!.request("settings/snapshot", {});
  });
  handle("open-external", (_e, url: unknown) => {
    // Websites, and the user's own apps on this machine ("Open in browser").
    if (typeof url === "string" && (url.startsWith("https://") || LOCAL_URL.test(url))) {
      return shell.openExternal(url);
    }
  });

  // App tabs: only the main window's own page says where it shows them.
  const fromMain = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) =>
    !!mainWin && !mainWin.isDestroyed() && event.sender === mainWin.webContents && event.senderFrame === event.sender.mainFrame;
  const mainOnly = (channel: string, listener: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (!fromMain(event)) throw new Error("only OpenAgora's main window can do this");
      return listener(...args);
    });
  mainOnly("tab-open", (id, name, url, pid) => {
    if (typeof name !== "string" || typeof url !== "string" || typeof pid !== "number") throw new Error("invalid tab");
    openTab(checkId(id), name.slice(0, 200), url, pid);
  });
  mainOnly("tab-pop-out", (id) => popOut(checkId(id)));
  mainOnly("tab-bring-back", (id) => bringBack(checkId(id)));
  mainOnly("tab-show-window", (id) => showPopout(checkId(id)));
  mainOnly("tab-reload", (id) => reloadTab(checkId(id)));
  mainOnly("tab-close", (id) => closeTab(checkId(id)));
  mainOnly("tabs-popped", () => poppedTabs());
  ipcMain.on("tab-place", (event, id: unknown, bounds: unknown) => {
    if (!fromMain(event) || typeof id !== "string" || !VALID_ID.test(id)) return;
    const b = bounds && typeof bounds === "object" ? bounds as Record<string, unknown> : null;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(v, 100_000)) : 0);
    placeTab(id, b ? { x: n(b.x), y: n(b.y), width: n(b.width), height: n(b.height) } : null);
  });
  ipcMain.on("tab-cover", (event, covered: unknown) => {
    if (fromMain(event)) coverTabs(covered === true);
  });

  // Sunday's panel.
  handle("panel-state", () => shortcutState);
  handle("panel-capture", (_e, options: unknown) => {
    const o = options && typeof options === "object" ? options as Record<string, unknown> : {};
    const allow = o.allow === "once" || o.allow === "always" ? o.allow : undefined;
    const key = typeof o.key === "string" && o.key.length <= 512 ? o.key : undefined;
    return capturePressed({ ...(allow ? { allow } : {}), ...(key ? { key } : {}), ...(o.pick === true ? { pick: true } : {}) });
  });
  handle("panel-hide", () => hidePanel());
  handle("show-main", () => showMain());
  handle("desk-add-clipboard", async () => {
    for (const item of await clipboard.read()) {
      const type = item.types.find((t) => Object.values(PICTURE_TYPES).includes(t));
      if (!type) continue;
      const blob = await item.getType(type);
      if (!(blob instanceof Blob)) continue;
      return addToDesk({ kind: "image", data: Buffer.from(await blob.arrayBuffer()).toString("base64"), source: { app: "Clipboard" } });
    }
    const text = await clipboard.readText();
    if (!text.trim()) throw new Error("The clipboard is empty.");
    const link = /^https?:\/\/\S+$/.test(text.trim());
    return addToDesk({ kind: link ? "link" : "text", text: link ? text.trim() : text, source: { app: "Clipboard" } });
  });
  // Dropped files come as their contents, read by the panel: a page never
  // has OpenAgora read a file by its path.
  handle("desk-add-files", async (_e, files: unknown) => {
    if (!Array.isArray(files) || files.length === 0 || files.length > 10) throw new Error("drop up to 10 files");
    const added = [];
    for (const file of files) {
      const f = file && typeof file === "object" ? file as Record<string, unknown> : {};
      if (typeof f.name !== "string" || !(f.data instanceof Uint8Array)) throw new Error("invalid file");
      const name = path.basename(f.name.replace(/[\0-\x1f\\]/g, "/")).slice(0, 200) || "file";
      if (f.data.byteLength > DESK_MAX_BYTES) throw new Error(`${name} is too big for the desk (at most 20 MB)`);
      const extension = path.extname(name).toLowerCase();
      const picture = PICTURE_TYPES[extension];
      added.push(await addToDesk({
        kind: picture ? "image" : "file",
        type: picture ?? TEXT_TYPES[extension] ?? "application/octet-stream",
        data: Buffer.from(f.data).toString("base64"),
        name,
        source: { app: "Files" },
      }));
    }
    return added;
  });

  // Coding agents: set up with each agent's own command (the window shows the
  // exact command first), and apps OpenAgora connects to.
  const engineJson = async (args: string[], what: string) => {
    const r = await runEngine(args);
    if (!r.ok) throw new Error(r.stderr || `could not read ${what}`);
    return JSON.parse(r.stdout);
  };
  handle("coding-agents", async () => {
    if (await daemonSupports("agents/list")) return link!.request("agents/list", {});
    const [agents, connections] = await Promise.all([
      engineJson(["agents", "list", "--json"], "the coding agents"),
      engineJson(["connections", "--json"], "the connections"),
    ]);
    return { agents, connections };
  });
  handle("agent-setup", async (_e, id: unknown) => {
    const agentId = checkId(id);
    if (await daemonSupports("agents/setup")) return link!.request("agents/setup", { id: agentId }, 60_000);
    return runEngine(["agents", "setup", agentId, "--yes"]);
  });
  handle("agent-remove", async (_e, id: unknown) => {
    const agentId = checkId(id);
    if (await daemonSupports("agents/remove")) return link!.request("agents/remove", { id: agentId }, 60_000);
    return runEngine(["agents", "remove", agentId, "--yes"]);
  });
  handle("app-connect", async (_e, id: unknown) => {
    const app = checkId(id);
    if (!link?.connected) throw new Error("OpenAgora's engine isn't running");
    try {
      // The user has five minutes to approve on the app's page.
      return await link.request("connections/connect", { app }, 330_000);
    } finally {
      approvals.get(app)?.close();
    }
  });
  handle("app-disconnect", async (_e, id: unknown) => {
    const appId = checkId(id);
    if (await daemonSupports("connections/disconnect")) return link!.request("connections/disconnect", { app: appId });
    return runEngine(["disconnect", appId]);
  });

  // Sunday's memory: Hermes's own commands for the sunday profile, run by
  // the engine after the user agreed in the window.
  const PROVIDERS = new Set(["holographic"]);
  handle("memory-state", async () => {
    if (await daemonSupports("memory/status")) return link!.request("memory/status", {});
    return engineJson(["sunday", "memory", "status", "--json"], "Sunday's memory");
  });
  handle("memory-use", async (_e, provider: unknown) => {
    if (typeof provider !== "string" || !PROVIDERS.has(provider)) throw new Error("unknown memory provider");
    if (await daemonSupports("memory/use")) return link!.request("memory/use", { provider }, 120_000);
    return runEngine(["sunday", "memory", "use", provider, "--yes"]);
  });
  handle("memory-off", async () => {
    if (await daemonSupports("memory/off")) return link!.request("memory/off", {}, 60_000);
    return runEngine(["sunday", "memory", "off", "--yes"]);
  });
  async function rescanSundayPlugins(): Promise<void> {
    let status: unknown = null;
    if (await daemonSupports("sunday/status")) {
      status = await link!.request("sunday/status", {}, 5_000).catch(() => null);
    } else {
      const r = await runEngine(["sunday", "status", "--json"]);
      if (r.ok) {
        try { status = JSON.parse(r.stdout); } catch { /* ignore */ }
      }
    }
    const s = status && typeof status === "object" ? status as Record<string, unknown> : null;
    if (!s || s.dashboard !== "running") return;
    const url = s.url;
    const profile = s.profile;
    if (typeof url !== "string" || !LOCAL_URL.test(url) || typeof profile !== "string" || !VALID_ID.test(profile)) {
      return;
    }
    const endpoint = new URL("/api/dashboard/plugins/rescan", url);
    endpoint.searchParams.set("profile", profile);
    await fetch(endpoint, { signal: AbortSignal.timeout(2000) }).catch(() => {});
  }
  handle("memory-wiki", async (_e, on: unknown) => {
    if (typeof on !== "boolean") throw new Error("invalid choice");
    const result = await runEngine(["sunday", "memory", "wiki", on ? "on" : "off", "--yes"]);
    if (result.ok) await rescanSundayPlugins();
    return result;
  });
  handle("sunday-rescan-plugins", () => rescanSundayPlugins());
  handle("memory-digest", async (_e, on: unknown) => {
    if (typeof on !== "boolean") throw new Error("invalid choice");
    if (await daemonSupports("memory/digest")) return link!.request("memory/digest", { on }, 60_000);
    return runEngine(["sunday", "memory", "digest", on ? "on" : "off", "--yes"]);
  });
  handle("sessions-revoke", async (_e, agent: unknown) => {
    const agentId = checkId(agent);
    if (await daemonSupports("sessions/revoke")) return link!.request("sessions/revoke", { agent: agentId });
    return runEngine(["sessions", "revoke", agentId]);
  });

  // Background mode: the window's own dialog is the confirmation for turning
  // it on and for clearing it.
  handle("background-indicator", () => background);
  handle("background-status", async () => {
    const status = await refreshBackground();
    if (!status) throw new Error("could not read background mode's state");
    return status;
  });
  handle("background-turn", (_e, on: unknown) => {
    if (typeof on !== "boolean") throw new Error("invalid choice");
    return backgroundCommand("background/turn", { on }, on ? ["on", "--yes"] : ["off"]);
  });
  handle("background-pause", (_e, minutes: unknown) => {
    if (minutes === null) return backgroundCommand("background/pause", { minutes: null }, ["pause"]);
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) throw new Error("invalid pause");
    return backgroundCommand("background/pause", { minutes }, ["pause", "--minutes", String(minutes)]);
  });
  handle("background-resume", () => backgroundCommand("background/resume", {}, ["resume"]));
  handle("background-clear", () => backgroundCommand("background/clear", {}, ["clear", "--yes"]));
  handle("background-keep", (_e, days: unknown) => {
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 30) throw new Error("keep captures for 1 to 30 days");
    return backgroundCommand("background/keep", { days }, ["keep", String(days)]);
  });

  // What Sunday can see: OpenAgora's own settings and the engine's broker.
  // macOS: reading other apps' text needs Accessibility permission (null
  // elsewhere, where nothing asks).
  const accessibility = () => (process.platform === "darwin" ? systemPreferences.isTrustedAccessibilityClient(false) : null);
  const atLogin = () => {
    try {
      return launchAtLogin();
    } catch {
      return false;
    }
  };
  const desktopState = () => ({ settings, shortcutError, screen: screenAccess(), accessibility: accessibility(), launchAtLogin: atLogin(), platform: process.platform });
  handle("desktop-settings", desktopState);
  handle("save-desktop-settings", (_e, value: unknown) => {
    settings = saveDesktopSettings(app.getPath("userData"), value);
    registerShortcut(settings.shortcut);
    updateTray();
    return desktopState();
  });
  // Opening OpenAgora at login: off unless the user turns it on here.
  handle("set-launch-at-login", (_e, on: unknown) => {
    if (typeof on !== "boolean") throw new Error("invalid choice");
    setLaunchAtLogin(on);
    return desktopState();
  });
  handle("open-screen-settings", () => {
    if (process.platform === "darwin") return shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture");
  });
  handle("open-accessibility-settings", () => {
    if (process.platform !== "darwin") return;
    // Lists OpenAgora under Accessibility (macOS asks the user itself), then
    // shows that page.
    systemPreferences.isTrustedAccessibilityClient(true);
    return shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
  });
  handle("audit-log", async () => {
    if (await daemonSupports("audit/list")) return link!.request("audit/list", { limit: 1000 });
    const r = await runEngine(["audit", "-n", "1000", "--json"]);
    if (!r.ok) throw new Error(r.stderr || "could not read the audit log");
    return JSON.parse(r.stdout);
  });
  handle("broker-state", async () => {
    if (await daemonSupports("broker/state")) return link!.request("broker/state", {});
    const [grants, never] = await Promise.all([runEngine(["grants", "list", "--json"]), runEngine(["never", "list", "--json"])]);
    if (!grants.ok || !never.ok) throw new Error(grants.stderr || never.stderr || "could not read what Sunday may see");
    return { grants: JSON.parse(grants.stdout), never: JSON.parse(never.stdout) };
  });
  handle("broker-revoke", async (_e, key: unknown, scope: unknown) => {
    // Optionally only one client's permission, or only sending to one place.
    const appKey = argument(key, "app");
    const s = scope && typeof scope === "object" ? scope as Record<string, unknown> : {};
    const client = s.client !== undefined ? checkId(s.client) : undefined;
    const destination = s.destination !== undefined ? checkId(s.destination) : undefined;
    if (await daemonSupports("broker/revoke")) {
      return link!.request("broker/revoke", { key: appKey, ...(client ? { client } : {}), ...(destination ? { destination } : {}) });
    }
    const args = ["grants", "revoke"];
    if (client) args.push(`--for=${client}`);
    if (destination) args.push(`--to=${destination}`);
    return runEngine([...args, "--", appKey]);
  });
  handle("never-add", async (_e, rule: unknown) => {
    const r = rule && typeof rule === "object" ? rule as Record<string, unknown> : {};
    const name = argument(r.name, "name");
    const appArg = r.app !== undefined ? argument(r.app, "app") : undefined;
    const titleArg = r.title !== undefined ? argument(r.title, "title") : undefined;
    if (!appArg && !titleArg) throw new Error("give an app or words in a window title");
    if (await daemonSupports("broker/never/add")) {
      return link!.request("broker/never/add", { name, ...(appArg ? { app: appArg } : {}), ...(titleArg ? { title: titleArg } : {}) });
    }
    const args = ["never", "add"];
    if (appArg) args.push(`--app=${appArg}`);
    if (titleArg) args.push(`--title=${titleArg}`);
    return runEngine([...args, "--", name]);
  });
  handle("never-remove", async (_e, name: unknown) => {
    const ruleName = argument(name, "name");
    if (await daemonSupports("broker/never/remove")) return link!.request("broker/never/remove", { name: ruleName });
    return runEngine(["never", "remove", "--", ruleName]);
  });
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    show: false,
    width: 1240,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: "OpenAgora",
    icon: windowIcon(),
    backgroundColor: windowBackground(),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });
  window.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
  mainWin = window;
  // The page's tabs go with the page: when it reloads, and when the window
  // closes (apps popped out into their own windows stay).
  window.webContents.on("did-navigate", () => { if (mainWin === window) mainClosed(); });
  window.on("focus", reportWindows);
  window.on("blur", reportWindows);
  window.on("closed", () => {
    if (mainWin === window) mainWin = null;
    mainClosed();
    reportWindows();
    // Without the menu bar or tray icon, closing the window ends OpenAgora
    // (on macOS, apps stay in the Dock as usual).
    if (!settings.keepRunning && process.platform !== "darwin") app.quit();
  });
  window.once("ready-to-show", () => {
    reportWindows();
    if (!quitting && !window.isDestroyed() && !window.isVisible()) window.show();
  });
  return window;
}

// No page in OpenAgora (its own, apps' tabs, Sunday's chat) gets the camera,
// the microphone or the screen: OpenAgora captures windows only for the
// engine, after the user allowed it, through its own hidden capture page.
// Other permissions follow pagePermission: only what an app needs to work.
const MEDIA_PERMISSIONS = new Set(["media", "display-capture"]);

function lockDown(ses: Electron.Session): void {
  ses.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(MEDIA_PERMISSIONS.has(permission)
      ? mayCapture(contents, details.requestingUrl)
      : pagePermission(permission, "externalURL" in details ? details.externalURL : undefined)));
  ses.setPermissionCheckHandler((contents, permission, _origin, details) =>
    MEDIA_PERMISSIONS.has(permission) ? mayCapture(contents, details.requestingUrl) : pagePermission(permission));
}
app.on("session-created", lockDown);

// Embedded app views may only show local apps, never get Node or our preload,
// and send any link that opens a new window, or leaves this computer, to the
// default browser.
app.on("web-contents-created", (_event, contents) => {
  contents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    if (!LOCAL_URL.test(params.src)) event.preventDefault();
  });
  if (contents.getType() === "webview") {
    contents.on("will-navigate", (event, url) => {
      if (LOCAL_URL.test(url)) return;
      event.preventDefault();
      if (url.startsWith("https://")) void shell.openExternal(url);
    });
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.key !== "Escape" || input.isAutoRepeat) return;
      if (input.shift || input.control || input.alt || input.meta) return;
      const hostContents = contents.hostWebContents;
      if (!hostContents) return;
      const hostWindow = BrowserWindow.fromWebContents(hostContents);
      if (!hostWindow || hostWindow.isDestroyed()) return;
      for (const pending of pendingConfirms.values()) {
        if (pending.window === hostWindow) {
          event.preventDefault();
          pending.finish({ allowed: false });
          return;
        }
      }
      if (hostWindow === panelWin) {
        event.preventDefault();
        hidePanel();
      } else if (hostWindow === mainWin && isCovered()) {
        event.preventDefault();
        mainWin.webContents.send("dialog-escape");
      }
    });
  }
  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
});

// One OpenAgora at a time: a second launch shows the first one's window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showMain);
  app.whenReady().then(() => {
    // Sunday is Hermes Agent; OpenAgora's About box says so.
    app.setAboutPanelOptions({
      applicationName: "OpenAgora",
      applicationVersion: app.getVersion(),
      credits: "Sunday, OpenAgora’s personal agent, is Hermes Agent by Nous Research, used under the MIT license.",
      authors: ["OpenAgora contributors", "Sunday: Hermes Agent by Nous Research (MIT license)"],
      website: "https://github.com/sanjaykatta1/openagora",
    });
    lockDown(session.defaultSession);
    const menu = appMenuTemplate(process.platform, app.isPackaged);
    Menu.setApplicationMenu(menu ? Menu.buildFromTemplate(menu) : null);
    settings = readDesktopSettings(app.getPath("userData"));
    configureTabs({
      main: () => (mainWin && !mainWin.isDestroyed() ? mainWin : null),
      send: (event) => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("tab-event", event); },
      changed: reportWindows,
    });
    registerIpc();
    registerUpdater({
      handle,
      windows: () => [mainWin, panelWin].filter((w): w is BrowserWindow => !!w && !w.isDestroyed()),
    });
    link = startEngineLink();
    registerShortcut(settings.shortcut);
    updateTray();
    refreshLaunchAtLogin();
    // Opened at login: in the menu bar or tray only, where there is one.
    if (!(startedAtLogin() && settings.keepRunning && tray)) createWindow();
    if (process.env.OPENAGORA_TEST === "1") {
      // UI tests drive what the OS would: the shortcut, and a look at the windows.
      Object.assign(globalThis, {
        openagoraTest: {
          pressShortcut: () => onShortcut(),
          panel: () => panelWin,
          main: () => mainWin,
          showMain,
          tabs: describeTabs,
          background: () => ({ state: background, tooltip: trayTooltip }),
          tray: () => tray,
          shortcutRegistered: () => shortcutError === null,
          windowIcon,
        },
      });
    }
  });
}
app.on("window-all-closed", () => {
  if (!settings?.keepRunning && process.platform !== "darwin") app.quit();
});
app.on("before-quit", () => { quitting = true; });
app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  link?.stop();
});
app.on("activate", showMain);
