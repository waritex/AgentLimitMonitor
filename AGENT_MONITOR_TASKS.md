# Agent Limits & Quota Monitor — Implementation Tasks

This task checklist tracks the progress of the implementation across all 5 phases.

---

## Phase 1: Project Scaffolding & Core Architecture
- [x] **Task 1.1**: Initialize project repository structure (Node.js + Electron with dark theme HUD)
- [x] **Task 1.2**: Implement Unified State Store & Data Models (Schema, health aggregator)

---

## Phase 2: Agent Usage Collectors (Zero-Token Adapters)
- [x] **Task 2.1**: Implement Claude Code Collector (`ClaudeCodeCollector` via Anthropic OAuth endpoint)
- [x] **Task 2.2**: Implement Codex CLI Collector (`CodexCollector` via ChatGPT backend usage endpoint)
- [x] **Task 2.3**: Implement Muse Code Collector (`MuseCollector` via `muse usage --json`)
- [x] **Task 2.4**: Implement OpenCode-Go Collector (`OpenCodeCollector` via `opencode api`)
- [x] **Task 2.5**: Implement AGY Collector (`AgyCollector` via WinCred and Cloud Code Assist PA)

---

## Phase 3: Refresh Engine & Background Orchestrator
- [x] **Task 3.1**: Implement Polling Timer & Scheduler (3-minute auto-refresh with jitter prevention)
- [x] **Task 3.2**: Implement Event-Driven File Watchers (`AgentFileWatcher` debouncing turns on file touch)
- [x] **Task 3.3**: Windows Tray Badging & Status Color Logic (Green < 70%, Yellow >= 70%, Red >= 90%)

---

## Phase 4: GUI Implementation (Flyout HUD & Desktop Widget)
- [x] **Task 4.1**: Build System Tray Flyout Window (Frameless, Acrylic/Mica blurred, auto-positioned above tray)
- [x] **Task 4.2**: Design Agent Cards Component (5-Hour & Weekly progress bars, live second countdown ticker)
- [x] **Task 4.3**: Build Desktop Mini-Widget Mode (Detachable floating always-on-top pill dock)
- [x] **Task 4.4**: Global Hotkey Support (`Ctrl + Alt + U` / `Win + Alt + U` to toggle HUD anywhere)
- [x] **Task 4.5**: Local Web Dashboard Server (`http://127.0.0.1:48199` with real-time Server-Sent Events)

---

## Phase 5: Packaging & Launch Helpers
- [x] **Task 5.1**: Double-clickable Windows Launchers (`start.bat` and silent background `start-hidden.vbs`)
- [x] **Task 5.2**: End-to-End Live Verification across all 5 live agents (Verified with 0 token consumption)

---

## Phase 6: Full Standalone App & Cross-Device Auto-Discovery
- [x] **Task 6.1**: Native Windows Standalone Executable (`dist/AgentLimitsMonitor-win32-x64/AgentLimitsMonitor.exe` with zero CMD window)
- [x] **Task 6.2**: Desktop Shortcut Generator (`Agent Limits Monitor.lnk` on Windows Desktop with custom `.ico`)
- [x] **Task 6.3**: Cross-Device Auto-Discovery Engine (`discovery.js` probing binary paths, tokens, auth states)
- [x] **Task 6.4**: Auto-Activation & Config Synchronization (Auto-enables detected agents, disables missing ones, writes to `config.json`)
- [x] **Task 6.5**: Settings UI Discovery Controls (Live "Auto-Detect" button, real-time `✓ INSTALLED` / `NOT FOUND` badges)
