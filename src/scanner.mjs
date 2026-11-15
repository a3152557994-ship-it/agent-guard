/**
 * Multi-agent session scanner & anomaly detector for agent-guard.
 *
 * Supported JSONL session logs:
 *   1. Claude Code:  ~/.claude/projects/**\/*.jsonl
 *   2. OpenAI Codex: ~/.codex/sessions/**\/*.jsonl
 *   3. Antigravity:  ~/.gemini/antigravity/brain/*\/.system_generated/logs/transcript.jsonl
 *   4. Custom dir:   --dir <path> (all *.jsonl, deduplicating transcript_full.jsonl when transcript.jsonl exists)
 *
 * Token accounting & cost estimation transparency:
 *   - When logs contain native usage fields (`input_tokens`, `cache_read_tokens`,
 *     `cache_creation_input_tokens`, `cached_input_tokens`, `output_tokens`, `total_token_usage`),
 *     those native counts are read directly (`tokenSource: "native"`).
 *   - When native token fields are absent in a log, tokens are locally estimated from
 *     message text and tool call/output character lengths (`~4 chars/token` for ASCII and
 *     `~1.8 chars/token` for CJK/multibyte text, tagged `tokenSource: "estimated"`).
 *   - USD & CNY (1 USD = 7.20 CNY) costs are computed from model-specific per-million-token
 *     reference rates (cached reads priced at 0.10x input rate, cache writes at 1.25x).
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const USD_TO_CNY = 7.2;
export const ERROR_LOOP_THRESHOLD = 3;
export const FILE_THRASHING_THRESHOLD = 5;

const MODEL_PRICING_PER_1M = [
  { match: /opus/i, label: "claude-opus", input: 15.0, cacheRead: 1.5, cacheWrite: 18.75, output: 75.0 },
  { match: /sonnet/i, label: "claude-sonnet", input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 },
  { match: /haiku/i, label: "claude-haiku", input: 0.8, cacheRead: 0.08, cacheWrite: 1.0, output: 4.0 },
  { match: /gpt-5|gpt-6|codex|o3|o4/i, label: "openai-codex", input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 10.0 },
  { match: /gemini.*flash/i, label: "gemini-flash", input: 0.15, cacheRead: 0.0375, cacheWrite: 0.15, output: 0.6 },
  { match: /gemini.*pro|gemini|hydrogen|carbon/i, label: "gemini-pro", input: 1.25, cacheRead: 0.31, cacheWrite: 1.25, output: 10.0 },
];

const DEFAULT_PRICING = {
  label: "default-agent-model",
  input: 3.0,
  cacheRead: 0.3,
  cacheWrite: 3.75,
  output: 15.0,
};

const FILE_MUTATION_TOOLS = new Set([
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "apply_patch",
  "patch",
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "str_replace_editor",
  "str_replace_based_edit_tool",
]);

export function getPricingForModel(modelName = "") {
  const name = String(modelName || "");
  for (const tier of MODEL_PRICING_PER_1M) {
    if (tier.match.test(name)) {
      return tier;
    }
  }
  return DEFAULT_PRICING;
}

/**
 * Local character-length token estimator used only when native token usage
 * fields are missing from session JSONL records.
 */
export function estimateTokensFromText(text) {
  if (!text) return 0;
  const s = typeof text === "string" ? text : JSON.stringify(text);
  if (!s) return 0;
  let cjkCount = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) {
      cjkCount += 1;
    }
  }
  const asciiLike = s.length - cjkCount;
  return Math.max(1, Math.ceil(asciiLike / 4 + cjkCount / 1.8));
}

export function calculateCostUsd(usage, modelName = "") {
  const pricing = getPricingForModel(modelName);
  const input = Math.max(0, Number(usage.inputTokens || 0));
  const cacheRead = Math.max(0, Number(usage.cacheReadTokens || 0));
  const cacheWrite = Math.max(0, Number(usage.cacheWriteTokens || 0));
  const output = Math.max(0, Number(usage.outputTokens || 0));

  const usd =
    (input * pricing.input +
      cacheRead * pricing.cacheRead +
      cacheWrite * pricing.cacheWrite +
      output * pricing.output) /
    1_000_000;

  return Number(usd.toFixed(6));
}

function safeJsonParse(raw) {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function unwrapQuotedString(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    const parsed = safeJsonParse(trimmed);
    if (parsed !== null) return parsed;
  }
  return val;
}

