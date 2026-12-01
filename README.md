# AI Agent Limits & Quota Monitor (Windows)

A dedicated Windows System Tray application & Desktop Widget that monitors, calculates, and displays real-time 5-hour rolling limits, weekly limits, and reset times across all your coding agents:

- 🟠 **Claude Code** (Anthropic)
- 🟢 **Codex CLI** (OpenAI)
- ⚫ **Grok** (xAI)
- 🔵 **Muse Code CLI** (Meta)
- 🟣 **OpenCode-Go** (OpenCode)
- 🔷 **AGY** (Google Antigravity - Gemini Models)

---

## What's New & Key Features

- **Multi-Account & Multi-Profile Support**:
  - Monitor **2 or more accounts simultaneously** for any provider (e.g. 2 Claude accounts, 2 Codex accounts, AGY Host vs AGY Docker container).
  - Automatically discovers secondary directories (e.g. `~/.claude-second`, `~/.codex-second`, `~/.claude*`, `~/.codex*`, `~/.grok*`) as well as isolated Docker profiles (`~/.agy-docker/profiles/*.json` & `~/.agy-docker/bin/*.cmd`).
  - Distinguishes accounts with subscript badge notation (`C₁`, `C₂`, `X₁`, `X₂`, `A₁`, `A₂`) and actual subscription tiers (`TEAM`, `PRO`, `PLUS`, `Google AI Pro`, `Google AI (Docker)`).
  - Easily add custom profiles directly in Settings via the **"+ Add Account"** button (supports both file paths and Docker profile names).
  - Event watchers simultaneously monitor all account directories and Docker profiles for real-time CLI activity detection.
- **Configurable View & Ordering**:
  - Reorder cards via ▲ / ▼ buttons in Settings (e.g. put Codex or AGY first).
  - Toggle visibility to show/hide individual agents.
  - Choose auto-sync interval (1m, 3m, 5m, 10m).
  - Preferences persist automatically in `config.json` and `localStorage`.
- **Display Mode Toggle (Remaining % vs Usage %)**:
  - **Remaining % (Left)**: View quota left (e.g., `43% left` on Codex, `64% left` on Weekly).
  - **Usage % (Used)**: View quota consumed (e.g., `57% used` on Codex, `36% used` on Weekly).
  - Quick-toggle button in the titlebar (`% Left` / `% Used`) flips the entire UI instantly.
- **AGY Native Gemini-Only Filtering**:
  - Excludes third-party models (Claude Opus/Sonnet, GPT-OSS).
  - Displays native Google Gemini Pro / Flash 5-hour rolling limit and weekly quota.
  - Detects Google AI Pro tier status and reset timestamps.
- **Two Distinct Pinning Options**:
  - 📌 **Pin Full Dashboard**: Keeps the complete 5-card dashboard always-on-top on your desktop without auto-hiding when clicking away.
  - 🗗 **Mini Dock Widget**: Collapses the window into a sleek floating 5-pill compact dock.
  - **Position Memory**: Unpinning never jumps back to the system tray; your chosen screen position is preserved.
- **Smooth Mouse Scrolling**:
  - Fully scrollable cards container with native mouse wheel acceleration.
- **Zero Token Cost**:
  - Direct integration with local auth caches, protobuf states, and management endpoints without invoking LLMs.
- **Dynamic Tray Status**:
  - Icon turns **Green** (healthy), **Yellow** (warning >= 70%), or **Red** (exceeded >= 90%).
- **Global Hotkey**:
  - Press <kbd>Ctrl + Alt + U</kbd> anywhere in Windows to toggle the HUD.
- **Built-in Web Server**:
  - Runs on `http://127.0.0.1:48199` for browser pinning and remote monitoring.

---

## Quick Start

### 1. Launch Native Windows App (Zero Terminal / Console Window)
Double-click:
- **Desktop Shortcut**: `Agent Limits Monitor.lnk` on your Windows Desktop (with custom app icon)
- **Direct Executable**: `dist\AgentLimitsMonitor-win32-x64\AgentLimitsMonitor.exe`
- Or run `start.bat` (now launches in background and immediately closes CMD)

