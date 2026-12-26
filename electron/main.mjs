import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  protocol,
  screen,
  session,
  shell,
  Tray,
} from 'electron';
import {
  clearApiKey,
  DEFAULT_MODEL,
  DEFAULT_SYSTEM_PROMPT,
  getActiveApiKey,
  getApiKeyState,
  initializeApiKey,
  MODELS,
  saveApiKey,
  streamAsk,
  testApiKey,
} from './gemini.mjs';
import { isAllowedRevealPath, searchLocalFiles } from './file-search.mjs';
import { isAllowedAppTarget, resolveAppLaunch } from './app-launcher.mjs';
import { runAgentTask } from './agent.mjs';
import { createAgentCursorController } from './agent-cursor.mjs';
import { shutdownDesktopExecutor, warmUpDesktopExecutor } from './desktop-executor.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.resolve(ROOT_DIR, 'public');
const ENV_FILE = app.isPackaged
  ? path.join(app.getPath('userData'), '.env')
  : path.resolve(ROOT_DIR, '.env');
const PRELOAD_PATH = path.resolve(__dirname, 'preload.cjs');

const isSmokeTest = process.argv.includes('--smoke-test');
const startHidden = !isSmokeTest && !process.argv.includes('--show');

const OVERLAY_WIDTH = 560;
const OVERLAY_HEIGHT = 640;

const DEFAULT_HOTKEY = 'CommandOrControl+Shift+Space';
const HOTKEY_OPTIONS = [
  { id: 'CommandOrControl+Shift+Space', label: 'Ctrl + Shift + Space' },
  { id: 'Alt+Shift+Space', label: 'Alt + Shift + Space' },
  { id: 'CommandOrControl+Alt+L', label: 'Ctrl + Alt + L' },
  { id: 'CommandOrControl+Shift+L', label: 'Ctrl + Shift + L' },
  { id: 'F9', label: 'F9' },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webm': 'video/webm',
};

// Must be called before app.whenReady()
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

let mainWindow = null;
let tray = null;
let isQuitting = false;
let selectedSourceId = 'auto';
let registeredHotkey = null;
let hideTimer = null;
let isClosingAnim = false;
let isSettingsOpen = false;
let lastShownAt = 0;
const activeRequests = new Map(); // requestId -> { aborted, ended, abortController, emitEnd }
const activeAgentRuns = new Map(); // requestId -> { aborted, ended, abortController, emit, emitEnd }
const pendingAgentConfirms = new Map(); // actionId -> (approved: boolean) => void
const pendingAgentCaptures = new Map(); // captureId -> (frame) => void
let agentTargetDisplay = null;
let agentEscRegistered = false;
let agentCursor = null;

const DEFAULT_PREFS = {
  hotkey: DEFAULT_HOTKEY,
  alwaysOnTop: true,
  contentProtection: true,
  stopStreamOnHide: true,
  hideOnBlur: true,
  allowFileSearch: true,
  allowAppLaunch: true,
  allowLiveInput: false,
  useDecisionSafety: false,
};

let prefs = { ...DEFAULT_PREFS };

function getPrefsPath() {
  return path.join(app.getPath('userData'), 'preferences.json');
}

function loadPrefs() {
  if (isSmokeTest) return;
  try {
    const file = getPrefsPath();
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof raw.hotkey === 'string' && raw.hotkey.trim()) {
      prefs.hotkey = raw.hotkey.trim();
    }
    if (typeof raw.alwaysOnTop === 'boolean') {
      prefs.alwaysOnTop = raw.alwaysOnTop;
    }
    if (typeof raw.contentProtection === 'boolean') {
      prefs.contentProtection = raw.contentProtection;
    }
    if (typeof raw.stopStreamOnHide === 'boolean') {
      prefs.stopStreamOnHide = raw.stopStreamOnHide;
    }
    if (typeof raw.hideOnBlur === 'boolean') {
      prefs.hideOnBlur = raw.hideOnBlur;
    }
    if (typeof raw.allowFileSearch === 'boolean') {
      prefs.allowFileSearch = raw.allowFileSearch;
    }
    if (typeof raw.allowAppLaunch === 'boolean') {
      prefs.allowAppLaunch = raw.allowAppLaunch;
    }
    if (typeof raw.allowLiveInput === 'boolean') {
      prefs.allowLiveInput = raw.allowLiveInput;
    }
    if (typeof raw.useDecisionSafety === 'boolean') {
      prefs.useDecisionSafety = raw.useDecisionSafety;
    }
  } catch {
    // Use defaults if preferences cannot be read
  }
}

function savePrefs() {
  if (isSmokeTest) return;
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    // Strictly text-only app preferences — never any screen or image data
    const payload = {
      hotkey: prefs.hotkey,
      alwaysOnTop: Boolean(prefs.alwaysOnTop),
      contentProtection: Boolean(prefs.contentProtection),
      stopStreamOnHide: Boolean(prefs.stopStreamOnHide),
      hideOnBlur: Boolean(prefs.hideOnBlur),
      allowFileSearch: Boolean(prefs.allowFileSearch),
      allowAppLaunch: Boolean(prefs.allowAppLaunch),
      allowLiveInput: Boolean(prefs.allowLiveInput),
      useDecisionSafety: Boolean(prefs.useDecisionSafety),
    };
    fs.writeFileSync(getPrefsPath(), JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    // Ignore preference persistence errors
  }
}

