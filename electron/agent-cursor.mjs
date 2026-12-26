/**
 * Manages the reusable click-through, content-protected Skydive-style
 * agent cursor overlay window drawn above all apps (including the Windows taskbar).
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow } from 'electron';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CURSOR_PRELOAD_PATH = path.resolve(__dirname, 'cursor-preload.cjs');

export function createAgentCursorController({ isSmokeTest = false } = {}) {
  let cursorWin = null;
  let loadPromise = null;

  function ensureWindow(display) {
    if (isSmokeTest) return null;
    if (cursorWin && !cursorWin.isDestroyed()) {
      if (display?.bounds) {
        cursorWin.setBounds(display.bounds);
      }
      return cursorWin;
    }

    const bounds = display?.bounds || { x: 0, y: 0, width: 1920, height: 1080 };
    cursorWin = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      backgroundColor: '#00000000',
      show: false,
      webPreferences: {
        preload: CURSOR_PRELOAD_PATH,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    cursorWin.setIgnoreMouseEvents(true);
    // Invisible to screen capture so Gemini never sees its own overlay cursor or aura
    cursorWin.setContentProtection(true);
    cursorWin.setAlwaysOnTop(true, 'screen-saver');

    cursorWin.on('closed', () => {
      cursorWin = null;
      loadPromise = null;
    });

    loadPromise = new Promise((resolve) => {
      if (!cursorWin || cursorWin.isDestroyed()) {
        resolve();
        return;
      }
      cursorWin.webContents.once('did-finish-load', () => resolve());
      cursorWin.webContents.once('did-fail-load', () => resolve());
      cursorWin.loadURL('app://screenlens/cursor.html').catch(() => resolve());
    });

    return cursorWin;
  }

  function sendCommand(payload) {
    if (!cursorWin || cursorWin.isDestroyed()) return;
    if (cursorWin.webContents.isDestroyed()) return;
    if (loadPromise) {
      loadPromise.then(() => {
        if (cursorWin && !cursorWin.isDestroyed() && !cursorWin.webContents.isDestroyed()) {
          cursorWin.webContents.send('cursor:command', payload);
        }
      });
    } else {
      cursorWin.webContents.send('cursor:command', payload);
    }
  }

  return {
    async showForDisplay(display, { dryRun = false } = {}) {
      const win = ensureWindow(display);
      if (!win) return;
      if (loadPromise) await loadPromise;
      if (!win.isDestroyed()) {
        win.setAlwaysOnTop(true, 'screen-saver');
        win.showInactive();
      }
      sendCommand({ type: 'show', dryRun: Boolean(dryRun) });
    },

    moveTo(x, y, { label = '', action = 'move', dryRun = false, durationMs = 220 } = {}) {
      sendCommand({ type: 'move', x, y, label, action, dryRun: Boolean(dryRun), durationMs });
    },

    pulse(x, y, { action = 'click', dryRun = false } = {}) {
      sendCommand({ type: 'pulse', x, y, action, dryRun: Boolean(dryRun) });
    },

    drag(startX, startY, endX, endY, { label = '', dryRun = false, durationMs = 340 } = {}) {
      sendCommand({
        type: 'drag',
        startX,
        startY,
        endX,
        endY,
        label,
        dryRun: Boolean(dryRun),
        durationMs,
      });
    },

    setStatus(text) {
      sendCommand({ type: 'status', text: String(text || '') });
    },

    hide() {
      if (!cursorWin || cursorWin.isDestroyed()) return;
      sendCommand({ type: 'hide' });
      const winRef = cursorWin;
      setTimeout(() => {
        if (winRef && !winRef.isDestroyed()) {
          winRef.hide();
        }
      }, 220);
    },

    destroy() {
      if (cursorWin && !cursorWin.isDestroyed()) {
        cursorWin.destroy();
      }
      cursorWin = null;
      loadPromise = null;
    },
  };
}