function normalizeToolName(name) {
  return String(name || "")
    .trim()
    .toLowerCase();
}

function extractPathsFromPatchText(text) {
  if (typeof text !== "string" || !text) return [];
  const paths = [];
  const regex = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const p = m[1].trim();
    if (p) paths.push(p);
  }
  return paths;
}

function extractMutationPaths(toolName, rawArgs) {
  const norm = normalizeToolName(toolName);
  let args = rawArgs;
  if (typeof args === "string") {
    const parsed = safeJsonParse(args);
    if (parsed && typeof parsed === "object") {
      args = parsed;
    }
  }

  const found = [];

  if (args && typeof args === "object") {
    const candidateKeys = [
      "Path",
      "path",
      "TargetFile",
      "target_file",
      "file_path",
      "filePath",
      "filename",
      "file",
    ];
    for (const k of candidateKeys) {
      if (args[k] !== undefined && args[k] !== null) {
        const unwrapped = unwrapQuotedString(args[k]);
        if (typeof unwrapped === "string" && unwrapped.trim()) {
          if (FILE_MUTATION_TOOLS.has(norm) || norm.includes("write") || norm.includes("edit") || norm.includes("patch")) {
            found.push(unwrapped.trim());
          }
        }
      }
    }
    if (typeof args.patch === "string") {
      found.push(...extractPathsFromPatchText(args.patch));
    }
    if (typeof args.input === "string") {
      found.push(...extractPathsFromPatchText(args.input));
    }
  }

  if (typeof rawArgs === "string") {
    found.push(...extractPathsFromPatchText(rawArgs));
    // Detect Codex `exec` wrapping `apply_patch` or shell heredoc redirection writes
    if (norm === "exec" || norm === "bash" || norm === "run_command" || norm === "shell") {
      const cmdMatch = rawArgs.match(/(?:cat\s*>\s*|tee\s+(?:-a\s+)?)['"]?([^\s'"|;&>]+)['"]?/g);
      if (cmdMatch) {
        for (const hit of cmdMatch) {
          const cleaned = hit.replace(/^(?:cat\s*>\s*|tee\s+(?:-a\s+)?)/, "").replace(/['"]/g, "").trim();
          if (cleaned && !cleaned.startsWith("-")) found.push(cleaned);
        }
      }
      if (/apply_patch/i.test(rawArgs)) {
        found.push(...extractPathsFromPatchText(rawArgs));
      }
    }
  }

  // Deduplicate within a single tool call
  return [...new Set(found.map((p) => path.normalize(p)))];
}

function isErrorText(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  // Avoid false positives when read_file inspects source code that happens to contain "error"
  if (/^Created At:.*\nCompleted At:.*\n(?:Created At:.*\nCompleted At:.*\n)?Showing lines \d+-\d+/s.test(text)) {
    return false;
  }
  if (/Command exited with code 0\b/i.test(text) || /Process exited with code 0\b/i.test(text)) {
    return false;
  }
  if (/(?:Command|Process) exited with code (?!0\b)\d+/i.test(text)) {
    return true;
  }
  if (/\bexit[_\s]?code["']?\s*[:=]\s*(?!0\b)\d+/i.test(text)) {
    return true;
  }
  if (/Encountered error in step execution:/i.test(text)) {
    return true;
  }
  if (/^(?:Error|ERROR|Fatal|Exception|Traceback \(most recent call last\)):/m.test(text.trim())) {
    return true;
  }
  if (/"is_error"\s*:\s*true/i.test(text)) {
    return true;
  }
  return false;
}

function collectCodexOutputText(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") return item.text || item.content || "";
        return "";
      })
      .join("\n");
  }
  if (output && typeof output === "object") {
    return output.text || output.output || JSON.stringify(output);
  }
  return "";
}

function collectClaudeContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === "string") return b;
        if (!b || typeof b !== "object") return "";
        if (b.type === "text" || b.type === "input_text" || b.type === "output_text") return b.text || "";
        if (b.type === "thinking") return b.thinking || "";
        if (b.type === "tool_use") return `${b.name || ""} ${JSON.stringify(b.input || {})}`;
        if (b.type === "tool_result") return collectClaudeContentText(b.content);
        return b.text || "";
      })
      .join("\n");
  }
  if (content && typeof content === "object") {
    return content.text || JSON.stringify(content);
  }
  return "";
}