function formatHotkeyLabel(accelerator) {
  return HOTKEY_OPTIONS.find((h) => h.id === accelerator)?.label
    || String(accelerator || DEFAULT_HOTKEY).replace('CommandOrControl', 'Ctrl').replace(/\+/g, ' + ');
}

function createTrayIcon() {
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;

  const setPixel = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = (y * size + x) * 4;
    // Windows/Linux Electron nativeImage.createFromBitmap uses BGRA order
    buf[idx] = b;
    buf[idx + 1] = g;
    buf[idx + 2] = r;
    buf[idx + 3] = a;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = Math.max(Math.abs(x - cx) - 9, 0);
      const dy = Math.max(Math.abs(y - cy) - 9, 0);
      const cornerDist = Math.hypot(dx, dy);
      if (cornerDist <= 6.2) {
        setPixel(x, y, 16, 20, 28, 255);
      }

      const inOuterBox = Math.abs(x - cx) <= 10 && Math.abs(y - cy) <= 10;
      const inInnerBox = Math.abs(x - cx) <= 7.8 && Math.abs(y - cy) <= 7.8;
      const nearCorner = Math.abs(x - cx) >= 4.5 && Math.abs(y - cy) >= 4.5;
      if (inOuterBox && !inInnerBox && nearCorner) {
        setPixel(x, y, 56, 189, 248, 255);
      }

      const rDist = Math.hypot(x - cx, y - cy);
      if (rDist <= 4.0) {
        setPixel(x, y, 168, 85, 247, 255);
      } else if (rDist <= 5.2 && rDist > 4.2) {
        setPixel(x, y, 56, 189, 248, 170);
      }
    }
  }

  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function getCursorDisplay() {
  try {
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  } catch {
    return screen.getPrimaryDisplay();
  }
}

function getOverlaySize(display) {
  const targetWidth = Math.round(Math.min(720, Math.max(OVERLAY_WIDTH, display.workArea.width * 0.3)));
  const targetHeight = Math.round(Math.min(820, Math.max(OVERLAY_HEIGHT, display.workArea.height * 0.6)));
  return {
    width: Math.min(targetWidth, display.bounds.width),
    height: Math.min(targetHeight, display.workArea.height),
  };
}

function positionWindowOnDisplay(win, display) {
  const { width: w, height: h } = getOverlaySize(display);
  const x = Math.round(display.bounds.x + (display.bounds.width - w) / 2);
  const y = display.bounds.y;
  win.setBounds({ x, y, width: w, height: h });
}

function finalizeHide() {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  isClosingAnim = false;
  isSettingsOpen = false;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setIgnoreMouseEvents(false);
  mainWindow.hide();
}

function showOverlay() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  isClosingAnim = false;
  lastShownAt = Date.now();

  const display = getCursorDisplay();
  positionWindowOnDisplay(mainWindow, display);

  mainWindow.setIgnoreMouseEvents(false);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send('overlay:visibility', {
    visible: true,
    animate: true,
    displayId: String(display.id),
    displayLabel: `${display.bounds.width}×${display.bounds.height}`,
  });
}

function hideOverlay() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!mainWindow.isVisible() || isClosingAnim) return;
  isClosingAnim = true;
  mainWindow.webContents.send('overlay:visibility', {
    visible: false,
    animate: true,
  });
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(finalizeHide, 440);
}

function toggleOverlay() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible() && !isClosingAnim) {
    hideOverlay();
  } else {
    showOverlay();
  }
}

function registerHotkey(accelerator) {
  const target = typeof accelerator === 'string' ? accelerator.trim() : '';
  if (!target) {
    return { ok: false, accelerator: registeredHotkey, error: 'Hotkey cannot be empty.' };
  }

  const prev = registeredHotkey;
  if (prev) {
    try { globalShortcut.unregister(prev); } catch { /* ignore */ }
  }

  try {
    const ok = globalShortcut.register(target, () => {
      toggleOverlay();
    });
    if (!ok) {
      if (prev) {
        try { globalShortcut.register(prev, () => toggleOverlay()); } catch { /* ignore */ }
      }
      return {
        ok: false,
        accelerator: prev,
        error: `Could not register "${formatHotkeyLabel(target)}" — another app may already use it.`,
      };
    }
    registeredHotkey = target;
    prefs.hotkey = target;
    savePrefs();
    updateTrayMenu();
    return { ok: true, accelerator: target };
  } catch (err) {
    if (prev) {
      try { globalShortcut.register(prev, () => toggleOverlay()); } catch { /* ignore */ }
    }
    return { ok: false, accelerator: prev, error: err?.message || 'Invalid shortcut accelerator.' };
  }
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const hotkeyText = formatHotkeyLabel(registeredHotkey || prefs.hotkey);
  const menu = Menu.buildFromTemplate([
    {
      label: `Show / Hide (${hotkeyText})`,
      click: () => toggleOverlay(),
    },
    { type: 'separator' },
    {
      label: 'Always on Top',
      type: 'checkbox',
      checked: Boolean(prefs.alwaysOnTop),
      click: (item) => {
        prefs.alwaysOnTop = item.checked;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setAlwaysOnTop(prefs.alwaysOnTop, 'floating');
        }
        savePrefs();
      },
    },
    {
      label: 'Hide Overlay from Capture',
      type: 'checkbox',
      checked: Boolean(prefs.contentProtection),
      click: (item) => {
        prefs.contentProtection = item.checked;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setContentProtection(prefs.contentProtection);
        }
        savePrefs();
      },
    },
    {
      label: 'Hide on Click Outside',
      type: 'checkbox',
      checked: Boolean(prefs.hideOnBlur),
      click: (item) => {
        prefs.hideOnBlur = item.checked;
        savePrefs();
      },
    },
    {
      label: 'Allow Local File Search',
      type: 'checkbox',
      checked: Boolean(prefs.allowFileSearch),
      click: (item) => {
        prefs.allowFileSearch = item.checked;
        savePrefs();
      },
    },
    {
      label: 'Allow Opening Local Apps',
      type: 'checkbox',
      checked: Boolean(prefs.allowAppLaunch),
      click: (item) => {
        prefs.allowAppLaunch = item.checked;
        savePrefs();
      },
    },
    {
      label: 'Agent Mode: Allow Live Clicks',
      type: 'checkbox',
      checked: Boolean(prefs.allowLiveInput),
      click: (item) => {
        prefs.allowLiveInput = item.checked;
        savePrefs();
      },
    },
    {
      label: 'History…',
      click: () => {
        isSettingsOpen = true;
        showOverlay();
        mainWindow?.webContents.send('app:openHistory');
      },
    },
    {
      label: 'Settings…',
      click: () => {
        isSettingsOpen = true;
        showOverlay();
        mainWindow?.webContents.send('app:openSettings');
      },
    },
    { type: 'separator' },
    {
      label: 'Quit ScreenLens+',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`ScreenLens+ (${hotkeyText})`);
}

