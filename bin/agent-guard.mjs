#!/usr/bin/env node
/**
 * agent-guard CLI — AI Coding Agent Cost X-Ray & Loop Circuit Breaker.
 */

import path from "node:path";
import { scanSessions, buildDemoSessions } from "../src/scanner.mjs";
import { activateLicense, getLicenseStatus } from "../src/license.mjs";
import { runWatch, PRO_UPGRADE_MESSAGE } from "../src/breaker.mjs";
import { startHudServer } from "../src/hud-server.mjs";

const VERSION = "1.0.0";

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
    } else if (arg === "-v" || arg === "--version") {
      flags.version = true;
    } else if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  return { command: positionals[0] || "scan", args: positionals.slice(1), flags };
}

function formatNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function printHelp() {
  console.log(`agent-guard v${VERSION} — AI Coding Agent Cost X-Ray & Budget Circuit Breaker

Usage:
  agent-guard <command> [options]

Commands:
  scan                  Scan local Claude Code / Codex / Antigravity logs (100% Free)
  top                   Show highest-spend sessions ranked by USD/CNY cost (100% Free)
  demo                  Preview realistic multi-agent cost & runaway loop report (100% Free)
  hud                   Launch local dark-mode web HUD on 127.0.0.1:17895 (100% Free)
  watch                 Monitor live sessions & break budget/ERROR_LOOP (100% Free & Unlocked)
  activate <OPC1_KEY>   Optional legacy offline Ed25519 license verifier
  status                Show runtime edition & local configuration status

Options:
  --dir <path>          Scan a custom directory of *.jsonl logs instead of default agent homes
  --limit <n>           Limit number of sessions displayed (default for top: 10)
  --budget <usd>        Single-session USD budget threshold for watch (default: 10)
  --pid <pid>           Target agent PID for watch circuit-breaker (dry-run unless --enforce)
  --session <id>        Monitor only a specific session ID / prefix in watch mode
  --enforce             Send SIGSTOP to non-critical target PID on breach (prints kill -CONT)
  --interval <ms>       Polling interval for watch in milliseconds (default: 2000)
  --once                Run a single watch poll pass and exit
  --port <port>         Port for hud server (default: 17895)
  --host <host>         Bind address for hud server (default: 127.0.0.1)
  --demo                Use built-in demo dataset in hud
  --json                Output machine-readable JSON
  -h, --help            Show this help
  -v, --version         Show version
`);
}

