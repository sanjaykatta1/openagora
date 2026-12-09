const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  DEFAULT_SHORTCUT,
  clampPanelBounds,
  parsePanelBounds,
  readDesktopSettings,
  saveDesktopSettings,
  savePanelBounds,
} = require("../dist/electron/desktop-settings.js");

test("savePanelBounds preserves shortcut and keepRunning, and saveDesktopSettings preserves panelBounds", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-bounds-"));
  try {
    const initial = saveDesktopSettings(dir, {
      version: 1,
      shortcut: "CommandOrControl+Alt+P",
      keepRunning: false,
    });
    assert.equal(initial.panelBounds, undefined);

    const withBounds = savePanelBounds(dir, { x: 120, y: 80, width: 520, height: 740 });
    assert.equal(withBounds.shortcut, "CommandOrControl+Alt+P");
    assert.equal(withBounds.keepRunning, false);
    assert.deepEqual(withBounds.panelBounds, { x: 120, y: 80, width: 520, height: 740 });

    const afterSettings = saveDesktopSettings(dir, {
      version: 1,
      shortcut: DEFAULT_SHORTCUT,
      keepRunning: true,
    });
    assert.deepEqual(afterSettings.panelBounds, { x: 120, y: 80, width: 520, height: 740 });
    assert.deepEqual(readDesktopSettings(dir).panelBounds, { x: 120, y: 80, width: 520, height: 740 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("clampPanelBounds keeps panel inside shrunk display workArea and rejects invalid bounds", () => {
  assert.equal(parsePanelBounds({ x: 0, y: 0, width: 100, height: 700 }), undefined);
  assert.deepEqual(
    clampPanelBounds(
      { x: 2200, y: 1200, width: 500, height: 700 },
      { x: 0, y: 25, width: 1440, height: 875 },
    ),
    { x: 940, y: 200, width: 500, height: 700 },
  );
  assert.deepEqual(
    clampPanelBounds(
      { x: -100, y: 0, width: 900, height: 1000 },
      { x: 0, y: 25, width: 800, height: 600 },
    ),
    { x: 0, y: 25, width: 800, height: 600 },
  );
});
