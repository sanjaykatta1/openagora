// Native React chat view talking to Sunday via Hermes ACP (`hermes -p sunday acp`),
// with streaming Markdown, tool activity, @project/@agent/@screen chips, live Desk Tray,
// and inline Allow Once / Always / Deny approval cards.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  bridge,
  errorText,
  type AcpContentBlock,
  type AcpModeOption,
  type AcpModelOption,
  type AcpPermissionRequest,
  type AcpSessionInfo,
  type AcpStatus,
  type ConfirmRequest,
  type DeskTrayItem,
  type ProjectInfo,
  type SundayStatus,
} from "./api";
import { AgentConfirm, clientName } from "./Confirm";
import { Markdown } from "./Markdown";
import { dashboardUrl } from "./Sunday";
import { DESK_MAX_BYTES, DESK_MAX_FILES, useNotify } from "./ui";

interface ToolCallEntry {
  toolCallId: string;
  title: string;
  kind?: string;
  status: string;
  detail?: string;
}

interface PlanEntry {
  content: string;
  status: string;
}

interface MentionChip {
  key: string;
  kind: "project" | "agent" | "screen";
  label: string;
  hint?: string;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  thought?: string;
  streaming?: boolean;
  chips?: MentionChip[];
  toolCalls?: ToolCallEntry[];
  plan?: PlanEntry[];
}

interface ChatViewProps {
  compact?: boolean;
  status: SundayStatus | null;
  project: ProjectInfo | null;
  projects: ProjectInfo[];
  onSelectProject?: (project: ProjectInfo | null) => void;
  asks: ConfirmRequest[];
  onAnswerAsk: (id: string, allowed: boolean, choice?: string) => void;
  onOpenDashboard?: (route?: string) => void;
  onConnect?: () => void;
  splitOptions?: { id: string; name: string }[];
  splitTabId?: string | null;
  onToggleSplit?: (id: string | null) => void;
  onOpenCommandPalette?: () => void;
  onAddProject?: () => void;
  newChatSeq?: number;
  requestedSession?: { id: string; seq: number } | null;
  onSessionsChange?: (sessions: AcpSessionInfo[], activeId: string | null, busy: boolean) => void;
}

const CODING_AGENT_CHIPS = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini-cli", label: "Gemini CLI" },
  { id: "opencode", label: "OpenCode" },
  { id: "t3code", label: "T3 Code" },
];

const SESSION_STORAGE_KEY = "openagora.acp.sessions.v1";

function loadSavedSessions(): Record<string, string> {
  try {
    const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveSessionForKey(key: string, sessionId: string): void {
  try {
    const map = loadSavedSessions();
    map[key] = sessionId;
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(map));
  } catch { /* ignore */ }
}

function projectKey(project: ProjectInfo | null): string {
  return project ? `proj:${project.root}` : "all";
}

function extractContentText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractContentText).join("");
  }
  if (typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (obj.content) return extractContentText(obj.content);
  }
  return "";
}

function formatToolDetail(update: Record<string, unknown>): string | undefined {
  const rawInput = update.rawInput;
  if (rawInput && typeof rawInput === "object") {
    const obj = rawInput as Record<string, unknown>;
    if (typeof obj.command === "string") return `$ ${obj.command}`;
    if (typeof obj.file_path === "string") return obj.file_path;
    if (typeof obj.query === "string") return obj.query;
  }
  const text = extractContentText(update.content).trim();
  if (text) return text.slice(0, 260);
  if (typeof update.rawOutput === "string" && update.rawOutput.trim()) {
    return update.rawOutput.trim().slice(0, 260);
  }
  return undefined;
}

function InlineConfirmCard({
  request,
  waiting,
  onAnswer,
}: {
  request: ConfirmRequest;
  waiting: number;
  onAnswer: (allowed: boolean, choice?: string) => void;
}) {
  const deny = useRef<HTMLButtonElement | null>(null);
  useEffect(() => deny.current?.focus(), [request.id]);
  const choices = request.choices ?? [];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onAnswer(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onAnswer]);

  return (
    <div className="approval-card" role="alertdialog" aria-label={request.title}>
      <div className="approval-head">
        <span className="modal-label">{clientName(request.client)}</span>
        <strong className="approval-title">{request.title}</strong>
        {waiting > 0 && <span className="modal-note">{waiting} more waiting</span>}
      </div>
      <pre className="code approval-msg">{request.message}</pre>
      <div className="approval-actions">
        <button ref={deny} type="button" className="btn" onClick={() => onAnswer(false)}>
          Don’t allow
        </button>
        {choices.length === 0 ? (
          <button type="button" className="btn primary" onClick={() => onAnswer(true)}>
            Allow
          </button>
        ) : (
          choices.map((c, i) => (
            <button
              key={c.id}
              type="button"
              className={i === choices.length - 1 ? "btn primary" : "btn"}
              onClick={() => onAnswer(true, c.id)}
            >
              {c.label}
            </button>
          ))
        )}
      </div>
    </div>
  );
}

