import { EventEmitter } from "node:events";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { commandDirectories, findCommand } from "./agent-launcher";

export type AcpLifecycle = "stopped" | "starting" | "ready" | "unavailable" | "error";

export interface AcpStatus {
  state: AcpLifecycle;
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

export interface AcpModelState {
  currentModelId: string;
  availableModels: AcpModelOption[];
}

export interface AcpModeOption {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpModeState {
  currentModeId: string;
  availableModes: AcpModeOption[];
}

export interface AcpSessionInfo {
  sessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
}

export interface AcpSessionState {
  sessionId: string;
  models?: AcpModelState;
  modes?: AcpModeState;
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

export interface AcpClientOptions {
  appVersion?: string;
  profile?: string;
  findHermes?: () => string | undefined;
  spawnProcess?: (
    command: string,
    args: string[],
  ) => ChildProcessWithoutNullStreams;
  requestTimeoutMs?: number;
  promptTimeoutMs?: number;
}

const DEFAULT_PROMPT_TIMEOUT_MS = 10 * 60_000;

function isUnsupportedAcpMessage(text: string): boolean {
  return /unrecognized arguments:\s*acp|unknown command.*acp|no such command.*acp|invalid choice.*acp|acp.*not supported/i.test(
    text,
  );
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout | null;
}

/** Locate Hermes binary across PATH, Homebrew, ~/.local/bin, and ~/.hermes venv. */
export function resolveHermesExecutable(
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
): string | undefined {
  const hermesHome = env.HERMES_HOME && path.isAbsolute(env.HERMES_HOME)
    ? env.HERMES_HOME
    : path.join(home, ".hermes");
  const venvBins = platform === "win32"
    ? [path.join(hermesHome, "hermes-agent", "venv", "Scripts")]
    : [path.join(hermesHome, "hermes-agent", "venv", "bin")];
  return findCommand("hermes", [...commandDirectories(env, platform, home), ...venvBins], platform);
}

/** Stdio JSON-RPC client for `hermes -p sunday acp`. */
export class AcpClient extends EventEmitter {
  private readonly appVersion: string;
  private readonly profile: string;
  private readonly findHermes: () => string | undefined;
  private readonly spawnProcess: (command: string, args: string[]) => ChildProcessWithoutNullStreams;
  private readonly requestTimeoutMs: number;
  private readonly promptTimeoutMs: number;

  private child: ChildProcessWithoutNullStreams | null = null;
  private lines: readline.Interface | null = null;
  private startPromise: Promise<AcpStatus> | null = null;
  private stopping = false;
  private nextId = 1;
  private nextPermSeq = 1;
  private stderrTail: string[] = [];
  private readonly pending = new Map<number | string, PendingRpc>();
  private readonly pendingPermissions = new Map<string, { rpcId: number | string; sessionId: string }>();

  private currentStatus: AcpStatus = {
    state: "stopped",
    available: true,
    error: null,
    protocolVersion: null,
    agentInfo: null,
  };

  constructor(options: AcpClientOptions = {}) {
    super();
    this.appVersion = options.appVersion ?? "0.4.1";
    this.profile = options.profile ?? "sunday";
    this.findHermes = options.findHermes ?? (() => resolveHermesExecutable());
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
    this.spawnProcess = options.spawnProcess ?? ((command, args) => {
      const dirs = commandDirectories();
      return spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PATH: dirs.join(path.delimiter) },
        windowsHide: true,
      });
    });
  }

  status(): AcpStatus {
    return { ...this.currentStatus };
  }

  private setStatus(patch: Partial<AcpStatus>): AcpStatus {
    this.currentStatus = { ...this.currentStatus, ...patch };
    this.emit("status", this.status());
    return this.status();
  }

