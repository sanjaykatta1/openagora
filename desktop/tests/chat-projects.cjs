// Multi-project sidebar, custom React ChatView over ACP, inline approvals,
// @ chips, Desk Tray removal, Split View with AppTab, Cmd+K Command Palette,
// and remembered Spotlight panel bounds.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  fakeDaemon,
  fakeDashboard,
  freshFakeState,
  launch,
  fakeCalls,
  tempProfile,
  waitFor,
} = require('./ui-helpers.cjs');

let session;
let daemon;
let dashboard;
const directory = tempProfile('openagora-chat-projects-');
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const tabs = (app) => app.evaluate(() => globalThis.openagoraTest.tabs());
const press = (app) => app.evaluate(() => globalThis.openagoraTest.pressShortcut());
const panelVisible = (app) => app.evaluate(() => globalThis.openagoraTest.panel()?.isVisible() ?? false);

async function panelPage(app) {
  let found = null;
  await waitFor(() => (found = app.windows().find((w) => w.url().endsWith('#panel'))), 'Sunday panel');
  await found.waitForLoadState('domcontentloaded');
  return found;
}

async function run() {
  dashboard = await fakeDashboard();
  daemon = await fakeDaemon();
  fs.writeFileSync(
    path.join(directory, 'personal-agent.json'),
    JSON.stringify({ version: 1, completed: true, selectedAgent: 'hermes' }),
  );
  const t3App = {
    id: 't3code',
    name: 'T3 Code',
    summary: 'Coding workspace',
    category: 'coding',
    homepage: 'https://example.com',
    source: 'https://github.com/example/t3code',
    license: 'MIT',
    platforms: ['macos', 'linux', 'windows'],
    available: true,
    role: 'app',
    profile: null,
    ui: 'web',
    steps: [],
    permissions: [],
    installed: true,
    adopted: false,
    present: true,
    status: 'running',
    pid: 88,
    url: `${dashboard.url}t3`,
    home_url: `${dashboard.url}t3`,
  };

  session = await launch({
    directory,
    daemon,
    fake: freshFakeState({
      present: true,
      installed: true,
      clean: true,
      setup: 'ready',
      running: true,
      pid: 7,
      connected: true,
      dashboardUrl: dashboard.url,
      extraApps: [t3App],
      pickProjectPath: '/tmp/work/payments-api',
      projects: [
        {
          id: 'openagora',
          name: 'openagora',
          root: '/tmp/work/openagora',
          pinned: true,
          exists: true,
          branch: 'feat/chat',
          worktrees: ['/tmp/work/openagora-wt'],
          sources: ['pinned', 'claude-code', 'gemini-cli'],
          session_count: 5,
          last_activity: 1760000100,
        },
        {
          id: 'legacy-cli',
          name: 'legacy-cli',
          root: '/tmp/work/legacy-cli',
          pinned: false,
          exists: true,
          branch: 'main',
          worktrees: [],
          sources: ['codex'],
          session_count: 1,
          last_activity: 1760000010,
        },
      ],
      deskItems: [
        {
          id: 'd-screen-1',
          kind: 'screenshot',
          mime: 'image/png',
          source: { app: 'T3 Code' },
          created_at: 1760000000,
          expires_at: 1999999999,
          size: 120,
          name: null,
          preview_data_url: PNG,
        },
        {
          id: 'd-text-1',
          kind: 'text',
          mime: 'text/plain',
          source: { app: 'Clipboard' },
          created_at: 1760000001,
          expires_at: 1999999999,
          size: 20,
          name: 'error.log',
          preview_text: 'PANIC on auth line 42',
        },
      ],
      projectSearchHits: {
        sessions: [
          {
            agent: 'claude-code',
            session_id: 's-pkce',
            project_name: 'openagora',
            canonical_root: '/tmp/work/openagora',
            title: 'Fix pkce verifier padding',
            branch: 'feat/chat',
            updated_at: 1760000100,
            snippet: 'Fixed [pkce] challenge padding',
            touched_files: ['src/auth/pkce.rs'],
            errors: [],
          },
        ],
        commits: [],
      },
      acpReply: {
        thought: 'Inspecting project_brief first.',
        toolCall: {
          toolCallId: 'tc-brief',
          title: 'project_brief',
          kind: 'read',
          rawInput: { project: 'openagora' },
        },
        text: 'Checked **openagora** branch.\n\n```ts\nconst ok = true;\n```\n\n<script>alert(1)</script>',
      },
    }),
  });
  const { app, page } = session;
  await waitFor(() => daemon.connected(), 'window to connect');
  await page.locator('.chat-shell').waitFor();

  // 1. Sidebar: single New chat button, All Projects (no redundant Sunday button), pinned repos, Light/Dark mode toggle.
  await page.getByRole('button', { name: 'All Projects', exact: true }).waitFor();
  assert.equal(await page.locator('.sidebar').getByRole('button', { name: 'Sunday', exact: true }).count(), 0);
  await page.locator('.sidebar-new-chat').waitFor();
  assert.equal(await page.locator('.chat-header').getByRole('button', { name: /New chat/ }).count(), 0);
  assert.equal(await page.locator('.chat-header').getByLabel('Session').count(), 0);
  await page.locator('.composer-bar').getByLabel('Model', { exact: true }).waitFor();
  await page.locator('.composer-bar').getByLabel('Mode', { exact: true }).waitFor();
  const themeBtn = page.locator('.theme-toggle');
  await themeBtn.waitFor();
  const initialScheme = await page.evaluate(() => document.querySelector('meta[name="color-scheme"]')?.getAttribute('content'));
  await themeBtn.click();
  const toggledScheme = await page.evaluate(() => document.querySelector('meta[name="color-scheme"]')?.getAttribute('content'));
  assert.ok(toggledScheme === 'light' || toggledScheme === 'dark', `expected explicit light/dark scheme, got ${toggledScheme}`);
  assert.notEqual(toggledScheme, initialScheme);
  await themeBtn.click();
  await page.locator('.project-open').filter({ hasText: 'openagora' }).waitFor();
  await page.getByRole('button', { name: /Discovered \(1\)/ }).click();
  await page.locator('.project-open').filter({ hasText: 'legacy-cli' }).waitFor();

  await page.getByRole('button', { name: 'Add project', exact: true }).click();
  await page.locator('.project-open').filter({ hasText: 'payments-api' }).waitFor();
  assert.ok((await fakeCalls(app)).some((c) => c[0] === 'projects-add' && c[1] === '/tmp/work/payments-api'));

  // 2. Switch to openagora project chat -> check brief button + live Desk Tray + remove one item.
  await page.locator('.project-open').filter({ hasText: 'openagora' }).click();
  await page.locator('.chat-space-title').getByText('openagora').waitFor();
  await page.getByRole('button', { name: 'Brief', exact: true }).click();
  await page.locator('.project-brief-bar').getByText('Initial commit').waitFor();

  const deskTray = page.getByLabel('Desk items for Sunday');
  await deskTray.getByText('error.log').waitFor();
  await deskTray.getByRole('button', { name: 'Remove error.log from desk' }).click();
  await waitFor(async () => (await deskTray.getByText('error.log').count()) === 0, 'desk item removed');
  assert.deepEqual((await fakeCalls(app)).at(-1), ['desk-remove', 'd-text-1']);

  // 3. Composer @project/@agent/@screen chips + safe Markdown rendering (no <script> DOM injection).
  const composer = page.getByPlaceholder(/Message Sunday/);
  await composer.fill('Review @sc');
  await page.getByRole('option', { name: /@screen/ }).click();
  await page.locator('.composer-chips').getByText('@screen').waitFor();
  await composer.fill('Review auth with @opena');
  await page.getByRole('option', { name: /@openagora/ }).click();
  await composer.fill('Check latest commit');
  await composer.press('Enter');

  await page.locator('.md-codeblock').getByText('const ok = true;').waitFor();
  await page.getByRole('button', { name: /project_brief.*completed/ }).waitFor();
  assert.equal(await page.locator('script').filter({ hasText: 'alert(1)' }).count(), 0);

  const lastPromptCall = (await fakeCalls(app)).reverse().find((c) => c[0] === 'acp-prompt');
  assert.ok(lastPromptCall, 'prompt was sent');
  assert.match(lastPromptCall[2][0].text, /@screen/);
  assert.match(lastPromptCall[2][0].text, /@openagora/);

  // 4. Inline ACP permission card inside chat stream (session-scoped + safe Deny focus).
  const activeSessionId = lastPromptCall[1];
  await app.evaluate(({ BrowserWindow }, sid) => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().endsWith('#panel'));
    // Unrelated session permission must stay filtered out of the active session.
    win.webContents.send('acp-permission', {
      requestId: 'perm-other-session',
      sessionId: `${sid}-other`,
      toolCall: { toolCallId: 'tc-other', title: 'Other session op', kind: 'execute' },
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' },
      ],
    });
    win.webContents.send('acp-permission', {
      requestId: 'perm-test-1',
      sessionId: sid,
      toolCall: { toolCallId: 'tc-run', title: 'Run tests', kind: 'execute', rawInput: { command: 'cargo test' } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'allow_always', kind: 'allow_always', name: 'Allow always' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' },
      ],
    });
  }, activeSessionId);
  const permCard = page.getByRole('alertdialog', { name: 'Run tests' });
  await permCard.waitFor();
  assert.equal(await page.getByRole('alertdialog', { name: 'Other session op' }).count(), 0);
  // Safety check: initial focus lands on Deny, not Allow (even when optionId is reject_once).
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Deny');
  await permCard.getByRole('button', { name: 'Allow once' }).click();
  await permCard.waitFor({ state: 'detached' });
  assert.deepEqual((await fakeCalls(app)).at(-1), ['acp-answer-permission', 'perm-test-1', 'allow_once']);

  // 5. Split View (Sunday + T3 Code side-by-side) and Cmd+K Command Palette.
  daemon.send({ method: 'app/open', params: { id: 't3code' } });
  await page.getByRole('button', { name: 'T3 Code', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Split with Sunday' }).click();
  await page.locator('.workspace.split .chat-pane').waitFor();
  await waitFor(async () => {
    const t = await tabs(app);
    return t.some((x) => x.id === 't3code' && x.visible && x.bounds.x > 300);
  }, 'T3 Code placed on right half in Split View');

  // Cmd+K (or Ctrl+K on Linux/Windows) opens palette, surfaces live projects-search results, and covers WebContentsView.
  const combo = process.platform === 'darwin' ? 'Meta+K' : 'Control+K';
  await page.keyboard.press(combo);
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.waitFor();
  await waitFor(async () => !(await tabs(app))[0].visible, 'tab hidden under command palette');
  await page.getByLabel('Search commands').fill('pkce');
  await palette.getByRole('option', { name: /Fix pkce verifier padding/ }).waitFor();
  await page.getByLabel('Search commands').fill('All Projects');
  await page.keyboard.press('Enter');
  await palette.waitFor({ state: 'detached' });
  await page.locator('.chat-space-title').getByText('All Projects').waitFor();

  // Exit split cleanly.
  await page.getByRole('button', { name: 'Exit split' }).click();
  await waitFor(async () => !(await tabs(app))[0].visible, 'T3 tab hidden after exiting split');

  // ChatView stays mounted when switching away to Settings and back (preserving drafts).
  await page.getByPlaceholder(/Message Sunday/).fill('draft kept across tab switch');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
  await page.getByRole('button', { name: 'All Projects', exact: true }).click();
  assert.equal(await page.getByPlaceholder(/Message Sunday/).inputValue(), 'draft kept across tab switch');
  await page.getByPlaceholder(/Message Sunday/).fill('');

  // Approval card still renders in Hermes Web UI fallback mode without deadlocking.
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().endsWith('#panel'));
    win.webContents.send('acp-status', { state: 'error', available: true, error: 'temporary fallback test', protocolVersion: null, agentInfo: null });
  });
  await page.getByRole('button', { name: 'Open Hermes Chat', exact: true }).click();
  await page.locator('.chat-pane .webview-wrap').waitFor();
  daemon.send({
    id: 'ask-fallback',
    method: 'confirm/ask',
    params: {
      client: 'sunday',
      title: 'Let Sunday see Notes?',
      message: 'Sunday asks to see Notes.',
      choices: [{ id: 'once', label: 'Allow once' }, { id: 'always', label: 'Always allow' }],
    },
  });
  const fallbackDialog = page.getByRole('alertdialog', { name: 'Let Sunday see Notes?' });
  await fallbackDialog.waitFor();
  await fallbackDialog.getByRole('button', { name: /Don.?t allow/ }).click();
  assert.deepEqual((await daemon.reply('ask-fallback')).result, { allowed: false });
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().endsWith('#panel'));
    win.webContents.send('acp-status', { state: 'ready', available: true, error: null, protocolVersion: 1, agentInfo: { name: 'hermes-agent' } });
  });
  await page.getByRole('button', { name: 'Use Native Chat', exact: true }).click();
  await page.getByPlaceholder(/Message Sunday/).waitFor();

  // 6. Spotlight panel remembers bounds across hides.
  daemon.handle('shortcut/pressed', () => ({ target: null, verdict: 'unknown', unknown: null, pick: false, item: null, error: null }));
  await press(app);
  const panel = await panelPage(app);
  await panel.getByPlaceholder(/Message Sunday/).waitFor();
  await waitFor(() => panelVisible(app), 'panel visible');

  // Wait past the initial programmatic-move guard window, then move & resize panel cleanly.
  await new Promise((r) => setTimeout(r, 320));
  const targetBounds = { x: 140, y: 90, width: 490, height: 610 };
  await app.evaluate((_, b) => {
    globalThis.openagoraTest.panel().setBounds(b);
  }, targetBounds);
  const settingsFile = path.join(directory, 'desktop-settings.json');
  await waitFor(() => {
    if (!fs.existsSync(settingsFile)) return false;
    const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    return saved.panelBounds?.width === 490 && saved.panelBounds?.height === 610;
  }, 'panel bounds persisted to desktop-settings.json');

  await panel.keyboard.press('Escape');
  await waitFor(async () => !(await panelVisible(app)), 'panel hidden');
  await press(app);
  const restored = await app.evaluate(() => globalThis.openagoraTest.panel().getBounds());
  assert.equal(restored.width, 490);
  assert.equal(restored.height, 610);

  assert.deepEqual(session.errors, []);
  console.log('Chat & Projects UI passed: sidebar projects, ACP streaming/fallback, inline permissions, @ chips, Desk Tray remove, Split View, Cmd+K palette, and Panel bounds.');
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (session) await session.app.close().catch(() => {});
    if (daemon) daemon.close();
    if (dashboard) dashboard.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