function AcpPermissionCard({
  request,
  onAnswer,
}: {
  request: AcpPermissionRequest;
  onAnswer: (optionId: string | null) => void;
}) {
  const deny = useRef<HTMLButtonElement | null>(null);
  useEffect(() => deny.current?.focus(), [request.requestId]);
  const rawInput = request.toolCall.rawInput as Record<string, unknown> | undefined;
  const cmd = typeof rawInput?.command === "string" ? rawInput.command : null;
  const detail = cmd
    ? `$ ${cmd}`
    : extractContentText(request.toolCall.content) || request.toolCall.title || "Run action";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onAnswer(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onAnswer]);

  return (
    <div className="approval-card" role="alertdialog" aria-label={request.toolCall.title || "Approval needed"}>
      <div className="approval-head">
        <span className="modal-label">Sunday</span>
        <strong className="approval-title">{request.toolCall.title || "Confirm action"}</strong>
      </div>
      <pre className="code approval-msg">{detail}</pre>
      <div className="approval-actions">
        {(() => {
          const denyOptId =
            request.options.find((opt) => opt.kind.startsWith("reject") || opt.optionId.startsWith("deny"))?.optionId
            ?? request.options.find((opt) => !opt.kind.startsWith("allow"))?.optionId;
          return request.options.map((opt) => {
            const isDeny = opt.kind.startsWith("reject") || opt.optionId.startsWith("deny");
            const isAllowPrimary = opt.optionId === "allow_once";
            return (
              <button
                key={opt.optionId}
                ref={opt.optionId === denyOptId ? deny : undefined}
                type="button"
                className={isAllowPrimary ? "btn primary" : isDeny ? "btn" : "btn"}
                onClick={() => onAnswer(opt.optionId)}
              >
                {opt.name}
              </button>
            );
          });
        })()}
      </div>
    </div>
  );
}