function walkJsonlFiles(rootDir, results = [], maxDepth = 8) {
  if (!rootDir || !fs.existsSync(rootDir) || maxDepth < 0) return results;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return results;
  }

  const fileNames = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));

  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".system_generated") {
      // Allow hidden dirs only if rootDir itself was explicitly chosen, skip .git etc.
      if (entry.name === ".git" || entry.name === ".next") continue;
    }
    if (entry.name === "node_modules") continue;
    const full = path.join(rootDir, entry.name);

    if (entry.isDirectory()) {
      walkJsonlFiles(full, results, maxDepth - 1);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      // Prevent 2x double counting in Antigravity logs directory
      if (entry.name === "transcript_full.jsonl" && fileNames.has("transcript.jsonl")) {
        continue;
      }
      results.push(full);
    }
  }
  return results;
}

/**
 * Discover default agent log files or all *.jsonl under a custom --dir.
 */
export function discoverLogFiles({ dir = null, homeDir = os.homedir() } = {}) {
  const discovered = [];

  if (dir) {
    const resolved = path.resolve(dir);
    for (const filePath of walkJsonlFiles(resolved)) {
      discovered.push({ filePath, hintAgent: null });
    }
    return discovered;
  }

  const claudeDir = path.join(homeDir, ".claude", "projects");
  for (const filePath of walkJsonlFiles(claudeDir)) {
    discovered.push({ filePath, hintAgent: "claude-code" });
  }

  const codexDir = path.join(homeDir, ".codex", "sessions");
  for (const filePath of walkJsonlFiles(codexDir)) {
    discovered.push({ filePath, hintAgent: "codex-cli" });
  }

  const agBrainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
  if (fs.existsSync(agBrainDir)) {
    let convDirs = [];
    try {
      convDirs = fs.readdirSync(agBrainDir, { withFileTypes: true });
    } catch {
      convDirs = [];
    }
    for (const d of convDirs) {
      if (!d.isDirectory()) continue;
      const transcriptPath = path.join(agBrainDir, d.name, ".system_generated", "logs", "transcript.jsonl");
      if (fs.existsSync(transcriptPath)) {
        discovered.push({ filePath: transcriptPath, hintAgent: "antigravity" });
      }
    }
  }

  return discovered;
}

function detectFormat(entry, filePath, hintAgent) {
  if ("step_index" in entry || entry.type === "PLANNER_RESPONSE" || entry.type === "ERROR_MESSAGE") {
    return "antigravity";
  }
  if (
    entry.type === "session_meta" ||
    entry.type === "response_item" ||
    entry.type === "event_msg" ||
    entry.type === "token_usage_record" ||
    entry.type === "turn_context"
  ) {
    return "codex-cli";
  }
  if (entry.sessionId || entry.message || entry.type === "assistant" || entry.type === "user" || entry.type === "tool_use" || entry.type === "tool_result") {
    return "claude-code";
  }
  if (hintAgent) return hintAgent;
  if (filePath.includes(".codex")) return "codex-cli";
  if (filePath.includes("antigravity")) return "antigravity";
  if (filePath.includes(".claude")) return "claude-code";
  return "generic";
}

function deriveSessionLabel(filePath, cwd) {
  if (cwd && cwd !== "/" && cwd !== ".") {
    return path.basename(cwd);
  }
  const base = path.basename(filePath, ".jsonl");
  if (base === "transcript") {
    const parts = filePath.split(path.sep);
    const brainIdx = parts.lastIndexOf("brain");
    if (brainIdx !== -1 && parts[brainIdx + 1]) {
      return `ag-${parts[brainIdx + 1].slice(0, 8)}`;
    }
  }
  return base.slice(0, 32);
}

/**
 * Parse a single JSONL session file into normalized metrics and anomaly flags.
 */
