// Cmd+K / Ctrl+K command palette: fast keyboard switcher for All Projects,
// pinned/discovered projects, open/installed apps, Split View, and actions.
import { useEffect, useMemo, useRef, useState } from "react";
import { bridge, type App as Listing, type ProjectInfo, type ProjectSearchResults } from "./api";
import { CoversTabs } from "./Covers";

export interface PaletteCommand {
  id: string;
  section: string;
  label: string;
  detail?: string;
  run: () => void;
}

export function CommandPalette(props: {
  open: boolean;
  projects: ProjectInfo[];
  apps: Listing[];
  openTabs: string[];
  splitTabId: string | null;
  onClose: () => void;
  onSelectProject: (project: ProjectInfo | null) => void;
  onAddProject: () => void;
  onOpenAppTab: (app: Listing) => void;
  onToggleSplit: (tabId: string | null) => void;
  onOpenSettings: (tab?: "general" | "sunday" | "agents" | "memory" | "activity") => void;
  onOpenDashboard: (route: string) => void;
}) {
  const {
    open,
    projects,
    apps,
    openTabs,
    splitTabId,
    onClose,
    onSelectProject,
    onAddProject,
    onOpenAppTab,
    onToggleSplit,
    onOpenSettings,
    onOpenDashboard,
  } = props;

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const searchGenRef = useRef(0);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [searchResults, setSearchResults] = useState<ProjectSearchResults | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      setQuery("");
      setSelected(0);
      setSearchResults(null);
      if (!el.open) el.showModal();
      setTimeout(() => inputRef.current?.focus(), 0);
    } else if (el.open) {
      el.close();
    }
  }, [open]);

  // Live FTS5 search across sessions & commits as the user types in Cmd+K.
  useEffect(() => {
    const q = query.trim();
    if (!open || !bridge?.projects?.search || q.length < 2 || q.startsWith("-")) {
      setSearchResults(null);
      return;
    }
    const gen = ++searchGenRef.current;
    const timer = setTimeout(() => {
      void bridge!.projects.search(q, undefined, 6)
        .then((res) => {
          if (gen === searchGenRef.current) setSearchResults(res?.results ?? null);
        })
        .catch(() => {
          if (gen === searchGenRef.current) setSearchResults(null);
        });
    }, 100);
    return () => clearTimeout(timer);
  }, [open, query]);

  const commands = useMemo<PaletteCommand[]>(() => {
    const out: PaletteCommand[] = [
      {
        id: "all-projects",
        section: "Projects",
        label: "All Projects",
        detail: "Global Sunday chat across every project",
        run: () => onSelectProject(null),
      },
      {
        id: "add-project",
        section: "Actions",
        label: "Add project folder…",
        detail: "Choose a directory or git repo",
        run: () => onAddProject(),
      },
    ];

    for (const p of projects) {
      out.push({
        id: `proj-${p.id}`,
        section: "Projects",
        label: p.name,
        detail: [p.pinned ? "pinned" : "discovered", p.branch, p.root].filter(Boolean).join(" · "),
        run: () => onSelectProject(p),
      });
    }

    if (splitTabId) {
      out.push({
        id: "split-exit",
        section: "Actions",
        label: "Exit Split View",
        detail: "Return to single-pane layout",
        run: () => onToggleSplit(null),
      });
    }

    for (const id of openTabs) {
      const app = apps.find((a) => a.id === id);
      if (!app) continue;
      out.push({
        id: `tab-${app.id}`,
        section: "Apps",
        label: app.name,
        detail: "Switch to open app tab",
        run: () => onOpenAppTab(app),
      });
      out.push({
        id: `split-${app.id}`,
        section: "Split View",
        label: `Split Sunday + ${app.name}`,
        detail: "Side-by-side chat and app",
        run: () => onToggleSplit(app.id),
      });
    }

    for (const app of apps) {
      if (!app.installed || app.role === "agent" || openTabs.includes(app.id)) continue;
      out.push({
        id: `app-${app.id}`,
        section: "Apps",
        label: app.name,
        detail: app.status === "running" ? "Open running app" : app.summary,
        run: () => onOpenAppTab(app),
      });
    }

    out.push(
      { id: "dash-models", section: "Hermes", label: "Hermes Models", detail: "Configure model provider", run: () => onOpenDashboard("/models") },
      { id: "dash-channels", section: "Hermes", label: "Hermes Channels", detail: "Messaging bots", run: () => onOpenDashboard("/channels") },
      { id: "dash-env", section: "Hermes", label: "Hermes Keys & Env", detail: "API keys and secrets", run: () => onOpenDashboard("/env") },
      { id: "set-agents", section: "Settings", label: "Settings · Coding agents", run: () => onOpenSettings("agents") },
      { id: "set-memory", section: "Settings", label: "Settings · Memory", run: () => onOpenSettings("memory") },
      { id: "set-activity", section: "Settings", label: "Settings · Activity", run: () => onOpenSettings("activity") },
    );
    return out;
  }, [apps, onAddProject, onOpenAppTab, onOpenDashboard, onOpenSettings, onSelectProject, onToggleSplit, openTabs, projects, splitTabId]);

  const searchCommands = useMemo<PaletteCommand[]>(() => {
    if (!searchResults) return [];
    const findProj = (root: string, name: string) =>
      projects.find((p) => p.root === root || p.name === name) ?? null;
    const hits: PaletteCommand[] = [];
    for (const s of searchResults.sessions) {
      const targetProj = findProj(s.canonical_root, s.project_name);
      hits.push({
        id: `search-sess-${s.agent}-${s.session_id}`,
        section: "Sessions",
        label: s.title || `${s.agent} · ${s.session_id}`,
        detail: [s.project_name, s.branch, s.snippet.replace(/\[|\]/g, "")].filter(Boolean).join(" · "),
        run: () => onSelectProject(targetProj),
      });
    }
    for (const c of searchResults.commits) {
      const targetProj = findProj(c.canonical_root, c.project_name);
      hits.push({
        id: `search-commit-${c.sha}`,
        section: "Commits",
        label: c.subject,
        detail: `${c.project_name} · ${c.sha.slice(0, 7)}`,
        run: () => onSelectProject(targetProj),
      });
    }
    return hits.slice(0, 8);
  }, [onSelectProject, projects, searchResults]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands.slice(0, 14);
    const matchedLocal = commands
      .filter((c) =>
        c.label.toLowerCase().includes(q)
        || (c.detail ?? "").toLowerCase().includes(q)
        || c.section.toLowerCase().includes(q),
      )
      .slice(0, 10);
    return [...matchedLocal, ...searchCommands].slice(0, 16);
  }, [commands, query, searchCommands]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  if (!open) return null;

  const runCommand = (cmd: PaletteCommand) => {
    onClose();
    cmd.run();
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal palette-modal"
      aria-label="Command palette"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <CoversTabs />
      <div className="palette-box">
        <input
          ref={inputRef}
          type="search"
          className="palette-input"
          placeholder="Jump to project, session, commit, app, or command…"
          value={query}
          aria-label="Search commands"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (filtered.length > 0) setSelected((i) => (i + 1) % filtered.length);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              if (filtered.length > 0) setSelected((i) => (i - 1 + filtered.length) % filtered.length);
            } else if (e.key === "Enter" && filtered[selected]) {
              e.preventDefault();
              runCommand(filtered[selected]);
            }
          }}
        />
        <div className="palette-list" role="listbox" aria-label="Results">
          {filtered.length === 0 ? (
            <p className="muted palette-empty">No matching projects, apps, or commands.</p>
          ) : (
            filtered.map((cmd, idx) => (
              <button
                key={cmd.id}
                type="button"
                role="option"
                aria-selected={idx === selected}
                className={idx === selected ? "palette-item active" : "palette-item"}
                onClick={() => runCommand(cmd)}
              >
                <span className="palette-main">
                  <span className="palette-section">{cmd.section}</span>
                  <strong>{cmd.label}</strong>
                </span>
                {cmd.detail && <span className="palette-detail">{cmd.detail}</span>}
              </button>
            ))
          )}
        </div>
      </div>
    </dialog>
  );
}
