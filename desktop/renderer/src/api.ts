// What the window can ask the engine for. In the desktop app this is the
// preload bridge; opened in a plain browser (`npm run preview`) it is null and
// the UI says so instead of pretending.
import type { AgentPreferences } from "../../electron/agents";

export type Status = "not-installed" | "stopped" | "running";

export interface Step {
  download: { github: string; asset: string | null } | null;
  run: string;
}

export interface Permission {
  id: string;
  description: string;
  default: "granted" | "ask" | "denied";
}

export interface App {
  id: string;
  name: string;
  summary: string;
  category: string;
  homepage: string;
  source: string;
  license: string;
  platforms: string[];
  available: boolean;
  role: "app" | "agent";
  /** The agent's own profile (Sunday's, for Hermes). */
  profile: string | null;
  ui: "web" | "terminal" | "window" | "background";
  steps: Step[];
  setup_notes?: string | null;
  permissions: Permission[];
  installed: boolean;
  /** Already on this computer when OpenAgora started using it. */
  adopted: boolean;
  /** What the app provides is on this computer, whoever installed it. */
  present: boolean;
  can_open_window?: boolean;
  status: Status;
  pid: number | null;
  /** Where to open the app: may be a one-time sign-in link it printed at startup. */
  url: string | null;
  /** The app's plain address while it runs. */
  home_url: string | null;
  /** What Sunday may hand to the app, and how (`[destination]`). */
  destination?: { accepts: string[]; deliver: string; adapter: string | null } | null;
  /** How agents sign in to the app's MCP server. */
  mcp_auth?: "oauth" | "none" | null;
}

/** A coding agent on this computer; mirrors `openagora agents list --json`. */
export interface CodingAgent {
  id: string;
  name: string;
  homepage?: string;
  /** Added by the user (`openagora agents add`), set up by hand. */
  custom: boolean;
  installed: boolean;
  version?: string | null;
  /** Its config has OpenAgora's MCP server. */
  set_up: boolean;
  /** The agent's own command OpenAgora runs to set it up. */
  setup_command?: string;
  /** Claude Code: its own commands that add OpenAgora's prompt-hook plugin. */
  hook_commands?: string[];
  remove_command?: string | null;
  hook_remove_commands?: string[];
  /** How to remove it where the agent has no command for that. */
  remove_by_hand?: string | null;
  /** For an agent set up by hand: what its MCP config runs. */
  mcp_command?: string;
}

/** OpenAgora's sign-in to an app; mirrors `openagora connections --json`. */
export interface AppConnection {
  app: string;
  connected_at: number;
  expires_at: number;
  usable: boolean;
  /** More than reading (T3 Code: Supervised or more). */
  can_act: boolean;
  scope: string | null;
}

export interface CodingAgentsState {
  agents: CodingAgent[];
  connections: AppConnection[];
}

/** One line of the audit log; mirrors `openagora audit --json`. */
export interface AuditEntry {
  /** Seconds since the epoch. */
  at: number;
  /** Who asked: an agent's id (`sunday`, `claude-code`, …), `user` or `openagora`. */
  client: string;
  action: string;
  target: string;
  /** `allowed`, `confirmed`, `declined` or `refused`. */
  decision: string;
  via?: string;
  outcome: string;
}

/** Background mode as the tray and the sidebar show it; mirrors
 *  electron/engine-link.ts. */
export interface BackgroundState {
  on: boolean;
  paused: boolean;
  /** Seconds since the epoch; null when paused until resumed, or not paused. */
  pausedUntil: number | null;
  keepDays: number;
}

/** Background mode and what it kept; mirrors `openagora background status --json`. */
export interface BackgroundStatus {
  on: boolean;
  paused: boolean;
  paused_until?: number;
  keep_days: number;
  captures: number;
  bytes: number;
  oldest?: number;
  newest?: number;
}

/** Official Memory Wiki plugin (`hermes-memory-wiki`) state for Sunday's profile. */
export interface WikiState {
  installed: boolean;
  enabled: boolean;
  needs: string;
  route: string;
  enable_commands: string[];
  disable_commands: string[];
}

/** Sunday's memory; mirrors `openagora sunday memory status --json`. */
export interface MemoryState {
  /** The memory provider Hermes uses for Sunday, or null for built-in only. */
  provider: string | null;
  /** Providers OpenAgora sets up, with Hermes's commands for each, shown before they run. */
  providers: { id: string; name: string; needs: string; commands: string[] }[];
  wiki: WikiState;
  digest: boolean;
  /** Seconds since the epoch. */
  digest_last_run?: number;
  digest_last_result?: string;
  /** Coding agents whose sessions OpenAgora can read, and whether Sunday may always read them. */
  sessions: { agent: string; name: string; always: boolean }[];
}