export function parseSessionFile(filePath, hintAgent = null) {
  let content;
  let stat;
  try {
    stat = fs.statSync(filePath);
    content = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      filePath,
      agent: hintAgent || "unknown",
      sessionId: path.basename(filePath, ".jsonl"),
      label: path.basename(filePath, ".jsonl"),
      parseError: err.message,
      stepCount: 0,
      toolCallCount: 0,
      errorCount: 0,
      maxConsecutiveErrors: 0,
      errorLoops: [],
      fileThrashing: [],
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      tokenSource: "estimated",
      costUsd: 0,
      costCny: 0,
      alerts: [],
    };
  }

  const lines = content.split(/\r?\n/);
  let detectedAgent = hintAgent || null;
  let sessionId = null;
  let cwd = null;
  let model = "";
  let firstTimestamp = null;
  let lastTimestamp = null;

  let stepCount = 0;
  let toolCallCount = 0;
  let errorCount = 0;
  let currentErrorStreak = 0;
  let maxConsecutiveErrors = 0;
  const errorLoops = [];
  let streakErrors = [];

  const fileWrites = new Map();
  const seenClaudeMsgIds = new Set();

  // Native token accumulators
  let nativeInput = 0;
  let nativeCacheRead = 0;
  let nativeCacheWrite = 0;
  let nativeOutput = 0;
  let hasNativeTokens = false;

  // Codex cumulative token_count tracker (take max to avoid double counting)
  let codexTotalSnap = null;
  let codexRecordInput = 0;
  let codexRecordCacheRead = 0;
  let codexRecordCacheWrite = 0;
  let codexRecordOutput = 0;
  let hasCodexRecord = false;

  // Fallback character-length token estimator accumulators
  let estInputTokens = 0;
  let estOutputTokens = 0;

  function recordTimestamp(ts) {
    if (!ts) return;
    if (!firstTimestamp) firstTimestamp = ts;
    lastTimestamp = ts;
  }

  function recordSuccess() {
    if (currentErrorStreak >= ERROR_LOOP_THRESHOLD) {
      errorLoops.push({
        streak: currentErrorStreak,
        sample: streakErrors[0] || "Consecutive tool/step errors",
      });
    }
    currentErrorStreak = 0;
    streakErrors = [];
  }

  function recordError(sample) {
    errorCount += 1;
    currentErrorStreak += 1;
    if (currentErrorStreak > maxConsecutiveErrors) {
      maxConsecutiveErrors = currentErrorStreak;
    }
    if (streakErrors.length < 3 && sample) {
      streakErrors.push(String(sample).replace(/\s+/g, " ").trim().slice(0, 140));
    }
  }

  function recordFileMutations(paths) {
    for (const p of paths) {
      fileWrites.set(p, (fileWrites.get(p) || 0) + 1);
    }
  }

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;

    stepCount += 1;
    const format = detectedAgent || detectFormat(entry, filePath, hintAgent);
    if (!detectedAgent && format !== "generic") {
      detectedAgent = format;
    }

    recordTimestamp(entry.timestamp || entry.created_at);

    if (format === "antigravity") {
      if (!sessionId) {
        const parts = filePath.split(path.sep);
        const brainIdx = parts.lastIndexOf("brain");
        if (brainIdx !== -1 && parts[brainIdx + 1]) {
          sessionId = parts[brainIdx + 1];
        }
      }

      if (entry.type === "PLANNER_RESPONSE") {
        if (
          typeof entry.input_tokens === "number" ||
          typeof entry.output_tokens === "number" ||
          typeof entry.cache_read_tokens === "number"
        ) {
          hasNativeTokens = true;
          nativeInput += Number(entry.input_tokens || 0);
          nativeCacheRead += Number(entry.cache_read_tokens || 0);
          nativeOutput += Number(entry.output_tokens || 0);
        } else {
          estOutputTokens += estimateTokensFromText(entry.thinking || "") + estimateTokensFromText(entry.content || "");
        }
        if (entry.model) model = entry.model;
        if (Array.isArray(entry.tool_calls)) {
          for (const tc of entry.tool_calls) {
            if (!tc || typeof tc !== "object") continue;
            toolCallCount += 1;
            const paths = extractMutationPaths(tc.name, tc.args);
            recordFileMutations(paths);
          }
        }
      } else if (entry.type === "USER_INPUT" || entry.type === "SYSTEM_MESSAGE") {
        estInputTokens += estimateTokensFromText(entry.content || "");
      }

      if (entry.type === "ERROR_MESSAGE" || entry.status === "ERROR") {
        recordError(entry.error || entry.content || entry.type);
      } else if (entry.type === "GENERIC") {
        estInputTokens += estimateTokensFromText(entry.content || "");
        const txt = String(entry.content || "");
        if (isErrorText(txt)) {
          recordError(txt);
        } else if (txt.trim()) {
          recordSuccess();
        }
      }
      continue;
    }

    if (format === "codex-cli") {
      const p = entry.payload && typeof entry.payload === "object" ? entry.payload : {};

      if (entry.type === "session_meta") {
        sessionId = p.session_id || p.id || sessionId;
        cwd = p.cwd || cwd;
        continue;
      }

      if (entry.type === "turn_context") {
        cwd = p.cwd || cwd;
        if (p.collaboration_mode?.model) model = p.collaboration_mode.model;
        else if (p.model) model = p.model;
        continue;
      }

      if (entry.type === "event_msg") {
        if (p.type === "thread_settings_applied" && p.thread_settings?.model) {
          model = p.thread_settings.model;
        } else if (p.type === "token_count" && p.info?.total_token_usage) {
          const t = p.info.total_token_usage;
          hasNativeTokens = true;
          const total =
            Number(t.input_tokens || 0) +
            Number(t.cached_input_tokens || 0) +
            Number(t.cache_write_input_tokens || 0) +
            Number(t.output_tokens || 0);
          if (!codexTotalSnap || total >= codexTotalSnap.total) {
            const cached = Number(t.cached_input_tokens || 0);
            const rawInput = Number(t.input_tokens || 0);
            // In OpenAI Codex token_count, input_tokens includes cached_input_tokens
            const uncachedInput = Math.max(0, rawInput - cached);
            codexTotalSnap = {
              total,
              input: uncachedInput,
              cacheRead: cached,
              cacheWrite: Number(t.cache_write_input_tokens || 0),
              output: Number(t.output_tokens || 0) + Number(t.reasoning_output_tokens || 0),
            };
          }
        }
        continue;
      }

      if (entry.type === "token_usage_record" && p.usage) {
        hasCodexRecord = true;
        const u = p.usage;
        const cached = Number(u.cached_input_tokens || 0);
        const rawInput = Number(u.input_tokens || 0);
        codexRecordInput += Math.max(0, rawInput - cached);
        codexRecordCacheRead += cached;
        codexRecordCacheWrite += Number(u.cache_write_input_tokens || 0);
        codexRecordOutput += Number(u.output_tokens || 0) + Number(u.reasoning_output_tokens || 0);
        continue;
      }

      if (entry.type === "response_item") {
        if (p.type === "function_call" || p.type === "custom_tool_call") {
          toolCallCount += 1;
          const rawArgs = p.arguments ?? p.input ?? "";
          estOutputTokens += estimateTokensFromText(rawArgs);
          const paths = extractMutationPaths(p.name, rawArgs);
          recordFileMutations(paths);
        } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
          const outText = collectCodexOutputText(p.output);
          estInputTokens += estimateTokensFromText(outText);
          if (p.is_error === true || isErrorText(outText)) {
            recordError(outText);
          } else {
            recordSuccess();
          }
        } else if (p.type === "message") {
          const msgText = collectClaudeContentText(p.content);
          if (p.role === "assistant") estOutputTokens += estimateTokensFromText(msgText);
          else estInputTokens += estimateTokensFromText(msgText);
        }
      }
      continue;
    }

    if (format === "claude-code") {
      if (entry.sessionId && !sessionId) sessionId = entry.sessionId;
      if (entry.cwd && !cwd) cwd = entry.cwd;

      const msg = entry.message && typeof entry.message === "object" ? entry.message : null;
      if (msg?.model) model = msg.model;
      else if (entry.model) model = entry.model;

      const usage = msg?.usage || entry.usage;
      if (usage && typeof usage === "object") {
        const dedupeKey = msg?.id || entry.requestId || null;
        if (!dedupeKey || !seenClaudeMsgIds.has(dedupeKey)) {
          if (dedupeKey) seenClaudeMsgIds.add(dedupeKey);
          hasNativeTokens = true;
          nativeInput += Number(usage.input_tokens || 0);
          nativeCacheRead += Number(usage.cache_read_input_tokens || usage.cached_input_tokens || 0);
          nativeCacheWrite += Number(usage.cache_creation_input_tokens || 0);
          nativeOutput += Number(usage.output_tokens || 0);
        }
      }

      const contentBlocks = msg?.content ?? entry.content;
      if (Array.isArray(contentBlocks)) {
        for (const block of contentBlocks) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "tool_use") {
            toolCallCount += 1;
            const paths = extractMutationPaths(block.name, block.input);
            recordFileMutations(paths);
            if (!usage) estOutputTokens += estimateTokensFromText(block.input || "");
          } else if (block.type === "tool_result") {
            const outText = collectClaudeContentText(block.content);
            if (!usage) estInputTokens += estimateTokensFromText(outText);
            if (block.is_error === true || isErrorText(outText)) {
              recordError(outText || "tool_result error");
            } else {
              recordSuccess();
            }
          } else if (!usage) {
            const txt = collectClaudeContentText(block);
            if (entry.type === "assistant" || msg?.role === "assistant") {
              estOutputTokens += estimateTokensFromText(txt);
            } else {
              estInputTokens += estimateTokensFromText(txt);
            }
          }
        }
      } else {
        // Flat synthetic event support
        if (entry.type === "tool_use") {
          toolCallCount += 1;
          recordFileMutations(extractMutationPaths(entry.name || entry.tool, entry.input || entry.args));
          if (!usage) estOutputTokens += estimateTokensFromText(entry.input || entry.args || "");
        } else if (entry.type === "tool_result") {
          const outText = collectClaudeContentText(entry.content ?? entry.output ?? entry.error ?? "");
          if (!usage) estInputTokens += estimateTokensFromText(outText);
          if (entry.is_error === true || isErrorText(outText)) {
            recordError(outText || "tool_result error");
          } else {
            recordSuccess();
          }
        } else if (!usage && typeof contentBlocks === "string") {
          if (entry.type === "assistant" || msg?.role === "assistant") {
            estOutputTokens += estimateTokensFromText(contentBlocks);
          } else {
            estInputTokens += estimateTokensFromText(contentBlocks);
          }
        }
      }
      continue;
    }

    // Generic JSONL fallback
    if (entry.session_id || entry.sessionId) sessionId = entry.session_id || entry.sessionId;
    if (entry.model) model = entry.model;
    if (entry.tool || entry.name) {
      toolCallCount += 1;
      recordFileMutations(extractMutationPaths(entry.tool || entry.name, entry.args || entry.input || entry));
    }
    if (entry.usage && typeof entry.usage === "object") {
      hasNativeTokens = true;
      nativeInput += Number(entry.usage.input_tokens || 0);
      nativeCacheRead += Number(entry.usage.cache_read_tokens || entry.usage.cached_input_tokens || 0);
      nativeCacheWrite += Number(entry.usage.cache_creation_input_tokens || 0);
      nativeOutput += Number(entry.usage.output_tokens || 0);
    } else {
      const txt = collectClaudeContentText(entry.content || entry.text || entry.output || "");
      if (entry.role === "assistant") estOutputTokens += estimateTokensFromText(txt);
      else estInputTokens += estimateTokensFromText(txt);
    }
    if (entry.is_error === true || entry.status === "ERROR" || entry.error || isErrorText(String(entry.output || ""))) {
      recordError(entry.error || entry.output || "Generic tool error");
    } else if (entry.output !== undefined || entry.status === "DONE") {
      recordSuccess();
    }
  }

  // Flush trailing error streak
  if (currentErrorStreak >= ERROR_LOOP_THRESHOLD) {
    errorLoops.push({
      streak: currentErrorStreak,
      sample: streakErrors[0] || "Consecutive tool/step errors",
    });
  }

  // Finalize token selection
  let inputTokens = estInputTokens;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = estOutputTokens;
  let tokenSource = "estimated";

  if (codexTotalSnap) {
    inputTokens = codexTotalSnap.input;
    cacheReadTokens = codexTotalSnap.cacheRead;
    cacheWriteTokens = codexTotalSnap.cacheWrite;
    outputTokens = codexTotalSnap.output;
    tokenSource = "native";
  } else if (hasCodexRecord) {
    inputTokens = codexRecordInput;
    cacheReadTokens = codexRecordCacheRead;
    cacheWriteTokens = codexRecordCacheWrite;
    outputTokens = codexRecordOutput;
    tokenSource = "native";
  } else if (hasNativeTokens) {
    inputTokens = nativeInput;
    cacheReadTokens = nativeCacheRead;
    cacheWriteTokens = nativeCacheWrite;
    outputTokens = nativeOutput;
    tokenSource = "native";
  }

  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  const costUsd = calculateCostUsd(
    { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens },
    model || (detectedAgent === "codex-cli" ? "codex" : detectedAgent === "antigravity" ? "gemini-pro" : "claude-sonnet"),
  );
  const costCny = Number((costUsd * USD_TO_CNY).toFixed(4));

  const fileThrashing = [];
  for (const [fPath, count] of fileWrites.entries()) {
    if (count >= FILE_THRASHING_THRESHOLD) {
      fileThrashing.push({ file: fPath, count });
    }
  }
  fileThrashing.sort((a, b) => b.count - a.count);

  const alerts = [];
  if (errorLoops.length > 0) alerts.push("ERROR_LOOP");
  if (fileThrashing.length > 0) alerts.push("FILE_THRASHING");

  return {
    filePath,
    agent: detectedAgent || hintAgent || "generic",
    sessionId: sessionId || path.basename(filePath, ".jsonl"),
    label: deriveSessionLabel(filePath, cwd),
    cwd: cwd || null,
    model: model || "default",
    firstTimestamp: firstTimestamp || stat.birthtime.toISOString(),
    lastTimestamp: lastTimestamp || stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    stepCount,
    toolCallCount,
    errorCount,
    maxConsecutiveErrors,
    errorLoops,
    fileThrashing,
    alerts,
    hasErrorLoop: errorLoops.length > 0,
    hasFileThrashing: fileThrashing.length > 0,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
    tokenSource,
    costUsd,
    costCny,
  };
}

