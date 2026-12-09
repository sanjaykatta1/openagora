// Pictures of windows, taken only when the engine asks (it checks first that
// the user allowed the app and that it isn't on the never-capture list).
//
// - An app in an OpenAgora tab, or popped out into a window of its own: its
//   page's own capturePage, which needs no OS permission.
// - Any other window: Chromium's window capture of that one window, through a
//   hidden page that calls getDisplayMedia while OpenAgora's handler hands it
//   exactly that window. No other window is captured, not even as a thumbnail.
//   macOS asks once for Screen Recording permission; Windows uses Windows
//   Graphics Capture; on Wayland the system's own dialog lets the user pick
//   the window.

import { app, BrowserWindow, desktopCapturer, session, systemPreferences, type NativeImage, type WebContents } from "electron";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { CaptureTarget, Picture } from "./engine-link";
import { tabContents } from "./tabs";

const CAPTURE_PARTITION = "openagora-capture";
const CAPTURE_PAGE = path.join(__dirname, "..", "renderer", "capture.html");
const CAPTURE_PAGE_URL = pathToFileURL(CAPTURE_PAGE).toString();
/** Larger pictures are sent as JPEG. */
const PNG_LIMIT = 4 * 1024 * 1024;
/** How long a capture may take (the engine waits 30 s); picking a window in
 *  the system's dialog takes the user longer (the engine waits 120 s). */
const CAPTURE_TIMEOUT_MS = 25_000;
const PICK_TIMEOUT_MS = 110_000;

export type ScreenAccess = "granted" | "denied" | "not-determined" | "restricted" | "unknown" | "not-needed";

/** Whether macOS lets OpenAgora capture other apps' windows. Other systems don't ask. */
export function screenAccess(): ScreenAccess {
  if (process.platform !== "darwin") return "not-needed";
  return systemPreferences.getMediaAccessStatus("screen");
}

/** Scales a picture down to `maxEdge` and encodes it. */
export function encode(image: NativeImage, maxEdge: number): Picture {
  let { width, height } = image.getSize();
  if (width === 0 || height === 0) throw new Error("the capture came back empty");
  if (Math.max(width, height) > maxEdge) {
    image = width >= height ? image.resize({ width: maxEdge, quality: "best" }) : image.resize({ height: maxEdge, quality: "best" });
    ({ width, height } = image.getSize());
  }
  let bytes = image.toPNG();
  let type = "image/png";
  if (bytes.length > PNG_LIMIT) {
    bytes = image.toJPEG(85);
    type = "image/jpeg";
  }
  return { type, data: bytes.toString("base64"), width, height };
}

const GRABBER_IDLE_MS = 30_000;
/** The window currently being handed to the hidden capture page. */
let granting: { id: string; name: string } | null = null;
let grabber: BrowserWindow | null = null;
let grabberIdleTimer: NodeJS.Timeout | null = null;

function clearGrabberIdle(): void {
  if (grabberIdleTimer) {
    clearTimeout(grabberIdleTimer);
    grabberIdleTimer = null;
  }
}

function scheduleGrabberIdle(): void {
  clearGrabberIdle();
  grabberIdleTimer = setTimeout(() => {
    grabberIdleTimer = null;
    if (!granting) resetGrabber();
  }, GRABBER_IDLE_MS);
  grabberIdleTimer.unref?.();
}

/** Whether a page may use the camera, the microphone or the screen: only
 *  OpenAgora's hidden capture page, while it captures what the engine asked
 *  for. Every other page in OpenAgora is refused (see main.ts). */
export function mayCapture(contents: WebContents | null | undefined, requestingUrl: string | undefined): boolean {
  return !!granting && !!contents && !!grabber && !grabber.isDestroyed()
    && contents.id === grabber.webContents.id && requestingUrl === CAPTURE_PAGE_URL;
}