function setupAppProtocol() {
  protocol.handle('app', async (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }

    if (url.hostname !== 'screenlens') {
      return new Response('Forbidden', { status: 403 });
    }

    if (/(?:^|\/|\\|\?)(?:\.\.|%2e%2e)(?:\/|\\|$|%2f|%5c)/i.test(request.url)) {
      return new Response('Forbidden', { status: 403 });
    }

    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    if (pathname.includes('\0') || pathname.includes('\\')) {
      return new Response('Forbidden', { status: 403 });
    }

    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const resolved = path.resolve(PUBLIC_DIR, relative);
    if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }

    try {
      const data = await fsp.readFile(resolved);
      const ext = path.extname(resolved).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const securityHeaders = {
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        ...(ext === '.html'
          ? {
              'Content-Security-Policy':
                "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' mediastream:; connect-src 'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
            }
          : {}),
      };
      const rangeHeader = request.headers.get('range');
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (match) {
          const total = data.length;
          let start = match[1] ? Number.parseInt(match[1], 10) : 0;
          let end = match[2] ? Number.parseInt(match[2], 10) : total - 1;
          if (!match[1] && match[2]) {
            const suffix = Number.parseInt(match[2], 10);
            start = Math.max(0, total - suffix);
            end = total - 1;
          }
          if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start < total && end >= start) {
            end = Math.min(end, total - 1);
            const chunk = data.subarray(start, end + 1);
            return new Response(chunk, {
              status: 206,
              headers: {
                'Content-Type': contentType,
                'Accept-Ranges': 'bytes',
                'Content-Range': `bytes ${start}-${end}/${total}`,
                'Content-Length': String(chunk.length),
                ...securityHeaders,
              },
            });
          }
          return new Response(null, {
            status: 416,
            headers: {
              'Content-Range': `bytes */${total}`,
              'Accept-Ranges': 'bytes',
            },
          });
        }
      }
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(data.length),
          ...securityHeaders,
        },
      });
    } catch {
      return new Response('Not Found', { status: 404 });
    }
  });
}

async function listSourcesMetadataOnly() {
  // Strictly ZERO thumbnail generation!
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 0, height: 0 },
  });
  return sources
    .filter((s) => !/^ScreenLens$/i.test((s.name || '').trim()))
    .map((s) => ({
      id: s.id,
      name: s.name || (s.id.startsWith('screen:') ? 'Display' : 'Window'),
      kind: s.id.startsWith('screen:') ? 'screen' : 'window',
      displayId: s.display_id || '',
    }));
}

function setupPermissionHandlers() {
  const isAllowedOrigin = (origin) =>
    typeof origin === 'string' && origin.startsWith('app://screenlens');
  const isAllowedPermission = (permission) =>
    permission === 'media' || permission === 'display-capture';

  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return isAllowedOrigin(requestingOrigin) && isAllowedPermission(permission);
  });

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    let url = '';
    try {
      url = webContents?.getURL() || '';
    } catch {
      url = '';
    }
    const allowed = url.startsWith('app://screenlens/') && isAllowedPermission(permission);
    callback(allowed);
  });
}

function setupDisplayMediaHandler() {
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      // Strictly ZERO thumbnail generation!
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 0, height: 0 },
      });

      if (!sources || sources.length === 0) {
        return callback({});
      }

      let chosen = null;
      if (agentTargetDisplay) {
        const targetId = String(agentTargetDisplay.id);
        chosen = sources.find(
          (s) => s.id.startsWith('screen:') && String(s.display_id) === targetId
        ) || sources.find((s) => s.id.startsWith('screen:')) || null;
      }

      if (!chosen && selectedSourceId && selectedSourceId !== 'auto') {
        chosen = sources.find((s) => s.id === selectedSourceId) || null;
      }

      if (!chosen) {
        const activeDisplayId = String(getCursorDisplay().id);
        chosen = sources.find(
          (s) => s.id.startsWith('screen:') && String(s.display_id) === activeDisplayId
        ) || sources.find((s) => s.id.startsWith('screen:')) || sources[0];
      }

      callback({ video: chosen });
    } catch {
      callback({});
    }
  });
}