function renderSummaryReport(summary, license, { limit = 15, title = "agent-guard X-Ray Audit" } = {}) {
  const st = summary.stats;
  const lines = [];
  lines.push(`=== ${title}${summary.isDemo ? " [DEMO DATA]" : ""} ===`);
  lines.push(
    `Tier: ${license.active ? `SUPPORTER (${license.payload?.e || "activated"})` : "100% FREE UNLIMITED"} | Scanned Files: ${summary.scannedFiles} | Sessions: ${st.sessionCount}`,
  );
  lines.push(
    `Total Spend: $${st.totalCostUsd.toFixed(4)} (¥${st.totalCostCny.toFixed(2)} CNY) | Est. Loop Waste: $${st.estimatedWasteUsd.toFixed(4)} (¥${st.estimatedWasteCny.toFixed(2)})`,
  );
  lines.push(
    `Tokens: ${formatNum(st.totalTokens)} (native sessions: ${st.nativeSessions}, char-estimated: ${st.estimatedSessions}) | Steps: ${formatNum(st.totalSteps)} | Tool Calls: ${formatNum(st.totalToolCalls)} | Errors: ${formatNum(st.totalErrors)}`,
  );

  const agentNames = Object.keys(st.byAgent || {});
  if (agentNames.length > 0) {
    lines.push("");
    lines.push("By Agent:");
    for (const agent of agentNames) {
      const a = st.byAgent[agent];
      lines.push(
        `  - ${agent.padEnd(13)} sessions=${String(a.sessions).padStart(3)}  cost=$${a.costUsd.toFixed(3).padStart(8)} (¥${a.costCny.toFixed(2)})  tokens=${formatNum(a.totalTokens)}  alerts=${a.alerts}`,
      );
    }
  }

  if (summary.anomalies.length > 0) {
    lines.push("");
    lines.push(`Anomalies Detected (${summary.anomalies.length}):`);
    for (const s of summary.anomalies.slice(0, 10)) {
      const details = [];
      if (s.errorLoops.length > 0) {
        details.push(`ERROR_LOOP(x${s.errorLoops[0].streak})`);
      }
      if (s.fileThrashing.length > 0) {
        const f = s.fileThrashing[0];
        details.push(`FILE_THRASHING(${path.basename(f.file)} x${f.count})`);
      }
      lines.push(
        `  ! [${s.agent}] ${s.label} (${s.sessionId}) -> $${s.costUsd.toFixed(3)} | ${details.join(", ")}`,
      );
    }
  } else {
    lines.push("");
    lines.push("Anomalies Detected: 0 (No ERROR_LOOP >= 3 or FILE_THRASHING >= 5)");
  }

  const shown = summary.sessions.slice(0, limit);
  if (shown.length > 0) {
    lines.push("");
    lines.push(`Top ${shown.length} Sessions by Cost:`);
    for (const s of shown) {
      const flags = s.alerts.length ? ` [${s.alerts.join(",")}]` : "";
      lines.push(
        `  $${s.costUsd.toFixed(4).padStart(8)} (¥${s.costCny.toFixed(2).padStart(6)}) | ${s.agent.padEnd(11)} | ${s.label.slice(0, 22).padEnd(22)} | ${formatNum(s.totalTokens).padStart(10)} tok (${s.tokenSource})${flags}`,
      );
    }
  } else {
    lines.push("");
    lines.push("No local session logs found. Try `agent-guard demo` or `agent-guard scan --dir <path>`.");
  }

  lines.push("");
  lines.push("Tip: `watch --budget <usd> --pid <pid> --enforce` is 100% free & unlocked! Enterprise custom setup: 3152557994@qq.com");

  return lines.join("\n");
}