/** Where Sunday stands; mirrors `openagora sunday status --json`. */
export interface SundayStatus {
  id: string;
  name: string;
  profile: string;
  /** Hermes's command on this computer, if it is installed. */
  hermes: string | null;
  installed: boolean;
  adopted: boolean;
  /** Fresh or cloned is the user's choice: there may be an earlier Hermes setup. */
  ask_how_to_start: boolean;
  version: string | null;
  min_version: string;
  version_ok: boolean | null;
  setup: "ready" | "missing" | "foreign" | "unknown";
  profile_dir: string | null;
  /** Sunday's profile uses OpenAgora's MCP gateway, per-reply hook and skills. */
  connected: boolean;
  dashboard: "running" | "stopped";
  url: string | null;
  pid: number | null;
  /** Hermes's messaging gateway, as Hermes reports it (while the dashboard runs). */
  gateway: { running: boolean | null; state: string | null; platforms: Record<string, { state?: string } | undefined> | null } | null;
}

export type SundaySetupChoice = "default" | "fresh" | "clone" | "clone-channels" | "existing";

/** The engine asking the user to confirm something an agent wants to do. */
export interface ConfirmRequest {
  id: string;
  client: string;
  title: string;
  message: string;
  /** Ways to say yes, e.g. "Allow once" and "Always allow". */
  choices?: { id: string; label: string }[];
}

/** Where Sunday's shortcut stands; shown in the Sunday panel. */
export interface ShortcutState {
  phase: "looking" | "pressed" | "capturing" | "offline" | "error";
  /** The window the shortcut was pressed over. */
  target?: { kind: "window" | "tab"; app: string; key: string } | null;
  verdict?: "allowed" | "not-allowed" | "never" | "unknown";
  /** The never-capture rule that covers it. */
  rule?: string | null;
  /** Why OpenAgora couldn't tell which window was in front. */
  unknown?: string | null;
  /** Whether the system lets the user pick the window instead (Wayland). */
  pick?: boolean;
  item?: { id: string; description: string } | null;
  error?: string | null;
  /** A small copy of what Sunday got. */
  picture?: string | null;
}

/** A file the user dropped on the panel, read by the panel itself. */
export interface DeskFile {
  name: string;
  data: Uint8Array;
}

export type ScreenAccess = "granted" | "denied" | "not-determined" | "restricted" | "unknown" | "not-needed";

export interface DeskTrayItem {
  id: string;
  kind: "screenshot" | "image" | "text" | "link" | "file";
  mime: string;
  source: { app: string; window?: string | null };
  created_at: number;
  expires_at: number;
  size: number;
  width?: number | null;
  height?: number | null;
  name?: string | null;
  preview_text?: string;
  preview_data_url?: string;
}

export interface ProjectInfo {
  id: string;
  name: string;
  root: string;
  pinned: boolean;
  exists: boolean;
  branch?: string | null;
  worktrees: string[];
  sources: string[];
  session_count: number;
  last_activity: number;
}

export interface ProjectBrief {
  project: ProjectInfo;
  dirty_files: string[];
  recent_commits: { sha: string; author_ts: number; subject: string }[];
  docs: { file: string; excerpt: string }[];
  recent_sessions: {
    agent: string;
    session_id: string;
    title: string;
    branch?: string | null;
    updated_at: number;
    touched_files: string[];
    errors: string[];
    outcome?: string | null;
  }[];
  skipped_agents?: string[];
}

export interface ProjectSearchResults {
  query: string;
  project?: string | null;
  sessions: {
    agent: string;
    session_id: string;
    canonical_root: string;
    project_name: string;
    title: string;
    branch?: string | null;
    updated_at: number;
    snippet: string;
    touched_files: string[];
    errors: string[];
  }[];
  commits: {
    canonical_root: string;
    project_name: string;
    sha: string;
    author_ts: number;
    subject: string;
    snippet: string;
  }[];
  skipped_agents?: string[];
}

export interface AcpStatus {
  state: "stopped" | "starting" | "ready" | "unavailable" | "error";
  available: boolean;
  error: string | null;
  protocolVersion: number | null;
  agentInfo: { name: string; version?: string; title?: string } | null;
}

export interface AcpModelOption {
  modelId: string;
  name?: string;
  description?: string;
}

export interface AcpModeOption {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpSessionInfo {
  sessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
}

export interface AcpSessionState {
  sessionId: string;
  models?: { currentModelId: string; availableModels: AcpModelOption[] };
  modes?: { currentModeId: string; availableModes: AcpModeOption[] };
}

export interface AcpPermissionOption {
  optionId: string;
  kind: string;
  name: string;
}

export interface AcpPermissionRequest {
  requestId: string;
  sessionId: string;
  toolCall: {
    toolCallId: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: unknown;
    content?: unknown[];
  };
  options: AcpPermissionOption[];
}

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name?: string };