function createMainWindow() {
  const display = getCursorDisplay();
  const { width, height } = getOverlaySize(display);
  const x = Math.round(display.bounds.x + (display.bounds.width - width) / 2);
  const y = display.bounds.y;

  mainWindow = new BrowserWindow({
    x,
    y,
    width,
    height,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    alwaysOnTop: Boolean(prefs.alwaysOnTop),
    skipTaskbar: false,
    backgroundColor: '#00000000',
    show: !isSmokeTest && !startHidden,
    icon: path.join(ROOT_DIR, 'build', 'icon.png'),
    title: 'ScreenLens',
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });

  // Hide the floating overlay from Windows screen capture by default
  mainWindow.setContentProtection(Boolean(prefs.contentProtection));
  if (prefs.alwaysOnTop) {
    mainWindow.setAlwaysOnTop(true, 'floating');
  }

  positionWindowOnDisplay(mainWindow, display);

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!targetUrl.startsWith('app://screenlens/')) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        shell.openExternal(parsed.href);
      }
    } catch {
      // Ignore invalid URLs
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (isQuitting || isSmokeTest || details?.reason === 'clean-exit') return;
    console.error(`[ScreenLens] Renderer exited (${details?.reason || 'unknown'}); recreating overlay.`);
    for (const req of activeRequests.values()) {
      req.aborted = true;
      req.abortController?.abort();
    }
    activeRequests.clear();
    abortAllAgentRuns('renderer_reset', false);
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    isClosingAnim = false;
    isSettingsOpen = false;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
    mainWindow = null;
    createMainWindow();
  });

  mainWindow.on('unresponsive', () => {
    if (isSmokeTest || isQuitting) return;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    isClosingAnim = false;
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && !isSmokeTest) {
      event.preventDefault();
      hideOverlay();
    }
  });

  mainWindow.on('blur', () => {
    if (
      !isSmokeTest &&
      prefs.hideOnBlur &&
      activeAgentRuns.size === 0 &&
      !isSettingsOpen &&
      !isClosingAnim &&
      Date.now() - lastShownAt >= 280 &&
      mainWindow.isVisible()
    ) {
      hideOverlay();
    }
  });

  mainWindow.loadURL(
    startHidden
      ? 'app://screenlens/index.html?hidden=1'
      : 'app://screenlens/index.html'
  );
}

function disarmAgentEscapeKillSwitch() {
  if (!agentEscRegistered) return;
  try {
    globalShortcut.unregister('Escape');
  } catch {
    // Ignore unregister errors
  }
  agentEscRegistered = false;
}

function armAgentEscapeKillSwitch() {
  if (isSmokeTest || agentEscRegistered) return;
  try {
    const ok = globalShortcut.register('Escape', () => {
      abortAllAgentRuns('Esc', true);
    });
    agentEscRegistered = Boolean(ok);
  } catch {
    agentEscRegistered = false;
  }
}

