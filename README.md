# ScreenLens+

A separate fork of **ScreenLens** that keeps **all original files, WebGL2 Genie animations, liquid prism glass UI, Ask Mode, History, File Search, and App Launcher** — and adds a **Freefall-style Agent Mode** powered by the **Gemini Computer Use** Interactions API.

## What's New in ScreenLens+

- **Ask Mode (Original ScreenLens, default)**: Still strictly read-only, RAM-only single-frame reads, `store: false`, zero screenshots saved.
- **Agent Mode (Freefall-style clicking & typing)**:
  - Toggle instantly with the subtle **cursor icon** in the glass dome crown (or inside **Settings → Agent Mode (Freefall)**).
  - Powered by `gemini-helium` with the built-in `computer_use` tool (`environment: "desktop"`, prompt injection detection enabled).
  - **Dry-run by default**: Previews planned clicks (`(x, y)`) and keystrokes as live step pills inside the overlay until you enable **Allow live OS clicks & keystrokes** (in Settings or the system tray menu).
  - **Multi-layered Safety Gate** (`electron/agent-safety.mjs`):
    - Enforces Gemini's built-in `safety_decision` (`require_confirmation` / `blocked`).
    - Guards password manager and wallet windows (`1Password`, `Bitwarden`, `KeePass`, `LastPass`, `Dashlane`, etc.).
    - Pauses with a glass **Allow / Cancel** confirmation card before irreversible or sensitive actions (`send`, `submit`, `delete`, `pay`, `password`, `Alt+F4`, etc.).
    - Optional calibrated risk scoring via **`gemini-decision-2`** (`v1beta` Decisions API).
  - **Double-`Esc` Kill Switch**: Press `Esc` twice quickly during any active agent run to stop immediately.
  - **Native Windows Executor** (`electron/desktop-executor.mjs`): Allowlisted actions (`click`, `double_click`, `right_click`, `type`, `key_combo`, `scroll`, `drag`, `wait`) via Win32 `user32.dll` (`SetCursorPos`, `mouse_event`, `SendKeys`).

## Quick Start

```bash
npm install
npm start
```

1. Open **Settings** and paste your `GEMINI_API_KEY`.
2. Use **Ask Mode** as usual (default), or click the **cursor icon** in the top dome to switch to **Agent Mode**.
3. Run a safe **dry-run** task first to see the planned step pills.
4. When ready, enable **Allow live OS clicks & keystrokes** in **Settings** (or the tray menu) so ScreenLens+ can click and type for you.
5. Press **`Esc` twice** anytime to stop an active agent run.

## Verification

```bash
# Agent Mode unit & integration tests
node test/agent.mjs

# Original ScreenLens smoke test (on Windows with Electron installed)
npm test
```