/** Closes the capture page, after a capture that hung or idle timeout. */
function resetGrabber(): void {
  clearGrabberIdle();
  granting = null;
  const window = grabber;
  grabber = null;
  if (window && !window.isDestroyed()) window.destroy();
}

/** Whether OpenAgora runs on Wayland, where listing windows opens the
 *  system's own window picker. */
function waylandSession(): boolean {
  if (process.platform !== "linux" || app.commandLine.getSwitchValue("ozone-platform") === "x11") return false;
  return !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland";
}

async function grabberWindow(): Promise<BrowserWindow> {
  if (grabber && !grabber.isDestroyed()) return grabber;
  const ses = session.fromPartition(CAPTURE_PARTITION);
  const window = new BrowserWindow({
    show: false,
    width: 320,
    height: 240,
    skipTaskbar: true,
    webPreferences: { partition: CAPTURE_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  ses.setDisplayMediaRequestHandler((request, callback) => {
    // Only OpenAgora's own capture page, only while OpenAgora is capturing.
    const own = request.frame && !window.isDestroyed()
      && request.frame.processId === window.webContents.mainFrame.processId
      && request.frame.routingId === window.webContents.mainFrame.routingId;
    if (!own || !granting) {
      callback({});
      return;
    }
    callback({ video: granting });
  });
  // getDisplayMedia asks for "media" first. Only the capture page may have
  // it, while capturing; nothing else is allowed in its session.
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback((permission === "media" || permission === "display-capture") && mayCapture(contents, details.requestingUrl));
  });
  ses.setPermissionCheckHandler((contents, permission, _origin, details) =>
    (permission === "media" || permission === "display-capture") && mayCapture(contents, details.requestingUrl));
  // A page of OpenAgora's own (getDisplayMedia needs a secure page, which
  // about:blank isn't).
  await window.loadFile(CAPTURE_PAGE);
  window.on("closed", () => { if (grabber === window) grabber = null; });
  grabber = window;
  return window;
}

/** Runs in the hidden page: one frame of the granted window, resized to
 *  `maxEdge` and encoded once (PNG, or JPEG when large). */
export function grabFrameScript(maxEdge: number): string {
  const edge = Number.isFinite(maxEdge) ? Math.max(64, Math.min(4096, Math.round(maxEdge))) : 1920;
  return `(async () => {
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
    } catch (error) {
      throw new Error((error && error.name ? error.name + ": " : "") + (error && error.message || String(error)));
    }
    let frame = null;
    try {
      const [track] = stream.getVideoTracks();
      const capture = new ImageCapture(track);
      const probeCanvas = new OffscreenCanvas(16, 16);
      const probe = probeCanvas.getContext("2d");
      // The first frames of a new capture can still be blank.
      for (let attempt = 0; attempt < 6; attempt++) {
        const candidate = await capture.grabFrame();
        let lit = false;
        if (probe) {
          probe.drawImage(candidate, 0, 0, 16, 16);
          const pixels = probe.getImageData(0, 0, 16, 16).data;
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i] || pixels[i + 1] || pixels[i + 2]) { lit = true; break; }
          }
        } else {
          lit = true;
        }
        frame = candidate;
        if (lit || attempt === 5) break;
        candidate.close();
        frame = null;
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!frame) throw new Error("the capture came back empty");
      // ImageCapture.grabFrame() returns an ImageBitmap (width/height); fall back
      // to VideoFrame fields if a platform implementation supplies those instead.
      const srcW = frame.width || frame.displayWidth || frame.codedWidth;
      const srcH = frame.height || frame.displayHeight || frame.codedHeight;
      if (!srcW || !srcH) throw new Error("the capture came back empty");
      let width = srcW;
      let height = srcH;
      if (Math.max(srcW, srcH) > ${edge}) {
        if (srcW >= srcH) {
          width = ${edge};
          height = Math.max(1, Math.round((srcH * ${edge}) / srcW));
        } else {
          height = ${edge};
          width = Math.max(1, Math.round((srcW * ${edge}) / srcH));
        }
      }
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext("2d").drawImage(frame, 0, 0, width, height);
      let blob = await canvas.convertToBlob({ type: "image/png" });
      let type = "image/png";
      if (blob.size > ${PNG_LIMIT}) {
        blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
        type = "image/jpeg";
      }
      return { type, width, height, bytes: new Uint8Array(await blob.arrayBuffer()) };
    } finally {
      if (frame) frame.close();
      stream.getTracks().forEach((track) => track.stop());
    }
  })()`;
}

let queue: Promise<unknown> = Promise.resolve();

/** One capture at a time: the handler grants a single window. */
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => {});
  return next;
}

