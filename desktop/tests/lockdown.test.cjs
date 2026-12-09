const assert = require('node:assert/strict');
const { test } = require('node:test');
const { appMenuTemplate, pagePermission } = require('../dist/electron/lockdown');

test('pages get only the permissions an app needs', () => {
  for (const allowed of ['clipboard-sanitized-write', 'fullscreen', 'notifications']) {
    assert.equal(pagePermission(allowed), true, allowed);
  }
  for (const refused of ['clipboard-read', 'geolocation', 'midi', 'midiSysex', 'hid', 'serial', 'usb',
    'idle-detection', 'window-management', 'storage-access', 'top-level-storage-access', 'pointerLock',
    'keyboardLock', 'fileSystem', 'unknown', 'deprecated-sync-clipboard-read']) {
    assert.equal(pagePermission(refused), false, refused);
  }
});

test('links open only mail and code editors outside OpenAgora', () => {
  assert.equal(pagePermission('openExternal', 'mailto:someone@example.com'), true);
  assert.equal(pagePermission('openExternal', 'vscode://file/tmp/a.ts:3'), true);
  assert.equal(pagePermission('openExternal', 'cursor://file/tmp/a.ts'), true);
  assert.equal(pagePermission('openExternal', 'ms-msdt:/id PCWDiagnostic'), false);
  assert.equal(pagePermission('openExternal', 'file:///etc/passwd'), false);
  assert.equal(pagePermission('openExternal', 'not a url'), false);
  assert.equal(pagePermission('openExternal'), false);
});

test('installed builds have no menu item that reloads the window or opens developer tools', () => {
  const roles = (menu) => JSON.stringify(menu ?? []);
  for (const platform of ['darwin', 'win32', 'linux']) {
    const menu = appMenuTemplate(platform, true);
    assert.doesNotMatch(roles(menu), /viewMenu|reload|forceReload|toggleDevTools/, platform);
  }
  assert.deepEqual(appMenuTemplate('darwin', true).map((m) => m.role), ['appMenu', 'fileMenu', 'editMenu', 'windowMenu']);
  assert.equal(appMenuTemplate('win32', true), null);
  assert.equal(appMenuTemplate('linux', true), null);
  // Development builds keep the View menu, with reload and developer tools.
  assert.match(roles(appMenuTemplate('darwin', false)), /viewMenu/);
  assert.match(roles(appMenuTemplate('linux', false)), /viewMenu/);
});