function abortAllAgentRuns(reason = 'stopped', refocusOverlay = false) {
  let stopped = false;
  for (const run of activeAgentRuns.values()) {
    run.aborted = true;
    run.abortController?.abort();
    run.emit?.({ type: 'status', state: 'stopped', detail: `Stopped (${reason}).` });
    run.emitEnd?.();
    stopped = true;
  }
  activeAgentRuns.clear();
  for (const resolve of pendingAgentConfirms.values()) resolve(false);
  pendingAgentConfirms.clear();
  for (const resolve of pendingAgentCaptures.values()) resolve(null);
  pendingAgentCaptures.clear();
  agentTargetDisplay = null;
  disarmAgentEscapeKillSwitch();
  agentCursor?.hide?.();
  if (refocusOverlay && mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  return stopped;
}

function registerIpcHandlers() {
  ipcMain.handle('config:get', () => ({
    ...getApiKeyState(),
    defaultModel: DEFAULT_MODEL,
    models: MODELS,
    defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
    hotkeyOptions: HOTKEY_OPTIONS,
    prefs: {
      hotkey: registeredHotkey || prefs.hotkey,
      alwaysOnTop: Boolean(prefs.alwaysOnTop),
      contentProtection: Boolean(prefs.contentProtection),
      stopStreamOnHide: Boolean(prefs.stopStreamOnHide),
      hideOnBlur: Boolean(prefs.hideOnBlur),
      allowFileSearch: Boolean(prefs.allowFileSearch),
      allowAppLaunch: Boolean(prefs.allowAppLaunch),
      allowLiveInput: Boolean(prefs.allowLiveInput),
      useDecisionSafety: Boolean(prefs.useDecisionSafety),
    },
    selectedSourceId,
  }));

  ipcMain.handle('settings:saveKey', async (_e, payload) => {
    return saveApiKey(payload?.apiKey, Boolean(payload?.persistToEnv), ENV_FILE);
  });

  ipcMain.handle('settings:clearKey', async (_e, payload) => {
    return clearApiKey(Boolean(payload?.persistToEnv), ENV_FILE);
  });

  ipcMain.handle('settings:testKey', async (_e, payload) => {
    return testApiKey(payload?.apiKey);
  });

  ipcMain.handle('prefs:update', (_e, patch = {}) => {
    const result = { ok: true, error: null, prefs: null };
    if (typeof patch.hotkey === 'string' && patch.hotkey.trim() && patch.hotkey.trim() !== registeredHotkey) {
      const reg = registerHotkey(patch.hotkey.trim());
      if (!reg.ok) {
        result.ok = false;
        result.error = reg.error;
      }
    }
    if (typeof patch.alwaysOnTop === 'boolean') {
      prefs.alwaysOnTop = patch.alwaysOnTop;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(prefs.alwaysOnTop, 'floating');
      }
    }
    if (typeof patch.contentProtection === 'boolean') {
      prefs.contentProtection = patch.contentProtection;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setContentProtection(prefs.contentProtection);
      }
    }
    if (typeof patch.stopStreamOnHide === 'boolean') {
      prefs.stopStreamOnHide = patch.stopStreamOnHide;
    }
    if (typeof patch.hideOnBlur === 'boolean') {
      prefs.hideOnBlur = patch.hideOnBlur;
    }
    if (typeof patch.allowFileSearch === 'boolean') {
      prefs.allowFileSearch = patch.allowFileSearch;
    }
    if (typeof patch.allowAppLaunch === 'boolean') {
      prefs.allowAppLaunch = patch.allowAppLaunch;
    }
    if (typeof patch.allowLiveInput === 'boolean') {
      prefs.allowLiveInput = patch.allowLiveInput;
    }
    if (typeof patch.useDecisionSafety === 'boolean') {
      prefs.useDecisionSafety = patch.useDecisionSafety;
    }
    savePrefs();
    updateTrayMenu();
    result.prefs = {
      hotkey: registeredHotkey || prefs.hotkey,
      alwaysOnTop: Boolean(prefs.alwaysOnTop),
      contentProtection: Boolean(prefs.contentProtection),
      stopStreamOnHide: Boolean(prefs.stopStreamOnHide),
      hideOnBlur: Boolean(prefs.hideOnBlur),
      allowFileSearch: Boolean(prefs.allowFileSearch),
      allowAppLaunch: Boolean(prefs.allowAppLaunch),
      allowLiveInput: Boolean(prefs.allowLiveInput),
      useDecisionSafety: Boolean(prefs.useDecisionSafety),
    };
    return result;
  });

  ipcMain.handle('sources:list', async () => {
    return listSourcesMetadataOnly();
  });

  ipcMain.handle('sources:select', (_e, payload) => {
    const id = typeof payload?.sourceId === 'string' && payload.sourceId.trim()
      ? payload.sourceId.trim()
      : 'auto';
    selectedSourceId = id;
    return { selectedSourceId };
  });

  ipcMain.handle('files:search', async (_e, payload) => {
    if (!prefs.allowFileSearch) {
      return { matchedIntent: false, disabled: true, matches: [], contextText: '' };
    }
    return searchLocalFiles(payload?.question || '');
  });

  ipcMain.handle('files:reveal', (_e, payload) => {
    const targetPath = String(payload?.filePath || '');
    if (!prefs.allowFileSearch || !isAllowedRevealPath(targetPath)) {
      return { ok: false };
    }
    shell.showItemInFolder(targetPath);
    return { ok: true };
  });

  const executeApprovedAppTarget = async (targetObj) => {
    if (!targetObj || !isAllowedAppTarget(targetObj)) {
      return { ok: false, error: 'Target app is not in the trusted local allowlist.' };
    }
    if (targetObj.targetPath === 'ms-settings:') {
      await shell.openExternal('ms-settings:');
      return { ok: true };
    }
    const openErr = await shell.openPath(targetObj.targetPath);
    if (openErr) {
      return { ok: false, error: openErr };
    }
    return { ok: true };
  };

  ipcMain.handle('apps:launch', async (_e, payload) => {
    const resolved = resolveAppLaunch(payload?.question || '');
    if (!resolved.matchedIntent) {
      return { matchedIntent: false, launched: false, app: null, candidates: [], disabled: false, target: '' };
    }
    if (!prefs.allowAppLaunch) {
      return {
        matchedIntent: true,
        launched: false,
        app: null,
        candidates: [],
        disabled: true,
        target: resolved.target,
      };
    }

    const best = resolved.bestMatch;
    if (!best) {
      return {
        matchedIntent: true,
        launched: false,
        app: null,
        candidates: [],
        disabled: false,
        target: resolved.target,
      };
    }

    // Auto-launch when exact/dominant match; otherwise return candidates for click-to-open
    const second = resolved.candidates[1];
    const shouldAutoLaunch =
      resolved.candidates.length === 1 ||
      best.score >= 92 ||
      !second ||
      best.score - second.score >= 12;

    if (shouldAutoLaunch) {
      const execRes = await executeApprovedAppTarget(best);
      if (execRes.ok) {
        return {
          matchedIntent: true,
          launched: true,
          app: { id: best.id, name: best.name, kind: best.kind, targetPath: best.targetPath },
          candidates: resolved.candidates,
          disabled: false,
          target: resolved.target,
        };
      }
      return {
        matchedIntent: true,
        launched: false,
        app: null,
        candidates: resolved.candidates,
        disabled: false,
        target: resolved.target,
        error: execRes.error,
      };
    }

    return {
      matchedIntent: true,
      launched: false,
      app: null,
      candidates: resolved.candidates,
      disabled: false,
      target: resolved.target,
    };
  });

  ipcMain.handle('apps:openTarget', async (_e, payload) => {
    if (!prefs.allowAppLaunch) {
      return { ok: false, error: 'Opening local apps is disabled in Settings.' };
    }
    return executeApprovedAppTarget(payload?.target);
  });

  ipcMain.handle('ask:start', async (event, payload) => {
    const requestId = crypto.randomUUID();
    const sender = event.sender;
    const emit = (evt) => {
      if (sender.isDestroyed()) return;
      sender.send('ask:event', { requestId, ...evt });
    };
    const state = {
      aborted: false,
      ended: false,
      abortController: new AbortController(),
      emitEnd() {
        if (this.ended) return;
        this.ended = true;
        emit({ type: 'end' });
      },
    };
    activeRequests.set(requestId, state);

    const fileSearchContext = typeof payload?.fileSearchContext === 'string' && payload.fileSearchContext.trim()
      ? payload.fileSearchContext
      : null;

    (async () => {
      try {
        await streamAsk(
          {
            question: payload?.question,
            frame: fileSearchContext ? null : (payload?.frame ?? null),
            fileSearchContext,
            history: payload?.history ?? [],
            model: payload?.model,
            resolution: payload?.resolution,
            thinkingLevel: payload?.thinkingLevel,
            systemInstruction: payload?.systemInstruction,
          },
          {
            onEvent: emit,
            isAborted: () => state.aborted,
            abortSignal: state.abortController.signal,
          }
        );
      } catch (err) {
        if (!state.aborted && err?.name !== 'AbortError') {
          emit({
            type: 'error',
            code: err?.code || undefined,
            message: err?.message || 'Failed to query Gemini.',
          });
        }
      } finally {
        activeRequests.delete(requestId);
        if (payload && typeof payload === 'object') {
          payload.frame = null;
        }
        state.emitEnd();
      }
    })();

    return { requestId };
  });

  ipcMain.handle('ask:abort', (_e, payload) => {
    const id = payload?.requestId;
    const req = activeRequests.get(id);
    if (req) {
      req.aborted = true;
      req.abortController?.abort();
      activeRequests.delete(id);
      req.emitEnd?.();
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle('agent:warmup', () => {
    warmUpDesktopExecutor();
    return { ok: true };
  });

  ipcMain.handle('agent:start', async (event, payload) => {
    warmUpDesktopExecutor();
    // Stop any previous run cleanly so only one agent controls the desktop at a time
    if (activeAgentRuns.size > 0) {
      abortAllAgentRuns('superseded', false);
    }

    const requestId = crypto.randomUUID();
    const sender = event.sender;
    const emit = (evt) => {
      if (sender.isDestroyed()) return;
      sender.send('agent:event', { requestId, ...evt });
    };
    const runState = {
      aborted: false,
      ended: false,
      abortController: new AbortController(),
      emit,
      emitEnd() {
        if (this.ended) return;
        this.ended = true;
        emit({ type: 'end' });
      },
    };
    activeAgentRuns.set(requestId, runState);

    const requestFrame = (opts = null) =>
      new Promise((resolve) => {
        if (sender.isDestroyed() || runState.aborted) {
          resolve(null);
          return;
        }
        const captureId = crypto.randomUUID();
        const isProbe = Boolean(opts && opts.purpose === 'probe');
        const timer = setTimeout(() => {
          pendingAgentCaptures.delete(captureId);
          resolve(null);
        }, isProbe ? 3000 : 8000);
        pendingAgentCaptures.set(captureId, (frame) => {
          clearTimeout(timer);
          resolve(frame || null);
        });
        sender.send('agent:captureRequest', isProbe ? { captureId, probe: true } : { captureId });
      });

    const requestConfirmation = (info) =>
      new Promise((resolve) => {
        if (sender.isDestroyed() || runState.aborted) {
          resolve(false);
          return;
        }
        const timer = setTimeout(() => {
          pendingAgentConfirms.delete(info.actionId);
          resolve(false);
        }, 120000);
        pendingAgentConfirms.set(info.actionId, (approved) => {
          clearTimeout(timer);
          resolve(Boolean(approved));
        });
        emit({ type: 'safety_request', ...info });
      });

    const display = getCursorDisplay();
    agentTargetDisplay = display;
    const bounds = display.bounds;
    const scaleFactor = display.scaleFactor || 1;
    const screenWidth = Math.round(bounds.width * scaleFactor);
    const screenHeight = Math.round(bounds.height * scaleFactor);

    const pointMapper = (normX, normY) => {
      const clampedX = Math.max(0, Math.min(1000, Number(normX) || 0));
      const clampedY = Math.max(0, Math.min(1000, Number(normY) || 0));
      const localDipX = Math.round((clampedX / 1000) * bounds.width);
      const localDipY = Math.round((clampedY / 1000) * bounds.height);
      const globalDipX = bounds.x + localDipX;
      const globalDipY = bounds.y + localDipY;
      try {
        if (typeof screen.dipToScreenPoint === 'function') {
          const phys = screen.dipToScreenPoint({ x: globalDipX, y: globalDipY });
          return {
            localDipX,
            localDipY,
            physX: Math.round(phys.x),
            physY: Math.round(phys.y),
          };
        }
      } catch {
        // Fallback to scaleFactor multiplication below
      }
      return {
        localDipX,
        localDipY,
        physX: Math.round(globalDipX * scaleFactor),
        physY: Math.round(globalDipY * scaleFactor),
      };
    };

    const dryRun = !prefs.allowLiveInput;
    armAgentEscapeKillSwitch();
    await agentCursor?.showForDisplay?.(display, { dryRun });

    (async () => {
      try {
        await runAgentTask({
          goal: payload?.goal,
          apiKey: getActiveApiKey(),
          model: typeof payload?.model === 'string' && payload.model.trim() ? payload.model.trim() : undefined,
          screenWidth,
          screenHeight,
          liveExecution: Boolean(prefs.allowLiveInput),
          useDecisionSafety: Boolean(prefs.useDecisionSafety),
          thinkingLevel: typeof payload?.thinkingLevel === 'string' ? payload.thinkingLevel : 'low',
          resolution: typeof payload?.resolution === 'string' ? payload.resolution : 'medium',
          historyMode: payload?.historyMode === 'chained' ? 'chained' : 'stateless',
          requestFrame,
          requestConfirmation,
          onEvent: emit,
          isAborted: () => runState.aborted,
          abortSignal: runState.abortController.signal,
          pointMapper,
          cursorController: agentCursor,
        });
      } catch (err) {
        if (!runState.aborted && err?.name !== 'AbortError') {
          emit({
            type: 'error',
            code: err?.code || undefined,
            message: err?.message || 'Agent run failed.',
          });
        }
      } finally {
        activeAgentRuns.delete(requestId);
        if (activeAgentRuns.size === 0) {
          agentTargetDisplay = null;
          disarmAgentEscapeKillSwitch();
          agentCursor?.hide?.();
        }
        runState.emitEnd();
      }
    })();

    return { requestId };
  });

  ipcMain.handle('agent:abort', (_e, payload) => {
    const id = payload?.requestId;
    if (id && activeAgentRuns.has(id)) {
      const run = activeAgentRuns.get(id);
      run.aborted = true;
      run.abortController?.abort();
      activeAgentRuns.delete(id);
      for (const resolve of pendingAgentConfirms.values()) resolve(false);
      pendingAgentConfirms.clear();
      for (const resolve of pendingAgentCaptures.values()) resolve(null);
      pendingAgentCaptures.clear();
      if (activeAgentRuns.size === 0) {
        agentTargetDisplay = null;
        disarmAgentEscapeKillSwitch();
        agentCursor?.hide?.();
      }
      run.emitEnd?.();
      return { ok: true };
    }
    return { ok: abortAllAgentRuns('user', false) };
  });

  ipcMain.handle('agent:confirm', (_e, payload) => {
    const actionId = payload?.actionId;
    const resolver = pendingAgentConfirms.get(actionId);
    if (resolver) {
      pendingAgentConfirms.delete(actionId);
      resolver(Boolean(payload?.approved));
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle('agent:captureReply', (_e, payload) => {
    const captureId = payload?.captureId;
    const resolver = pendingAgentCaptures.get(captureId);
    if (resolver) {
      pendingAgentCaptures.delete(captureId);
      resolver(payload?.frame || null);
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle('window:hide', () => hideOverlay());
  ipcMain.handle('window:finishHide', () => finalizeHide());
  ipcMain.handle('window:setIgnoreMouse', (_e, payload) => {
    if (isSmokeTest || !mainWindow || mainWindow.isDestroyed()) return;
    if (payload?.ignore) {
      mainWindow.setIgnoreMouseEvents(true, { forward: true });
    } else {
      mainWindow.setIgnoreMouseEvents(false);
    }
  });
  ipcMain.handle('window:setSettingsOpen', (_e, payload) => {
    isSettingsOpen = Boolean(payload?.open);
  });
  ipcMain.handle('window:minimize', () => mainWindow?.minimize());

  ipcMain.handle('app:openExternal', (_e, payload) => {
    try {
      const parsed = new URL(String(payload?.url || ''));
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        shell.openExternal(parsed.href);
        return { ok: true };
      }
    } catch {
      // ignore invalid URL
    }
    return { ok: false };
  });

  ipcMain.handle('app:quit', () => {
    isQuitting = true;
    app.quit();
  });
}

async function runSmokeTest() {
  const consoleErrors = [];
  const finishLoad = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Renderer load timed out')), 12000);
    mainWindow.webContents.once('did-finish-load', () => {
      clearTimeout(timer);
      resolve();
    });
    mainWindow.webContents.once('did-fail-load', (_e, code, desc) => {
      clearTimeout(timer);
      reject(new Error(`Renderer failed to load (${code}): ${desc}`));
    });
    mainWindow.webContents.once('render-process-gone', (_e, details) => {
      clearTimeout(timer);
      reject(new Error(`Renderer process gone: ${details.reason}`));
    });
  });

  mainWindow.webContents.on('console-message', (event) => {
    if (event?.level === 'error' || event?.level === 3) {
      consoleErrors.push(event.message);
    }
  });

  await finishLoad;
  await new Promise((r) => setTimeout(r, 600));

  const domCheck = await mainWindow.webContents.executeJavaScript(`(() => {
    const wrap = document.querySelector('#glass-wrap');
    const island = document.querySelector('.glass-island');
    if (wrap) {
      wrap.classList.remove('is-hidden', 'is-entering', 'is-closing');
      wrap.style.clipPath = '';
      wrap.style.transform = '';
      wrap.style.opacity = '';
    }
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const islandStyle = island ? getComputedStyle(island) : null;
    const bf = islandStyle ? (islandStyle.backdropFilter || islandStyle.webkitBackdropFilter || '') : '';
    const rect = island ? island.getBoundingClientRect() : null;
    return {
      isSecureContext: window.isSecureContext,
      hasBridge: typeof window.screenLens?.getConfig === 'function',
      hasListSources: typeof window.screenLens?.listSources === 'function',
      hasAskStart: typeof window.screenLens?.askStart === 'function',
      hasFinishHide: typeof window.screenLens?.finishHide === 'function',
      hasSetIgnoreMouse: typeof window.screenLens?.setIgnoreMouse === 'function',
      hasSetSettingsOpen: typeof window.screenLens?.setSettingsOpen === 'function',
      hasSearchFiles: typeof window.screenLens?.searchFiles === 'function',
      hasRevealFile: typeof window.screenLens?.revealFile === 'function',
      hasLaunchApp: typeof window.screenLens?.launchApp === 'function',
      hasHistoryControls: Boolean(
        document.querySelector('#history-btn') &&
        document.querySelector('#history-dialog') &&
        document.querySelector('#history-list')
      ),
      hasA11yControls: Boolean(
        document.querySelector('#high-contrast-checkbox') &&
        document.querySelector('#large-text-checkbox') &&
        document.querySelector('#reduce-transparency-checkbox') &&
        document.querySelector('#reduce-motion-checkbox')
      ),
      title: document.title,
      hasGlassIsland: Boolean(island),
      hasLiquidPrism: Boolean(document.querySelector('.liquid-prism')),
      hasPrismCanvas: Boolean(document.querySelector('#prism-canvas')),
      hasGenieCanvas: Boolean(document.querySelector('#genie-canvas')),
      flushToTopEdge: Boolean(rect && Math.abs(rect.top) <= 1.5),
      compactWidth: island ? island.offsetWidth : 0,
      compactHeight: island ? island.offsetHeight : 0,
      surfaceIsMinimal: Boolean(
        !document.querySelector('.glass-island #model-select') &&
        !document.querySelector('.source-bar') &&
        !document.querySelector('.prompt-chips') &&
        !document.querySelector('.privacy-pill')
      ),
      bodyBgTransparent: bodyBg === 'rgba(0, 0, 0, 0)',
      hasBackdropBlur: bf.includes('blur'),
    };
  })()`);

  const display = getCursorDisplay();
  const bounds = mainWindow.getBounds();
  const expectedCenterX = display.bounds.x + display.bounds.width / 2;
  const actualCenterX = bounds.x + bounds.width / 2;
  const topCenterAligned = bounds.y === display.bounds.y && Math.abs(actualCenterX - expectedCenterX) <= 2;

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 0, height: 0 },
  });
  const allThumbsEmpty = sources.every((s) => s.thumbnail.isEmpty());
  const hotkeyCheck = registerHotkey(prefs.hotkey);

  const summary = {
    domCheck,
    topCenterAligned,
    bounds,
    screenSourceCount: sources.length,
    allThumbsEmpty,
    hotkeyRegistered: hotkeyCheck.ok,
    hotkeyAccelerator: hotkeyCheck.accelerator,
    contentProtectionEnabled: Boolean(prefs.contentProtection),
    consoleErrors,
  };

  if (
    !domCheck.isSecureContext ||
    !domCheck.hasBridge ||
    !domCheck.hasListSources ||
    !domCheck.hasAskStart ||
    !domCheck.hasFinishHide ||
    !domCheck.hasSetIgnoreMouse ||
    !domCheck.hasSetSettingsOpen ||
    !domCheck.hasSearchFiles ||
    !domCheck.hasRevealFile ||
    !domCheck.hasLaunchApp ||
    !domCheck.hasHistoryControls ||
    !domCheck.hasA11yControls ||
    !domCheck.title.includes('ScreenLens') ||
    !domCheck.hasGlassIsland ||
    !domCheck.hasLiquidPrism ||
    !domCheck.hasPrismCanvas ||
    !domCheck.hasGenieCanvas ||
    !domCheck.flushToTopEdge ||
    !domCheck.surfaceIsMinimal ||
    !domCheck.bodyBgTransparent ||
    !domCheck.hasBackdropBlur ||
    !topCenterAligned ||
    sources.length < 1 ||
    !allThumbsEmpty ||
    !hotkeyCheck.ok ||
    consoleErrors.length > 0
  ) {
    console.error(`SMOKE_ELECTRON_FAIL ${JSON.stringify(summary)}`);
    globalShortcut.unregisterAll();
    app.exit(1);
    return;
  }

  console.log(`SMOKE_ELECTRON_OK ${JSON.stringify(summary)}`);
  globalShortcut.unregisterAll();
  app.exit(0);
}

const gotLock = isSmokeTest ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showOverlay();
  });

  process.on('unhandledRejection', (err) => {
    if (!isSmokeTest) {
      console.error('[ScreenLens] Unhandled rejection:', err?.message || err);
    }
  });

  app.on('will-quit', () => {
    for (const req of activeRequests.values()) {
      req.aborted = true;
      req.abortController?.abort();
    }
    activeRequests.clear();
    abortAllAgentRuns('quit', false);
    agentCursor?.destroy?.();
    agentCursor = null;
    shutdownDesktopExecutor();
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (tray && !tray.isDestroyed()) {
      tray.destroy();
      tray = null;
    }
    globalShortcut.unregisterAll();
  });

  app.whenReady().then(async () => {
    loadPrefs();
    initializeApiKey(ENV_FILE);
    setupAppProtocol();
    setupPermissionHandlers();
    setupDisplayMediaHandler();
    agentCursor = createAgentCursorController({ isSmokeTest });
    registerIpcHandlers();
    createMainWindow();

    if (isSmokeTest) {
      try {
        await runSmokeTest();
      } catch (err) {
        console.error(`SMOKE_ELECTRON_FAIL ${err.message || err}`);
        globalShortcut.unregisterAll();
        app.exit(1);
      }
      return;
    }

    tray = new Tray(createTrayIcon());
    tray.on('click', () => toggleOverlay());
    registerHotkey(prefs.hotkey);
    updateTrayMenu();
    if (prefs.allowLiveInput) {
      warmUpDesktopExecutor();
    }
  });
}
