// Updater IPC security: handlers require trusted UI windows, and update
// broadcasts never reach non-UI windows (popouts, hidden capture pages).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const Module = require('node:module');

function loadUpdaterWithMocks({ packaged = false, version = '0.4.1' } = {}) {
  const registered = new Map();
  const rawIpcHandlers = [];
  const listeners = new Map();
  const autoUpdaterCalls = [];

  const fakeAutoUpdater = {
    autoDownload: true,
    autoInstallOnAppQuit: false,
    on: (event, fn) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    emit(event, payload) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    checkForUpdates: async () => { autoUpdaterCalls.push('check'); },
    downloadUpdate: async () => { autoUpdaterCalls.push('download'); },
    quitAndInstall: () => { autoUpdaterCalls.push('install'); },
  };

  const fakeBrowserWindow = {
    getAllWindows: () => {
      throw new Error('registerUpdater must not broadcast via BrowserWindow.getAllWindows()');
    },
  };

  const fakeElectron = {
    app: { getVersion: () => version, isPackaged: packaged },
    BrowserWindow: fakeBrowserWindow,
    ipcMain: {
      handle: (ch) => {
        rawIpcHandlers.push(ch);
        throw new Error(`raw ipcMain.handle called for ${ch}`);
      },
    },
  };

  const updaterPath = require.resolve('../dist/electron/updater');
  delete require.cache[updaterPath];
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    if (request === 'electron-updater') return { autoUpdater: fakeAutoUpdater };
    return origLoad.call(this, request, parent, isMain);
  };
  let mod;
  try {
    mod = require(updaterPath);
  } finally {
    Module._load = origLoad;
  }
  return { mod, registered, rawIpcHandlers, fakeAutoUpdater, autoUpdaterCalls };
}

function fakeWindow(id) {
  const sent = [];
  return {
    id,
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    webContents: {
      mainFrame: { id: `frame-${id}` },
      sent,
      send: (channel, payload) => sent.push({ channel, payload }),
    },
  };
}

test('registerUpdater registers all channels via host.handle with sender checks and filters broadcasts', async () => {
  const { mod, rawIpcHandlers, fakeAutoUpdater, autoUpdaterCalls } = loadUpdaterWithMocks({
    packaged: true,
    version: '1.2.3',
  });

  const mainWin = fakeWindow('main');
  const panelWin = fakeWindow('panel');
  const popoutWin = fakeWindow('popout');
  const destroyedWin = fakeWindow('destroyed');
  destroyedWin.destroyed = true;

  const handlers = new Map();
  const host = {
    handle: (channel, listener) => {
      handlers.set(channel, (event, ...args) => {
        const ours = [mainWin, panelWin].some((w) => !w.isDestroyed() && event.sender === w.webContents);
        if (!ours || event.senderFrame !== event.sender.mainFrame) {
          throw new Error('only OpenAgora\'s own windows can do this');
        }
        return listener(event, ...args);
      });
    },
    windows: () => [mainWin, panelWin, destroyedWin],
  };

  mod.registerUpdater(host);
  assert.deepEqual(rawIpcHandlers, []);
  assert.deepEqual([...handlers.keys()].sort(), [
    'update-check',
    'update-download',
    'update-install',
    'update-state',
  ]);

  // Untrusted popout window and subframe are rejected on every updater channel.
  const badSender = { sender: popoutWin.webContents, senderFrame: popoutWin.webContents.mainFrame };
  const badSubframe = { sender: mainWin.webContents, senderFrame: { id: 'subframe' } };
  for (const ch of ['update-state', 'update-check', 'update-download', 'update-install']) {
    assert.throws(() => handlers.get(ch)(badSender), /only OpenAgora's own windows/);
    assert.throws(() => handlers.get(ch)(badSubframe), /only OpenAgora's own windows/);
  }

  // Trusted window can query state and drive check/download/install.
  const goodSender = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
  assert.deepEqual(handlers.get('update-state')(goodSender), { kind: 'idle', current: '1.2.3' });

  fakeAutoUpdater.emit('update-available', { version: '1.3.0' });
  assert.equal(popoutWin.webContents.sent.length, 0);
  assert.equal(destroyedWin.webContents.sent.length, 0);
  assert.deepEqual(mainWin.webContents.sent.at(-1), {
    channel: 'update-state',
    payload: { kind: 'available', current: '1.2.3', version: '1.3.0' },
  });
  assert.deepEqual(panelWin.webContents.sent.at(-1), {
    channel: 'update-state',
    payload: { kind: 'available', current: '1.2.3', version: '1.3.0' },
  });

  handlers.get('update-check')(goodSender);
  handlers.get('update-download')(goodSender);
  fakeAutoUpdater.emit('update-downloaded', { version: '1.3.0' });
  handlers.get('update-install')(goodSender);
  assert.deepEqual(autoUpdaterCalls, ['check', 'check', 'download', 'install']);
});

test('registerUpdater registers update-state via host.handle when unsupported', () => {
  const { mod, rawIpcHandlers } = loadUpdaterWithMocks({ packaged: false, version: '0.4.1' });
  const handlers = new Map();
  mod.registerUpdater({
    handle: (ch, fn) => handlers.set(ch, fn),
    windows: () => [],
  });
  assert.deepEqual(rawIpcHandlers, []);
  assert.deepEqual([...handlers.keys()], ['update-state']);
  assert.deepEqual(handlers.get('update-state')({}), { kind: 'unsupported', current: '0.4.1' });
});
