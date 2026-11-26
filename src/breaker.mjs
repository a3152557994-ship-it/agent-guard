/**
 * Budget & runaway loop circuit breaker for agent-guard.
 *
 * Free tier:  `scan`, `top`, `demo`, read-only `hud`.
 * Pro tier:   `watch --budget <usd> --pid <pid>` (requires valid OPC1. Ed25519 license).
 *
 * Safety defaults:
 *   - Dry-run by default (logs event + alerts without sending SIGSTOP).
 *   - `--enforce` sends `SIGSTOP` only to non-critical target PIDs and prints
 *     the one-line recovery command `kill -CONT <pid>`.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { getLicenseStatus, PRODUCT_SLUG, PUBLIC_SPKI_BASE64 } from "./license.mjs";
import { scanSessions } from "./scanner.mjs";

export const PRO_UPGRADE_MESSAGE = [
  "🔒 Pro Feature Locked: `watch` automated budget & loop circuit breaker requires a Pro license ($19 / ¥49 one-time buyout).",
  "   免费看透视报告，Pro $19 / ¥49 买断自动拦截死循环省下百倍算力。",
  "   Get your offline OPC1. key: https://a3152557994-ship-it.github.io/agent-guard/#pro",
  "   Then run: agent-guard activate <OPC1_KEY>",
].join("\n");

const CRITICAL_PROCESS_NAMES = new Set([
  "launchd",
  "kernel_task",
  "systemd",
  "init",
  "windowserver",
  "loginwindow",
  "sshd",
  "finder",
  "dock",
  "gnome-shell",
  "xorg",
  "kwin",
]);

export function getEventsFilePath() {
  if (process.env.AGENT_GUARD_EVENTS_PATH) {
    return path.resolve(process.env.AGENT_GUARD_EVENTS_PATH);
  }
  return path.join(os.homedir(), ".config", "agent-guard", "events.jsonl");
}

function resolveProcessCommand(pid) {
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
      timeout: 1500,
    });
    return out.trim();
  } catch {
    return "";
  }
}

/**
 * Verify a target PID is safe to pause with SIGSTOP (never PID <= 1, self, parent, or OS core daemons).
 */
export function checkTargetPidSafety(pid, resolveCmdFn = resolveProcessCommand) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 1) {
    return { safe: false, reason: "INVALID_OR_INIT_PID", comm: "" };
  }
  if (num === process.pid || num === process.ppid) {
    return { safe: false, reason: "SELF_OR_PARENT_PID", comm: "node" };
  }

  const comm = resolveCmdFn(num);
  const baseName = path.basename(comm || "").toLowerCase();
  if (CRITICAL_PROCESS_NAMES.has(baseName)) {
    return { safe: false, reason: "PROTECTED_SYSTEM_PROCESS", comm };
  }

  return { safe: true, pid: num, comm };
}

/**
 * Evaluate scanned sessions against single-session budget & ERROR_LOOP thresholds.
 * By default, when `minMtimeMs` is provided (`watchStartTime - 5000`), historical logs
 * older than `minMtimeMs` are ignored so old sessions never freeze newly launched processes.
 */
export function evaluateBreakConditions({
  summary,
  budgetUsd = 10,
  detectLoops = true,
  minMtimeMs = null,
  sessionId = null,
  baselineByFile = null,
} = {}) {
  const rawSessions = summary?.sessions || [];
  const threshold = Number(budgetUsd);
  const targetSession = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;

  const sessions = rawSessions.filter((s) => {
    if (targetSession) {
      const sid = String(s.sessionId || "");
      const label = String(s.label || "");
      const matchesSession =
        sid === targetSession || sid.startsWith(targetSession) || label === targetSession;
      if (!matchesSession) return false;
    }
    if (typeof minMtimeMs === "number" && Number.isFinite(minMtimeMs) && minMtimeMs > 0) {
      const mtime = Number(s.mtimeMs ?? 0);
      if (mtime < minMtimeMs) return false;
    }
    return true;
  });

  for (const s of sessions) {
    const base = baselineByFile instanceof Map && s.filePath ? baselineByFile.get(s.filePath) : null;
    const effectiveCostUsd = base ? Math.max(0, Number((s.costUsd - base.costUsd).toFixed(6))) : s.costUsd;
    const hasNewErrorLoop = base
      ? s.hasErrorLoop && (s.errorLoops?.length || 0) > base.errorLoopCount
      : s.hasErrorLoop;

    if (threshold > 0 && effectiveCostUsd >= threshold) {
      return {
        triggered: true,
        reason: "BUDGET_EXCEEDED",
        message: `Session ${s.sessionId} (${s.agent}) spent $${effectiveCostUsd.toFixed(4)} >= budget $${threshold.toFixed(2)}`,
        offender: s,
      };
    }
    if (detectLoops && hasNewErrorLoop) {
      const topLoop = s.errorLoops?.[s.errorLoops.length - 1] || s.errorLoops?.[0];
      return {
        triggered: true,
        reason: "ERROR_LOOP",
        message: `Session ${s.sessionId} (${s.agent}) hit ERROR_LOOP (${topLoop?.streak || s.maxConsecutiveErrors} consecutive errors)`,
        offender: s,
      };
    }
  }

  return {
    triggered: false,
    reason: "OK",
    message: "All monitored active sessions within budget and loop thresholds.",
    offender: null,
  };
}

