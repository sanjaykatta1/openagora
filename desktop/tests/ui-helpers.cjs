// Shared by the UI tests: launches the built app in an isolated profile and
// replaces the engine with an in-memory fake, so nothing is installed and no
// network or account is needed. Preferences IPC stays real.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron: electron } = require('playwright-core');

/** A stand-in for Hermes's dashboard: answers every page and logs the request. */
async function fakeDashboard() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><title>Hermes</title><h1>Fake Hermes dashboard</h1><p>${req.url.replace(/[<>&]/g, '')}</p>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, requests, close: () => server.close() };
}

/** A stand-in for the engine service (`openagora serve`) that the window
 *  connects to: the test plays the engine's side of the conversation. */
async function fakeDaemon() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-daemon-'));
  const address = process.platform === 'win32'
    ? `\\\\.\\pipe\\openagora-test-${process.pid}-${Date.now()}`
    : path.join(dir, 'engine.sock');
  const sockets = [];
  const received = [];
  const hellos = [];
  /** The engine's side of the window's requests: method → (params) => result. */
  const handlers = new Map();
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.hello) { sockets.push(socket); hellos.push(message.hello); continue; }
        received.push(message);
        const handler = message.method && message.id !== undefined ? handlers.get(message.method) : null;
        if (handler) {
          Promise.resolve().then(() => handler(message.params ?? {})).then(
            (result) => socket.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n'),
            (error) => socket.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: String(error.message ?? error) } }) + '\n'),
          );
        }
      }
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(address, resolve));
  let asked = 0;
  const api = {
    address,
    connected: () => sockets.length > 0,
    /** What the window said about itself when it connected, newest last. */
    hellos,
    /** Everything the window sent besides its hellos. */
    received,
    /** Answers the window's requests for `method`. */
    handle: (method, handler) => handlers.set(method, handler),
    send: (message) => sockets.at(-1).write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'),
    /** Asks the window something, as the engine does, and waits for the whole reply. */
    ask: async (method, params, timeout = 30000) => {
      const id = `engine-${++asked}`;
      api.send({ id, method, params });
      await waitFor(() => received.some((m) => m.id === id), `the window's answer to ${method}`, timeout);
      return received.find((m) => m.id === id);
    },
    /** The window's reply to request `id`, once it arrives. */
    reply: async (id) => {
      await waitFor(() => received.some((m) => m.id === id), `the window's answer to ${id}`, 30000);
      return received.find((m) => m.id === id);
    },
    close: () => { for (const s of sockets) s.destroy(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
  return api;
}

/** Where Hermes and Sunday stand in the fake engine. */
function freshFakeState(overrides = {}) {
  return {
    present: false, installed: false, adopted: false, clean: false, version: '0.21.6',
    setup: 'unknown', running: false, dashboardUrl: null, pid: null, connected: false,
    extraApps: [], calls: [], grants: [], never: [], agents: [], connections: [], audit: [],
    projects: [], deskItems: [], acpAvailable: true, acpSessions: [],
    background: { on: false, paused: false, keep_days: 7, captures: 0, bytes: 0 },
    memory: {
      provider: null, digest: false, sessions: [],
      wiki: {
        installed: false, enabled: false, needs: '0.21.6', route: '/memory-wiki',
        enable_commands: ['hermes -p sunday plugins install hermes-memory-wiki --enable --yes-deps'],
        disable_commands: ['hermes -p sunday plugins disable memory-wiki'],
      },
      providers: [{ id: 'holographic', name: 'Holographic', needs: '0.21.5', commands: [
        'hermes -p sunday plugins install holographic --enable --yes-deps', 'hermes -p sunday memory setup holographic',
      ] }],
    },
    ...overrides,
  };
}

async function launch({ directory, fake, daemon }) {
  // Never start a real engine service from a test: talk to a stand-in.
  const ownDaemon = daemon ? null : await fakeDaemon();
  const app = await electron.launch({
    args: ['.', `--user-data-dir=${directory}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, OPENAGORA_TEST: '1', OPENAGORA_DAEMON_ADDRESS: (daemon ?? ownDaemon).address },
  });
  if (ownDaemon) app.on('close', () => ownDaemon.close());
  assert.equal(fs.realpathSync(await app.evaluate(({ app }) => app.getPath('userData'))), fs.realpathSync(directory));
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // The first page may already be asking the engine: leave it before the
  // fake takes over, so the fake's state is only ever used by the page under
  // test (a question the first page asked could use up a planned failure).
  const index = pathToFileURL(path.resolve(__dirname, '..', 'dist', 'renderer', 'index.html')).href;
  await page.waitForURL(index);
  await page.goto('about:blank');
  if (fake) await installFakeEngine(app, fake);
  await page.goto(index);
  return { app, page, errors };
}

/** Swaps the engine-backed IPC handlers for a fake that keeps its state in
 *  globalThis.fake inside the main process. */
async function installFakeEngine(app, state) {
  await app.evaluate(({ ipcMain, BrowserWindow }, initial) => {
    globalThis.fake = initial;
    const f = () => globalThis.fake;
    const listing = () => ({
      id: 'hermes', name: 'Hermes', summary: 'Powers Sunday', category: 'agents',
      homepage: 'https://hermes-agent.nousresearch.com', source: 'https://github.com/NousResearch/hermes-agent',
      license: 'MIT', platforms: ['macos', 'linux', 'windows'], available: true, role: 'agent', profile: 'sunday',
      ui: 'web', steps: [{ download: null, run: 'curl … | bash' }], permissions: [],
      installed: f().installed, adopted: f().adopted, present: f().present,
      status: f().running ? 'running' : f().installed ? 'stopped' : 'not-installed',
      pid: f().running ? f().pid : null, url: f().running ? f().dashboardUrl : null, home_url: f().running ? f().dashboardUrl : null,
    });
    const ok = { ok: true, stdout: '', stderr: '' };
    const semverOk = (v, min) => {
      const parse = (s) => {
        const noBuild = String(s).split('+')[0];
        const dash = noBuild.indexOf('-');
        const coreStr = dash >= 0 ? noBuild.slice(0, dash) : noBuild;
        const pre = dash >= 0 ? noBuild.slice(dash + 1) : null;
        if (pre !== null && (!pre || pre.split('.').some((p) => !p))) return null;
        const core = coreStr.split('.');
        if (core.length !== 3) return null;
        const nums = core.map((n) => (/^\d+$/.test(n) ? Number(n) : NaN));
        return nums.every(Number.isFinite) ? { nums, pre } : null;
      };
      const cmpPre = (a, b) => {
        const ap = a.split('.');
        const bp = b.split('.');
        for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
          if (i >= ap.length) return -1;
          if (i >= bp.length) return 1;
          const an = /^\d+$/.test(ap[i]);
          const bn = /^\d+$/.test(bp[i]);
          if (an && bn && Number(ap[i]) !== Number(bp[i])) return Number(ap[i]) - Number(bp[i]);
          if (an !== bn) return an ? -1 : 1;
          if (ap[i] !== bp[i]) return ap[i] < bp[i] ? -1 : 1;
        }
        return 0;
      };
      const a = parse(v);
      const b = parse(min);
      if (!a || !b) return null;
      for (let i = 0; i < 3; i++) {
        if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i];
      }
      if (a.pre === null && b.pre === null) return true;
      if (a.pre === null) return true;
      if (b.pre === null) return false;
      return cmpPre(a.pre, b.pre) >= 0;
    };
    const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, fn); };
    handle('catalog', () => [listing(), ...f().extraApps]);
    handle('sunday-status', () => ({
      id: 'hermes', name: 'Hermes', profile: 'sunday',
      hermes: f().present ? '/home/test/.local/bin/hermes' : null,
      installed: f().installed, adopted: f().adopted, ask_how_to_start: !(f().installed && f().clean),
      version: f().present ? f().version : null, min_version: '0.21.3',
      version_ok: f().present ? semverOk(f().version, '0.21.3') : null,
      setup: f().present ? f().setup : 'unknown',
      profile_dir: f().setup === 'missing' ? null : '/home/test/.hermes/profiles/sunday',
      connected: f().connected,
      dashboard: f().running ? 'running' : 'stopped', url: f().running ? f().dashboardUrl : null, pid: f().running ? f().pid : null,
      gateway: f().running ? { running: false, state: 'stopped', platforms: {} } : null,
    }));
    handle('install', (_e, id) => {
      f().calls.push(['install', id]);
      f().adopted = f().present;
      f().clean = !f().present;
      f().installed = true; f().present = true;
      if (f().setup === 'unknown') f().setup = 'missing';
      return ok;
    });
    handle('sunday-setup', (_e, choice) => {
      f().calls.push(['sunday-setup', choice]);
      if (f().setupFailures > 0) { f().setupFailures--; return { ok: false, stdout: '', stderr: 'Temporary profile creation failure' }; }
      if (!f().installed) { f().installed = true; f().adopted = true; }
      f().setup = 'ready';
      return ok;
    });
    handle('start', (_e, id) => {
      f().calls.push(['start', id]);
      if (f().setup !== 'ready') return { ok: false, stdout: '', stderr: "Sunday isn't set up yet." };
      f().running = true; f().pid = (f().pid ?? 1000) + 1;
      return ok;
    });
    handle('stop', (_e, id) => { f().calls.push(['stop', id]); f().running = false; return ok; });
    handle('update-app', (_e, id) => { f().calls.push(['update-app', id]); f().version = '1.0.0'; return ok; });
    const rescanDashboard = async () => {
      if (!f().running || !f().dashboardUrl) return;
      const endpoint = new URL('/api/dashboard/plugins/rescan', f().dashboardUrl);
      endpoint.searchParams.set('profile', 'sunday');
      await fetch(endpoint).catch(() => {});
    };
    handle('sunday-rescan-plugins', async () => {
      f().calls.push(['sunday-rescan-plugins']);
      await rescanDashboard();
    });
    handle('uninstall', (_e, id) => {
      f().calls.push(['uninstall', id]);
      f().installed = false; f().adopted = false; f().running = false; f().setup = 'missing';
      return ok;
    });
    handle('sunday-connect', () => { f().calls.push(['sunday-connect']); f().connected = true; return ok; });
    handle('sunday-disconnect', () => { f().calls.push(['sunday-disconnect']); f().connected = false; return ok; });
    handle('broker-state', () => ({
      grants: f().grants,
      never: { built_in: [{ name: '1Password', apps: ['1Password'] }, { name: 'Private browser windows', titles: ['Incognito'] }], user: f().never },
    }));
    handle('broker-revoke', (_e, app) => { f().calls.push(['broker-revoke', app]); f().grants = f().grants.filter((g) => g.source !== app); return ok; });
    handle('never-add', (_e, rule) => {
      f().calls.push(['never-add', rule]);
      f().never.push({ name: rule.name, apps: rule.app ? [rule.app] : [], titles: rule.title ? [rule.title] : [] });
      return ok;
    });
    handle('never-remove', (_e, name) => { f().calls.push(['never-remove', name]); f().never = f().never.filter((r) => r.name !== name); return ok; });
    handle('coding-agents', () => ({ agents: f().agents, connections: f().connections }));
    handle('agent-setup', (_e, id) => {
      f().calls.push(['agent-setup', id]);
      f().agents = f().agents.map((a) => (a.id === id ? { ...a, set_up: true } : a));
      return ok;
    });
    handle('agent-remove', (_e, id) => {
      f().calls.push(['agent-remove', id]);
      f().agents = f().agents.map((a) => (a.id === id ? { ...a, set_up: false } : a));
      return ok;
    });
    handle('app-connect', (_e, app) => {
      f().calls.push(['app-connect', app]);
      f().connections = [{ app, connected_at: 1, expires_at: 0, usable: true, can_act: true, scope: 'orchestration:read orchestration:operate' }];
      return { app, connected: true, can_act: true };
    });
    handle('app-disconnect', (_e, app) => {
      f().calls.push(['app-disconnect', app]);
      f().connections = f().connections.filter((c) => c.app !== app);
      return ok;
    });
    handle('audit-log', () => f().audit);
    handle('background-status', () => f().background);
    handle('background-turn', (_e, on) => {
      f().calls.push(['background-turn', on]);
      const { paused_until: _gone, ...rest } = f().background;
      f().background = { ...rest, on, paused: false };
      return ok;
    });
    handle('background-pause', (_e, minutes) => {
      f().calls.push(['background-pause', minutes]);
      const until = minutes === null ? 9223372036854775807 : Math.floor(Date.now() / 1000) + minutes * 60;
      f().background = { ...f().background, paused: true, paused_until: until };
      return ok;
    });
    handle('background-resume', () => {
      f().calls.push(['background-resume']);
      const { paused_until: _gone, ...rest } = f().background;
      f().background = { ...rest, paused: false };
      return ok;
    });
    handle('background-clear', () => { f().calls.push(['background-clear']); f().background = { ...f().background, captures: 0, bytes: 0 }; return ok; });
    handle('background-keep', (_e, days) => { f().calls.push(['background-keep', days]); f().background = { ...f().background, keep_days: days }; return ok; });
    handle('memory-state', () => f().memory);
    handle('memory-use', (_e, provider) => { f().calls.push(['memory-use', provider]); f().memory.provider = provider; return ok; });
    handle('memory-off', () => { f().calls.push(['memory-off']); f().memory.provider = null; return ok; });
    handle('memory-wiki', async (_e, on) => {
      f().calls.push(['memory-wiki', on]);
      const wiki = f().memory.wiki;
      wiki.installed = true;
      wiki.enabled = on;
      wiki.enable_commands = ['hermes -p sunday plugins enable memory-wiki'];
      await rescanDashboard();
      return ok;
    });
    handle('memory-digest', (_e, on) => {
      f().calls.push(['memory-digest', on]);
      f().memory.digest = on;
      if (on) f().memory.sessions = f().memory.sessions.map((s) => ({ ...s, always: true }));
      return ok;
    });
    handle('sessions-revoke', (_e, agent) => {
      f().calls.push(['sessions-revoke', agent]);
      f().memory.sessions = f().memory.sessions.map((s) => (s.agent === agent ? { ...s, always: false } : s));
      return ok;
    });
    handle('launch-agent', (_e, id, action) => { f().calls.push(['launch-agent', id, action]); });

    const broadcast = (channel, ...args) => {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send(channel, ...args);
      }
    };
    const acpState = () => (f().acpAvailable
      ? { state: 'ready', available: true, error: null, protocolVersion: 1, agentInfo: { name: 'hermes-agent', version: f().version } }
      : { state: 'unavailable', available: false, error: 'Hermes ACP unavailable in test', protocolVersion: null, agentInfo: null });
    handle('projects-list', () => ({ projects: f().projects }));
    handle('projects-add', (_e, targetPath, name) => {
      const p = targetPath || f().pickProjectPath;
      if (!p) return { canceled: true };
      const baseName = String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'project';
      const proj = {
        id: (name || baseName).toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        name: name || baseName,
        root: p, pinned: true, exists: true, branch: 'main', worktrees: [],
        sources: ['pinned'], session_count: 2, last_activity: 1760000000,
      };
      f().projects = [proj, ...f().projects.filter((x) => x.root !== p)];
      f().calls.push(['projects-add', p]);
      broadcast('projects-changed');
      return { project: proj };
    });
    handle('projects-remove', (_e, id) => {
      f().calls.push(['projects-remove', id]);
      f().projects = f().projects.filter((p) => p.id !== id);
      broadcast('projects-changed');
      return { removed: true };
    });
    handle('projects-brief', (_e, id) => {
      const proj = f().projects.find((p) => p.id === id) ?? f().projects[0];
      return { brief: { project: proj, dirty_files: [' M src/app.ts'], recent_commits: [{ sha: 'deadbeef1234', author_ts: 1760000000, subject: 'Initial commit' }], docs: [], recent_sessions: [] } };
    });
    handle('projects-search', (_e, query) => {
      const q = String(query || '').toLowerCase();
      const hits = f().projectSearchHits;
      if (hits && q) {
        return {
          results: {
            query,
            sessions: (hits.sessions || []).filter((s) => JSON.stringify(s).toLowerCase().includes(q)),
            commits: (hits.commits || []).filter((c) => JSON.stringify(c).toLowerCase().includes(q)),
          },
        };
      }
      return { results: { query, sessions: [], commits: [] } };
    });
    handle('desk-list', () => ({ items: f().deskItems }));
    handle('desk-remove', (_e, id) => {
      f().calls.push(['desk-remove', id]);
      f().deskItems = f().deskItems.filter((i) => i.id !== id);
      broadcast('desk-changed');
      return { removed: true };
    });
    handle('acp-status', () => acpState());
    handle('acp-start', () => { broadcast('acp-status', acpState()); return acpState(); });
    handle('acp-global-cwd', () => '/tmp/openagora-all-projects');
    handle('acp-list-sessions', (_e, cwd) => ({ sessions: f().acpSessions.filter((s) => !cwd || s.cwd === cwd) }));
    handle('acp-new-session', (_e, cwd) => {
      const sessionId = `fake-acp-${(f().acpSessions.length || 0) + 1}`;
      const created = { sessionId, cwd: cwd || '/tmp/openagora-all-projects', title: 'New chat' };
      f().acpSessions.unshift(created);
      return {
        sessionId,
        models: { currentModelId: 'gpt-5', availableModels: [{ modelId: 'gpt-5', name: 'GPT-5' }] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept_edits', name: 'Accept Edits' }] },
      };
    });
    handle('acp-load-session', () => ({
      models: { currentModelId: 'gpt-5', availableModels: [{ modelId: 'gpt-5', name: 'GPT-5' }] },
      modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept_edits', name: 'Accept Edits' }] },
    }));
    handle('acp-prompt', async (_e, sessionId, prompt) => {
      f().calls.push(['acp-prompt', sessionId, prompt]);
      const reply = f().acpReply;
      if (reply && typeof reply === 'object') {
        if (reply.thought) {
          broadcast('acp-update', { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: reply.thought } } });
        }
        if (reply.toolCall) {
          broadcast('acp-update', { sessionId, update: { sessionUpdate: 'tool_call', ...reply.toolCall, status: 'in_progress' } });
          await new Promise((r) => setTimeout(r, 20));
          broadcast('acp-update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: reply.toolCall.toolCallId, status: 'completed' } });
        }
        if (reply.text) {
          broadcast('acp-update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.text } } });
        }
        return { stopReason: 'end_turn' };
      }
      broadcast('acp-update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fake ACP reply.' } } });
      return { stopReason: 'end_turn' };
    });
    handle('acp-cancel', (_e, sessionId) => { f().calls.push(['acp-cancel', sessionId]); });
    handle('acp-set-model', (_e, sessionId, modelId) => { f().calls.push(['acp-set-model', sessionId, modelId]); });
    handle('acp-set-mode', (_e, sessionId, modeId) => { f().calls.push(['acp-set-mode', sessionId, modeId]); });
    handle('acp-answer-permission', (_e, requestId, optionId) => {
      f().calls.push(['acp-answer-permission', requestId, optionId]);
      broadcast('acp-permission-done', requestId);
      return true;
    });
  }, state);
}

const fakeCalls = (app) => app.evaluate(() => globalThis.fake.calls);

function tempProfile(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function heading(page, text) {
  await page.getByRole('heading', { name: text, exact: true }).waitFor();
}

async function waitFor(check, what, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

module.exports = { fakeDashboard, fakeDaemon, freshFakeState, launch, fakeCalls, tempProfile, heading, waitFor };
