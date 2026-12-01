# Agent Limits & Quota Monitor (Windows) — Architecture & Implementation Plan

## 1. Executive Summary

This document specifies the technical architecture and implementation details for a dedicated Windows application designed to monitor, calculate, and display real-time usage, limits, and reset times across 5 primary AI coding agent CLIs:
1. **Claude Code** (Anthropic)
2. **Codex CLI** (OpenAI / ChatGPT)
3. **Muse Code CLI** (Meta)
4. **opencode-go** (OpenCode CLI)
5. **AGY** (Google Antigravity CLI)

---

## 2. Form Factor & GUI Recommendation

### 2.1 The Recommended Approach: Modern System Tray + Flyout HUD & Detachable Desktop Widget
For an always-running developer utility, standard full-window desktop apps take too much screen space, while pure background services lack glanceability. 

**Recommended UI Model:**
- **System Tray Icon**: Lives in the Windows Notification Area. Displays a dynamic multi-agent health status badge (Green = all healthy, Orange = any limit > 75%, Red = rate-limited).
- **Flyout HUD (Pop-over)**: Clicking the tray icon opens an Acrylic/Mica styled flyout panel (similar to Windows 11 Action Center or Copilot flyout) showing cards for all 5 agents.
- **Detachable Desktop HUD Widget Mode**: An optional "Pin to Desktop" toggle that keeps a compact, semi-transparent horizontal or vertical pill widget always visible on a secondary monitor or desktop corner.
- **Global Shortcut**: `Win + Alt + U` to immediately toggle the HUD anywhere without switching focus.

### 2.2 Tech Stack Selection

| Framework | Memory Footprint | Developer Setup on Machine | Look & Feel | Recommendation |
| :--- | :--- | :--- | :--- | :--- |
| **Electron + React/Vite + Tailwind** | ~80–120 MB | **Node.js v22.23.3 is already installed** | Modern glassmorphism, smooth animations, Lucide icons, CSS progress rings | **Recommended for fastest development & richest UI** |
| **Python 3.10 (PyQt6 / CustomTkinter)** | ~35–50 MB | **Python 3.10 is already installed** | Clean native Windows look, dark mode, compact | **Best alternative for minimal RAM usage** |
| **C# / .NET 9 WinUI 3 / WPF** | ~30–45 MB | Requires .NET SDK installation | 100% native Windows 11 Fluent UI | Great native, but requires downloading .NET SDK |

> **Verdict**: Use **Node.js (Electron / Tauri / Lightweight Tray Webview)** or **Python (PyQt6)**. Because Node 22 and Python 3.10 are already present on the machine, either provides zero-friction development. A Node-based tray app with a Vite/Tailwind HUD gives the highest aesthetic quality and easiest charting.

---

## 3. Proven Refresh Mechanisms (Zero Token-Cost)

Every single one of the 5 agents has been inspected directly on this machine to identify zero-token, exact-quota endpoints:

```mermaid
flowchart TD
    subgraph Refresh_Orchestrator["Agent Usage Orchestrator (Background Daemon)"]
        Timer["Scheduled Timer (Every 3-5m)"]
        Watcher["File System Watchers (Immediate on CLI Activity)"]
        Manual["User Manual Refresh Trigger"]
    end

    Timer --> Refresh_Orchestrator
    Watcher --> Refresh_Orchestrator
    Manual --> Refresh_Orchestrator

    Refresh_Orchestrator --> CC["Claude Code Module"]
    Refresh_Orchestrator --> CX["Codex Module"]
    Refresh_Orchestrator --> MC["Muse Module"]
    Refresh_Orchestrator --> OC["OpenCode-Go Module"]
    Refresh_Orchestrator --> AG["AGY Antigravity Module"]

    CC -->|HTTPS GET with OAuth| CC_API["api.anthropic.com/api/oauth/usage"]
    CX -->|HTTPS GET with OAuth| CX_API["chatgpt.com/backend-api/codex/usage"]
    MC -->|Subprocess JSON| MC_CLI["muse usage --json"]
    OC -->|Local REST API| OC_API["opencode api GET /api/experimental/usage/limits"]
    AG -->|Credential & Quota API| AG_API["cloudcode-pa.googleapis.com / aicode.googleapis.com"]

    CC_API --> StateStore["Unified Agent State Cache (agent_limits.json)"]
    CX_API --> StateStore
    MC_CLI --> StateStore
    OC_API --> StateStore
    AG_API --> StateStore

    StateStore --> GUI["Flyout HUD & System Tray UI"]
```

