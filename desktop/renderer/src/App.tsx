// OpenAgora's window: the sidebar, and the page it shows. App state lives
// here; each page is its own file.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { NEW_AGENT_PREFERENCES, SUNDAY_ID, parseAgentPreferences, type AgentPreferences } from "../../electron/agents";
import { bridge, errorText, type AcpSessionInfo, type App as Listing, type BackgroundState, type ConfirmRequest, type EngineResult, type ProjectInfo, type SundaySetupChoice, type SundayStatus, type UpdateState } from "./api";
import { AppTab, StoppedTab } from "./AppTab";
import { backgroundWords } from "./Background";
import { ChatView } from "./ChatView";
import { CommandPalette } from "./CommandPalette";
import { AgentConfirm } from "./Confirm";
import { Settings, type SettingsTab } from "./Settings";
import { Detail, InstallDialog, Library, Store } from "./Store";
import { ConnectDialog, SundayDashboard, SundayHome, sundayStage } from "./Sunday";
import { getResolvedTheme, subscribeTheme, toggleTheme, type ThemeScheme } from "./theme";
import { Monogram, NotifyProvider, useToast } from "./ui";

type View =
  | { kind: "sunday" } | { kind: "store" } | { kind: "library" } | { kind: "settings" } | { kind: "tab"; id: string }
  /** An app's page, opened from the store or the library. */
  | { kind: "detail"; id: string; from: "store" | "library" };

type Action = "install" | "uninstall" | "start" | "stop" | "updateApp" | "open";

/** Where the browser preview (`npm run preview`) keeps the user's choice. */
const PREVIEW_PREFERENCES = "openagora-preview-personal-agent";
const RELEASES = "https://github.com/sanjaykatta1/openagora/releases/latest";
const EMPTY_PROGRESS: string[] = [];