async function captureSource(source: { id: string; name: string }, maxEdge: number): Promise<Picture> {
  clearGrabberIdle();
  const window = await grabberWindow();
  const mine = { ...source };
  granting = mine;
  try {
    const result = await window.webContents.executeJavaScript(grabFrameScript(maxEdge), true) as {
      type: string;
      width: number;
      height: number;
      bytes: Uint8Array;
    };
    return {
      type: result.type,
      data: Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength).toString("base64"),
      width: result.width,
      height: result.height,
    };
  } finally {
    // A capture that hung and finishes late leaves the next one alone.
    if (granting === mine) granting = null;
    scheduleGrabberIdle();
  }
}

class TookTooLong extends Error {}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TookTooLong("the capture took too long")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function permissionHint(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const access = screenAccess();
  if (access === "denied" || access === "restricted") {
    return new Error("macOS hasn't given OpenAgora Screen Recording permission. Allow OpenAgora in System Settings → Privacy & Security → Screen Recording, then reopen OpenAgora.");
  }
  return new Error(`couldn't capture the window: ${message}`);
}

/** Captures what the engine asked for. One capture at a time; one that
 *  hangs is given up on, and the capture page is made anew. */
export function capture(target: CaptureTarget, maxEdge: number): Promise<Picture> {
  const ms = target.kind === "pick" ? PICK_TIMEOUT_MS : CAPTURE_TIMEOUT_MS;
  return oneAtATime(() => within(captureNow(target, maxEdge), ms).catch((error: unknown) => {
    if (error instanceof TookTooLong) resetGrabber();
    throw error;
  }));
}

/** The picture, with the window's title as captured: the engine checks it
 *  against the never-capture list again. */
async function captureNow(target: CaptureTarget, maxEdge: number): Promise<Picture> {
  if (target.kind === "tab") {
    const contents = tabContents(target.app);
    if (!contents) throw new Error("that app's tab isn't open in OpenAgora");
    return { ...encode(await contents.capturePage(), maxEdge), title: contents.getTitle() };
  }
  // Only where the system's own dialog picks the window (Wayland):
  // anywhere else a "pick" would be a guess.
  if (target.kind === "pick" && !waylandSession()) throw new Error("this system doesn't let you pick a window");
  try {
    // Listing windows without thumbnails captures nothing; on macOS it
    // asks for Screen Recording permission the first time, and on Wayland
    // it opens the system's window picker.
    const sources = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: 0, height: 0 } });
    if (target.kind === "pick") {
      if (sources.length !== 1) throw new Error(sources.length === 0 ? "no window was picked" : "the system didn't ask which window to capture");
      const [picked] = sources;
      const name = picked.name || undefined;
      return { ...await captureSource({ id: picked.id, name: picked.name }, maxEdge), app: name, title: name };
    }
    const prefix = `window:${target.id}:`;
    const found = sources.find((s) => s.id.startsWith(prefix));
    const picture = await captureSource({ id: found?.id ?? `${prefix}0`, name: found?.name ?? target.app ?? "window" }, maxEdge);
    return found ? { ...picture, title: found.name } : picture;
  } catch (error) {
    throw permissionHint(error);
  }
}