---

### 3.1 Claude Code
- **Refresh Method**: Direct REST call to `https://api.anthropic.com/api/oauth/usage`.
- **Authentication**: Bearer token located at `C:\Users\Waritex\.claude\.credentials.json` (`claudeAiOauth.accessToken`).
- **Headers**:
  - `Authorization: Bearer <accessToken>`
  - `anthropic-client: claude-code`
- **Output Extracted**:
  - **5-Hour Window**: `five_hour.utilization` (0–100%) and `five_hour.resets_at` (ISO 8601 UTC timestamp).
  - **Weekly Window**: `seven_day.utilization` (0–100%) and `seven_day.resets_at` (ISO 8601 UTC timestamp).
  - **Weekly Scoped Models**: e.g., Fable / Opus sub-limits.
  - **Cost**: 0 tokens.
- **Passive Trigger Watcher**: Watch `C:\Users\Waritex\.claude\stats-cache.json` or `.credentials.json` for write modifications.

---

### 3.2 Codex CLI
- **Refresh Method**: Direct REST call to `https://chatgpt.com/backend-api/codex/usage`.
- **Authentication**: Token and Account ID at `C:\Users\Waritex\.codex\auth.json` (`tokens.access_token` and `tokens.account_id`).
- **Headers**:
  - `Authorization: Bearer <access_token>`
  - `chatgpt-account-id: <account_id>`
  - `User-Agent: codex-cli/0.167.0`
- **Output Extracted**:
  - **5-Hour Window**: `rate_limit.primary_window.used_percent`, `reset_at` (Unix epoch timestamp), `reset_after_seconds`.
  - **Weekly Window**: `rate_limit.secondary_window.used_percent`, `reset_at` (Unix epoch timestamp), `reset_after_seconds`.
  - **Plan Type & Credits**: `plan_type` (e.g. `team`), `rate_limit_reset_credits.available_count`.
  - **Cost**: 0 tokens.
- **Fallback IPC**: If access token needs refresh, query local daemon via `codex app-server --stdio` with JSON-RPC method `account/rateLimits/read`.
- **Passive Trigger Watcher**: Watch `C:\Users\Waritex\.codex\logs_2.sqlite-wal` for new activity.

---

### 3.3 Muse Code CLI
- **Refresh Method**: Headless CLI execution `muse usage --json`.
- **Execution Time**: ~350ms.
- **Output Extracted**:
  - **Tier**: `allowance.tier` (e.g. "Muse Code Everyday Usage").
  - **Rolling Window**: `allowance.window.usedPercent` and `allowance.window.resetsAtMs` (Epoch ms).
  - **Weekly Window**: `allowance.weekly.usedPercent` and `allowance.weekly.resetsAtMs` (Epoch ms).
  - **Cost**: 0 tokens.
- **Passive Trigger Watcher**: Watch `C:\Users\Waritex\.local\share\muse` session timestamps.

---

### 3.4 opencode-go (OpenCode CLI)
- **Refresh Method**: Local REST API query via `opencode api GET /api/experimental/usage/limits`.
- **Underlying Endpoint**: Can also directly query `http://127.0.0.1:<port>/api/experimental/usage/limits` using password in `C:\Users\Waritex\.config\opencode\service.json`.
- **Output Extracted**:
  - **Rolling (5-Hour) Window**: `data.go.rolling.percent`, `data.go.rolling.limited`, `data.go.rolling.resetsAt`.
  - **Weekly Window**: `data.go.weekly.percent`, `data.go.weekly.resetsAt`.
  - **Monthly Window**: `data.go.monthly.percent`, `data.go.monthly.resetsAt`.
  - **Cost**: 0 tokens.
- **Passive Trigger Watcher**: Watch `C:\Users\Waritex\.local\share\opencode\opencode.db-wal`.

---

### 3.5 AGY (Google Antigravity CLI)
- **Refresh Method**: 
  - Direct query to Google Code Assist backend (`https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist` and quota endpoints) using the OAuth token stored securely in Windows Credential Manager under `gemini:antigravity`.
  - Backup: AGY custom statusline listener (`settings.json` `statusLine` command) storing the incoming `types.StatusLineQuotaBucket` payload.
- **Output Extracted**:
  - Remaining fraction / percentage for Gemini and Antigravity model tiers.
  - Reset timestamp from protobuf Timestamp.
  - Active tier and subscription state.

---

## 4. Application Architecture & Data Flow

### 4.1 Component Structure