  /** Ensure `hermes -p sunday acp` is running and ACP `initialize` succeeded. */
  async ensureStarted(): Promise<AcpStatus> {
    if (this.currentStatus.state === "ready" && this.child && !this.child.killed) {
      return this.status();
    }
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<AcpStatus> {
    this.stopping = false;
    this.stderrTail = [];
    const exe = this.findHermes();
    if (!exe) {
      return this.setStatus({
        state: "unavailable",
        available: false,
        error: "Hermes isn’t installed or on PATH yet.",
        protocolVersion: null,
        agentInfo: null,
      });
    }

    this.setStatus({ state: "starting", error: null });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnProcess(exe, ["-p", this.profile, "acp"]);
    } catch (err) {
      return this.setStatus({
        state: "error",
        available: false,
        error: err instanceof Error ? err.message : String(err),
        protocolVersion: null,
        agentInfo: null,
      });
    }

    this.child = child;
    this.lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lines.on("line", (line) => this.handleLine(line));

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const l of chunk.split(/\r?\n/)) {
        const trimmed = l.trim();
        if (!trimmed) continue;
        this.stderrTail.push(trimmed);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
      }
    });

    child.stdin.on("error", (err) => {
      // Prevent unhandled EPIPE / broken-pipe crashes when child exits mid-write.
      const msg = `ACP stdin error: ${err.message}`;
      this.stderrTail.push(msg);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });

    child.on("error", (err) => {
      this.handleProcessExit(`ACP process error: ${err.message}`);
    });
    child.on("exit", (code, signal) => {
      const reason = this.stderrTail.at(-1)
        || (signal ? `ACP exited on signal ${signal}` : `ACP exited (${code ?? "unknown"})`);
      this.handleProcessExit(reason);
    });

    try {
      const res = (await this.sendRequest(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "openagora", version: this.appVersion },
        },
        this.requestTimeoutMs,
      )) as {
        protocolVersion?: number;
        agentInfo?: { name: string; version?: string; title?: string };
      };
      return this.setStatus({
        state: "ready",
        available: true,
        error: null,
        protocolVersion: res?.protocolVersion ?? 1,
        agentInfo: res?.agentInfo ?? null,
      });
    } catch (err) {
      if (this.currentStatus.state === "unavailable") {
        this.stopChild();
        return this.status();
      }
      const detail = err instanceof Error ? err.message : String(err);
      const unavailable = isUnsupportedAcpMessage(detail) || this.stderrTail.some(isUnsupportedAcpMessage);
      this.stopChild();
      return this.setStatus({
        state: unavailable ? "unavailable" : "error",
        available: !unavailable,
        error: unavailable ? "Installed Hermes version doesn’t support ACP yet." : detail,
        protocolVersion: null,
        agentInfo: null,
      });
    }
  }

  private handleProcessExit(reason: string): void {
    const child = this.child;
    this.child = null;
    if (this.lines) {
      this.lines.close();
      this.lines = null;
    }
    if (child) {
      child.stdin.removeAllListeners("error");
      child.removeAllListeners();
    }

    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(this.stopping ? "ACP stopped" : reason));
      this.pending.delete(id);
    }
    for (const [requestId] of this.pendingPermissions) {
      this.pendingPermissions.delete(requestId);
      this.emit("permission-done", requestId);
    }

    if (this.stopping) {
      this.setStatus({ state: "stopped", error: null, protocolVersion: null, agentInfo: null });
    } else if (isUnsupportedAcpMessage(reason)) {
      this.setStatus({
        state: "unavailable",
        available: false,
        error: "Installed Hermes version doesn’t support ACP yet.",
        protocolVersion: null,
        agentInfo: null,
      });
    } else if (this.currentStatus.state !== "unavailable") {
      this.setStatus({
        state: "error",
        error: reason,
        protocolVersion: null,
        agentInfo: null,
      });
    }
  }

  private handleLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const id = msg.id as number | string | undefined;
    const method = typeof msg.method === "string" ? msg.method : null;

    if (id !== undefined && method) {
      this.handleServerRequest(id, method, (msg.params as Record<string, unknown>) ?? {});
      return;
    }
    if (method) {
      if (method === "session/update" && msg.params && typeof msg.params === "object") {
        const params = msg.params as Record<string, unknown>;
        if (typeof params.sessionId === "string" && params.update && typeof params.update === "object") {
          this.emit("update", {
            sessionId: params.sessionId,
            update: params.update as Record<string, unknown>,
          } satisfies AcpUpdateNotification);
        }
      }
      return;
    }
    if (id !== undefined) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === "object") {
        const err = msg.error as { message?: string; code?: number };
        pending.reject(new Error(err.message || `ACP error (${err.code ?? "unknown"})`));
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  private handleServerRequest(
    rpcId: number | string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (method === "session/request_permission") {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      const toolCall = (params.toolCall && typeof params.toolCall === "object"
        ? params.toolCall
        : {}) as AcpPermissionRequest["toolCall"];
      const options = Array.isArray(params.options)
        ? (params.options as AcpPermissionOption[])
        : [];
      const requestId = `acp-perm-${this.nextPermSeq++}`;
      this.pendingPermissions.set(requestId, { rpcId, sessionId });
      this.emit("permission", {
        requestId,
        sessionId,
        toolCall,
        options,
      } satisfies AcpPermissionRequest);
      return;
    }
    // Respond cleanly to unsupported optional server calls so ACP never hangs.
    try {
      this.writeMessage({
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32601, message: `Unsupported client method: ${method}` },
      });
    } catch { /* child already closed */ }
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.child || this.child.killed || this.child.stdin.destroyed || this.child.stdin.writableEnded || !this.child.stdin.writable) {
      throw new Error("Hermes ACP stdin is not writable");
    }
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | null,
    onTimeout?: () => void,
  ): Promise<unknown> {
    if (!this.child || this.child.killed || !this.child.stdin.writable) {
      return Promise.reject(new Error("Hermes ACP isn’t running"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === null
        ? null
        : setTimeout(() => {
            this.pending.delete(id);
            if (onTimeout) {
              try {
                onTimeout();
              } catch { /* ignore */ }
            }
            reject(new Error(`Hermes ACP request "${method}" timed out`));
          }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async ensureReadyForSession(): Promise<void> {
    const st = await this.ensureStarted();
    if (st.state !== "ready") {
      throw new Error(st.error || "Hermes ACP isn’t available");
    }
  }

  /** List existing ACP sessions (optionally filtered by canonical cwd). */
  async listSessions(cwd?: string, cursor?: string): Promise<{
    sessions: AcpSessionInfo[];
    nextCursor?: string;
  }> {
    await this.ensureReadyForSession();
    const params: Record<string, unknown> = {};
    if (cwd) params.cwd = cwd;
    if (cursor) params.cursor = cursor;
    const res = (await this.sendRequest("session/list", params, this.requestTimeoutMs)) as {
      sessions?: AcpSessionInfo[];
      nextCursor?: string;
    };
    return {
      sessions: Array.isArray(res?.sessions) ? res.sessions : [],
      nextCursor: res?.nextCursor,
    };
  }

  /** Create a new Sunday ACP session inside `cwd` (`mcpServers: []` keeps Sunday's MCP tools). */
  async newSession(cwd: string): Promise<AcpSessionState> {
    await this.ensureReadyForSession();
    const targetCwd = ensureExistingDir(cwd);
    const res = (await this.sendRequest(
      "session/new",
      { cwd: targetCwd, mcpServers: [] },
      this.requestTimeoutMs,
    )) as AcpSessionState;
    return res;
  }

  /** Load an existing Sunday ACP session (replays history via `session/update`). */
  async loadSession(sessionId: string, cwd: string): Promise<AcpSessionState | null> {
    await this.ensureReadyForSession();
    const targetCwd = ensureExistingDir(cwd);
    const res = (await this.sendRequest(
      "session/load",
      { sessionId, cwd: targetCwd, mcpServers: [] },
      this.requestTimeoutMs,
    )) as AcpSessionState | null;
    return res;
  }

  /** Send a prompt turn to an open ACP session; updates arrive via `"update"` events. */
  async prompt(
    sessionId: string,
    prompt: AcpContentBlock[],
  ): Promise<{ stopReason?: string; usage?: Record<string, unknown> }> {
    await this.ensureReadyForSession();
    const res = (await this.sendRequest(
      "session/prompt",
      { sessionId, prompt },
      this.promptTimeoutMs,
      () => this.cancel(sessionId),
    )) as { stopReason?: string; usage?: Record<string, unknown> };
    return res ?? {};
  }

  /** Interrupt the active turn on `sessionId`. */
  cancel(sessionId: string): void {
    if (!this.child || this.child.killed || !this.child.stdin.writable) return;
    try {
      this.writeMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    } catch { /* ignore post-exit cancel writes */ }
  }

  /** Switch model for an ACP session. */
  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.ensureReadyForSession();
    await this.sendRequest("session/set_model", { sessionId, modelId }, this.requestTimeoutMs);
  }

  /** Switch approval/interaction mode (`default`, `accept_edits`, `dont_ask`). */
  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.ensureReadyForSession();
    await this.sendRequest("session/set_mode", { sessionId, modeId }, this.requestTimeoutMs);
  }

  /** Reply to an inline ACP permission card (`optionId` or `null` to cancel). */
  answerPermission(requestId: string, optionId: string | null): boolean {
    const entry = this.pendingPermissions.get(requestId);
    if (!entry) return false;
    this.pendingPermissions.delete(requestId);
    this.emit("permission-done", requestId);
    const outcome = optionId
      ? { outcome: "selected", optionId }
      : { outcome: "cancelled" };
    this.writeMessage({
      jsonrpc: "2.0",
      id: entry.rpcId,
      result: { outcome },
    });
    return true;
  }

  private stopChild(): void {
    const child = this.child;
    this.child = null;
    if (this.lines) {
      this.lines.close();
      this.lines = null;
    }
    if (!child) return;
    try {
      child.stdin.end();
    } catch { /* ignore */ }
    if (!child.killed) {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (!child.killed) {
          try {
            child.kill("SIGKILL");
          } catch { /* ignore */ }
        }
      }, 1500);
      killTimer.unref();
    }
  }

  stop(): void {
    this.stopping = true;
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error("ACP stopped"));
      this.pending.delete(id);
    }
    for (const [requestId] of this.pendingPermissions) {
      this.pendingPermissions.delete(requestId);
      this.emit("permission-done", requestId);
    }
    this.stopChild();
    this.setStatus({ state: "stopped", error: null, protocolVersion: null, agentInfo: null });
  }
}

function ensureExistingDir(cwd: string): string {
  try {
    if (cwd && fs.statSync(cwd).isDirectory()) return cwd;
  } catch { /* fall through */ }
  const fallback = path.join(os.homedir(), ".hermes", "profiles", "sunday");
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}
