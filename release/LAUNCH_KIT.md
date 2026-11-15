# Launch Kit — `agent-guard` (Wave 1 #01)

> Strictly manual posting only on community platforms. Ready-to-copy bilingual launch posts below.

---

## 1. Show HN (Hacker News)

**Title**:
`Show HN: agent-guard – Zero-dep local CLI to catch AI coding agent loops and freeze runaway PIDs`

**Body**:
Hey HN,

I built `agent-guard` after waking up to coding agent sessions that burned $20–$48 retrying the exact same failing command or rewriting the same file 10+ times.

Most existing trackers only count tokens after the fact or support a single agent. `agent-guard` is a single zero-dependency Node.js (>= 20) CLI that works 100% locally:

- Scans **Claude Code** (`~/.claude/projects`), **OpenAI Codex CLI** (`~/.codex/sessions`), and **Antigravity** (`transcript.jsonl`) logs out of the box (or `--dir <path>`).
- Reads native token usage fields when present and transparently labels character-length fallbacks (`tokenSource: "estimated"`).
- Flags **`ERROR_LOOP`** (`>= 3` consecutive tool/step errors, filtering out normal source-file reads) and **`FILE_THRASHING`** (`>= 5` edits to the same file in one session).
- Ships a dark-mode local web HUD on `127.0.0.1:17895` (`agent-guard hud`).
- Optional Pro tier ($19 / ¥49 one-time offline Ed25519 key, no subscription) unlocks `agent-guard watch --budget <usd> --pid <pid>` — dry-run by default, or sends `SIGSTOP` to non-critical PIDs with `--enforce` and prints `kill -CONT <pid>` to resume once you inspect the diff.

Repo: https://github.com/a3152557994-ship-it/agent-guard  
Site & Burn Calculator: https://a3152557994-ship-it.github.io/agent-guard/

Would love feedback on log formats from other agent CLIs you're using (Cursor, Cline, OpenCode, etc.).

---

## 2. V2EX (分享创造)

**标题**:
`[开源工具] 做了一个零依赖本地 CLI：透视 Claude Code / Codex / Antigravity 算力账单，揪出死循环并 SIGSTOP 熔断`

**正文**:
最近用 AI 编程 Agent 跑长任务的时候经常踩坑：一个报错重试死循环、或者对着同一个文件来回改写十几遍，一夜之间烧掉几十美元额度，官方账单却只给总数不告诉你哪段会话在空转。

于是写了一个纯 Node.js (>= 20) 标准库、**零第三方 npm 依赖**的小工具 `agent-guard`（100% 本地解析，不上传任何代码和日志）：

1. **三端日志统一透视**：自动扫描本地 `~/.claude/projects`、`~/.codex/sessions` 和 Antigravity 的 `transcript.jsonl`（也支持 `--dir` 指定目录）。优先读取原生 token 字段，缺失时用字符估算并明确标记 `estimated`。
2. **两类典型死循环雷达**：
   - `ERROR_LOOP`：连续 `>= 3` 次工具/命令报错（自动排除 `read_file` 读源码恰好包含 `error` 字样的误报）；
   - `FILE_THRASHING`：单会话内对同一个文件路径重复写入/修改 `>= 5` 次。
3. **极客风本地看板**：运行 `node bin/agent-guard.mjs hud` 启动 `127.0.0.1:17895` 单页看板（支持中英文切换）。
4. **免费审计 + Pro 买断自动熔断**：
   - `scan`、`top`、`demo`、只读 `hud` 永久免费；
   - 如果需要挂机自动盯盘熔断（`watch --budget 5 --pid <PID> --enforce`），Pro 买断价 **¥49 / $19**（纯离线 Ed25519 激活码，无订阅），触发超预算或 `ERROR_LOOP` 时默认 dry-run，加 `--enforce` 安全发送 `SIGSTOP` 暂停目标进程，排查完执行 `kill -CONT <pid>` 秒恢复。

GitHub 开源仓库：https://github.com/a3152557994-ship-it/agent-guard  
双语官网 & 烧钱损耗计算器：https://a3152557994-ship-it.github.io/agent-guard/

欢迎大家本地跑一下 `node bin/agent-guard.mjs scan` 看看自己过去到底在死循环里烧了多少钱 😂，也欢迎提 Issue 补充更多 Agent 日志格式！

---

## 3. Reddit (`r/ClaudeAI`)

**Title**:
`I wrote a zero-dependency CLI to audit Claude Code / Codex / Antigravity logs for infinite retry loops & file thrashing (with an optional SIGSTOP budget breaker)`

**Body**:
If you leave Claude Code or Codex running unattended, the scariest failure mode isn't a syntax error — it's an agent retrying the same failing test or rewriting the same file 10 times at $0.50–$2.00 per loop turn.

I built **`agent-guard`** (pure Node >= 20 stdlib, zero npm dependencies, 100% local):

- **Free forever (`scan`, `top`, `demo`, `hud`)**:
  - Parses `~/.claude/projects/**/*.jsonl`, `~/.codex/sessions/**/*.jsonl`, and Antigravity transcripts.
  - Flags **`ERROR_LOOP`** (`>= 3` consecutive tool errors) and **`FILE_THRASHING`** (`>= 5` mutations on the same file).
  - Shows USD & CNY cost breakdown + local dark-mode HUD (`127.0.0.1:17895`).
- **Pro ($19 / ¥49 one-time offline license)**:
  - Unlocks `agent-guard watch --budget <usd> --pid <pid> --enforce` which pauses runaway agent PIDs via `SIGSTOP` (with protected OS PID guards and instant `kill -CONT <pid>` resume).

Try a 5-second local audit:
```bash
git clone https://github.com/a3152557994-ship-it/agent-guard.git
cd agent-guard
node bin/agent-guard.mjs scan
```

GitHub: https://github.com/a3152557994-ship-it/agent-guard  
Burn Calculator & Docs: https://a3152557994-ship-it.github.io/agent-guard/