```
+-------------------------------------------------------------+
|                  Agent Usage Monitor App                     |
+-------------------------------------------------------------+
|                                                             |
|  [ Tray Service ] <----> [ Shared State Store ]             |
|                                |                            |
|             +------------------+------------------+         |
|             |                                     |         |
|     [ Collectors / Adapters ]             [ GUI Layer ]     |
|     - ClaudeCodeCollector                 - Tray Menu       |
|     - CodexCollector                      - Flyout HUD      |
|     - MuseCollector                       - Desktop Widget  |
|     - OpenCodeCollector                   - Settings Modal  |
|     - AgyCollector                                          |
|             |                                               |
|     [ Refresh Engine ]                                      |
|     - Polling Timer (3m / 5m)                               |
|     - File Watcher (Instant debounce)                       |
|     - Notification Dispatcher                               |
+-------------------------------------------------------------+
```

### 4.2 Unified Agent Limit Schema
Every collector normalizes its provider-specific response into a standard format:

```json
{
  "providerId": "claude-code",
  "displayName": "Claude Code",
  "tier": "Pro",
  "primaryWindow": {
    "label": "5-Hour Session",
    "usedPercent": 23,
    "limitSeconds": 18000,
    "resetsAt": 1794307800000,
    "formattedReset": "10:50 (in 2h 6m)"
  },
  "secondaryWindow": {
    "label": "Weekly Limit",
    "usedPercent": 61,
    "limitSeconds": 604800,
    "resetsAt": 1794466800000,
    "formattedReset": "Thu 07:00 (in 2d 1h)"
  },
  "status": "healthy", // "healthy" | "warning" | "exceeded" | "error"
  "lastUpdated": 1794299000000,
  "extraDetails": {
    "breakdown": "100% Claude Code",
    "extraCreditsAvailable": 0
  }
}
```

---

## 5. UI / UX Design Specifications

### 5.1 Flyout HUD Design (Windows 11 Fluent Style)
- **Dimensions**: 380px width, 520px height, 12px border radius.
- **Color Palette**:
  - Background: `#1e1e24` with 85% opacity backdrop-filter blur (Acrylic effect).
  - Healthy Bar (<70%): `#10b981` (Emerald).
  - Warning Bar (70%–89%): `#f59e0b` (Amber).
  - Danger Bar (>=90%): `#ef4444` (Crimson).
  - Background Track: `rgba(255, 255, 255, 0.08)`.
- **Card Elements per Agent**:
  1. **Header**: Agent Icon + Agent Name + Plan Tag (e.g., `Pro`, `Team`, `Everyday`) + Overall Status Dot.
  2. **5-Hour Limit Section**:
     - Circular progress gauge or linear bar with percentage badge (`23%`).
     - Reset timer badge: `Resets in 2h 6m (10:50)`.
  3. **Weekly Limit Section**:
     - Progress bar with percentage badge (`61%`).
     - Reset timer badge: `Resets Thu 07:00 (2d left)`.
  4. **Status Footer**: Small relative timestamp (`Updated 2m ago`) + Individual refresh icon.

### 5.2 Desktop Mini-Widget (Optional Overlay)
- A compact 280x80px semi-transparent floating strip that can sit above the taskbar or at the screen edge.
- Shows 5 vertical mini-meters side by side: `[ Claude: 23% | Codex: 46% | Muse: 28% | OpenCode: 0% | AGY: 15% ]`.
- Hovering reveals the reset countdown tooltip.

### 5.3 Windows Notifications
- Push a Windows native toast notification when:
  - Any agent crosses **80%** of its 5h or weekly quota ("⚠️ Claude Code at 80% usage").
  - Any agent resets ("🔄 Codex 5-hour limit has reset!").

---

## 6. Refresh Strategies & Throttling Rules

1. **Active Polling Interval**:
   - Default: Every **3 minutes**.
   - Configurable: 1m, 3m, 5m, 10m, or Manual-only.
2. **Event-Driven File Watchers (Debounced 5 seconds)**:
   - When the user runs an agent turn, the CLI touches its auth, database, or log file.
   - The file watcher detects this write, waits 5s for the turn to complete, and triggers an immediate refresh for that agent.
3. **Smart Backoff**:
   - If an API returns `429 Too Many Requests` or `5xx`, that specific collector enters exponential backoff (1m -> 2m -> 5m) without blocking the others.
4. **Token Cost**: **Zero**. None of the collectors call model inference; they only read auth tokens and query management/quota endpoints.