export function App() {
  const [toast, notify] = useToast();
  const [preferences, setPreferences] = useState<AgentPreferences | null>(null);
  const [view, setView] = useState<View>({ kind: "sunday" });
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [apps, setApps] = useState<Listing[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tabs, setTabs] = useState<string[]>([]);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<Record<string, string[]>>({});
  const [installing, setInstalling] = useState<Listing | null>(null);
  const [askingConnect, setAskingConnect] = useState(false);
  const [sunday, setSunday] = useState<SundayStatus | null>(null);
  const [sundayError, setSundayError] = useState<string | null>(null);
  const [dashboardNav, setDashboardNav] = useState<{ route: string | null; seq: number }>({ route: null, seq: 0 });
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [activeProject, setActiveProject] = useState<ProjectInfo | null>(null);
  const [showDiscovered, setShowDiscovered] = useState(false);
  const [splitTabId, setSplitTabId] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeScheme>(() => getResolvedTheme());
  const [chatSessions, setChatSessions] = useState<AcpSessionInfo[]>([]);
  const [activeChatSessionId, setActiveChatSessionId] = useState<string | null>(null);
  const [chatBusy, setChatBusy] = useState(false);
  const [newChatSeq, setNewChatSeq] = useState(0);
  const [requestedSession, setRequestedSession] = useState<{ id: string; seq: number } | null>(null);
  const [asks, setAsks] = useState<ConfirmRequest[]>([]);
  const [background, setBackground] = useState<BackgroundState | null>(null);
  const [daemonPush, setDaemonPush] = useState(false);

  // Sunday is home for everyone who uses it, or hasn't answered yet.
  useEffect(() => {
    void (async () => {
      let saved = NEW_AGENT_PREFERENCES;
      try {
        const raw = bridge ? await bridge.agentPreferences() : JSON.parse(localStorage.getItem(PREVIEW_PREFERENCES) ?? "null");
        saved = parseAgentPreferences(raw ?? NEW_AGENT_PREFERENCES);
      } catch {
        // The file stays as it is until the user answers again.
        notify("Couldn’t read your saved choice of personal agent.", true);
      }
      setPreferences(saved);
      if (saved.completed && saved.selectedAgent === null) setView({ kind: "store" });
    })();
  }, [notify]);

  const saveAgent = async (id: string | null) => {
    const next: AgentPreferences = { version: 1, completed: true, selectedAgent: id };
    try {
      if (bridge) await bridge.saveAgentPreferences(next);
      else localStorage.setItem(PREVIEW_PREFERENCES, JSON.stringify(next));
      setPreferences(next);
      setView({ kind: id ? "sunday" : "store" });
    } catch {
      notify("Couldn’t save your choice.", true);
    }
  };

  const refreshSunday = useCallback(async () => {
    if (!bridge) return;
    try {
      setSunday(await bridge.sundayStatus());
    } catch (e) {
      setSundayError(errorText(e));
    }
  }, []);

  const refreshProjects = useCallback(async () => {
    if (!bridge?.projects) return;
    try {
      const res = await bridge.projects.list();
      const next = res?.projects ?? [];
      setProjects(next);
      setActiveProject((cur) => (cur ? next.find((p) => p.root === cur.root) ?? null : null));
    } catch { /* ignore if daemon/engine not ready */ }
  }, []);

  const refresh = useCallback(async () => {
    if (!bridge) return;
    try {
      setApps(await bridge.catalog());
      setLoadError(null);
    } catch (e) {
      setLoadError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
    void refreshSunday();
    void refreshProjects();
    if (!bridge) return;
    void bridge.daemonPush?.().then(setDaemonPush, () => {});
    const offCaps = bridge.onDaemonCapabilities?.(setDaemonPush);
    const offCatalog = bridge.onCatalogChanged?.(() => void refresh());
    const offSunday = bridge.onSundayChanged?.(() => void refreshSunday());
    const offProgress = bridge.onProgress(({ id, line }) =>
      setProgress((p) => ({ ...p, [id]: [...(p[id] ?? []), line].slice(-200) })),
    );
    const offProjects = bridge.projects?.onChanged?.(() => void refreshProjects());
    return () => {
      offCaps?.();
      offCatalog?.();
      offSunday?.();
      offProgress();
      offProjects?.();
    };
  }, [refresh, refreshSunday, refreshProjects]);

  useEffect(() => subscribeTheme(setTheme), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Without daemon push notifications (fallback or offline harnesses), poll catalog periodically.
  useEffect(() => {
    if (!bridge || daemonPush) return;
    let timer: number | undefined;
    const grace = window.setTimeout(() => {
      timer = window.setInterval(() => void refresh(), 5000);
    }, 2000);
    return () => {
      window.clearTimeout(grace);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [daemonPush, refresh]);

  // While Sunday runs without daemon push notifications, keep its status (and Hermes's gateway) fresh.
  const stage = sundayStage(sunday);
  useEffect(() => {
    if (daemonPush || stage !== "running") return;
    let timer: number | undefined;
    const grace = window.setTimeout(() => {
      timer = window.setInterval(() => void refreshSunday(), 10000);
    }, 2000);
    return () => {
      window.clearTimeout(grace);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [daemonPush, stage, refreshSunday]);

  // Check again when Sunday or Settings come into view unless push already keeps running state fresh.
  useEffect(() => {
    if (view.kind !== "sunday" && view.kind !== "settings") return;
    if (!daemonPush || stage !== "running") void refreshSunday();
  }, [view.kind, daemonPush, stage, refreshSunday]);

  const byId = useMemo(() => new Map(apps.map((a) => [a.id, a])), [apps]);
  const installedApps = useMemo(() => apps.filter((a) => a.installed), [apps]);
  const agentListing = byId.get(SUNDAY_ID);

  const openTab = useCallback((id: string) => {
    if (byId.get(id)?.role === "agent") {
      setView({ kind: "sunday" });
      return;
    }
    setTabs((t) => (t.includes(id) ? t : [...t, id]));
    setView({ kind: "tab", id });
  }, [byId]);
  const openTabRef = useRef(openTab);
  openTabRef.current = openTab;

  const closeTab = (id: string) => {
    setTabs((t) => t.filter((x) => x !== id));
    if (splitTabId === id) setSplitTabId(null);
    if (view.kind === "tab" && view.id === id) setView({ kind: "library" });
  };

  const openProjectChat = (proj: ProjectInfo | null) => {
    setActiveProject(proj);
    setDashboardNav((prev) => ({ route: null, seq: prev.seq }));
    setView({ kind: "sunday" });
  };

  const addProject = async () => {
    if (!bridge?.projects) return;
    try {
      const res = await bridge.projects.add();
      if (res?.canceled || !res?.project) return;
      await refreshProjects();
      openProjectChat(res.project);
      notify(`Added project ${res.project.name}.`);
    } catch (e) {
      notify(errorText(e), true);
    }
  };

  const pinProject = async (p: ProjectInfo) => {
    if (!bridge?.projects) return;
    try {
      const res = await bridge.projects.add(p.root, p.name);
      await refreshProjects();
      if (res?.project) notify(`Pinned ${res.project.name}.`);
    } catch (e) {
      notify(errorText(e), true);
    }
  };

  const removeProject = async (p: ProjectInfo) => {
    if (!bridge?.projects) return;
    try {
      await bridge.projects.remove(p.id);
      if (activeProject?.root === p.root) setActiveProject(null);
      await refreshProjects();
    } catch (e) {
      notify(errorText(e), true);
    }
  };

  // The engine's questions, one at a time, and agents asking to show an app.
  useEffect(() => {
    if (!bridge) return;
    const offAsk = bridge.onConfirm((request) => setAsks((a) => [...a, request]));
    const offDone = bridge.onConfirmDone((id) => setAsks((a) => a.filter((r) => r.id !== id)));
    const offOpen = bridge.onOpenApp(async (id) => {
      await refresh();
      openTabRef.current(id);
    });
    return () => { offAsk(); offDone(); offOpen(); };
  }, [refresh]);

  // Background mode shows in the sidebar while it's on (and in the tray).
  useEffect(() => {
    if (!bridge) return;
    let sawEvent = false;
    const off = bridge.background.onState((next) => {
      sawEvent = true;
      setBackground(next);
    });
    void bridge.background.indicator().then((s) => {
      if (!sawEvent) setBackground((cur) => cur ?? s);
    }, () => {});
    return off;
  }, []);

  // Apps popped out into their own windows outlive the main window: a main
  // window that opens again lists them as tabs.
  useEffect(() => {
    void bridge?.tabs.popped().then((ids) => {
      if (ids.length > 0) setTabs((t) => [...t, ...ids.filter((id) => !t.includes(id))]);
    }, () => {});
  }, []);

  const act = useCallback(async (app: Listing, action: Action, verb: string) => {
    if (!bridge) return;
    const agent = app.role === "agent";
    setBusy((b) => ({ ...b, [app.id]: verb }));
    if (action === "install" || action === "updateApp" || action === "uninstall") setProgress((p) => ({ ...p, [app.id]: [] }));
    if (agent) setSundayError(null);
    let result: EngineResult;
    try {
      result = await bridge[action](app.id);
    } catch (e) {
      result = { ok: false, stdout: "", stderr: errorText(e) };
    }
    await refresh();
    if (agent) await refreshSunday();
    setBusy(({ [app.id]: _done, ...rest }) => rest);
    if (!result.ok) {
      const message = result.stderr.trim() || `${app.name}: ${action} failed.`;
      if (agent) setSundayError(message);
      notify(message, true);
      return;
    }
    // Long work may finish out of sight, so it says so; the rest shows on screen.
    const done: Partial<Record<Action, string>> = { install: "installed", uninstall: "removed", updateApp: "updated" };
    if (done[action]) notify(agent && action === "uninstall" ? "Sunday removed." : `${app.name} ${done[action]}.`);
    if (agent && (action === "install" || action === "start")) setView({ kind: "sunday" });
    if (action === "stop" || action === "uninstall") setTabs((t) => t.filter((id) => id !== app.id));
    if (action === "start" && app.ui === "web" && !agent) openTabRef.current(app.id);
  }, [refresh, refreshSunday, notify]);

  const setupSunday = async (choice: SundaySetupChoice) => {
    if (!bridge) return;
    setBusy((b) => ({ ...b, [SUNDAY_ID]: "Setting up Sunday…" }));
    setSundayError(null);
    let result: EngineResult;
    try {
      result = await bridge.sundaySetup(choice);
    } catch (e) {
      result = { ok: false, stdout: "", stderr: errorText(e) };
    }
    await refresh();
    await refreshSunday();
    setBusy(({ [SUNDAY_ID]: _done, ...rest }) => rest);
    if (!result.ok) {
      setSundayError(result.stderr.trim() || "Couldn’t set Sunday up.");
      return;
    }
    // A new profile has no model yet: Hermes's own setup comes first.
    setDashboardNav((prev) => ({ route: choice === "default" || choice === "fresh" ? "/models" : null, seq: prev.seq + 1 }));
    if (agentListing) await act(agentListing, "start", "Starting Sunday…");
  };

  const connectSunday = async (connect: boolean) => {
    if (!bridge) return;
    setAskingConnect(false);
    setBusy((b) => ({ ...b, [SUNDAY_ID]: connect ? "Connecting…" : "Disconnecting…" }));
    let result: EngineResult;
    try {
      result = await (connect ? bridge.sundayConnect() : bridge.sundayDisconnect());
    } catch (e) {
      result = { ok: false, stdout: "", stderr: errorText(e) };
    }
    setBusy(({ [SUNDAY_ID]: _done, ...rest }) => rest);
    await refreshSunday();
    if (!result.ok) notify(result.stderr.trim() || "That didn’t work.", true);
  };

  /** One of Hermes's own pages, in Sunday's dashboard. */
  const openDashboardPage = async (route: string) => {
    if (route === "/memory-wiki" && stage === "running") {
      await bridge?.sundayRescanPlugins().catch(() => {});
    }
    setDashboardNav((prev) => ({ route, seq: prev.seq + 1 }));
    setView({ kind: "sunday" });
    if (stage === "start" && agentListing) await act(agentListing, "start", "Starting Sunday…");
  };

  const run = useMemo(() => ({
    onInstall: setInstalling,
    onStart: (a: Listing) => void act(a, "start", "Starting…"),
    onStop: (a: Listing) => void act(a, "stop", "Stopping…"),
    onOpenTab: openTab,
    onOpenWindow: (a: Listing) => void act(a, "open", "Opening…"),
  }), [act, openTab]);

  const onOpenStoreDetail = useCallback((id: string) => setView({ kind: "detail", id, from: "store" }), []);
  const onOpenLibraryDetail = useCallback((id: string) => setView({ kind: "detail", id, from: "library" }), []);
  const onBrowseStore = useCallback(() => setView({ kind: "store" }), []);
  const onShowAskingConnect = useCallback(() => setAskingConnect(true), []);

  const handleWikiChange = useCallback((enabled: boolean) => {
    setDashboardNav((prev) => {
      const nextRoute = !enabled && prev.route === "/memory-wiki" ? "/" : prev.route;
      if (stage === "running") return { route: nextRoute, seq: prev.seq + 1 };
      return nextRoute === prev.route ? prev : { ...prev, route: nextRoute };
    });
  }, [stage]);

  const onSessionsChange = useCallback((sessions: AcpSessionInfo[], activeId: string | null, isBusy: boolean) => {
    setChatSessions(sessions);
    setActiveChatSessionId(activeId);
    setChatBusy(isBusy);
  }, []);

  if (!preferences) return null;

  const chosen = preferences.selectedAgent === SUNDAY_ID;
  const tabApp = view.kind === "tab" ? byId.get(view.id) : undefined;
  const detailApp = view.kind === "detail" ? byId.get(view.id) : undefined;
  const canMountChat = chosen && stage === "running" && !!sunday;
  const chatAvailable = canMountChat && view.kind === "sunday";
  const showingDashboard = chatAvailable && dashboardNav.route !== null;
  const showingChat = chatAvailable && dashboardNav.route === null;
  const splitApp = splitTabId ? byId.get(splitTabId) : undefined;
  const splitActive = showingChat && !!splitApp && tabs.includes(splitApp.id);
  const showingAppTab = (tabApp?.status === "running" && tabApp.pid !== null)
    || showingDashboard
    || showingChat
    || (splitActive && splitApp?.status === "running" && splitApp.pid !== null);
  const pinnedProjects = projects.filter((p) => p.pinned);
  const discoveredProjects = projects.filter((p) => !p.pinned);

  const startNewChat = () => {
    setDashboardNav((prev) => ({ route: null, seq: prev.seq }));
    setView({ kind: "sunday" });
    setNewChatSeq((s) => s + 1);
  };

  const selectSidebarSession = (sessionId: string) => {
    setDashboardNav((prev) => ({ route: null, seq: prev.seq }));
    setView({ kind: "sunday" });
    setRequestedSession((prev) => ({ id: sessionId, seq: (prev?.seq ?? 0) + 1 }));
  };

  const splitOptions = tabs
    .map((id) => byId.get(id))
    .filter((a): a is Listing => !!a);

  return (
    <NotifyProvider value={notify}>
      <div className="shell">
        <aside className="sidebar">
          <div className="brand"><span className="brand-mark" aria-hidden>◆</span>OpenAgora</div>
          {canMountChat ? (
            <>
              <button
                type="button"
                className="sidebar-new-chat"
                disabled={chatBusy}
                onClick={startNewChat}
              >
                <svg className="nav-icon" viewBox="0 0 16 16" fill="none" aria-hidden>
                  <path d="M8 3.25v9.5M3.25 8h9.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
                <span>New chat</span>
              </button>
              <div className="sidebar-section">
                <div className="sidebar-section-head">
                  <span>Projects</span>
                  <button type="button" className="icon-btn" title="Add project" aria-label="Add project" onClick={() => void addProject()}>+</button>
                </div>
                <nav className="nav-list" aria-label="Projects">
                  <NavButton
                    active={view.kind === "sunday" && dashboardNav.route === null && activeProject === null}
                    onClick={() => openProjectChat(null)}
                  >
                    All Projects
                  </NavButton>
                  {pinnedProjects.map((p) => (
                    <div key={p.id} className={view.kind === "sunday" && dashboardNav.route === null && activeProject?.root === p.root ? "nav tab active" : "nav tab"}>
                      <button type="button" className="tab-open project-open" onClick={() => openProjectChat(p)} title={p.root}>
                        <span className="project-name">{p.name}</span>
                        {p.branch && <span className="project-branch">{p.branch}</span>}
                      </button>
                      <button type="button" className="tab-close" title={`Unpin ${p.name}`} aria-label={`Unpin ${p.name}`} onClick={() => void removeProject(p)}>×</button>
                    </div>
                  ))}
                  {discoveredProjects.length > 0 && (
                    <button type="button" className="nav muted-nav" onClick={() => setShowDiscovered((v) => !v)}>
                      {showDiscovered ? "▾" : "▸"} Discovered ({discoveredProjects.length})
                    </button>
                  )}
                  {showDiscovered && discoveredProjects.map((p) => (
                    <div key={p.id} className={view.kind === "sunday" && dashboardNav.route === null && activeProject?.root === p.root ? "nav tab active" : "nav tab"}>
                      <button type="button" className="tab-open project-open" onClick={() => openProjectChat(p)} title={`${p.sources.join(", ")} · ${p.root}`}>
                        <span className="project-name">{p.name}</span>
                      </button>
                      <button type="button" className="tab-close" title={`Pin ${p.name}`} aria-label={`Pin ${p.name}`} onClick={() => void pinProject(p)}>+</button>
                    </div>
                  ))}
                </nav>
              </div>
              {chatSessions.length > 0 && (
                <div className="sidebar-section">
                  <div className="sidebar-section-head">
                    <span>Chats</span>
                  </div>
                  <nav className="nav-list" aria-label="Recent chats">
                    {chatSessions.slice(0, 6).map((s) => (
                      <button
                        key={s.sessionId}
                        type="button"
                        className={view.kind === "sunday" && dashboardNav.route === null && activeChatSessionId === s.sessionId ? "nav chat-list-item active" : "nav chat-list-item"}
                        disabled={chatBusy}
                        title={s.title || s.sessionId}
                        onClick={() => selectSidebarSession(s.sessionId)}
                      >
                        <span className="chat-list-title">{s.title || s.sessionId.slice(0, 12)}</span>
                      </button>
                    ))}
                  </nav>
                </div>
              )}
              <nav className="nav-list sidebar-meta-nav" aria-label="OpenAgora">
                <NavButton active={view.kind === "store" || (view.kind === "detail" && view.from === "store")} onClick={() => setView({ kind: "store" })}>Store</NavButton>
                <NavButton active={view.kind === "library" || (view.kind === "detail" && view.from === "library")} onClick={() => setView({ kind: "library" })}>Library</NavButton>
              </nav>
            </>
          ) : (
            <nav className="nav-list" aria-label="OpenAgora">
              <NavButton active={view.kind === "sunday"} onClick={() => openProjectChat(activeProject)}>Sunday</NavButton>
              <NavButton active={view.kind === "store" || (view.kind === "detail" && view.from === "store")} onClick={() => setView({ kind: "store" })}>Store</NavButton>
              <NavButton active={view.kind === "library" || (view.kind === "detail" && view.from === "library")} onClick={() => setView({ kind: "library" })}>Library</NavButton>
            </nav>
          )}
          {tabs.length > 0 && (
            <nav className="nav-list open-apps" aria-label="Open apps">
              {tabs.map((id) => {
                const app = byId.get(id);
                if (!app) return null;
                return (
                  <div key={id} className={view.kind === "tab" && view.id === id ? "nav tab active" : "nav tab"}>
                    <button className="tab-open" onClick={() => setView({ kind: "tab", id })}><Monogram app={app} size="xs" />{app.name}</button>
                    <button className="tab-close" title={`Close ${app.name} tab`} aria-label={`Close ${app.name} tab`} onClick={() => closeTab(id)}>×</button>
                  </div>
                );
              })}
            </nav>
          )}
          <div className="sidebar-foot">
            {background?.on && (
              <button className={background.paused ? "background-indicator paused" : "background-indicator"}
                onClick={() => { setSettingsTab("memory"); setView({ kind: "settings" }); }}>
                <span className="dot" aria-hidden />{backgroundWords(background)}
              </button>
            )}
            <UpdateButton />
            <button
              type="button"
              className="nav theme-toggle"
              aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              onClick={() => setTheme(toggleTheme())}
            >
              {theme === "dark" ? (
                <svg className="nav-icon" viewBox="0 0 16 16" fill="none" aria-hidden>
                  <circle cx="8" cy="8" r="3" stroke="currentColor" strokeWidth="1.4" />
                  <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                </svg>
              ) : (
                <svg className="nav-icon" viewBox="0 0 16 16" fill="none" aria-hidden>
                  <path d="M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.6 5.6 0 1 0 7 7z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
                </svg>
              )}
              <span>{theme === "dark" ? "Light mode" : "Dark mode"}</span>
            </button>
            <NavButton active={view.kind === "settings"} onClick={() => setView({ kind: "settings" })}>Settings</NavButton>
          </div>
        </aside>

        <main className="content">
          {!bridge && <p className="notice">Preview: the engine runs in the desktop app.</p>}
          {loadError && <p className="notice error">Couldn’t read the store: {loadError}</p>}

          {view.kind === "sunday" && !showingChat && (
            <SundayHome status={sunday} error={sundayError} listing={agentListing} chosen={chosen} decided={preferences.completed}
              busy={busy[SUNDAY_ID]} progress={progress[SUNDAY_ID]}
              onChoose={() => void saveAgent(SUNDAY_ID)}
              onDecline={() => void saveAgent(null)}
              onInstall={() => agentListing && setInstalling(agentListing)}
              onSetup={(choice) => void setupSunday(choice)}
              onUpdate={() => agentListing && void act(agentListing, "updateApp", "Updating Hermes…")}
              onStart={() => agentListing && void act(agentListing, "start", "Starting Sunday…")}
              onRetry={() => { setSundayError(null); void refreshSunday(); }} />
          )}

          {view.kind === "settings" && (
            <Settings tab={settingsTab} onTab={setSettingsTab} sunday={chosen} status={sunday} busy={busy[SUNDAY_ID]} apps={apps}
              onConnect={(connect) => (connect ? setAskingConnect(true) : void connectSunday(false))}
              onOpenPage={(route) => void openDashboardPage(route)}
              onWikiChange={handleWikiChange}
              onStopUsing={() => void saveAgent(null)}
              onRemove={() => agentListing && void act(agentListing, "uninstall", "Removing Sunday…")}
              background={background}
              onBackground={setBackground} />
          )}

          {view.kind === "store" && <Store apps={apps} busy={busy} onOpen={onOpenStoreDetail} onInstall={setInstalling} />}

          {view.kind === "library" && (
            <Library {...run} apps={installedApps} busyById={busy}
              onOpenPage={onOpenLibraryDetail} onBrowse={onBrowseStore} />
          )}

          {view.kind === "detail" && detailApp && (
            <Detail {...run} app={detailApp} busy={busy[detailApp.id]} progress={progress[detailApp.id] ?? EMPTY_PROGRESS}
              back={view.from === "library" ? "Library" : "Store"} onBack={() => setView({ kind: view.from })} onUninstall={(a) => void act(a, "uninstall", a.role === "agent" ? "Removing Sunday…" : "Removing…")} />
          )}

          {/* Sunday's dashboard stays loaded while you look at its settings pages. */}
          {sunday && stage === "running" && dashboardNav.route !== null && (
            <SundayDashboard
              key={`${sunday.pid}`}
              status={sunday}
              visible={showingDashboard}
              route={dashboardNav.route}
              routeSeq={dashboardNav.seq}
              busy={busy[SUNDAY_ID]}
              onConnect={onShowAskingConnect}
              onBackToChat={() => setDashboardNav((prev) => ({ route: null, seq: prev.seq }))}
            />
          )}

          <div className={splitActive ? "workspace split" : (showingChat || view.kind === "tab") ? "workspace" : "workspace hidden"}>
            {canMountChat && (
              <section className={showingChat ? "pane chat-pane" : "pane chat-pane hidden"}>
                <ChatView
                  status={sunday}
                  project={activeProject}
                  projects={projects}
                  asks={showingChat ? asks : []}
                  onAnswerAsk={(id, allowed, choice) => {
                    setAsks((a) => a.filter((r) => r.id !== id));
                    void bridge?.answerConfirm(id, allowed, choice);
                  }}
                  onOpenDashboard={(route) => void openDashboardPage(route ?? "/")}
                  onConnect={() => setAskingConnect(true)}
                  splitOptions={splitOptions.map((a) => ({ id: a.id, name: a.name }))}
                  splitTabId={splitActive ? splitApp!.id : null}
                  onToggleSplit={(id) => setSplitTabId(id)}
                  onOpenCommandPalette={() => setPaletteOpen(true)}
                  onAddProject={() => void addProject()}
                  newChatSeq={newChatSeq}
                  requestedSession={requestedSession}
                  onSessionsChange={onSessionsChange}
                />
              </section>
            )}

            <div className={splitActive || view.kind === "tab" ? "pane tabs-pane" : "pane tabs-pane hidden"}>
              {tabs.map((id) => {
                const app = byId.get(id);
                if (!app) return null;
                const visible = (view.kind === "tab" && view.id === id) || (splitActive && splitApp?.id === id);
                // An app can stop on its own (crash, quit elsewhere): its tab says so.
                if (app.status !== "running" || app.pid === null) {
                  return <StoppedTab key={id} app={app} visible={visible} busy={busy[id]} onStart={() => void act(app, "start", "Starting…")} />;
                }
                return (
                  <AppTab
                    key={`${id}:${app.pid}`}
                    app={app}
                    visible={visible}
                    onSplitSunday={chosen && !(splitActive && splitApp?.id === id) ? () => {
                      setSplitTabId(id);
                      setDashboardNav((prev) => ({ route: null, seq: prev.seq }));
                      setView({ kind: "sunday" });
                    } : undefined}
                  />
                );
              })}
            </div>
          </div>
        </main>

        {/* The macOS title bar is hidden, so the top of the content area is a
            handle for moving the window. A running app tab's bar is its own
            handle, so the strip would only sit over its buttons there. */}
        {!showingAppTab && <div className="titlebar-drag" aria-hidden />}

        {installing && (
          <InstallDialog app={installing} onCancel={() => setInstalling(null)} onConfirm={() => {
            const app = installing;
            setInstalling(null);
            if (app.role === "agent") setView({ kind: "sunday" });
            else if (view.kind !== "detail") setView({ kind: "detail", id: app.id, from: view.kind === "library" ? "library" : "store" });
            void act(app, "install", app.role === "agent" ? "Installing Hermes…" : "Installing…");
          }} />
        )}
        {askingConnect && <ConnectDialog onCancel={() => setAskingConnect(false)} onConnect={() => void connectSunday(true)} />}
        {asks.length > 0 && !showingChat && (
          <AgentConfirm key={asks[0].id} request={asks[0]} waiting={asks.length - 1} onAnswer={(allowed, choice) => {
            const request = asks[0];
            setAsks((a) => a.filter((r) => r.id !== request.id));
            void bridge?.answerConfirm(request.id, allowed, choice);
          }} />
        )}
        <CommandPalette
          open={paletteOpen}
          projects={projects}
          apps={apps}
          openTabs={tabs}
          splitTabId={splitActive ? splitApp!.id : null}
          onClose={() => setPaletteOpen(false)}
          onSelectProject={(p) => openProjectChat(p)}
          onAddProject={() => void addProject()}
          onOpenAppTab={(app) => {
            if (tabs.includes(app.id)) setView({ kind: "tab", id: app.id });
            else if (app.status === "running") openTab(app.id);
            else void act(app, "start", "Starting…");
          }}
          onToggleSplit={(id) => {
            setSplitTabId(id);
            if (id) {
              setDashboardNav((prev) => ({ route: null, seq: prev.seq }));
              setView({ kind: "sunday" });
            }
          }}
          onOpenSettings={(tab) => {
            if (tab) setSettingsTab(tab);
            setView({ kind: "settings" });
          }}
          onOpenDashboard={(route) => void openDashboardPage(route)}
        />
        {toast}
      </div>
    </NotifyProvider>
  );
}

function NavButton(props: { active: boolean; onClick: () => void; children: ReactNode }) {
  return <button className={props.active ? "nav active" : "nav"} aria-current={props.active ? "page" : undefined} onClick={props.onClick}>{props.children}</button>;
}

/** OpenAgora's own update: shown only when there's something to do. */
function UpdateButton() {
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    if (!bridge) return;
    const stop = bridge.update.onState(setState);
    void bridge.update.state().then(setState);
    return stop;
  }, []);
  if (!bridge || !state) return null;
  const update = bridge.update;
  switch (state.kind) {
    case "available":
      return <button className="btn primary update" onClick={() => void update.download()}>Update to {state.version}</button>;
    case "downloading":
      return <div className="update-bar" role="progressbar" aria-label={`Downloading OpenAgora ${state.version}`} aria-valuenow={Math.round(state.percent)}>
        <div style={{ width: `${state.percent}%` }} />
      </div>;
    case "ready":
      return <button className="btn primary update" onClick={() => void update.install()}>Restart to update</button>;
    case "error":
      return <div className="actions update" title={state.message}>
        <button className="btn" onClick={() => void update.check()}>Retry update</button>
        <button className="btn ghost" onClick={() => void bridge?.openExternal(RELEASES)}>Download</button>
      </div>;
    default:
      return null;
  }
}
