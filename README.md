# agent-guard

> Zero-dependency AI Coding Agent Cost X-Ray, Loop Anomaly Detector (`ERROR_LOOP` / `FILE_THRASHING`), and `SIGSTOP` Budget Circuit Breaker.  
> 零依赖 AI 编程 Agent 算力账单透视与死循环预算熔断器（支持 **Claude Code**、**OpenAI Codex CLI**、**Antigravity**）。

🌐 **Live Site & Burn Calculator**: https://a3152557994-ship-it.github.io/agent-guard/  
📦 **Repository**: https://github.com/a3152557994-ship-it/agent-guard

---

## Why `agent-guard`?

Provider dashboards only tell you **after** your monthly bill spikes. Post-run trackers like `ccusage` tally tokens, but don't catch infinite retry loops or freeze a stuck agent process while you're away from the keyboard.

`agent-guard` runs **100% locally** using only the Node.js (>= 20) standard library (`node:crypto`, `node:http`, `node:fs`) with **zero npm dependencies**:

- **Unified 3-Agent Scanner**: Automatically scans:
  - Claude Code (`~/.claude/projects/**/*.jsonl`)
  - OpenAI Codex CLI (`~/.codex/sessions/**/*.jsonl`)
  - Google Antigravity (`~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`)
  - Or any custom directory via `--dir <path>`
- **`ERROR_LOOP` Detection (`>= 3`)**: Flags consecutive tool/step failures while ignoring normal file-read contents.
- **`FILE_THRASHING` Detection (`>= 5`)**: Catches sessions rewriting/editing the exact same file path 5+ times.
- **Transparent Token & Cost Accounting**: Uses native JSONL token fields (`tokenSource: "native"`) whenever present and transparently labels character-length estimates (`tokenSource: "estimated"`) when logs omit usage metadata, computing both USD and CNY (`1 USD = 7.20 CNY`).
- **Automated `SIGSTOP` Circuit Breaker (Pro)**: `watch --budget <usd> --pid <pid>` monitors active sessions and pauses runaway non-critical processes with `SIGSTOP` (printing `kill -CONT <pid>` for instant recovery).

---

## Quick Start

```bash
git clone https://github.com/a3152557994-ship-it/agent-guard.git
cd agent-guard

# 1. Audit your machine's real agent logs (Free)
node bin/agent-guard.mjs scan

# 2. Preview built-in multi-agent demo report (Free)
node bin/agent-guard.mjs demo

# 3. Launch dark-mode local HUD at http://127.0.0.1:17895 (Free read-only)
node bin/agent-guard.mjs hud
```

Or link globally:

```bash
npm link
agent-guard top --limit 10
```

---

## CLI Reference

| Command | Tier | Description |
| :--- | :--- | :--- |
| `agent-guard scan [--dir <path>] [--limit <n>] [--json]` | Free | Scan all supported agent logs, detect `ERROR_LOOP` & `FILE_THRASHING`, summarize USD/CNY spend |
| `agent-guard top [--dir <path>] [--limit <n>] [--json]` | Free | Show top costly sessions sorted by USD spend |
| `agent-guard demo [--json]` | Free | Run against built-in sample sessions (great for fresh environments) |
| `agent-guard hud [--port 17895] [--host 127.0.0.1] [--demo]` | Free | Start dark-mode web HUD with `/api/summary` & `/api/activate` |
| `agent-guard watch --budget <usd> --pid <pid> [--enforce] [--interval <ms>] [--once]` | **Pro** | Monitor live logs; dry-run logs breach event, `--enforce` sends `SIGSTOP` to safe PIDs and prints `kill -CONT <pid>` |
| `agent-guard activate <OPC1_KEY>` | Pro | Verify offline Ed25519 signature and save license to `~/.config/agent-guard/license.json` |
| `agent-guard status [--json]` | Free | Check current license tier and local config path |

---

## Free vs Pro ($19 / ¥49 One-Time Buyout)

- **Free Forever**: `scan`, `top`, `demo`, JSON export (`--json`), and read-only `hud` dashboard.
- **Pro Lifetime Buyout ($19 USD / ¥49 CNY, no subscription)**: Unlocks automated `watch --budget <usd> --pid <pid>` circuit breaking with `SIGSTOP` protection and offline Ed25519 activation (`OPC1.`).

Order or verify an offline key anytime at: https://a3152557994-ship-it.github.io/agent-guard/#pro  
Order contact: `a3152557994@gmail.com` / `3152557994@qq.com`

---

## Testing

```bash
npm test
```

Runs `node --test tests/*.test.mjs` across Claude Code, Codex CLI, and Antigravity log fixtures, Ed25519 license verification/tamper rejection, breaker PID safety guards, and HUD HTTP endpoints.

---

## License

MIT — core CLI & scanner source code. Pro offline license keys (`OPC1.`) unlock automated `watch` enforcement.