function appendBreakerEvent(event, eventsPath = getEventsFilePath()) {
  const target = path.resolve(eventsPath);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.appendFileSync(target, JSON.stringify(event) + "\n", { mode: 0o600 });
  return target;
}

/**
 * Record a circuit-breaker event and optionally send SIGSTOP when `--enforce` is enabled.
 */
export function triggerCircuitBreak({
  pid = null,
  enforce = false,
  reason = "BUDGET_EXCEEDED",
  message = "",
  offender = null,
  eventsPath = getEventsFilePath(),
  killFn = (targetPid, sig) => process.kill(targetPid, sig),
  resolveCmdFn = resolveProcessCommand,
} = {}) {
  const timestamp = new Date().toISOString();
  const parsedPid = pid !== null && pid !== undefined && pid !== "" ? Number(pid) : null;
  const recoveryCmd = parsedPid ? `kill -CONT ${parsedPid}` : null;

  let mode = "dry-run";
  let stopped = false;
  let safety = null;
  let error = null;

  if (enforce) {
    if (!parsedPid) {
      mode = "enforce-skipped-no-pid";
    } else {
      safety = checkTargetPidSafety(parsedPid, resolveCmdFn);
      if (!safety.safe) {
        mode = "refused-protected-pid";
        error = `Refused SIGSTOP for PID ${parsedPid}: ${safety.reason}${safety.comm ? ` (${safety.comm})` : ""}`;
      } else {
        try {
          killFn(parsedPid, "SIGSTOP");
          mode = "enforced";
          stopped = true;
        } catch (err) {
          mode = "enforce-failed";
          error = err.message;
        }
      }
    }
  }

  const event = {
    timestamp,
    reason,
    mode,
    stopped,
    pid: parsedPid,
    recoveryCmd: stopped ? recoveryCmd : parsedPid ? recoveryCmd : null,
    message,
    error,
    offender: offender
      ? {
          agent: offender.agent,
          sessionId: offender.sessionId,
          label: offender.label,
          costUsd: offender.costUsd,
          costCny: offender.costCny,
          alerts: offender.alerts,
        }
      : null,
  };

  const logFile = appendBreakerEvent(event, eventsPath);
  return { ...event, logFile };
}

/**
 * Run the Pro circuit-breaker watcher (`watch --budget <usd> --pid <pid> [--session <id>]`).
 */
export async function runWatch(options = {}) {
  const {
    budgetUsd = 10,
    pid = null,
    session = null,
    sessionId: rawSessionId = null,
    dir = null,
    homeDir = os.homedir(),
    intervalMs = 2000,
    enforce = false,
    once = false,
    maxPolls = 0,
    watchStartTime = Date.now(),
    graceWindowMs = 5000,
    licensePath = null,
    expectedProduct = PRODUCT_SLUG,
    pubSpkiBase64 = PUBLIC_SPKI_BASE64,
    eventsPath = getEventsFilePath(),
    signal = null,
    onPoll = null,
    killFn,
    resolveCmdFn,
  } = options;

  const sessionId = rawSessionId || session || null;
  const minMtimeMs = Number(watchStartTime) - Math.max(0, Number(graceWindowMs) || 5000);

  const license = getLicenseStatus({ licensePath, expectedProduct, pubSpkiBase64 });
  if (!license.active) {
    return {
      ok: false,
      locked: true,
      reason: license.reason,
      message: PRO_UPGRADE_MESSAGE,
      license,
    };
  }

  // Record pre-existing historical session baselines (files older than watchStartTime - 5000)
  // so even if a week-old session is later resumed, historical spend/errors do not false-trip.
  const baselineByFile = new Map();
  const initialSummary = scanSessions({ dir, homeDir });
  for (const s of initialSummary.sessions || []) {
    if (s.filePath && Number(s.mtimeMs ?? 0) < minMtimeMs) {
      baselineByFile.set(s.filePath, {
        costUsd: s.costUsd,
        errorLoopCount: s.errorLoops?.length || 0,
      });
    }
  }

  let polls = 0;

  while (true) {
    if (signal?.aborted) {
      return { ok: true, aborted: true, triggered: false, polls, watchStartTime };
    }

    polls += 1;
    const summary = polls === 1 ? initialSummary : scanSessions({ dir, homeDir });
    const evalRes = evaluateBreakConditions({
      summary,
      budgetUsd,
      detectLoops: true,
      minMtimeMs,
      sessionId,
      baselineByFile,
    });

    if (typeof onPoll === "function") {
      onPoll({ poll: polls, summary, evaluation: evalRes, watchStartTime, minMtimeMs });
    }

    if (evalRes.triggered) {
      const event = triggerCircuitBreak({
        pid,
        enforce,
        reason: evalRes.reason,
        message: evalRes.message,
        offender: evalRes.offender,
        eventsPath,
        killFn,
        resolveCmdFn,
      });
      return {
        ok: true,
        locked: false,
        triggered: true,
        polls,
        watchStartTime,
        sessionId,
        license,
        evaluation: evalRes,
        event,
      };
    }

    if (once || (maxPolls > 0 && polls >= maxPolls)) {
      return {
        ok: true,
        locked: false,
        triggered: false,
        polls,
        watchStartTime,
        sessionId,
        license,
        evaluation: evalRes,
        summary,
      };
    }

    await new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(100, Number(intervalMs) || 2000));
      if (signal) {
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      }
    });
  }
}
