/**
 * Safe desktop action executor for ScreenLens+ Agent Mode.
 *
 * Uses strictly allowlisted Gemini ENVIRONMENT_DESKTOP actions and a single
 * persistent DPI-aware (PER_MONITOR_AWARE_V2) PowerShell Win32 `SendInput`
 * worker communicating over JSONL stdin/stdout (zero temp files on disk).
 *
 * - Restores the user's hardware cursor after clicks/scrolls/drags so the
 *   dedicated Skydive-style agent cursor feels independent.
 * - Uses KEYEVENTF_UNICODE for typing so Turkish Q/F and international layouts
 *   work accurately.
 * - Defaults to dry-run preview unless `dryRun: false` is explicitly passed.
 */

import { spawn } from 'node:child_process';

export const ALLOWED_AGENT_ACTIONS = new Set([
  'click',
  'double_click',
  'triple_click',
  'right_click',
  'middle_click',
  'move',
  'mouse_down',
  'mouse_up',
  'drag_and_drop',
  'drag',
  'scroll',
  'type',
  'press_key',
  'key_down',
  'key_up',
  'hotkey',
  'key_combo',
  'key_combination',
  'take_screenshot',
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
  const { physArgs } = mapActionCoordinates(rawArgs, { screenWidth, screenHeight });
  return physArgs;
}

/**
 * Map normalized 0-1000 coordinates into both local DIP coords (for the cursor overlay)
 * and absolute physical screen pixels (for the DPI-aware Win32 SendInput worker).
 */
export function mapActionCoordinates(
  rawArgs = {},
  { screenWidth = 1920, screenHeight = 1080, pointMapper = null } = {},
) {
  const physArgs = { ...rawArgs };
  delete physArgs.safety_decision;

  const mapPoint = (nx, ny) => {
    if (typeof pointMapper === 'function') {
      return pointMapper(nx, ny);
    }
    const px = denormalizeX(nx, screenWidth);
    const py = denormalizeY(ny, screenHeight);
    return { localDipX: px, localDipY: py, physX: px, physY: py };
  };

  let dipCoords = null;
  if (physArgs.x != null && physArgs.y != null) {
    const mapped = mapPoint(physArgs.x, physArgs.y);
    physArgs.x = mapped.physX;
    physArgs.y = mapped.physY;
    dipCoords = { x: mapped.localDipX, y: mapped.localDipY };
  } else {
    if (physArgs.x != null) physArgs.x = mapPoint(physArgs.x, 0).physX;
    if (physArgs.y != null) physArgs.y = mapPoint(0, physArgs.y).physY;
  }

  if (
    physArgs.start_x != null &&
    physArgs.start_y != null &&
    physArgs.end_x != null &&
    physArgs.end_y != null
  ) {
    const start = mapPoint(physArgs.start_x, physArgs.start_y);
    const end = mapPoint(physArgs.end_x, physArgs.end_y);
    physArgs.start_x = start.physX;
    physArgs.start_y = start.physY;
    physArgs.end_x = end.physX;
    physArgs.end_y = end.physY;
    dipCoords = {
      startX: start.localDipX,
      startY: start.localDipY,
      endX: end.localDipX,
      endY: end.localDipY,
    };
  } else {
    if (physArgs.start_x != null) physArgs.start_x = mapPoint(physArgs.start_x, 0).physX;
    if (physArgs.start_y != null) physArgs.start_y = mapPoint(0, physArgs.start_y).physY;
    if (physArgs.end_x != null) physArgs.end_x = mapPoint(physArgs.end_x, 0).physX;
    if (physArgs.end_y != null) physArgs.end_y = mapPoint(0, physArgs.end_y).physY;
  }

  return { physArgs, dipCoords };
}

/**
 * Normalize official Gemini Desktop scroll args (`direction` + `magnitude_in_pixels`)
 * as well as legacy `delta_y` / `delta_x`.
 */
export function normalizeScrollArgs(args = {}) {
  let deltaX = 0;
  let deltaY = 0;
  if (typeof args.direction === 'string' && args.direction.trim()) {
    const dir = args.direction.trim().toLowerCase();
    const rawMag = args.magnitude_in_pixels != null ? Number(args.magnitude_in_pixels) : 300;
    const mag = Number.isFinite(rawMag) && rawMag > 0 ? rawMag : 300;
    const wheelAmount = Math.max(120, Math.round((mag / 100) * 120));
    if (dir === 'up') deltaY = wheelAmount;
    else if (dir === 'down') deltaY = -wheelAmount;
    else if (dir === 'right') deltaX = wheelAmount;
    else if (dir === 'left') deltaX = -wheelAmount;
  } else {
    if (args.delta_y != null && Number.isFinite(Number(args.delta_y))) {
      deltaY = Math.round(Number(args.delta_y));
    }
    if (args.delta_x != null && Number.isFinite(Number(args.delta_x))) {
      deltaX = Math.round(Number(args.delta_x));
    }
    if (deltaX === 0 && deltaY === 0) {
      deltaY = -360;
    }
  }
  return { deltaX, deltaY };
}

const KEY_NAME_TO_VK = new Map([
  ['ctrl', { vk: 0x11, extended: false }],
  ['control', { vk: 0x11, extended: false }],
  ['lctrl', { vk: 0x11, extended: false }],
  ['rctrl', { vk: 0x11, extended: true }],
  ['alt', { vk: 0x12, extended: false }],
  ['menu', { vk: 0x12, extended: false }],
  ['lalt', { vk: 0x12, extended: false }],
  ['ralt', { vk: 0x12, extended: true }],
  ['shift', { vk: 0x10, extended: false }],
  ['lshift', { vk: 0x10, extended: false }],
  ['rshift', { vk: 0x10, extended: false }],
  ['win', { vk: 0x5B, extended: true }],
  ['meta', { vk: 0x5B, extended: true }],
  ['super', { vk: 0x5B, extended: true }],
  ['windows', { vk: 0x5B, extended: true }],
  ['command', { vk: 0x5B, extended: true }],
  ['cmd', { vk: 0x5B, extended: true }],
  ['lwin', { vk: 0x5B, extended: true }],
  ['enter', { vk: 0x0D, extended: false }],
  ['return', { vk: 0x0D, extended: false }],
  ['tab', { vk: 0x09, extended: false }],
  ['esc', { vk: 0x1B, extended: false }],
  ['escape', { vk: 0x1B, extended: false }],
  ['backspace', { vk: 0x08, extended: false }],
  ['bs', { vk: 0x08, extended: false }],
  ['delete', { vk: 0x2E, extended: true }],
  ['del', { vk: 0x2E, extended: true }],
  ['insert', { vk: 0x2D, extended: true }],
  ['ins', { vk: 0x2D, extended: true }],
  ['space', { vk: 0x20, extended: false }],
  ['spacebar', { vk: 0x20, extended: false }],
  ['up', { vk: 0x26, extended: true }],
  ['arrowup', { vk: 0x26, extended: true }],
  ['down', { vk: 0x28, extended: true }],
  ['arrowdown', { vk: 0x28, extended: true }],
  ['left', { vk: 0x25, extended: true }],
  ['arrowleft', { vk: 0x25, extended: true }],
  ['right', { vk: 0x27, extended: true }],
  ['arrowright', { vk: 0x27, extended: true }],
  ['home', { vk: 0x24, extended: true }],
  ['end', { vk: 0x23, extended: true }],
  ['pageup', { vk: 0x21, extended: true }],
  ['pgup', { vk: 0x21, extended: true }],
  ['pagedown', { vk: 0x22, extended: true }],
  ['pgdn', { vk: 0x22, extended: true }],
  ['capslock', { vk: 0x14, extended: false }],
  ['printscreen', { vk: 0x2C, extended: true }],
  ['f1', { vk: 0x70, extended: false }],
  ['f2', { vk: 0x71, extended: false }],
  ['f3', { vk: 0x72, extended: false }],
  ['f4', { vk: 0x73, extended: false }],
  ['f5', { vk: 0x74, extended: false }],
  ['f6', { vk: 0x75, extended: false }],
  ['f7', { vk: 0x76, extended: false }],
  ['f8', { vk: 0x77, extended: false }],
  ['f9', { vk: 0x78, extended: false }],
  ['f10', { vk: 0x79, extended: false }],
  ['f11', { vk: 0x7A, extended: false }],
  ['f12', { vk: 0x7B, extended: false }],
]);

/**
 * Parse a key array (from `hotkey`) or string (like `"Ctrl+Shift+T"` / `"ArrowDown"`)
 * into Win32 virtual key descriptors `{ vk, extended }`.
 */
export function parseVirtualKeyCodes(keysInput) {
  let tokens = [];
  if (Array.isArray(keysInput)) {
    for (const item of keysInput) {
      const str = String(item || '').trim();
      if (!str) continue;
      if (str.includes('+') && str.length > 1) {
        tokens.push(...str.split('+').map((p) => p.trim()).filter(Boolean));
      } else {
        tokens.push(str);
      }
    }
  } else {
    const raw = String(keysInput || '').trim();
    if (!raw) return [];
    tokens = raw === '+' ? ['+'] : raw.split('+').map((p) => p.trim()).filter(Boolean);
  }

  const out = [];
  for (const rawTok of tokens) {
    const norm = rawTok.toLowerCase().replace(/[\s_-]+/g, '');
    if (KEY_NAME_TO_VK.has(norm)) {
      out.push(KEY_NAME_TO_VK.get(norm));
      continue;
    }
    if (norm.length === 1) {
      const upper = norm.toUpperCase();
      const code = upper.charCodeAt(0);
      if ((code >= 0x41 && code <= 0x5A) || (code >= 0x30 && code <= 0x39)) {
        out.push({ vk: code, extended: false });
      }
    }
  }
  return out;
}

/**
 * Map human-readable key combos like "Ctrl+Shift+T" or "Enter" to Windows SendKeys syntax.
 * Kept exported for backward compatibility.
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

// ---------------------------------------------------------------------------
// Persistent DPI-aware Win32 SendInput PowerShell worker (zero temp files)
// ---------------------------------------------------------------------------
const WORKER_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class SLWin32 {
  public const uint INPUT_MOUSE = 0;
  public const uint INPUT_KEYBOARD = 1;

  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  public const uint MOUSEEVENTF_WHEEL = 0x0800;
  public const uint MOUSEEVENTF_HWHEEL = 0x1000;

  public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public const uint KEYEVENTF_UNICODE = 0x0004;

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT {
    public int X;
    public int Y;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }

  [DllImport("user32.dll")]
  public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();

  [DllImport("user32.dll")]
  public static extern bool GetCursorPos(out POINT lpPoint);

  [DllImport("user32.dll")]
  public static extern bool SetCursorPos(int X, int Y);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

  public static void EnableDpiAwareness() {
    try {
      if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
    } catch {}
    try { SetProcessDPIAware(); } catch {}
  }

  public static string ActiveWindowTitle() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "";
    StringBuilder sb = new StringBuilder(512);
    int n = GetWindowText(h, sb, sb.Capacity);
    return n > 0 ? sb.ToString() : "";
  }

  public static void SendMouseFlag(uint flags, int data) {
    INPUT[] inputs = new INPUT[1];
    inputs[0].type = INPUT_MOUSE;
    inputs[0].u.mi.dwFlags = flags;
    inputs[0].u.mi.mouseData = unchecked((uint)data);
    SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void ClickCount(int count, uint downFlag, uint upFlag) {
    for (int i = 0; i < count; i++) {
      INPUT[] inputs = new INPUT[2];
      inputs[0].type = INPUT_MOUSE;
      inputs[0].u.mi.dwFlags = downFlag;
      inputs[1].type = INPUT_MOUSE;
      inputs[1].u.mi.dwFlags = upFlag;
      SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
      if (i + 1 < count) System.Threading.Thread.Sleep(35);
    }
  }

  public static void SendKeyVk(ushort vk, bool extended, bool keyUp) {
    INPUT[] inputs = new INPUT[1];
    inputs[0].type = INPUT_KEYBOARD;
    inputs[0].u.ki.wVk = vk;
    inputs[0].u.ki.dwFlags = (extended ? KEYEVENTF_EXTENDEDKEY : 0u) | (keyUp ? KEYEVENTF_KEYUP : 0u);
    SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void TypeUnicode(string text) {
    if (string.IsNullOrEmpty(text)) return;
    foreach (char ch in text) {
      if (ch == '\\r') continue;
      if (ch == '\\n') {
        SendKeyVk(0x0D, false, false);
        SendKeyVk(0x0D, false, true);
        continue;
      }
      INPUT[] inputs = new INPUT[2];
      inputs[0].type = INPUT_KEYBOARD;
      inputs[0].u.ki.wScan = ch;
      inputs[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
      inputs[1].type = INPUT_KEYBOARD;
      inputs[1].u.ki.wScan = ch;
      inputs[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
      SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
      System.Threading.Thread.Sleep(4);
    }
  }
}
"@

[SLWin32]::EnableDpiAwareness()
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $cmd = $line | ConvertFrom-Json
    $op = [string]$cmd.op
    switch ($op) {
      'get_active_window' {
        $title = [SLWin32]::ActiveWindowTitle()
        $resp = @{ ok = $true; title = $title } | ConvertTo-Json -Compress
      }
      'move' {
        [void][SLWin32]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
        $resp = '{"ok":true}'
      }
      'mouse_down' {
        if ($null -ne $cmd.x -and $null -ne $cmd.y) {
          [void][SLWin32]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
          Start-Sleep -Milliseconds 15
        }
        [SLWin32]::SendMouseFlag([SLWin32]::MOUSEEVENTF_LEFTDOWN, 0)
        $resp = '{"ok":true}'
      }
      'mouse_up' {
        if ($null -ne $cmd.x -and $null -ne $cmd.y) {
          [void][SLWin32]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
          Start-Sleep -Milliseconds 15
        }
        [SLWin32]::SendMouseFlag([SLWin32]::MOUSEEVENTF_LEFTUP, 0)
        $resp = '{"ok":true}'
      }
      'click' {
        $saved = New-Object SLWin32+POINT
        $hasSaved = [SLWin32]::GetCursorPos([ref]$saved)
        [void][SLWin32]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
        Start-Sleep -Milliseconds 15
        [SLWin32]::ClickCount(1, [SLWin32]::MOUSEEVENTF_LEFTDOWN, [SLWin32]::MOUSEEVENTF_LEFTUP)
        Start-Sleep -Milliseconds 25
        if ($hasSaved) { [void][SLWin32]::SetCursorPos($saved.X, $saved.Y) }
        $resp = '{"ok":true}'
      }
      'double_click' {
        $saved = New-Object SLWin32+POINT
        $hasSaved = [SLWin32]::GetCursorPos([ref]$saved)
        [void][SLWin32]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
        Start-Sleep -Milliseconds 15
        [SLWin32]::ClickCount(2, [SLWin32]::MOUSEEVENTF_LEFTDOWN, [SLWin32]::MOUSEEVENTF_LEFTUP)
        Start-Sleep -Milliseconds 25
        if ($hasSaved) { [void][SLWin32]::SetCursorPos($saved.X, $saved.Y) }
        $resp = '{"ok":true}'
      }
      'triple_click' {
        $saved = New-Object SLWin32+POINT
        $hasSaved = [SLWin32]::GetCursorPos([ref]$saved)
        [void][SLWin32]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
        Start-Sleep -Milliseconds 15
        [SLWin32]::ClickCount(3, [SLWin32]::MOUSEEVENTF_LEFTDOWN, [SLWin32]::MOUSEEVENTF_LEFTUP)
        Start-Sleep -Milliseconds 25
        if ($hasSaved) { [void][SLWin32]::SetCursorPos($saved.X, $saved.Y) }
        $resp = '{"ok":true}'
      }
      'right_click' {
        $saved = New-Object SLWin32+POINT
        $hasSaved = [SLWin32]::GetCursorPos([ref]$saved)
        [void][SLWin32]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
        Start-Sleep -Milliseconds 15
        [SLWin32]::ClickCount(1, [SLWin32]::MOUSEEVENTF_RIGHTDOWN, [SLWin32]::MOUSEEVENTF_RIGHTUP)
        Start-Sleep -Milliseconds 25
        if ($hasSaved) { [void][SLWin32]::SetCursorPos($saved.X, $saved.Y) }
        $resp = '{"ok":true}'
      }
      'middle_click' {
        $saved = New-Object SLWin32+POINT
        $hasSaved = [SLWin32]::GetCursorPos([ref]$saved)
        [void][SLWin32]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
        Start-Sleep -Milliseconds 15
        [SLWin32]::ClickCount(1, [SLWin32]::MOUSEEVENTF_MIDDLEDOWN, [SLWin32]::MOUSEEVENTF_MIDDLEUP)
        Start-Sleep -Milliseconds 25
        if ($hasSaved) { [void][SLWin32]::SetCursorPos($saved.X, $saved.Y) }
        $resp = '{"ok":true}'
      }
      'scroll' {
        $saved = New-Object SLWin32+POINT
        $hasSaved = [SLWin32]::GetCursorPos([ref]$saved)
        if ($null -ne $cmd.x -and $null -ne $cmd.y) {
          [void][SLWin32]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
          Start-Sleep -Milliseconds 15
        }
        if ([int]$cmd.delta_y -ne 0) {
          [SLWin32]::SendMouseFlag([SLWin32]::MOUSEEVENTF_WHEEL, [int]$cmd.delta_y)
        }
        if ([int]$cmd.delta_x -ne 0) {
          [SLWin32]::SendMouseFlag([SLWin32]::MOUSEEVENTF_HWHEEL, [int]$cmd.delta_x)
        }
        Start-Sleep -Milliseconds 25
        if ($hasSaved) { [void][SLWin32]::SetCursorPos($saved.X, $saved.Y) }
        $resp = '{"ok":true}'
      }
      'drag' {
        $saved = New-Object SLWin32+POINT
        $hasSaved = [SLWin32]::GetCursorPos([ref]$saved)
        [void][SLWin32]::SetCursorPos([int]$cmd.start_x, [int]$cmd.start_y)
        Start-Sleep -Milliseconds 15
        [SLWin32]::SendMouseFlag([SLWin32]::MOUSEEVENTF_LEFTDOWN, 0)
        Start-Sleep -Milliseconds 40
        $steps = 8
        for ($i = 1; $i -le $steps; $i++) {
          $nx = [int]([double]$cmd.start_x + ([double]$cmd.end_x - [double]$cmd.start_x) * ($i / $steps))
          $ny = [int]([double]$cmd.start_y + ([double]$cmd.end_y - [double]$cmd.start_y) * ($i / $steps))
          [void][SLWin32]::SetCursorPos($nx, $ny)
          Start-Sleep -Milliseconds 16
        }
        [SLWin32]::SendMouseFlag([SLWin32]::MOUSEEVENTF_LEFTUP, 0)
        Start-Sleep -Milliseconds 25
        if ($hasSaved) { [void][SLWin32]::SetCursorPos($saved.X, $saved.Y) }
        $resp = '{"ok":true}'
      }
      'type' {
        $saved = New-Object SLWin32+POINT
        $hasSaved = [SLWin32]::GetCursorPos([ref]$saved)
        $moved = $false
        if ($null -ne $cmd.x -and $null -ne $cmd.y) {
          $moved = $true
          [void][SLWin32]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
          Start-Sleep -Milliseconds 15
          [SLWin32]::ClickCount(1, [SLWin32]::MOUSEEVENTF_LEFTDOWN, [SLWin32]::MOUSEEVENTF_LEFTUP)
          Start-Sleep -Milliseconds 50
        }
        if ($cmd.text) {
          [SLWin32]::TypeUnicode([string]$cmd.text)
        }
        if ($cmd.press_enter) {
          [SLWin32]::SendKeyVk(0x0D, $false, $false)
          [SLWin32]::SendKeyVk(0x0D, $false, $true)
        }
        if ($moved -and $hasSaved) {
          Start-Sleep -Milliseconds 25
          [void][SLWin32]::SetCursorPos($saved.X, $saved.Y)
        }
        $resp = '{"ok":true}'
      }
      'key_down' {
        foreach ($k in $cmd.vks) {
          [SLWin32]::SendKeyVk([uint16]$k.vk, [bool]$k.extended, $false)
        }
        $resp = '{"ok":true}'
      }
      'key_up' {
        for ($i = $cmd.vks.Count - 1; $i -ge 0; $i--) {
          $k = $cmd.vks[$i]
          [SLWin32]::SendKeyVk([uint16]$k.vk, [bool]$k.extended, $true)
        }
        $resp = '{"ok":true}'
      }
      'hotkey' {
        foreach ($k in $cmd.vks) {
          [SLWin32]::SendKeyVk([uint16]$k.vk, [bool]$k.extended, $false)
          Start-Sleep -Milliseconds 10
        }
        Start-Sleep -Milliseconds 25
        for ($i = $cmd.vks.Count - 1; $i -ge 0; $i--) {
          $k = $cmd.vks[$i]
          [SLWin32]::SendKeyVk([uint16]$k.vk, [bool]$k.extended, $true)
          Start-Sleep -Milliseconds 10
        }
        $resp = '{"ok":true}'
      }
      default {
        $resp = @{ ok = $false; error = "Unknown op: $op" } | ConvertTo-Json -Compress
      }
    }
    [Console]::Out.WriteLine($resp)
    [Console]::Out.Flush()
  } catch {
    $errMsg = $_.Exception.Message
    $resp = @{ ok = $false; error = $errMsg } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($resp)
    [Console]::Out.Flush()
  }
}
`;

let workerProc = null;
let workerReady = false;
let workerStdoutBuf = '';
let readyWaiters = [];
let pendingReplies = [];

function rejectAllPending(err) {
  for (const w of readyWaiters) {
    clearTimeout(w.timer);
    w.reject(err);
  }
  readyWaiters = [];
  for (const p of pendingReplies) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  pendingReplies = [];
}

function handleWorkerLine(rawLine) {
  const line = rawLine.trim();
  if (!line) return;
  if (!workerReady) {
    if (line === 'READY') {
      workerReady = true;
      for (const w of readyWaiters) {
        clearTimeout(w.timer);
        w.resolve();
      }
      readyWaiters = [];
    }
    return;
  }
  const next = pendingReplies.shift();
  if (!next) return;
  clearTimeout(next.timer);
  try {
    next.resolve(JSON.parse(line));
  } catch {
    next.resolve({ ok: false, error: `Invalid worker JSON: ${line.slice(0, 200)}` });
  }
}

function ensureWorker() {
  if (workerProc && !workerProc.killed && workerProc.exitCode === null) {
    if (workerReady) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Win32 worker startup timed out.')), 15000);
      readyWaiters.push({ resolve, reject, timer });
    });
  }

  const encoded = Buffer.from(WORKER_PS_SCRIPT, 'utf16le').toString('base64');
  workerReady = false;
  workerStdoutBuf = '';

  workerProc = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-NoLogo', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  workerProc.stdout.setEncoding('utf8');
  workerProc.stdout.on('data', (chunk) => {
    workerStdoutBuf += chunk;
    let nlIdx;
    while ((nlIdx = workerStdoutBuf.indexOf('\n')) !== -1) {
      const line = workerStdoutBuf.slice(0, nlIdx);
      workerStdoutBuf = workerStdoutBuf.slice(nlIdx + 1);
      handleWorkerLine(line);
    }
  });

  workerProc.stderr.setEncoding('utf8');
  workerProc.stderr.on('data', () => {
    // Keep draining stderr so the pipe buffer never stalls.
  });

  workerProc.once('error', (err) => {
    workerReady = false;
    workerProc = null;
    rejectAllPending(err);
  });

  workerProc.once('exit', (code) => {
    workerReady = false;
    workerProc = null;
    rejectAllPending(new Error(`Win32 worker exited (code ${code ?? 'unknown'}).`));
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Win32 worker startup timed out.')), 15000);
    readyWaiters.push({ resolve, reject, timer });
  });
}

async function sendWorkerCommand(cmd, timeoutMs = 10000) {
  await ensureWorker();
  if (!workerProc || !workerProc.stdin || workerProc.stdin.destroyed) {
    throw new Error('Win32 worker stdin unavailable.');
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = pendingReplies.findIndex((p) => p.timer === timer);
      if (idx !== -1) pendingReplies.splice(idx, 1);
      reject(new Error(`Win32 action timed out (${cmd.op}).`));
    }, timeoutMs);
    pendingReplies.push({ resolve, reject, timer });
    workerProc.stdin.write(`${JSON.stringify(cmd)}\n`, 'utf8');
  });
}

export function warmUpDesktopExecutor() {
  if (process.platform !== 'win32') return;
  ensureWorker().catch(() => {
    // Best-effort pre-warm; real actions will surface startup errors if any.
  });
}

export function shutdownDesktopExecutor() {
  if (workerProc) {
    try {
      workerProc.stdin?.end();
      workerProc.kill();
    } catch {
      // Ignore shutdown errors
    }
    workerProc = null;
    workerReady = false;
  }
  rejectAllPending(new Error('Desktop executor shut down.'));
}

export async function getActiveWindowTitle() {
  if (process.platform !== 'win32') return '';
  try {
    const resp = await sendWorkerCommand({ op: 'get_active_window' }, 5000);
    return resp?.ok && typeof resp.title === 'string' ? resp.title : '';
  } catch {
    return '';
  }
}

export async function executeDesktopAction(actionName, pixelArgs = {}, { dryRun = true } = {}) {
  if (!ALLOWED_AGENT_ACTIONS.has(actionName)) {
    return { ok: false, error: `Unsupported action: ${actionName}` };
  }

  let op = actionName;
  if (op === 'key_combination' || op === 'key_combo' || op === 'press_key') {
    op = 'hotkey';
  } else if (op === 'drag_and_drop') {
    op = 'drag';
  }

  if (op === 'take_screenshot') {
    return { ok: true, dryRun };
  }

  if (op === 'wait') {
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

  const cmd = { op };
  if (pixelArgs.x != null) cmd.x = Math.round(pixelArgs.x);
  if (pixelArgs.y != null) cmd.y = Math.round(pixelArgs.y);
  if (pixelArgs.start_x != null) cmd.start_x = Math.round(pixelArgs.start_x);
  if (pixelArgs.start_y != null) cmd.start_y = Math.round(pixelArgs.start_y);
  if (pixelArgs.end_x != null) cmd.end_x = Math.round(pixelArgs.end_x);
  if (pixelArgs.end_y != null) cmd.end_y = Math.round(pixelArgs.end_y);

  if (op === 'scroll') {
    const { deltaX, deltaY } = normalizeScrollArgs(pixelArgs);
    cmd.delta_x = deltaX;
    cmd.delta_y = deltaY;
  } else if (op === 'type') {
    cmd.text = String(pixelArgs.text || '');
    cmd.press_enter = Boolean(pixelArgs.press_enter);
  } else if (op === 'hotkey' || op === 'key_down' || op === 'key_up') {
    const inputKeys = pixelArgs.keys != null ? pixelArgs.keys : pixelArgs.key;
    const vks = parseVirtualKeyCodes(inputKeys);
    if (vks.length === 0) {
      return { ok: false, error: `Unrecognized key(s): ${JSON.stringify(inputKeys)}` };
    }
    cmd.vks = vks;
  }

  try {
    const resp = await sendWorkerCommand(cmd, 12000);
    if (!resp?.ok) {
      return { ok: false, error: resp?.error || `Action failed: ${actionName}` };
    }
    return { ok: true, dryRun: false };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}