async function main() {
  const { command, args, flags } = parseCliArgs(process.argv.slice(2));

  if (flags.version) {
    console.log(VERSION);
    return;
  }
  if (flags.help || command === "help") {
    printHelp();
    return;
  }

  const asJson = Boolean(flags.json);
  const license = getLicenseStatus();

  if (command === "status") {
    const out = { version: VERSION, license };
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`agent-guard v${VERSION}`);
      console.log(`License Tier: ${license.active ? "PRO (Active)" : "FREE AUDIT"}`);
      console.log(`Reason:       ${license.reason}`);
      console.log(`License Path: ${license.licensePath}`);
      if (license.payload) {
        console.log(`Email:        ${license.payload.e}`);
        console.log(`Plan:         ${license.payload.plan}`);
        console.log(`Expires:      ${license.payload.exp ? new Date(license.payload.exp * 1000).toISOString() : "Lifetime"}`);
      }
      if (!license.active) {
        console.log("");
        console.log(PRO_UPGRADE_MESSAGE);
      }
    }
    return;
  }

  if (command === "activate") {
    const token = args[0] || flags.key;
    if (!token || typeof token !== "string") {
      if (asJson) {
        console.log(JSON.stringify({ ok: false, reason: "MISSING_TOKEN" }, null, 2));
      } else {
        console.error("Usage: agent-guard activate <OPC1.payload.signature>");
      }
      process.exitCode = 2;
      return;
    }

    const res = activateLicense(token);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      console.log(`✅ Pro license activated!`);
      console.log(`   Product: ${res.payload.p}`);
      console.log(`   Email:   ${res.payload.e}`);
      console.log(`   Plan:    ${res.payload.plan}`);
      console.log(`   Saved:   ${res.licensePath}`);
    } else {
      console.error(`❌ Activation rejected: ${res.reason}${res.message ? ` (${res.message})` : ""}`);
      process.exitCode = 1;
    }
    return;
  }

  if (command === "demo") {
    const summary = buildDemoSessions();
    if (asJson) {
      console.log(JSON.stringify({ license, ...summary }, null, 2));
    } else {
      console.log(renderSummaryReport(summary, license, { limit: 10, title: "agent-guard Demo Report" }));
    }
    return;
  }

  if (command === "scan" || command === "top") {
    const dir = typeof flags.dir === "string" ? flags.dir : null;
    const limit = flags.limit ? Number(flags.limit) : command === "top" ? 10 : 15;
    const summary = scanSessions({ dir, limit: 0 });

    if (asJson) {
      const outputSessions = limit > 0 ? summary.sessions.slice(0, limit) : summary.sessions;
      console.log(JSON.stringify({ license, ...summary, sessions: outputSessions }, null, 2));
    } else {
      console.log(
        renderSummaryReport(summary, license, {
          limit,
          title: command === "top" ? "agent-guard Top Costly Sessions" : "agent-guard X-Ray Audit",
        }),
      );
    }
    return;
  }

  if (command === "hud") {
    const port = flags.port ? Number(flags.port) : 17895;
    const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
    const dir = typeof flags.dir === "string" ? flags.dir : null;
    const demo = Boolean(flags.demo);
    const { url, close } = await startHudServer({ port, host, dir, demo });
    console.log(`agent-guard HUD running at ${url}`);
    console.log("Press Ctrl+C to stop.");

    const shutdown = async () => {
      await close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "watch") {
    const budgetUsd = flags.budget !== undefined ? Number(flags.budget) : 10;
    const pid = flags.pid !== undefined ? Number(flags.pid) : null;
    const sessionId = typeof flags.session === "string" ? flags.session : null;
    const dir = typeof flags.dir === "string" ? flags.dir : null;
    const intervalMs = flags.interval !== undefined ? Number(flags.interval) : 2000;
    const enforce = Boolean(flags.enforce);
    const once = Boolean(flags.once);

    const controller = new AbortController();
    const onStopSignal = () => controller.abort();
    process.on("SIGINT", onStopSignal);
    process.on("SIGTERM", onStopSignal);

    if (!asJson) {
      console.log(
        `🛡️  agent-guard watch active | budget=$${budgetUsd.toFixed(2)} | pid=${pid ?? "none"}${sessionId ? ` | session=${sessionId}` : ""} | mode=${enforce ? "ENFORCE (SIGSTOP)" : "DRY-RUN"}`,
      );
    }

    const res = await runWatch({
      budgetUsd,
      pid,
      sessionId,
      dir,
      intervalMs,
      enforce,
      once,
      signal: controller.signal,
    });

    process.removeListener("SIGINT", onStopSignal);
    process.removeListener("SIGTERM", onStopSignal);

    if (res.locked) {
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.error(res.message);
      }
      process.exitCode = 2;
      return;
    }

    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.triggered) {
      console.log(`🚨 CIRCUIT BREAKER TRIGGERED [${res.event.reason}] (${res.event.mode})`);
      console.log(`   ${res.event.message}`);
      console.log(`   Event Logged: ${res.event.logFile}`);
      if (res.event.stopped && res.event.recoveryCmd) {
        console.log(`   ⏸️  Process ${res.event.pid} paused via SIGSTOP.`);
        console.log(`   ▶️  Resume when ready: ${res.event.recoveryCmd}`);
      } else if (res.event.error) {
        console.error(`   ⚠️  ${res.event.error}`);
      } else if (res.event.recoveryCmd) {
        console.log(`   Dry-run only. Pass --enforce to pause PID ${res.event.pid} (resume: ${res.event.recoveryCmd}).`);
      }
    } else {
      console.log(`✅ Watch completed (${res.polls} poll(s)); no budget/loop breaches.`);
    }
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 2;
}

main().catch((err) => {
  console.error(`agent-guard error: ${err.message}`);
  process.exitCode = 1;
});