/**
 * Built-in realistic demo sessions for fresh installs or zero-log environments.
 */
export function buildDemoSessions() {
  const now = Date.now();
  const iso = (offsetMin) => new Date(now - offsetMin * 60_000).toISOString();
  const rows = [
    {
      filePath: "demo://claude-code/checkout-api.jsonl",
      agent: "claude-code",
      sessionId: "cc-demo-9f2a10",
      label: "checkout-api",
      cwd: "/workspace/checkout-api",
      model: "claude-opus-4-5",
      firstTimestamp: iso(48),
      lastTimestamp: iso(3),
      mtimeMs: now - 3 * 60_000,
      sizeBytes: 428190,
      stepCount: 74,
      toolCallCount: 41,
      errorCount: 6,
      maxConsecutiveErrors: 5,
      errorLoops: [
        {
          streak: 5,
          sample: "Command exited with code 1: TypeError: Cannot read properties of undefined (reading 'stripeCustomerId')",
        },
      ],
      fileThrashing: [{ file: "src/billing/webhook.ts", count: 8 }],
      alerts: ["ERROR_LOOP", "FILE_THRASHING"],
      hasErrorLoop: true,
      hasFileThrashing: true,
      inputTokens: 482000,
      cacheReadTokens: 1940000,
      cacheWriteTokens: 64000,
      outputTokens: 46200,
      totalTokens: 2532200,
      tokenSource: "native",
    },
    {
      filePath: "demo://codex-cli/worker-sync.jsonl",
      agent: "codex-cli",
      sessionId: "cx-demo-4b88e2",
      label: "worker-sync",
      cwd: "/workspace/worker-sync",
      model: "gpt-6.1-codex",
      firstTimestamp: iso(115),
      lastTimestamp: iso(19),
      mtimeMs: now - 19 * 60_000,
      sizeBytes: 312400,
      stepCount: 52,
      toolCallCount: 29,
      errorCount: 4,
      maxConsecutiveErrors: 4,
      errorLoops: [
        {
          streak: 4,
          sample: "Process exited with code 2: cargo test failed on redis::pool::deadlock_test",
        },
      ],
      fileThrashing: [],
      alerts: ["ERROR_LOOP"],
      hasErrorLoop: true,
      hasFileThrashing: false,
      inputTokens: 610000,
      cacheReadTokens: 1420000,
      cacheWriteTokens: 0,
      outputTokens: 88000,
      totalTokens: 2118000,
      tokenSource: "native",
    },
    {
      filePath: "demo://antigravity/web-dashboard.jsonl",
      agent: "antigravity",
      sessionId: "ag-demo-7c12d9",
      label: "web-dashboard",
      cwd: "/workspace/web-dashboard",
      model: "gemini-pro",
      firstTimestamp: iso(210),
      lastTimestamp: iso(64),
      mtimeMs: now - 64 * 60_000,
      sizeBytes: 198440,
      stepCount: 41,
      toolCallCount: 23,
      errorCount: 1,
      maxConsecutiveErrors: 1,
      errorLoops: [],
      fileThrashing: [{ file: "src/components/PricingModal.tsx", count: 6 }],
      alerts: ["FILE_THRASHING"],
      hasErrorLoop: false,
      hasFileThrashing: true,
      inputTokens: 420000,
      cacheReadTokens: 980000,
      cacheWriteTokens: 0,
      outputTokens: 39000,
      totalTokens: 1439000,
      tokenSource: "native",
    },
    {
      filePath: "demo://claude-code/landing-page.jsonl",
      agent: "claude-code",
      sessionId: "cc-demo-1e05f4",
      label: "landing-page",
      cwd: "/workspace/landing-page",
      model: "claude-sonnet-4-5",
      firstTimestamp: iso(320),
      lastTimestamp: iso(295),
      mtimeMs: now - 295 * 60_000,
      sizeBytes: 84200,
      stepCount: 18,
      toolCallCount: 9,
      errorCount: 0,
      maxConsecutiveErrors: 0,
      errorLoops: [],
      fileThrashing: [],
      alerts: [],
      hasErrorLoop: false,
      hasFileThrashing: false,
      inputTokens: 92000,
      cacheReadTokens: 210000,
      cacheWriteTokens: 14000,
      outputTokens: 14500,
      totalTokens: 330500,
      tokenSource: "native",
    },
  ];

  const sessions = rows.map((r) => {
    const costUsd = calculateCostUsd(r, r.model);
    const costCny = Number((costUsd * USD_TO_CNY).toFixed(4));
    return { ...r, costUsd, costCny };
  });

  return summarizeSessions(sessions, { isDemo: true, scannedFiles: sessions.length });
}