export interface AcpUpdateNotification {
  sessionId: string;
  update: Record<string, unknown>;
}

export interface PanelBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopSettings {
  version: 1;
  shortcut: string;
  keepRunning: boolean;
  panelBounds?: PanelBounds;
}

/** OpenAgora's own settings on this computer, and what the system allows. */
export interface DesktopState {
  settings: DesktopSettings;
  /** Why the shortcut couldn't be set, if it couldn't. */
  shortcutError: string | null;
  screen: ScreenAccess;
  /** macOS: whether OpenAgora may read other apps' text (Accessibility);
   *  null where the system doesn't ask. */
  accessibility: boolean | null;
  /** Whether OpenAgora opens when the user logs in, as the system has it. */
  launchAtLogin: boolean;
  platform: string;
}

/** What the user allowed Sunday to see; mirrors `openagora grants list --json`. */
export interface Grant {
  client: string;
  source: string;
  source_name: string;
  destination: string;
  type: string;
  scope: "once" | "always";
  granted_at: number;
}

export interface NeverRule {
  name: string;
  apps?: string[];
  titles?: string[];
}

export interface BrokerState {
  grants: Grant[];
  never: { built_in: NeverRule[]; user: NeverRule[] };
}

export interface EngineResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** OpenAgora's own updates; mirrors electron/updater.ts. */
export type UpdateState =
  | { kind: "unsupported"; current: string }
  | { kind: "idle"; current: string }
  | { kind: "checking"; current: string }
  | { kind: "available"; current: string; version: string }
  | { kind: "downloading"; current: string; version: string; percent: number }
  | { kind: "ready"; current: string; version: string }
  | { kind: "error"; current: string; message: string };

/** Where the main window shows an app's tab, in the page's pixels. */
export interface TabBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What happened to an app's tab; mirrors electron/tabs.ts. */
export interface TabEvent {
  id: string;
  kind: "loaded" | "failed" | "popped" | "returned";
  description?: string;
}

export interface SettingsSnapshot {
  broker: BrokerState;
  background: BackgroundStatus;
  audit: AuditEntry[];
}

