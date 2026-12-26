/**
 * Safe desktop action executor for ScreenLens+ Agent Mode.
 *
 * Uses strictly allowlisted action types and Windows Win32 user32.dll calls via
 * PowerShell `execFile` (encoded parameters, never string-interpolated shell code).
 * Defaults to dry-run preview unless `dryRun: false` is explicitly passed.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const ALLOWED_AGENT_ACTIONS = new Set([
  'click',
  'double_click',
  'triple_click',
  'right_click',
  'middle_click',
  'move',
  'type',
  'key_combo',
  'key_combination',
  'scroll',
  'drag',
  'wait',
]);

export function denormalizeX(normX, screenWidth) {
  const clamped = Math.max(0, Math.min(1000, Number(normX) || 0));
  return Math.round((clamped / 1000) * screenWidth);
}

export function denormalizeY(normY, screenHeight) {
  const clamped = Math.max(0, Math.min(1000, Number(normY) || 0));
  return Math.round((clamped / 1000) * screenHeight);
}

/**
 * Convert normalized 0-1000 Gemini Computer Use coordinates into real display pixels.
 */
export function denormalizeActionArgs(rawArgs = {}, screenWidth = 1920, screenHeight = 1080) {
  const args = { ...rawArgs };
  if (args.x != null) args.x = denormalizeX(args.x, screenWidth);
  if (args.y != null) args.y = denormalizeY(args.y, screenHeight);
  if (args.start_x != null) args.start_x = denormalizeX(args.start_x, screenWidth);
  if (args.start_y != null) args.start_y = denormalizeY(args.start_y, screenHeight);
  if (args.end_x != null) args.end_x = denormalizeX(args.end_x, screenWidth);
  if (args.end_y != null) args.end_y = denormalizeY(args.end_y, screenHeight);
  delete args.safety_decision;
  return args;
}

/**
 * Map human-readable key combos like "Ctrl+Shift+T" or "Enter" to Windows SendKeys syntax.
 */
export function toSendKeysSyntax(combo) {
  const raw = String(combo || '').trim();
  if (!raw) return '';
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean);
  let mods = '';
  let mainKey = '';
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i].toLowerCase();
    if (token === 'ctrl' || token === 'control') mods += '^';
    else if (token === 'alt' || token === 'menu') mods += '%';
    else if (token === 'shift') mods += '+';
    else if (token === 'win' || token === 'meta' || token === 'super') mainKey = '^{ESC}';
    else if (token === 'enter' || token === 'return') mainKey = '{ENTER}';
    else if (token === 'tab') mainKey = '{TAB}';
    else if (token === 'esc' || token === 'escape') mainKey = '{ESC}';
    else if (token === 'backspace' || token === 'bs') mainKey = '{BACKSPACE}';
    else if (token === 'delete' || token === 'del') mainKey = '{DELETE}';
    else if (token === 'space') mainKey = ' ';
    else if (token === 'up') mainKey = '{UP}';
    else if (token === 'down') mainKey = '{DOWN}';
    else if (token === 'left') mainKey = '{LEFT}';
    else if (token === 'right') mainKey = '{RIGHT}';
    else if (token === 'home') mainKey = '{HOME}';
    else if (token === 'end') mainKey = '{END}';
    else if (token === 'pgup' || token === 'pageup') mainKey = '{PGUP}';
    else if (token === 'pgdn' || token === 'pagedown') mainKey = '{PGDN}';
    else if (/^f([1-9]|1[0-2])$/.test(token)) mainKey = `{${token.toUpperCase()}}`;
    else if (token.length === 1) mainKey = token;
  }
  return `${mods}${mainKey}`;
}

export function escapeSendKeysLiteral(text) {
  return String(text || '').replace(/([+^%~(){}[\]])/g, '{$1}');
}

async function runPowerShellJson(script, payload) {
  const envPayload = JSON.stringify(payload || {});
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      windowsHide: true,
      timeout: 12000,
      env: { ...process.env, SLPLUS_PAYLOAD: envPayload },
    },
  );
  return stdout.trim();
}

const ACTIVE_WINDOW_PS = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class SLWinTitle {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
}
"@
$h = [SLWinTitle]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 256
[void][SLWinTitle]::GetWindowText($h, $sb, 256)
$sb.ToString()
`;

const ACTION_EXEC_PS = `
$p = $env:SLPLUS_PAYLOAD | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SLInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
}
"@
$LEFTDOWN = 0x0002; $LEFTUP = 0x0004; $RIGHTDOWN = 0x0008; $RIGHTUP = 0x0010;
$MIDDLEDOWN = 0x0020; $MIDDLEUP = 0x0040; $WHEEL = 0x0800;