### 2. Cross-Device Portability & Auto-Discovery
When copied to another machine, the app **automatically detects** which coding agents are installed and authenticated:
- **Auto-Detection on Boot**: Discovers binaries and auth files (`claude`, `codex`, `grok`, `muse`, `opencode`, `agy`).
- **Auto-Activation**: Detected and authenticated agents are automatically set to `visible: true`.
- **Auto-Disable**: Agents not installed on that computer are set to `visible: false`.
- **Persistent State**: Changes are automatically saved to `config.json`.
- **Manual Scan**: Open **Settings** (gear icon) and click **"Auto-Detect"** to re-scan at any time. Each agent displays a live status badge (`✓ INSTALLED`, `⚠️ NEEDS AUTH`, `NOT FOUND`).

### 3. Build & Package Standalone Windows App
To package the portable application for any Windows PC:
```powershell
npm run package-win
```
This builds `dist\AgentLimitsMonitor-win32-x64\AgentLimitsMonitor.exe` (with embedded `.ico`) and generates the Desktop shortcut.

### 4. Test Collector CLI Output
To view a text snapshot of all current agent quotas in terminal:
```powershell
npm run test-collect
```

---

## Architecture & Adapters

| Provider | Data Source | Extracted Limits |
| :--- | :--- | :--- |
| **Claude Code** | `api.anthropic.com/api/oauth/usage` via `~/.claude/.credentials.json` | 5h utilization & UTC reset, 7d utilization & UTC reset |
| **Codex CLI** | `chatgpt.com/backend-api/codex/usage` via `~/.codex/auth.json` | 5h rolling window (18000s) & reset, weekly window (604800s) & reset, reset credits |
| **Grok** | `cli-chat-proxy.grok.com/v1/billing?format=credits` via `~/.grok/auth.json` | Weekly credits limit `%` & reset, monthly cycle, SuperGrok tier |
| **Muse Code CLI** | `muse usage --json` (headless allowance check) | Rolling window `%` & `resetsAtMs`, weekly allowance `%` & `resetsAtMs` |
| **OpenCode-Go** | `opencode api GET /api/experimental/usage/limits` | `go.rolling` `%` & reset, `go.weekly` `%` & reset, workspace details |
| **AGY (Host & Docker)** | Host: `agy -p "/quota"` / `%APPDATA%\...\state.vscdb` | Docker: `docker exec <container> agy -p "/quota"` or `agy2.cmd` | Google AI Pro & Docker tiers, Gemini 5h & weekly limits |

---

## File Structure

```
├── main.js                  # Electron main process (tray, window sizing, pin modes, hotkey, watchers)
├── preload.js               # Safe Electron IPC bridge
├── config.json              # User preferences (display mode, pin mode, order, visibility, interval)
├── watcher.js               # Event-driven file watcher for instant CLI activity detection
├── server.js                # Mini local HTTP API & SSE server on port 48199
├── start.bat                # Windows batch launcher
├── start-hidden.vbs         # Windows silent background launcher
├── collectors/              # Data collector modules
│   ├── index.js             # Collector orchestrator & health analyzer
│   ├── claude.js            # Claude Code collector
│   ├── codex.js             # Codex CLI collector
│   ├── muse.js              # Muse Code collector
│   ├── opencode.js          # OpenCode-Go collector
│   └── agy.js               # AGY / Antigravity Gemini collector
├── scripts/
│   ├── get_agy_quota.py     # Protobuf decoder for Antigravity IDE state
│   ├── get_wincred.py       # Windows Credential Manager reader
│   └── make_icons.js        # Dynamic tray icon generator
├── assets/                  # Tray icons (green, yellow, red) & app icon
└── ui/
    ├── index.html           # Dark acrylic HUD interface & Settings modal
    ├── styles.css           # Fluent Design CSS, progress bars, scrollbars, animations
    └── app.js               # Reactive frontend, SSE subscriber, settings engine, live second ticker
```