export function summarizeSessions(sessions, extra = {}) {
  const sortedByCost = [...sessions].sort((a, b) => b.costUsd - a.costUsd);
  const byAgent = {};
  let totalCostUsd = 0;
  let totalTokens = 0;
  let totalSteps = 0;
  let totalToolCalls = 0;
  let totalErrors = 0;
  let errorLoopCount = 0;
  let fileThrashingCount = 0;
  let nativeSessions = 0;
  let estimatedSessions = 0;

  for (const s of sortedByCost) {
    totalCostUsd += s.costUsd;
    totalTokens += s.totalTokens;
    totalSteps += s.stepCount;
    totalToolCalls += s.toolCallCount;
    totalErrors += s.errorCount;
    if (s.hasErrorLoop) errorLoopCount += 1;
    if (s.hasFileThrashing) fileThrashingCount += 1;
    if (s.tokenSource === "native") nativeSessions += 1;
    else estimatedSessions += 1;

    if (!byAgent[s.agent]) {
      byAgent[s.agent] = { sessions: 0, costUsd: 0, costCny: 0, totalTokens: 0, alerts: 0 };
    }
    byAgent[s.agent].sessions += 1;
    byAgent[s.agent].costUsd = Number((byAgent[s.agent].costUsd + s.costUsd).toFixed(4));
    byAgent[s.agent].costCny = Number((byAgent[s.agent].costUsd * USD_TO_CNY).toFixed(2));
    byAgent[s.agent].totalTokens += s.totalTokens;
    if (s.alerts.length > 0) byAgent[s.agent].alerts += 1;
  }

  const totalCostCny = Number((totalCostUsd * USD_TO_CNY).toFixed(2));
  const wastedUsd = sortedByCost
    .filter((s) => s.hasErrorLoop || s.hasFileThrashing)
    .reduce((acc, s) => acc + s.costUsd * (s.hasErrorLoop ? 0.55 : 0.3), 0);

  return {
    scannedAt: new Date().toISOString(),
    isDemo: Boolean(extra.isDemo),
    scannedFiles: extra.scannedFiles ?? sortedByCost.length,
    stats: {
      sessionCount: sortedByCost.length,
      totalCostUsd: Number(totalCostUsd.toFixed(4)),
      totalCostCny,
      estimatedWasteUsd: Number(wastedUsd.toFixed(4)),
      estimatedWasteCny: Number((wastedUsd * USD_TO_CNY).toFixed(2)),
      totalTokens,
      totalSteps,
      totalToolCalls,
      totalErrors,
      errorLoopSessions: errorLoopCount,
      fileThrashingSessions: fileThrashingCount,
      nativeSessions,
      estimatedSessions,
      byAgent,
    },
    anomalies: sortedByCost.filter((s) => s.alerts.length > 0),
    sessions: sortedByCost,
  };
}

/**
 * Scan local agent logs (or --dir) and return full cost & anomaly summary.
 */
export function scanSessions({ dir = null, homeDir = os.homedir(), limit = 0, demoIfEmpty = false } = {}) {
  const files = discoverLogFiles({ dir, homeDir });
  if (files.length === 0 && demoIfEmpty) {
    return buildDemoSessions();
  }

  const parsed = files.map((f) => parseSessionFile(f.filePath, f.hintAgent));
  const summary = summarizeSessions(parsed, { isDemo: false, scannedFiles: files.length });

  if (limit > 0) {
    summary.sessions = summary.sessions.slice(0, limit);
  }
  return summary;
}