switch ($p.action) {
  'move' { [void][SLInput]::SetCursorPos([int]$p.x, [int]$p.y) }
  'click' {
    [void][SLInput]::SetCursorPos([int]$p.x, [int]$p.y)
    [SLInput]::mouse_event($LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
    [SLInput]::mouse_event($LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
  }
  'double_click' {
    [void][SLInput]::SetCursorPos([int]$p.x, [int]$p.y)
    for ($i = 0; $i -lt 2; $i++) {
      [SLInput]::mouse_event($LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
      [SLInput]::mouse_event($LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
    }
  }
  'triple_click' {
    [void][SLInput]::SetCursorPos([int]$p.x, [int]$p.y)
    for ($i = 0; $i -lt 3; $i++) {
      [SLInput]::mouse_event($LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
      [SLInput]::mouse_event($LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
    }
  }
  'right_click' {
    [void][SLInput]::SetCursorPos([int]$p.x, [int]$p.y)
    [SLInput]::mouse_event($RIGHTDOWN, 0, 0, 0, [UIntPtr]::Zero)
    [SLInput]::mouse_event($RIGHTUP, 0, 0, 0, [UIntPtr]::Zero)
  }
  'middle_click' {
    [void][SLInput]::SetCursorPos([int]$p.x, [int]$p.y)
    [SLInput]::mouse_event($MIDDLEDOWN, 0, 0, 0, [UIntPtr]::Zero)
    [SLInput]::mouse_event($MIDDLEUP, 0, 0, 0, [UIntPtr]::Zero)
  }
  'scroll' {
    [void][SLInput]::SetCursorPos([int]$p.x, [int]$p.y)
    [SLInput]::mouse_event($WHEEL, 0, 0, [int]$p.delta_y, [UIntPtr]::Zero)
  }
  'drag' {
    [void][SLInput]::SetCursorPos([int]$p.start_x, [int]$p.start_y)
    [SLInput]::mouse_event($LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 80
    [void][SLInput]::SetCursorPos([int]$p.end_x, [int]$p.end_y)
    [SLInput]::mouse_event($LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
  }
  'type' {
    if ($null -ne $p.x -and $null -ne $p.y) {
      [void][SLInput]::SetCursorPos([int]$p.x, [int]$p.y)
      [SLInput]::mouse_event($LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
      [SLInput]::mouse_event($LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 60
    }
    if ($p.sendkeys) { [System.Windows.Forms.SendKeys]::SendWait([string]$p.sendkeys) }
    if ($p.press_enter) { [System.Windows.Forms.SendKeys]::SendWait('{ENTER}') }
  }
  'key_combo' {
    if ($p.sendkeys) { [System.Windows.Forms.SendKeys]::SendWait([string]$p.sendkeys) }
  }
}
`;

export async function getActiveWindowTitle() {
  if (process.platform !== 'win32') return '';
  try {
    return await runPowerShellJson(ACTIVE_WINDOW_PS, {});
  } catch {
    return '';
  }
}

export async function executeDesktopAction(actionName, pixelArgs = {}, { dryRun = true } = {}) {
  const normalizedName = actionName === 'key_combination' ? 'key_combo' : actionName;
  if (!ALLOWED_AGENT_ACTIONS.has(actionName)) {
    return { ok: false, error: `Unsupported action: ${actionName}` };
  }

  if (normalizedName === 'wait') {
    const secs = Math.max(0.05, Math.min(10, Number(pixelArgs.seconds ?? 1)));
    await new Promise((r) => setTimeout(r, secs * 1000));
    return { ok: true, dryRun };
  }

  if (dryRun) {
    return { ok: true, dryRun: true };
  }

  if (process.platform !== 'win32') {
    return { ok: true, dryRun: false, simulated: true };
  }

  const payload = { action: normalizedName };
  if (pixelArgs.x != null) payload.x = Math.round(pixelArgs.x);
  if (pixelArgs.y != null) payload.y = Math.round(pixelArgs.y);
  if (pixelArgs.start_x != null) payload.start_x = Math.round(pixelArgs.start_x);
  if (pixelArgs.start_y != null) payload.start_y = Math.round(pixelArgs.start_y);
  if (pixelArgs.end_x != null) payload.end_x = Math.round(pixelArgs.end_x);
  if (pixelArgs.end_y != null) payload.end_y = Math.round(pixelArgs.end_y);
  if (pixelArgs.delta_y != null) payload.delta_y = Math.round(pixelArgs.delta_y);
  if (normalizedName === 'type') {
    payload.sendkeys = escapeSendKeysLiteral(pixelArgs.text || '');
    payload.press_enter = Boolean(pixelArgs.press_enter);
  } else if (normalizedName === 'key_combo') {
    payload.sendkeys = toSendKeysSyntax(pixelArgs.keys || '');
  }

  try {
    await runPowerShellJson(ACTION_EXEC_PS, payload);
    return { ok: true, dryRun: false };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}