export interface Bridge {
  platform: string;
  launchAgent(id: string, action: string): Promise<void>;
  agentPreferences(): Promise<AgentPreferences>;
  saveAgentPreferences(value: AgentPreferences): Promise<AgentPreferences>;
  catalog(): Promise<App[]>;
  open(id: string): Promise<EngineResult>;
  install(id: string): Promise<EngineResult>;
  uninstall(id: string): Promise<EngineResult>;
  start(id: string): Promise<EngineResult>;
  stop(id: string): Promise<EngineResult>;
  updateApp(id: string): Promise<EngineResult>;
  sundayStatus(): Promise<SundayStatus>;
  sundaySetup(choice: SundaySetupChoice): Promise<EngineResult>;
  sundayRescanPlugins(): Promise<void>;
  sundayConnect(): Promise<EngineResult>;
  sundayDisconnect(): Promise<EngineResult>;
  answerConfirm(id: string, allowed: boolean, choice?: string): Promise<void>;
  onConfirm(callback: (request: ConfirmRequest) => void): () => void;
  onConfirmDone(callback: (id: string) => void): () => void;
  onOpenApp(callback: (id: string) => void): () => void;
  onDialogEscape(callback: () => void): () => void;
  /** App tabs. OpenAgora's main process owns each app's page; this page only
   *  says where it shows one, so a tab can pop out and back without reloading. */
  tabs: {
    open(id: string, name: string, url: string, pid: number): Promise<void>;
    place(id: string, bounds: TabBounds | null): void;
    /** A dialog is open over the tabs, which would cover it. */
    cover(covered: boolean): void;
    popOut(id: string): Promise<void>;
    bringBack(id: string): Promise<void>;
    showWindow(id: string): Promise<void>;
    reload(id: string): Promise<void>;
    close(id: string): Promise<void>;
    /** Apps popped out into their own windows (they outlive the main window). */
    popped(): Promise<string[]>;
    onEvent(callback: (event: TabEvent) => void): () => void;
  };
  showMain(): Promise<void>;
  panel: {
    state(): Promise<ShortcutState | null>;
    capture(options: { allow?: "once" | "always"; key?: string; pick?: boolean }): Promise<ShortcutState>;
    hide(): Promise<void>;
    onState(callback: (state: ShortcutState) => void): () => void;
  };
  desk: {
    list(): Promise<{ items: DeskTrayItem[] }>;
    remove(id: string): Promise<{ removed: boolean }>;
    addClipboard(): Promise<{ id: string }>;
    addFiles(files: DeskFile[]): Promise<{ id: string }[]>;
    onChanged(callback: () => void): () => void;
  };
  projects: {
    list(): Promise<{ projects: ProjectInfo[] }>;
    add(path?: string, name?: string): Promise<{ project?: ProjectInfo; canceled?: boolean }>;
    remove(project: string): Promise<{ removed: boolean }>;
    brief(project: string): Promise<{ brief: ProjectBrief }>;
    search(query: string, project?: string, limit?: number): Promise<{ results: ProjectSearchResults }>;
    onChanged(callback: () => void): () => void;
  };
  acp: {
    status(): Promise<AcpStatus>;
    start(): Promise<AcpStatus>;
    globalCwd(): Promise<string>;
    listSessions(cwd?: string, cursor?: string): Promise<{ sessions: AcpSessionInfo[]; nextCursor?: string }>;
    newSession(cwd?: string): Promise<AcpSessionState>;
    loadSession(sessionId: string, cwd?: string): Promise<AcpSessionState | null>;
    prompt(sessionId: string, prompt: AcpContentBlock[]): Promise<{ stopReason?: string }>;
    cancel(sessionId: string): Promise<void>;
    setModel(sessionId: string, modelId: string): Promise<void>;
    setMode(sessionId: string, modeId: string): Promise<void>;
    answerPermission(requestId: string, optionId: string | null): Promise<boolean>;
    onStatus(callback: (status: AcpStatus) => void): () => void;
    onUpdate(callback: (notification: AcpUpdateNotification) => void): () => void;
    onPermission(callback: (request: AcpPermissionRequest) => void): () => void;
    onPermissionDone(callback: (requestId: string) => void): () => void;
  };
  desktopSettings(): Promise<DesktopState>;
  setTheme?(theme: "system" | "light" | "dark"): Promise<void>;
  saveDesktopSettings(value: DesktopSettings): Promise<DesktopState>;
  setLaunchAtLogin(on: boolean): Promise<DesktopState>;
  openScreenSettings(): Promise<void>;
  openAccessibilitySettings(): Promise<void>;
  codingAgents: {
    state(): Promise<CodingAgentsState>;
    setUp(id: string): Promise<EngineResult>;
    remove(id: string): Promise<EngineResult>;
    /** Opens the app's approval page; resolves when the user answered there. */
    connect(app: string): Promise<{ app: string; connected: boolean; can_act: boolean }>;
    disconnect(app: string): Promise<EngineResult>;
  };
  /** The newest entries of the audit log, oldest first. */
  auditLog(): Promise<AuditEntry[]>;
  settingsSnapshot?(): Promise<SettingsSnapshot | null>;
  daemonPush?(): Promise<boolean>;
  onCatalogChanged?(callback: () => void): () => void;
  onSundayChanged?(callback: () => void): () => void;
  onBackgroundChanged?(callback: () => void): () => void;
  onDaemonCapabilities?(callback: (push: boolean) => void): () => void;
  background: {
    indicator(): Promise<BackgroundState>;
    status(): Promise<BackgroundStatus>;
    turn(on: boolean): Promise<EngineResult>;
    pause(minutes: number | null): Promise<EngineResult>;
    resume(): Promise<EngineResult>;
    clear(): Promise<EngineResult>;
    keep(days: number): Promise<EngineResult>;
    onState(callback: (state: BackgroundState) => void): () => void;
  };
  memory: {
    state(): Promise<MemoryState>;
    use(provider: string): Promise<EngineResult>;
    off(): Promise<EngineResult>;
    wiki(on: boolean): Promise<EngineResult>;
    digest(on: boolean): Promise<EngineResult>;
    revokeSessions(agent: string): Promise<EngineResult>;
  };
  broker: {
    state(): Promise<BrokerState>;
    revoke(app: string, scope?: { client?: string; destination?: string }): Promise<EngineResult>;
    neverAdd(rule: { name: string; app?: string; title?: string }): Promise<EngineResult>;
    neverRemove(name: string): Promise<EngineResult>;
  };
  logs(id: string): Promise<EngineResult>;
  openExternal(url: string): Promise<void>;
  update: {
    state(): Promise<UpdateState>;
    check(): Promise<void>;
    download(): Promise<void>;
    install(): Promise<void>;
    onState(callback: (state: UpdateState) => void): () => void;
  };
  onProgress(callback: (event: { id: string; line: string }) => void): () => void;
}

declare global {
  interface Window {
    openagora?: Bridge;
  }
}

export const bridge: Bridge | null = window.openagora ?? null;

export const osName = (platform: string | undefined): string =>
  ({ darwin: "macOS", win32: "Windows", linux: "Linux" })[platform ?? ""] ?? "this computer";

/** An error's own words, without Electron's "Error invoking remote method" wrapper. */
export const errorText = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
