# agent-guard

> 100% Free & Open-Source Zero-Dependency AI Coding Agent Cost X-Ray, Loop Anomaly Detector (`ERROR_LOOP` / `FILE_THRASHING`), and `SIGSTOP` Budget Circuit Breaker.  
> 100% 免费开源无锁版 · 零依赖 AI 编程 Agent 算力账单透视与死循环预算熔断器（支持 **Claude Code**、**OpenAI Codex CLI**、**Antigravity**）。

🌐 **Live Site & Burn Calculator**: https://a3152557994-ship-it.github.io/agent-guard/  
📦 **Repository**: https://github.com/a3152557994-ship-it/agent-guard

---

## Core Capabilities (100% Free & Unlocked)

- **Unified 3-Agent Scanner**: Automatically scans Claude Code (`~/.claude/projects/**/*.jsonl`), OpenAI Codex CLI (`~/.codex/sessions/**/*.jsonl`), and Google Antigravity (`~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`), or any custom `--dir <path>`.
- **`ERROR_LOOP` Detection (`>= 3`)**: Flags consecutive tool/step failures while ignoring normal file-read contents.
- **`FILE_THRASHING` Detection (`>= 5`)**: Catches sessions rewriting/editing the exact same file path 5+ times.
- **Automated `SIGSTOP` Circuit Breaker (Free Out-of-the-Box)**: `watch --budget <usd> --pid <pid> --enforce` monitors active sessions in real time and pauses runaway non-critical processes with `SIGSTOP` (printing `kill -CONT <pid>` for instant recovery) — **no registration or activation key required**.

---

## Quick Start

```bash
git clone https://github.com/a3152557994-ship-it/agent-guard.git
cd agent-guard

# 1. Audit your machine's real agent logs
node bin/agent-guard.mjs scan

# 2. Launch dark-mode local HUD at http://127.0.0.1:17895
node bin/agent-guard.mjs hud

# 3. Guard an active agent session with automatic SIGSTOP circuit breaking
node bin/agent-guard.mjs watch --budget 5.00 --pid <AGENT_PID> --enforce
```

---

## Enterprise Customization & 1v1 Remote Setup (数创引擎工作室)

Need team-wide AI cost governance, AWS Bedrock / Vertex AI 1v1 zero-downtime setup, or custom automation tools?
- **Studio**: 数创引擎工作室
- **Email**: `3152557994@qq.com` / `a3152557994@gmail.com`
- **WeChat / QQ**: `3152557994`

## License

MIT — 100% free & open source.