export function ChatView(props: ChatViewProps) {
  const {
    compact = false,
    status,
    project,
    projects,
    onSelectProject,
    asks,
    onAnswerAsk,
    onOpenDashboard,
    onConnect,
    splitOptions = [],
    splitTabId,
    onToggleSplit,
    onOpenCommandPalette,
    onAddProject,
    newChatSeq = 0,
    requestedSession,
    onSessionsChange,
  } = props;

  const notify = useNotify();
  const [acpStatus, setAcpStatus] = useState<AcpStatus>({
    state: "stopped",
    available: true,
    error: null,
    protocolVersion: null,
    agentInfo: null,
  });
  const [useWebFallback, setUseWebFallback] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionList, setSessionList] = useState<AcpSessionInfo[]>([]);
  const [models, setModels] = useState<{ current: string; available: AcpModelOption[] } | null>(null);
  const [modes, setModes] = useState<{ current: string; available: AcpModeOption[] } | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedThoughts, setExpandedThoughts] = useState<Record<string, boolean>>({});
  const [busyTurn, setBusyTurn] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [acpPermissions, setAcpPermissions] = useState<AcpPermissionRequest[]>([]);
  const [deskItems, setDeskItems] = useState<DeskTrayItem[]>([]);
  const [draft, setDraft] = useState("");
  const [chips, setChips] = useState<MentionChip[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [briefContext, setBriefContext] = useState<{ project: string; text: string } | null>(null);

  const replayingRef = useRef(false);
  const initGenRef = useRef(0);
  const activeSessionRef = useRef<string | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const filePickerRef = useRef<HTMLInputElement | null>(null);
  const lastNewChatSeqRef = useRef(newChatSeq);
  const lastReqSessionSeqRef = useRef(requestedSession?.seq ?? 0);

  useEffect(() => {
    activeSessionRef.current = sessionId;
  }, [sessionId]);

  const refreshDesk = useCallback(async () => {
    if (!bridge?.desk?.list) return;
    try {
      const res = await bridge.desk.list();
      setDeskItems(res?.items ?? []);
    } catch { /* ignore if daemon not ready */ }
  }, []);

  useEffect(() => {
    void refreshDesk();
    const offDesk = bridge?.desk?.onChanged?.(() => void refreshDesk());
    return () => { offDesk?.(); };
  }, [refreshDesk]);

  // Subscribe to ACP lifecycle, streaming updates, and inline permission requests.
  useEffect(() => {
    if (!bridge?.acp) return;
    void bridge.acp.status().then(setAcpStatus).catch(() => {});
    const offStatus = bridge.acp.onStatus(setAcpStatus);
    const offPerm = bridge.acp.onPermission((req) => {
      setAcpPermissions((prev) => (prev.some((p) => p.requestId === req.requestId) ? prev : [...prev, req]));
    });
    const offPermDone = bridge.acp.onPermissionDone((id) => {
      setAcpPermissions((prev) => prev.filter((p) => p.requestId !== id));
    });
    const offUpdate = bridge.acp.onUpdate((note) => {
      if (note.sessionId !== activeSessionRef.current) return;
      const u = note.update;
      const kind = typeof u.sessionUpdate === "string" ? u.sessionUpdate : "";

      if (kind === "user_message_chunk") {
        if (!replayingRef.current) return;
        const text = extractContentText(u.content);
        if (!text) return;
        setMessages((prev) => {
          const last = prev.at(-1);
          if (last && last.role === "user" && last.streaming) {
            return [...prev.slice(0, -1), { ...last, text: last.text + text }];
          }
          return [...prev, { id: `u-${prev.length}-${Date.now()}`, role: "user", text, streaming: true }];
        });
        return;
      }

      if (kind === "agent_message_chunk") {
        const chunk = extractContentText(u.content);
        if (!chunk) return;
        setMessages((prev) => {
          const closedPrev = prev.map((m) => (m.role === "user" && m.streaming ? { ...m, streaming: false } : m));
          const last = closedPrev.at(-1);
          if (last && last.role === "assistant" && (last.streaming || replayingRef.current)) {
            return [...closedPrev.slice(0, -1), { ...last, text: last.text + chunk, streaming: !replayingRef.current }];
          }
          return [
            ...closedPrev,
            {
              id: `a-${closedPrev.length}-${Date.now()}`,
              role: "assistant",
              text: chunk,
              streaming: !replayingRef.current,
            },
          ];
        });
        return;
      }

      if (kind === "agent_thought_chunk") {
        const thought = extractContentText(u.content);
        if (!thought) return;
        setMessages((prev) => {
          const last = prev.at(-1);
          if (last && last.role === "assistant") {
            return [
              ...prev.slice(0, -1),
              { ...last, thought: (last.thought ?? "") + thought, streaming: !replayingRef.current },
            ];
          }
          return [
            ...prev,
            {
              id: `a-${prev.length}-${Date.now()}`,
              role: "assistant",
              text: "",
              thought,
              streaming: !replayingRef.current,
            },
          ];
        });
        return;
      }

      if (kind === "tool_call" || kind === "tool_call_update") {
        const toolCallId = typeof u.toolCallId === "string" ? u.toolCallId : `tc-${Date.now()}`;
        const title = typeof u.title === "string" && u.title ? u.title : "Tool call";
        const toolStatus = typeof u.status === "string" ? u.status : kind === "tool_call" ? "in_progress" : "completed";
        const detail = formatToolDetail(u);

        setMessages((prev) => {
          const last = prev.at(-1);
          const base: ChatMessage = last && last.role === "assistant"
            ? last
            : { id: `a-${prev.length}-${Date.now()}`, role: "assistant", text: "", streaming: !replayingRef.current };
          const list = base === last ? prev.slice(0, -1) : prev;
          const existing = base.toolCalls ?? [];
          const idx = existing.findIndex((t) => t.toolCallId === toolCallId);
          const updated: ToolCallEntry = idx >= 0
            ? {
                ...existing[idx],
                ...(title !== "Tool call" ? { title } : {}),
                status: toolStatus,
                ...(detail ? { detail } : {}),
              }
            : {
                toolCallId,
                title,
                kind: typeof u.kind === "string" ? u.kind : undefined,
                status: toolStatus,
                detail,
              };
          const nextTools = idx >= 0
            ? existing.map((t, i) => (i === idx ? updated : t))
            : [...existing, updated];
          return [...list, { ...base, toolCalls: nextTools }];
        });
        return;
      }

      if (kind === "plan" && Array.isArray(u.entries)) {
        const entries: PlanEntry[] = u.entries
          .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
          .map((e) => ({
            content: String(e.content ?? ""),
            status: String(e.status ?? "pending"),
          }))
          .filter((e) => e.content.length > 0);
        setMessages((prev) => {
          const last = prev.at(-1);
          if (last && last.role === "assistant") {
            return [...prev.slice(0, -1), { ...last, plan: entries }];
          }
          return [...prev, { id: `a-${prev.length}-${Date.now()}`, role: "assistant", text: "", plan: entries, streaming: true }];
        });
      }
    });

    return () => {
      offStatus();
      offPerm();
      offPermDone();
      offUpdate();
    };
  }, []);

  const applySessionMeta = useCallback((state: {
    sessionId: string;
    models?: { currentModelId: string; availableModels: AcpModelOption[] };
    modes?: { currentModeId: string; availableModes: AcpModeOption[] };
  }) => {
    setSessionId(state.sessionId);
    activeSessionRef.current = state.sessionId;
    if (state.models) {
      setModels({ current: state.models.currentModelId, available: state.models.availableModels ?? [] });
    }
    if (state.modes) {
      setModes({ current: state.modes.currentModeId, available: state.modes.availableModes ?? [] });
    }
  }, []);

  const workspaceCwd = useCallback(async () => {
    if (project?.root) return project.root;
    if (!bridge?.acp) return ".";
    return bridge.acp.globalCwd();
  }, [project?.root]);

  const initSessionForWorkspace = useCallback(async (forceNew = false) => {
    if (!bridge?.acp || status?.setup !== "ready") return;
    const gen = ++initGenRef.current;
    setLoadingSession(true);
    try {
      const st = await bridge.acp.start();
      if (gen !== initGenRef.current) return;
      setAcpStatus(st);
      if (st.state !== "ready") return;
      const cwd = await workspaceCwd();
      if (gen !== initGenRef.current) return;
      const listed = await bridge.acp.listSessions(cwd).catch(() => ({ sessions: [] as AcpSessionInfo[] }));
      if (gen !== initGenRef.current) return;
      setSessionList(listed.sessions ?? []);

      const key = projectKey(project);
      const savedId = !forceNew ? loadSavedSessions()[key] : undefined;
      const matchingExisting = savedId && listed.sessions.some((s) => s.sessionId === savedId)
        ? savedId
        : !forceNew
          ? listed.sessions[0]?.sessionId
          : undefined;

      if (matchingExisting) {
        setMessages([]);
        activeSessionRef.current = matchingExisting;
        replayingRef.current = true;
        try {
          const loaded = await bridge.acp.loadSession(matchingExisting, cwd);
          if (gen !== initGenRef.current) return;
          if (loaded) {
            applySessionMeta({ ...loaded, sessionId: matchingExisting });
            setMessages((prev) => prev.map((m) => ({ ...m, streaming: false })));
            saveSessionForKey(key, matchingExisting);
            return;
          }
        } finally {
          if (gen === initGenRef.current) replayingRef.current = false;
        }
      }

      const created = await bridge.acp.newSession(cwd);
      if (gen !== initGenRef.current) return;
      setMessages([]);
      applySessionMeta(created);
      saveSessionForKey(key, created.sessionId);
      setSessionList((prev) => [{ sessionId: created.sessionId, cwd, title: "New chat" }, ...prev]);
    } catch {
      // Status event carries error details for fallback UI.
    } finally {
      if (gen === initGenRef.current) setLoadingSession(false);
    }
  }, [applySessionMeta, project, status?.setup, workspaceCwd]);

  useEffect(() => {
    setUseWebFallback(false);
    setBriefContext(null);
    void initSessionForWorkspace(false);
  }, [initSessionForWorkspace]);

  const visiblePermissions = useMemo(
    () => acpPermissions.filter((req) => !req.sessionId || (sessionId !== null && req.sessionId === sessionId)),
    [acpPermissions, sessionId],
  );

  // Smooth auto-scroll on new messages or inline permissions.
  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, visiblePermissions.length, asks.length]);

  const switchSession = useCallback(async (targetSessionId: string) => {
    if (!bridge?.acp || !targetSessionId || targetSessionId === sessionId) return;
    const gen = ++initGenRef.current;
    setLoadingSession(true);
    try {
      const cwd = await workspaceCwd();
      if (gen !== initGenRef.current) return;
      setMessages([]);
      activeSessionRef.current = targetSessionId;
      replayingRef.current = true;
      const loaded = await bridge.acp.loadSession(targetSessionId, cwd);
      if (gen !== initGenRef.current) return;
      if (loaded) {
        applySessionMeta({ ...loaded, sessionId: targetSessionId });
        saveSessionForKey(projectKey(project), targetSessionId);
      }
    } catch (e) {
      if (gen === initGenRef.current) {
        setMessages((prev) => [...prev, { id: `err-${Date.now()}`, role: "assistant", text: `Error: ${errorText(e)}` }]);
      }
    } finally {
      if (gen === initGenRef.current) {
        replayingRef.current = false;
        setMessages((prev) => prev.map((m) => ({ ...m, streaming: false })));
        setLoadingSession(false);
      }
    }
  }, [applySessionMeta, project, sessionId, workspaceCwd]);

  useEffect(() => {
    onSessionsChange?.(sessionList, sessionId, loadingSession || busyTurn);
  }, [busyTurn, loadingSession, onSessionsChange, sessionId, sessionList]);

  useEffect(() => {
    if (newChatSeq > 0 && newChatSeq !== lastNewChatSeqRef.current) {
      lastNewChatSeqRef.current = newChatSeq;
      void initSessionForWorkspace(true);
    }
  }, [initSessionForWorkspace, newChatSeq]);

  useEffect(() => {
    if (requestedSession && requestedSession.seq !== lastReqSessionSeqRef.current) {
      lastReqSessionSeqRef.current = requestedSession.seq;
      void switchSession(requestedSession.id);
    }
  }, [requestedSession, switchSession]);

  // Detect `@query` at the end of draft text for instant mention autocomplete.
  const activeMention = useMemo(() => {
    const m = draft.match(/(?:^|\s)@([a-zA-Z0-9_.-]*)$/);
    return m ? m[1] : null;
  }, [draft]);

  const mentionCandidates: MentionChip[] = useMemo(() => {
    if (activeMention === null) return [];
    const q = activeMention.toLowerCase();
    const all: MentionChip[] = [
      { key: "screen", kind: "screen", label: "screen", hint: "Reference active screen / desk capture" },
      ...projects.map((p) => ({
        key: `project:${p.id}`,
        kind: "project" as const,
        label: p.name,
        hint: p.branch ? `project · ${p.branch}` : "project",
      })),
      ...CODING_AGENT_CHIPS.map((a) => ({
        key: `agent:${a.id}`,
        kind: "agent" as const,
        label: a.id,
        hint: `coding agent · ${a.label}`,
      })),
    ];
    return all
      .filter((c) => c.label.toLowerCase().includes(q) || c.key.toLowerCase().includes(q))
      .slice(0, 8);
  }, [activeMention, projects]);

  useEffect(() => {
    setMentionIndex(0);
  }, [activeMention]);

  const pickMention = (chip: MentionChip) => {
    setDraft((prev) => prev.replace(/(^|\s)@[a-zA-Z0-9_.-]*$/, "$1"));
    setChips((prev) => (prev.some((c) => c.key === chip.key) ? prev : [...prev, chip]));
    textareaRef.current?.focus();
  };

  const loadBriefSnippet = async () => {
    if (!project || !bridge?.projects) return;
    try {
      const res = await bridge.projects.brief(project.id);
      const b = res.brief;
      const lines = [
        `${b.project.name}${b.project.branch ? ` (${b.project.branch})` : ""}`,
        b.dirty_files.length > 0 ? `${b.dirty_files.length} dirty files` : "clean working tree",
        b.recent_commits[0] ? `latest commit: ${b.recent_commits[0].subject}` : "",
        b.recent_sessions.length > 0 ? `${b.recent_sessions.length} recent coding sessions` : "",
      ].filter(Boolean);
      setBriefContext({ project: project.name, text: lines.join(" · ") });
    } catch (e) {
      notify(errorText(e), true);
    }
  };

  const addFiles = (files: File[]) => {
    if (!bridge || files.length === 0) return;
    void (async () => {
      try {
        if (files.length > DESK_MAX_FILES) throw new Error(`Add up to ${DESK_MAX_FILES} files at a time.`);
        const big = files.find((f) => f.size > DESK_MAX_BYTES);
        if (big) throw new Error(`${big.name} is too big for the desk (at most 20 MB).`);
        const read = await Promise.all(files.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
        await bridge!.desk.addFiles(read);
        await refreshDesk();
      } catch (e) {
        notify(errorText(e), true);
      }
    })();
  };

  const sendMessage = async () => {
    const trimmed = draft.trim();
    if ((!trimmed && chips.length === 0) || !bridge?.acp || busyTurn) return;

    const chipHeaderLines = chips.map((c) => {
      if (c.kind === "screen") return "[Reference @screen: check current desk items / active window screenshot if needed]";
      if (c.kind === "project") {
        const p = projects.find((item) => `project:${item.id}` === c.key);
        return p
          ? `[Reference @${p.name} (id: ${p.id}, root: ${p.root})]`
          : `[Reference @${c.label}]`;
      }
      return `[Reference @${c.label}]`;
    });

    const outgoingText = chipHeaderLines.length > 0
      ? `${chipHeaderLines.join("\n")}\n\n${trimmed}`
      : trimmed;

    const sentChips = [...chips];
    setDraft("");
    setChips([]);
    setBusyTurn(true);
    setMessages((prev) => [
      ...prev,
      { id: `u-${Date.now()}`, role: "user", text: trimmed || sentChips.map((c) => `@${c.label}`).join(" "), chips: sentChips },
    ]);

    try {
      let sid = sessionId;
      if (!sid) {
        const cwd = await workspaceCwd();
        const created = await bridge.acp.newSession(cwd);
        applySessionMeta(created);
        saveSessionForKey(projectKey(project), created.sessionId);
        sid = created.sessionId;
      }
      const blocks: AcpContentBlock[] = [{ type: "text", text: outgoingText }];
      await bridge.acp.prompt(sid, blocks);
    } catch (e) {
      const msg = errorText(e);
      setMessages((prev) => [
        ...prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
        { id: `err-${Date.now()}`, role: "assistant", text: `Error: ${msg}` },
      ]);
    } finally {
      setMessages((prev) => prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)));
      setBusyTurn(false);
    }
  };

  const dashboardFallbackUrl = status?.dashboard === "running" && status.url
    ? dashboardUrl(status.url, "/chat", status.profile)
    : null;

  if (useWebFallback && dashboardFallbackUrl) {
    return (
      <div className="webview-wrap">
        <div className="bar">
          <span>Sunday · Hermes Chat</span>
          <span className="bar-actions">
            <button type="button" className="btn ghost" onClick={() => setUseWebFallback(false)}>Use Native Chat</button>
            <button type="button" className="btn ghost" onClick={() => void bridge?.openExternal(dashboardFallbackUrl)}>Open in browser</button>
          </span>
        </div>
        <webview src={dashboardFallbackUrl} partition="persist:sunday" className="webview" />
        {asks.length > 0 && (
          <AgentConfirm
            key={asks[0].id}
            request={asks[0]}
            waiting={asks.length - 1}
            onAnswer={(allowed, choice) => onAnswerAsk(asks[0].id, allowed, choice)}
          />
        )}
        {asks.length === 0 && visiblePermissions.length > 0 && (
          <dialog
            className="modal"
            ref={(el) => {
              if (el && !el.open) el.showModal();
            }}
            onCancel={(e) => {
              e.preventDefault();
              const req = visiblePermissions[0];
              setAcpPermissions((prev) => prev.filter((p) => p.requestId !== req.requestId));
              void bridge?.acp.answerPermission(req.requestId, null);
            }}
          >
            <AcpPermissionCard
              key={visiblePermissions[0].requestId}
              request={visiblePermissions[0]}
              onAnswer={(optionId) => {
                const req = visiblePermissions[0];
                setAcpPermissions((prev) => prev.filter((p) => p.requestId !== req.requestId));
                void bridge?.acp.answerPermission(req.requestId, optionId);
              }}
            />
          </dialog>
        )}
      </div>
    );
  }

  return (
    <div
      className={dragging ? (compact ? "chat-shell compact dragging" : "chat-shell dragging") : (compact ? "chat-shell compact" : "chat-shell")}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles([...e.dataTransfer.files]); }}
    >
      <header className="chat-header">
        <div className="chat-title-group">
          {compact && onSelectProject ? (
            <select
              aria-label="Project space"
              className="chat-select"
              value={project?.id ?? ""}
              onChange={(e) => {
                const found = projects.find((p) => p.id === e.target.value) ?? null;
                onSelectProject(found);
              }}
            >
              <option value="">All Projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          ) : (
            <div className="chat-space-title">
              <strong>{project ? project.name : "All Projects"}</strong>
              {project?.branch && <span className="pill subtle">{project.branch}</span>}
              {project && project.worktrees.length > 0 && (
                <span className="pill subtle">{project.worktrees.length} worktree{project.worktrees.length > 1 ? "s" : ""}</span>
              )}
              {!project && projects.length > 0 && (
                <span className="pill subtle">{projects.length} project{projects.length === 1 ? "" : "s"}</span>
              )}
              {project && !compact && (
                <button type="button" className="btn ghost sm" onClick={() => void loadBriefSnippet()}>
                  Brief
                </button>
              )}
            </div>
          )}
        </div>

        <div className="chat-toolbar">
          {compact && (
            <button
              type="button"
              className="btn ghost sm"
              disabled={loadingSession || busyTurn}
              onClick={() => void initSessionForWorkspace(true)}
            >
              + New chat
            </button>
          )}
          {!compact && onToggleSplit && splitOptions.length > 0 && (
            splitTabId ? (
              <button type="button" className="split-btn active" onClick={() => onToggleSplit(null)}>
                <svg className="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden>
                  <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.4" />
                  <path d="M8 2.5v11" stroke="currentColor" strokeWidth="1.4" />
                </svg>
                <span>Exit split</span>
              </button>
            ) : (
              <button
                type="button"
                className="split-btn"
                onClick={() => onToggleSplit(splitOptions[0].id)}
                title={`Split with ${splitOptions[0].name}`}
              >
                <svg className="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden>
                  <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.4" />
                  <path d="M8 2.5v11" stroke="currentColor" strokeWidth="1.4" />
                </svg>
                <span>Split · {splitOptions[0].name}</span>
              </button>
            )
          )}
          {!compact && onOpenCommandPalette && (
            <button type="button" className="kbd-btn" onClick={onOpenCommandPalette} title="Command Palette (Cmd+K)">
              ⌘K
            </button>
          )}
          {!compact && onOpenDashboard && status?.dashboard === "running" && (
            <button type="button" className="btn ghost sm" onClick={() => onOpenDashboard("/")}>
              Dashboard
            </button>
          )}
        </div>
      </header>

      {!status?.connected && onConnect && (
        <div className="connect-banner">
          <div>
            <strong>Let Sunday use OpenAgora?</strong>
            <p className="muted-inline">Connect to enable Sunday’s OpenAgora tools (projects, coding sessions, desk, apps).</p>
          </div>
          <button type="button" className="btn primary sm" onClick={onConnect}>Connect…</button>
        </div>
      )}

      {briefContext && (
        <div className="project-brief-bar">
          <div>
            <strong>{briefContext.project}:</strong> <span>{briefContext.text}</span>
          </div>
          <button type="button" className="btn ghost sm" aria-label="Dismiss brief" onClick={() => setBriefContext(null)}>×</button>
        </div>
      )}

      {(acpStatus.state === "unavailable" || acpStatus.state === "error") && (
        <div className="notice error chat-notice">
          <div>
            <strong>Sunday ACP is {acpStatus.state === "unavailable" ? "unavailable" : "not connected"}</strong>
            {acpStatus.error && <span>: {acpStatus.error}</span>}
          </div>
          <span className="bar-actions">
            <button type="button" className="btn sm" onClick={() => void initSessionForWorkspace(false)}>Retry</button>
            {dashboardFallbackUrl && (
              <button type="button" className="btn primary sm" onClick={() => setUseWebFallback(true)}>
                Open Hermes Chat
              </button>
            )}
            {onOpenDashboard && (
              <button type="button" className="btn sm" onClick={() => onOpenDashboard("/models")}>
                Hermes Dashboard
              </button>
            )}
          </span>
        </div>
      )}

      <div className="chat-stream" role="log" aria-live="polite">
        <div className="chat-stream-inner">
          {messages.length === 0 && !loadingSession && (
          <div className="chat-empty">
            <p className="chat-empty-title">
              {project ? `Sunday in ${project.name}` : "Sunday · All Projects"}
            </p>
            <p className="muted">
              {project
                ? `Ask about ${project.name}, inspect git status & recent sessions, or tag @agent or @screen.`
                : "Ask across every project and coding agent (Claude Code, Codex, Gemini CLI, OpenCode, T3 Code). Type @ to reference a project, agent, or @screen."}
            </p>
            {!project && projects.length === 0 && onAddProject && !compact && (
              <button type="button" className="btn" onClick={onAddProject}>+ Add project</button>
            )}
          </div>
        )}

        {messages.map((msg) => (
          <div key={msg.id} className={msg.role === "user" ? "chat-msg user" : "chat-msg assistant"}>
            {msg.role === "user" ? (
              <div className="chat-bubble user">
                {msg.chips && msg.chips.length > 0 && (
                  <div className="chip-row">
                    {msg.chips.map((c) => (
                      <span key={c.key} className="mention-chip static">@{c.label}</span>
                    ))}
                  </div>
                )}
                {msg.text && <p className="chat-user-text">{msg.text}</p>}
              </div>
            ) : (
              <div className="chat-bubble assistant">
                {msg.thought && (
                  <div className="thought-wrap">
                    <button
                      type="button"
                      className="link thought-toggle"
                      onClick={() => setExpandedThoughts((p) => ({ ...p, [msg.id]: !p[msg.id] }))}
                    >
                      {expandedThoughts[msg.id] ? "Hide reasoning" : "Show reasoning"}
                    </button>
                    {expandedThoughts[msg.id] && <pre className="code thought-box">{msg.thought}</pre>}
                  </div>
                )}
                {msg.plan && msg.plan.length > 0 && (
                  <ul className="plan-list">
                    {msg.plan.map((item, idx) => (
                      <li key={idx} className={`plan-item ${item.status}`}>
                        <span className="plan-dot" aria-hidden />
                        <span>{item.content}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {msg.toolCalls && msg.toolCalls.length > 0 && (
                  <div className="tool-pills">
                    {msg.toolCalls.map((tc) => {
                      const open = !!expandedTools[tc.toolCallId];
                      return (
                        <div key={tc.toolCallId} className={`tool-pill status-${tc.status}`}>
                          <button
                            type="button"
                            className="tool-pill-btn"
                            onClick={() => setExpandedTools((p) => ({ ...p, [tc.toolCallId]: !open }))}
                          >
                            <span className="tool-dot" aria-hidden />
                            <span className="tool-name">{tc.title}</span>
                            <span className="tool-state">{tc.status}</span>
                          </button>
                          {open && tc.detail && <pre className="code tool-detail">{tc.detail}</pre>}
                        </div>
                      );
                    })}
                  </div>
                )}
                {msg.text && <Markdown text={msg.text} />}
                {msg.streaming && !msg.text && <span className="muted-inline">Thinking…</span>}
              </div>
            )}
          </div>
        ))}

        {visiblePermissions.map((req) => (
          <AcpPermissionCard
            key={req.requestId}
            request={req}
            onAnswer={(optionId) => {
              setAcpPermissions((prev) => prev.filter((p) => p.requestId !== req.requestId));
              void bridge?.acp.answerPermission(req.requestId, optionId);
            }}
          />
        ))}

        {asks.length > 0 && (
          <InlineConfirmCard
            key={asks[0].id}
            request={asks[0]}
            waiting={asks.length - 1}
            onAnswer={(allowed, choice) => onAnswerAsk(asks[0].id, allowed, choice)}
          />
        )}

        <div ref={scrollEndRef} />
        </div>
      </div>

      {/* Unified Composer Card with attachments, @mentions, model/mode selectors & actions */}
      <div className="composer-dock">
        <div className="composer-card">
          {mentionCandidates.length > 0 && (
            <div className="mention-popover" role="listbox" aria-label="Context mentions">
              {mentionCandidates.map((cand, idx) => (
                <button
                  key={cand.key}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIndex}
                  className={idx === mentionIndex ? "mention-opt active" : "mention-opt"}
                  onMouseDown={(e) => { e.preventDefault(); pickMention(cand); }}
                >
                  <span className="mention-tag">@{cand.label}</span>
                  {cand.hint && <span className="mention-hint">{cand.hint}</span>}
                </button>
              ))}
            </div>
          )}

          {(deskItems.length > 0 || chips.length > 0) && (
            <div className="composer-attachments">
              {deskItems.length > 0 && (
                <div className="desk-tray" aria-label="Desk items for Sunday">
                  {deskItems.map((item) => (
                    <div key={item.id} className="desk-item" title={item.source.app}>
                      {item.preview_data_url ? (
                        <img src={item.preview_data_url} alt={item.name ?? item.kind} className="desk-thumb" />
                      ) : (
                        <span className="desk-icon" aria-hidden>{item.kind === "link" ? "↗" : "📄"}</span>
                      )}
                      <span className="desk-label">
                        {item.name || item.preview_text || item.source.app}
                      </span>
                      <button
                        type="button"
                        className="desk-remove"
                        aria-label={`Remove ${item.name || item.kind} from desk`}
                        onClick={() => void bridge?.desk.remove(item.id).then(refreshDesk)}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {chips.length > 0 && (
                <div className="chip-row composer-chips">
                  {chips.map((c) => (
                    <span key={c.key} className="mention-chip">
                      <span>@{c.label}</span>
                      <button
                        type="button"
                        aria-label={`Remove @${c.label}`}
                        onClick={() => setChips((prev) => prev.filter((x) => x.key !== c.key))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-input"
            rows={compact ? 2 : 3}
            value={draft}
            placeholder={project ? `Message Sunday in ${project.name}… (type @ for context)` : "Message Sunday… (type @ for project, agent, or screen)"}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              // IME composition guard: never hijack Enter while composing CJK/diacritic input.
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (mentionCandidates.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMentionIndex((i) => (i + 1) % mentionCandidates.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMentionIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
                  return;
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                  e.preventDefault();
                  pickMention(mentionCandidates[mentionIndex]);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setDraft((prev) => prev.replace(/@[a-zA-Z0-9_.-]*$/, ""));
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void sendMessage();
              }
            }}
          />

          <div className="composer-bar">
            <div className="composer-tools">
              {!compact && (
                <>
                  <button
                    type="button"
                    className="btn ghost sm composer-attach-btn"
                    title="Attach clipboard text or screenshot"
                    onClick={() => void bridge?.desk.addClipboard().then(refreshDesk).catch((e: unknown) => notify(errorText(e), true))}
                  >
                    + Clipboard
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm composer-attach-btn"
                    title="Attach file"
                    onClick={() => filePickerRef.current?.click()}
                  >
                    + File
                  </button>
                  <input
                    ref={filePickerRef}
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => { addFiles([...(e.target.files ?? [])]); e.target.value = ""; }}
                  />
                </>
              )}
              {models && models.available.length > 0 && !compact && (
                <select
                  aria-label="Model"
                  className="composer-select model-select"
                  value={models.current}
                  onChange={(e) => {
                    const next = e.target.value;
                    setModels({ ...models, current: next });
                    if (sessionId) void bridge?.acp.setModel(sessionId, next);
                  }}
                >
                  {models.available.map((m) => (
                    <option key={m.modelId} value={m.modelId}>{m.name || m.modelId}</option>
                  ))}
                </select>
              )}
              {modes && modes.available.length > 0 && !compact && (
                <select
                  aria-label="Mode"
                  className="composer-select mode-select"
                  value={modes.current}
                  onChange={(e) => {
                    const next = e.target.value;
                    setModes({ ...modes, current: next });
                    if (sessionId) void bridge?.acp.setMode(sessionId, next);
                  }}
                >
                  {modes.available.map((m) => (
                    <option key={m.id} value={m.id}>{m.name || m.id}</option>
                  ))}
                </select>
              )}
            </div>

            {busyTurn ? (
              <button
                type="button"
                className="btn danger sm send-btn"
                onClick={() => sessionId && void bridge?.acp.cancel(sessionId)}
              >
                Stop
              </button>
            ) : (
              <button
                type="button"
                className="btn primary sm send-btn"
                disabled={(!draft.trim() && chips.length === 0) || acpStatus.state === "unavailable"}
                onClick={() => void sendMessage()}
              >
                Send
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
