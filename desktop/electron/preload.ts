// The only surface the window's web page gets: a few named calls to the engine.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { AgentPreferences } from "./agents";

contextBridge.exposeInMainWorld("openagora", {
  platform: process.platform,
  launchAgent: (id: string, action: string) => ipcRenderer.invoke("launch-agent", id, action),
  agentPreferences: () => ipcRenderer.invoke("agent-preferences"),
  saveAgentPreferences: (value: AgentPreferences) => ipcRenderer.invoke("save-agent-preferences", value),
  catalog: () => ipcRenderer.invoke("catalog"),
  open: (id: string) => ipcRenderer.invoke("open", id),
  install: (id: string) => ipcRenderer.invoke("install", id),
  uninstall: (id: string) => ipcRenderer.invoke("uninstall", id),
  start: (id: string) => ipcRenderer.invoke("start", id),
  stop: (id: string) => ipcRenderer.invoke("stop", id),
  updateApp: (id: string) => ipcRenderer.invoke("update-app", id),
  sundayStatus: () => ipcRenderer.invoke("sunday-status"),
  sundaySetup: (choice: string) => ipcRenderer.invoke("sunday-setup", choice),
  sundayRescanPlugins: () => ipcRenderer.invoke("sunday-rescan-plugins"),
  sundayConnect: () => ipcRenderer.invoke("sunday-connect"),
  sundayDisconnect: () => ipcRenderer.invoke("sunday-disconnect"),
  answerConfirm: (id: string, allowed: boolean, choice?: string) => ipcRenderer.invoke("confirm-answer", id, allowed, choice),
  onConfirm: (callback: (request: unknown) => void) => {
    const handler = (_e: IpcRendererEvent, request: unknown) => callback(request);
    ipcRenderer.on("confirm-ask", handler);
    return () => ipcRenderer.removeListener("confirm-ask", handler);
  },
  onConfirmDone: (callback: (id: string) => void) => {
    const handler = (_e: IpcRendererEvent, id: string) => callback(id);
    ipcRenderer.on("confirm-done", handler);
    return () => ipcRenderer.removeListener("confirm-done", handler);
  },
  onOpenApp: (callback: (id: string) => void) => {
    const handler = (_e: IpcRendererEvent, id: string) => callback(id);
    ipcRenderer.on("open-app", handler);
    return () => ipcRenderer.removeListener("open-app", handler);
  },
  onDialogEscape: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on("dialog-escape", handler);
    return () => ipcRenderer.removeListener("dialog-escape", handler);
  },
  /** App tabs: the main process owns each app's page; this page only says
   *  where it shows one. */
  tabs: {
    open: (id: string, name: string, url: string, pid: number) => ipcRenderer.invoke("tab-open", id, name, url, pid),
    place: (id: string, bounds: { x: number; y: number; width: number; height: number } | null) => ipcRenderer.send("tab-place", id, bounds),
    cover: (covered: boolean) => ipcRenderer.send("tab-cover", covered),
    popOut: (id: string) => ipcRenderer.invoke("tab-pop-out", id),
    bringBack: (id: string) => ipcRenderer.invoke("tab-bring-back", id),
    showWindow: (id: string) => ipcRenderer.invoke("tab-show-window", id),
    reload: (id: string) => ipcRenderer.invoke("tab-reload", id),
    close: (id: string) => ipcRenderer.invoke("tab-close", id),
    popped: () => ipcRenderer.invoke("tabs-popped"),
    onEvent: (callback: (event: unknown) => void) => {
      const handler = (_e: IpcRendererEvent, event: unknown) => callback(event);
      ipcRenderer.on("tab-event", handler);
      return () => ipcRenderer.removeListener("tab-event", handler);
    },
  },
  showMain: () => ipcRenderer.invoke("show-main"),
  panel: {
    state: () => ipcRenderer.invoke("panel-state"),
    capture: (options: { allow?: "once" | "always"; key?: string; pick?: boolean }) => ipcRenderer.invoke("panel-capture", options),
    hide: () => ipcRenderer.invoke("panel-hide"),
    onState: (callback: (state: unknown) => void) => {
      const handler = (_e: IpcRendererEvent, state: unknown) => callback(state);
      ipcRenderer.on("panel-state", handler);
      return () => ipcRenderer.removeListener("panel-state", handler);
    },
  },
  desk: {
    list: () => ipcRenderer.invoke("desk-list"),
    remove: (id: string) => ipcRenderer.invoke("desk-remove", id),
    addClipboard: () => ipcRenderer.invoke("desk-add-clipboard"),
    /** Files the user dropped on the panel, as their contents: OpenAgora
     *  never reads a file by a path a page gives it. */
    addFiles: (files: { name: string; data: Uint8Array }[]) => ipcRenderer.invoke("desk-add-files", files),
    onChanged: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on("desk-changed", handler);
      return () => ipcRenderer.removeListener("desk-changed", handler);
    },
  },
  projects: {
    list: () => ipcRenderer.invoke("projects-list"),
    add: (path?: string, name?: string) => ipcRenderer.invoke("projects-add", path, name),
    remove: (project: string) => ipcRenderer.invoke("projects-remove", project),
    brief: (project: string) => ipcRenderer.invoke("projects-brief", project),
    search: (query: string, project?: string, limit?: number) => ipcRenderer.invoke("projects-search", query, project, limit),
    onChanged: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on("projects-changed", handler);
      return () => ipcRenderer.removeListener("projects-changed", handler);
    },
  },
  acp: {
    status: () => ipcRenderer.invoke("acp-status"),
    start: () => ipcRenderer.invoke("acp-start"),
    globalCwd: () => ipcRenderer.invoke("acp-global-cwd"),
    listSessions: (cwd?: string, cursor?: string) => ipcRenderer.invoke("acp-list-sessions", cwd, cursor),
    newSession: (cwd?: string) => ipcRenderer.invoke("acp-new-session", cwd),
    loadSession: (sessionId: string, cwd?: string) => ipcRenderer.invoke("acp-load-session", sessionId, cwd),
    prompt: (sessionId: string, prompt: unknown[]) => ipcRenderer.invoke("acp-prompt", sessionId, prompt),
    cancel: (sessionId: string) => ipcRenderer.invoke("acp-cancel", sessionId),
    setModel: (sessionId: string, modelId: string) => ipcRenderer.invoke("acp-set-model", sessionId, modelId),
    setMode: (sessionId: string, modeId: string) => ipcRenderer.invoke("acp-set-mode", sessionId, modeId),
    answerPermission: (requestId: string, optionId: string | null) => ipcRenderer.invoke("acp-answer-permission", requestId, optionId),
    onStatus: (callback: (status: unknown) => void) => {
      const handler = (_e: IpcRendererEvent, status: unknown) => callback(status);
      ipcRenderer.on("acp-status", handler);
      return () => ipcRenderer.removeListener("acp-status", handler);
    },
    onUpdate: (callback: (update: unknown) => void) => {
      const handler = (_e: IpcRendererEvent, update: unknown) => callback(update);
      ipcRenderer.on("acp-update", handler);
      return () => ipcRenderer.removeListener("acp-update", handler);
    },
    onPermission: (callback: (request: unknown) => void) => {
      const handler = (_e: IpcRendererEvent, request: unknown) => callback(request);
      ipcRenderer.on("acp-permission", handler);
      return () => ipcRenderer.removeListener("acp-permission", handler);
    },
    onPermissionDone: (callback: (id: string) => void) => {
      const handler = (_e: IpcRendererEvent, id: string) => callback(id);
      ipcRenderer.on("acp-permission-done", handler);
      return () => ipcRenderer.removeListener("acp-permission-done", handler);
    },
  },
  desktopSettings: () => ipcRenderer.invoke("desktop-settings"),
  setTheme: (theme: "system" | "light" | "dark") => ipcRenderer.invoke("set-theme", theme),
  saveDesktopSettings: (value: unknown) => ipcRenderer.invoke("save-desktop-settings", value),
  setLaunchAtLogin: (on: boolean) => ipcRenderer.invoke("set-launch-at-login", on),
  openScreenSettings: () => ipcRenderer.invoke("open-screen-settings"),
  openAccessibilitySettings: () => ipcRenderer.invoke("open-accessibility-settings"),
  codingAgents: {
    state: () => ipcRenderer.invoke("coding-agents"),
    setUp: (id: string) => ipcRenderer.invoke("agent-setup", id),
    remove: (id: string) => ipcRenderer.invoke("agent-remove", id),
    connect: (app: string) => ipcRenderer.invoke("app-connect", app),
    disconnect: (app: string) => ipcRenderer.invoke("app-disconnect", app),
  },
  auditLog: () => ipcRenderer.invoke("audit-log"),
  settingsSnapshot: () => ipcRenderer.invoke("settings-snapshot"),
  daemonPush: () => ipcRenderer.invoke("daemon-push"),
  onCatalogChanged: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on("catalog-changed", handler);
    return () => ipcRenderer.removeListener("catalog-changed", handler);
  },
  onSundayChanged: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on("sunday-changed", handler);
    return () => ipcRenderer.removeListener("sunday-changed", handler);
  },
  onBackgroundChanged: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on("background-changed", handler);
    return () => ipcRenderer.removeListener("background-changed", handler);
  },
  onDaemonCapabilities: (callback: (push: boolean) => void) => {
    const handler = (_e: IpcRendererEvent, push: boolean) => callback(push);
    ipcRenderer.on("daemon-capabilities", handler);
    return () => ipcRenderer.removeListener("daemon-capabilities", handler);
  },
  background: {
    indicator: () => ipcRenderer.invoke("background-indicator"),
    status: () => ipcRenderer.invoke("background-status"),
    turn: (on: boolean) => ipcRenderer.invoke("background-turn", on),
    pause: (minutes: number | null) => ipcRenderer.invoke("background-pause", minutes),
    resume: () => ipcRenderer.invoke("background-resume"),
    clear: () => ipcRenderer.invoke("background-clear"),
    keep: (days: number) => ipcRenderer.invoke("background-keep", days),
    onState: (callback: (state: unknown) => void) => {
      const handler = (_e: IpcRendererEvent, state: unknown) => callback(state);
      ipcRenderer.on("background-state", handler);
      return () => ipcRenderer.removeListener("background-state", handler);
    },
  },
  memory: {
    state: () => ipcRenderer.invoke("memory-state"),
    use: (provider: string) => ipcRenderer.invoke("memory-use", provider),
    off: () => ipcRenderer.invoke("memory-off"),
    wiki: (on: boolean) => ipcRenderer.invoke("memory-wiki", on),
    digest: (on: boolean) => ipcRenderer.invoke("memory-digest", on),
    revokeSessions: (agent: string) => ipcRenderer.invoke("sessions-revoke", agent),
  },
  broker: {
    state: () => ipcRenderer.invoke("broker-state"),
    revoke: (app: string, scope?: { client?: string; destination?: string }) => ipcRenderer.invoke("broker-revoke", app, scope),
    neverAdd: (rule: { name: string; app?: string; title?: string }) => ipcRenderer.invoke("never-add", rule),
    neverRemove: (name: string) => ipcRenderer.invoke("never-remove", name),
  },
  logs: (id: string) => ipcRenderer.invoke("logs", id),
  openExternal: (url: string) => ipcRenderer.invoke("open-external", url),
  update: {
    state: () => ipcRenderer.invoke("update-state"),
    check: () => ipcRenderer.invoke("update-check"),
    download: () => ipcRenderer.invoke("update-download"),
    install: () => ipcRenderer.invoke("update-install"),
    onState: (callback: (state: unknown) => void) => {
      const handler = (_e: IpcRendererEvent, state: unknown) => callback(state);
      ipcRenderer.on("update-state", handler);
      return () => ipcRenderer.removeListener("update-state", handler);
    },
  },
  onProgress: (callback: (event: { id: string; line: string }) => void) => {
    const handler = (_e: IpcRendererEvent, event: { id: string; line: string }) => callback(event);
    ipcRenderer.on("progress", handler);
    return () => ipcRenderer.removeListener("progress", handler);
  },
});
