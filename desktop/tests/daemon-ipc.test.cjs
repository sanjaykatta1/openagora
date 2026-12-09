// Daemon-first EngineLink protocol: capability negotiation, push events, and
// safe fallback when connecting to a daemon without capability announcements.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EngineLink } = require('../dist/electron/engine-link');

async function startSocketServer(onClient) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openagora-ipc-test-'));
  const address = process.platform === 'win32'
    ? `\\\\.\\pipe\\openagora-test-${process.pid}-${Date.now()}`
    : path.join(dir, 'daemon.sock');
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) onClient(socket, JSON.parse(line));
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(address, resolve));
  return {
    address,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function baseEvents(overrides = {}) {
  return {
    confirm: async () => ({ allowed: false }),
    openApp: () => {},
    openApproval: async () => {},
    capture: async () => { throw new Error('unused'); },
    readText: async () => ({ title: '', text: '' }),
    writeClipboard: async () => {},
    openUrl: async () => {},
    backgroundState: () => {},
    hello: () => ({}),
    connected: () => {},
    ...overrides,
  };
}

test('EngineLink negotiates capabilities and receives push notifications', async () => {
  let hellos = 0;
  let capSeen;
  let catalogPushes = 0;
  let sundayPushes = 0;
  let bgPushes = 0;
  const progressEvents = [];

  const srv = await startSocketServer((socket, msg) => {
    if (msg.hello) {
      hellos++;
      assert.equal(msg.hello.capabilities, true);
      socket.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'daemon/capabilities',
        params: { methods: ['catalog/list', 'settings/snapshot'] },
      }) + '\n');
      return;
    }
    if (msg.method === 'catalog/list') {
      socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: [{ id: 'notes' }] }) + '\n');
      socket.write(JSON.stringify({ jsonrpc: '2.0', method: 'catalog/changed', params: {} }) + '\n');
      socket.write(JSON.stringify({ jsonrpc: '2.0', method: 'sunday/changed', params: {} }) + '\n');
      socket.write(JSON.stringify({ jsonrpc: '2.0', method: 'background/changed', params: {} }) + '\n');
      socket.write(JSON.stringify({ jsonrpc: '2.0', method: 'app/progress', params: { id: 'notes', line: 'ok' } }) + '\n');
    }
  });

  let link;
  try {
    let resolveConnected;
    const connected = new Promise((r) => { resolveConnected = r; });
    link = new EngineLink(
      async () => srv.address,
      baseEvents({
        connected: (yes) => { if (yes) resolveConnected(); },
        capabilities: (methods) => { capSeen = methods; },
        catalogChanged: () => { catalogPushes++; },
        sundayChanged: () => { sundayPushes++; },
        backgroundChanged: () => { bgPushes++; },
        appProgress: (ev) => { progressEvents.push(ev); },
      }),
      50,
    );
    link.start();
    await connected;
    await link.waitCapabilities(500);
    assert.equal(hellos, 1);
    assert.deepEqual(capSeen, ['catalog/list', 'settings/snapshot']);
    assert.equal(link.hasCapabilities, true);
    assert.equal(link.supports('catalog/list'), true);
    assert.equal(link.supports('settings/snapshot'), true);
    assert.equal(link.supports('unknown/method'), false);

    const catalog = await link.request('catalog/list', {});
    assert.deepEqual(catalog, [{ id: 'notes' }]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(catalogPushes, 1);
    assert.equal(sundayPushes, 1);
    assert.equal(bgPushes, 1);
    assert.deepEqual(progressEvents, [{ id: 'notes', line: 'ok' }]);
  } finally {
    link?.stop();
    await srv.close();
  }
});

test('EngineLink waitCapabilities times out cleanly once and accepts late capabilities', async () => {
  let socketRef;
  const seenCaps = [];
  const srv = await startSocketServer((socket, msg) => {
    if (msg.hello) socketRef = socket;
  });
  let link;
  try {
    let resolveConnected;
    const connected = new Promise((r) => { resolveConnected = r; });
    link = new EngineLink(
      async () => srv.address,
      baseEvents({
        connected: (yes) => { if (yes) resolveConnected(); },
        capabilities: (methods) => { seenCaps.push(methods); },
      }),
      50,
    );
    link.start();
    await connected;
    const startedAt = Date.now();
    await link.waitCapabilities(40);
    assert.ok(Date.now() - startedAt < 500);
    assert.equal(link.hasCapabilities, false);
    assert.equal(link.supports('catalog/list'), false);

    // Subsequent calls must not pay another timeout penalty or leak waiters.
    const secondStart = Date.now();
    await Promise.all([link.waitCapabilities(500), link.waitCapabilities(500)]);
    assert.ok(Date.now() - secondStart < 50);

    // Late capability advertisement still populates supported daemon methods.
    socketRef.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'daemon/capabilities',
      params: { methods: ['catalog/list'] },
    }) + '\n');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(link.hasCapabilities, true);
    assert.equal(link.supports('catalog/list'), true);
    assert.deepEqual(seenCaps, [['catalog/list']]);
  } finally {
    link?.stop();
    await srv.close();
  }
});
