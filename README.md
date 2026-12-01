# AI Agent Limits & Quota Monitor

A cross-platform **Windows, macOS, and Linux** System Tray application, Desktop Widget, and local Web Dashboard that monitors real-time 5-hour rolling limits, weekly limits, and reset countdowns across your AI coding agents:

- 🟠 **Claude Code** (Anthropic — file credentials + macOS Keychain support)
- 🟢 **Codex CLI** (OpenAI)
- ⚫ **Grok** (xAI)
- 🔵 **Muse Code CLI** (Meta)
- 🟣 **OpenCode-Go** (OpenCode)
- 🔷 **AGY** (Google Antigravity — CLI, Docker profiles, and zero-Python SQLite/WASM state reader)

---

## Key Features

- **Cross-Platform (Windows, macOS, Linux):**
  - Native system tray / menu bar integration (including Linux AppIndicator context menu & macOS menu bar + `⌘⌥U` shortcut).
  - Automatic login-shell `PATH` hydration on macOS & Linux when launched from Finder/Dock/Desktop menus.
  - Cross-platform "Start with Windows" / "Start at Login" (Registry on Windows, Login Items on macOS, XDG `.desktop` autostart on Linux).
- **Multi-Account & Multi-Profile Support:**
  - Monitor multiple accounts simultaneously (`~/.claude*`, `~/.codex*`, `~/.grok*`, `~/.agy-docker/profiles/*`).
  - Add custom profiles in Settings via **"+ Add Account"**.
- **Display & Pinning Modes:**
  - Instant toggle between **Remaining % (`% Left`)** and **Usage % (`% Used`)**.
  - **Normal Popup**, **Pin Full Dashboard** (always-on-top), and **Mini Dock Widget**.
- **Zero Token Cost & Real-Time File Watching:**
  - Queries local credentials, SQLite/protobuf state, and billing/quota APIs directly without invoking LLMs.
  - Parent-directory file watchers trigger single-agent updates as soon as a CLI finishes a turn.
- **Built-In Local Web Server (`http://127.0.0.1:48199`):**
  - Hardened localhost-only HTTP/SSE server (automatic ephemeral port fallback if `48199` is busy) that also runs headless via `npm run web`.

---

## Installation & Portable Mode

### Installed Mode (Recommended for Daily Use)
- **Windows:** Run `AgentLimitsMonitor-Setup-<ver>-win-x64.exe` (installs per-user into `%LOCALAPPDATA%` with Start Menu/Desktop shortcuts; config stored in `%APPDATA%\AgentLimitsMonitor\config.json`).
- **macOS:** Open `AgentLimitsMonitor-<ver>-mac-arm64.dmg` (Apple Silicon) or `*-x64.dmg` (Intel) and drag to **Applications** (config stored in `~/Library/Application Support/AgentLimitsMonitor/config.json`).
- **Linux:** Install the `.deb` package (`sudo apt install ./AgentLimitsMonitor-*-linux-x64.deb`) or run the `.AppImage` (config stored in `~/.config/AgentLimitsMonitor/config.json`).

### Portable Mode (Zero-Install, Self-Contained Data)
- **Windows Portable Archives (`*-win-x64-portable.7z` smallest / `*-win-x64-portable.zip` Explorer-native) & Linux Portable (`*-linux-x64.tar.xz`):**
  - Includes a `.portable` marker file next to the executable.
  - Extract anywhere (USB drive, synced folder, or user directory) and launch — settings are saved locally to `./data/config.json` right beside the app.
- **Windows Single-File Portable (`*-win-x64-portable.exe`):**
  - Single executable; stores data in `./data/config.json` beside the `.exe`.
- **Custom Data Directory:** Set `AGENT_MONITOR_DATA_DIR=/path/to/dir` to override config storage on any OS.

---

## Development & Building

```bash
# Install dependencies
npm install

# Run Tauri v2 dev mode
npm run tauri:dev

# Run Rust backend & security tests
npm run tauri:test

# Build Windows Tauri v2 Installer + Standalone Portable EXE + Portable ZIP + SHA256SUMS.txt
npm run tauri:build:win

# Run legacy Electron dev mode
npm start

# Run headless web daemon only
npm run web

# Run smoke & security tests
npm run test:smoke

# Verify Windows bundle size & ASAR/locale/portable isolation (after dist:win)
npm run test:bundle-size

# Discover local agents
npm run discover

# Build Windows Installer + Portable EXE + Portable 7z/ZIP + SHA256SUMS.txt
npm run dist:win

# Build macOS DMG + ZIP (run on macOS)
npm run dist:mac

# Build Linux AppImage + DEB + tar.xz (run on Linux)
npm run dist:linux
```

---

## Architecture & Adapters

| Provider | Data Source | Extracted Limits |
| :--- | :--- | :--- |
| **Claude Code** | `api.anthropic.com/api/oauth/usage` via `~/.claude/.credentials.json` (or macOS Keychain) | 5h utilization & reset, 7d utilization & reset |
| **Codex CLI** | `chatgpt.com/backend-api/codex/usage` via `~/.codex/auth.json` | 5h rolling window & reset, weekly window & reset, reset credits |
| **Grok** | `cli-chat-proxy.grok.com/v1/billing?format=credits` via `~/.grok/auth.json` | Weekly credits limit `%` & reset, monthly cycle, SuperGrok tier |
| **Muse Code CLI** | `muse usage --json` | Rolling window `%` & reset, weekly allowance `%` & reset |
| **OpenCode-Go** | `opencode api GET /api/experimental/usage/limits` | `go.rolling` `%` & reset, `go.weekly` `%` & reset |
| **AGY (Host & Docker)** | `agy --output-format json -p "/quota"` / pure-JS `sql.js` reader on Antigravity IDE `state.vscdb` / Docker shims | Google AI Pro & Docker tiers, Gemini 5h & weekly limits |
