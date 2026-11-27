/**
 * Local lightweight HTTP HUD dashboard server for agent-guard.
 * Default bind: http://127.0.0.1:17895
 *
 * Endpoints:
 *   GET  /            -> Dark geek single-page telemetry dashboard
 *   GET  /api/summary -> JSON summary (sessions, anomalies, license, recent events)
 *   POST /api/activate -> Real-time OPC1. Ed25519 Pro license activation
 *   GET  /api/health  -> Health check
 */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import { scanSessions, buildDemoSessions } from "./scanner.mjs";
import {
  activateLicense,
  getLicenseStatus,
  PRODUCT_SLUG,
  PUBLIC_SPKI_BASE64,
} from "./license.mjs";
import { getEventsFilePath, PRO_UPGRADE_MESSAGE } from "./breaker.mjs";

function readRecentBreakerEvents(eventsPath, maxCount = 20) {
  try {
    if (!fs.existsSync(eventsPath)) return [];
    const lines = fs
      .readFileSync(eventsPath, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim());
    return lines
      .slice(-maxCount)
      .reverse()
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readJsonBody(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function renderHudHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>agent-guard HUD // AI Agent Cost & Loop Circuit Breaker</title>
  <style>
    :root {
      --bg: #070b12;
      --bg-panel: #0d131f;
      --bg-card: #111927;
      --border: #1e293b;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --green: #10b981;
      --green-soft: rgba(16, 185, 129, 0.14);
      --amber: #f59e0b;
      --amber-soft: rgba(245, 158, 11, 0.14);
      --red: #ef4444;
      --red-soft: rgba(239, 68, 68, 0.15);
      --cyan: #38bdf8;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background:
        radial-gradient(circle at 12% 0%, rgba(16, 185, 129, 0.08), transparent 40%),
        radial-gradient(circle at 88% 0%, rgba(239, 68, 68, 0.07), transparent 42%),
        var(--bg);
      color: var(--text);
      font-family: var(--sans);
      min-height: 100vh;
    }
    .wrap { max-width: 1220px; margin: 0 auto; padding: 24px 20px 60px; }
    header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 14px; padding-bottom: 18px; border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .logo {
      width: 38px; height: 38px; border-radius: 10px;
      background: linear-gradient(135deg, #10b981, #0ea5e9);
      display: grid; place-items: center; font-family: var(--mono);
      font-weight: 800; color: #05110d; font-size: 16px;
    }
    h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; font-family: var(--mono); }
    .sub { color: var(--muted); font-size: 12px; margin-top: 2px; }
    .controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px;
      border-radius: 999px; font-size: 12px; font-family: var(--mono); border: 1px solid var(--border);
      background: var(--bg-panel);
    }
    .pill.pro { border-color: var(--green); color: var(--green); background: var(--green-soft); }
    .pill.free { border-color: var(--amber); color: var(--amber); background: var(--amber-soft); }
    .pill.demo { border-color: var(--cyan); color: var(--cyan); }
    button {
      cursor: pointer; font-family: var(--mono); font-size: 12px; border-radius: 8px;
      border: 1px solid var(--border); background: var(--bg-card); color: var(--text);
      padding: 7px 12px; transition: 0.15s ease;
    }
    button:hover { border-color: var(--cyan); color: #fff; }
    button.primary { background: var(--green); border-color: var(--green); color: #04130d; font-weight: 700; }
    button.primary:hover { filter: brightness(1.08); }
    .grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 14px; margin: 20px 0;
    }
    .card {
      background: var(--bg-card); border: 1px solid var(--border); border-radius: 12px; padding: 16px;
    }
    .card-label { font-size: 12px; color: var(--muted); font-family: var(--mono); text-transform: uppercase; }
    .card-val { font-size: 26px; font-weight: 800; margin-top: 8px; font-family: var(--mono); }
    .card-sub { font-size: 12px; color: var(--muted); margin-top: 4px; font-family: var(--mono); }
    .panel {
      background: var(--bg-panel); border: 1px solid var(--border); border-radius: 12px;
      padding: 18px; margin-top: 18px;
    }
    .panel-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 14px; flex-wrap: wrap; }
    .panel-title { font-family: var(--mono); font-size: 14px; font-weight: 700; color: #f8fafc; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 10px 8px; text-align: left; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { font-family: var(--mono); font-size: 11px; color: var(--muted); text-transform: uppercase; }
    .mono { font-family: var(--mono); }
    .badge {
      display: inline-block; padding: 2px 7px; border-radius: 6px; font-size: 11px;
      font-family: var(--mono); font-weight: 700; margin-right: 4px; margin-bottom: 3px;
    }
    .b-red { background: var(--red-soft); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.35); }
    .b-amber { background: var(--amber-soft); color: #fcd34d; border: 1px solid rgba(245, 158, 11, 0.35); }
    .b-green { background: var(--green-soft); color: #6ee7b7; border: 1px solid rgba(16, 185, 129, 0.35); }
    .b-cyan { background: rgba(56, 189, 248, 0.14); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.3); }
    .activate-row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
    input[type="text"] {
      flex: 1; min-width: 260px; background: #060910; border: 1px solid var(--border);
      color: var(--text); padding: 10px 12px; border-radius: 8px; font-family: var(--mono); font-size: 12px;
    }
    input[type="text"]:focus { outline: none; border-color: var(--green); }
    .status-msg { margin-top: 10px; font-family: var(--mono); font-size: 12px; min-height: 18px; }
    .ok { color: var(--green); }
    .err { color: #fca5a5; }
    .codebox {
      background: #060910; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;
      font-family: var(--mono); font-size: 12px; color: #7dd3fc; overflow-x: auto;
    }
    .alert-item {
      padding: 10px 12px; border-radius: 8px; border: 1px solid rgba(239, 68, 68, 0.3);
      background: rgba(239, 68, 68, 0.06); margin-bottom: 8px; font-size: 12px;
    }
    @media (max-width: 720px) {
      th:nth-child(4), td:nth-child(4), th:nth-child(5), td:nth-child(5) { display: none; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="brand">
        <div class="logo">AG</div>
        <div>
          <h1>agent-guard <span style="color:var(--green)">HUD</span></h1>
          <div class="sub" data-i18n="subtitle">Local AI Coding Agent Spend X-Ray &amp; Loop Circuit Breaker (100% Offline)</div>
        </div>
      </div>
      <div class="controls">
        <span id="demoPill" class="pill demo" style="display:none">DEMO DATA</span>
        <span id="licensePill" class="pill free">FREE AUDIT</span>
        <button id="langBtn" type="button">中文 / EN</button>
        <button id="refreshBtn" type="button" data-i18n="refresh">Refresh</button>
      </div>
    </header>

    <div class="grid">
      <div class="card">
        <div class="card-label" data-i18n="totalSpend">Total Agent Spend</div>
        <div class="card-val" id="totalCostUsd">$0.00</div>
        <div class="card-sub" id="totalCostCny">¥0.00 CNY</div>
      </div>
      <div class="card">
        <div class="card-label" data-i18n="estWaste">Loop Waste Est.</div>
        <div class="card-val" id="wasteUsd" style="color:var(--amber)">$0.00</div>
        <div class="card-sub" id="wasteCny">¥0.00 CNY</div>
      </div>
      <div class="card">
        <div class="card-label" data-i18n="anomalies">Runaway Loops</div>
        <div class="card-val" id="anomalyCount" style="color:var(--red)">0</div>
        <div class="card-sub" id="anomalyBreakdown">ERROR_LOOP: 0 · THRASH: 0</div>
      </div>
      <div class="card">
        <div class="card-label" data-i18n="sessionsScanned">Sessions &amp; Tokens</div>
        <div class="card-val" id="sessionCount">0</div>
        <div class="card-sub" id="tokenCount">0 tokens</div>
      </div>
    </div>

    <div class="panel" id="activatePanel">
      <div class="panel-head">
        <div class="panel-title" data-i18n="proTitle">Pro License &amp; Automated SIGSTOP Watchdog ($19 / ¥49 Buyout)</div>
        <span class="mono" style="font-size:12px;color:var(--muted)" id="licenseMeta">Offline Ed25519 Verification</span>
      </div>
      <div class="activate-row">
        <input id="tokenInput" type="text" placeholder="OPC1.<payload>.<signature>" autocomplete="off" />
        <button id="activateBtn" class="primary" type="button" data-i18n="activateBtn">Activate Pro Key</button>
      </div>
      <div id="activateStatus" class="status-msg"></div>
      <div class="codebox" id="watchHint">agent-guard watch --budget 5.00 --pid &lt;AGENT_PID&gt; --enforce</div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <div class="panel-title" data-i18n="alertsTitle">Detected Anomalies (ERROR_LOOP ≥ 3 · FILE_THRASHING ≥ 5)</div>
      </div>
      <div id="alertsBox"></div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <div class="panel-title" data-i18n="sessionsTitle">Top Sessions by Cost</div>
        <span class="mono" style="font-size:11px;color:var(--muted)" id="lastUpdated">-</span>
      </div>
      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr>
              <th>Agent</th>
              <th data-i18n="colProject">Project / Session</th>
              <th data-i18n="colCost">Cost (USD / CNY)</th>
              <th data-i18n="colTokens">Tokens</th>
              <th data-i18n="colSteps">Steps / Tools / Err</th>
              <th data-i18n="colFlags">Alerts</th>
            </tr>
          </thead>
          <tbody id="sessionsBody"></tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    const I18N = {
      en: {
        subtitle: "Local AI Coding Agent Spend X-Ray & Loop Circuit Breaker (100% Offline)",
        refresh: "Refresh",
        totalSpend: "Total Agent Spend",
        estWaste: "Loop Waste Est.",
        anomalies: "Runaway Loops",
        sessionsScanned: "Sessions & Tokens",
        proTitle: "100% Free Automated SIGSTOP Watchdog (No Key Required)",
        activateBtn: "Verify Optional Key",
        alertsTitle: "Detected Anomalies (ERROR_LOOP >= 3 · FILE_THRASHING >= 5)",
        sessionsTitle: "Top Sessions by Cost",
        colProject: "Project / Session",
        colCost: "Cost (USD / CNY)",
        colTokens: "Tokens",
        colSteps: "Steps / Tools / Err",
        colFlags: "Alerts",
        noAlerts: "No ERROR_LOOP or FILE_THRASHING detected across scanned sessions.",
        freeMsg: "100% Free & Unlimited: scan, hud & watch --budget --pid SIGSTOP breaker are all unlocked!",
        proActive: "SUPPORTER KEY",
        freeBadge: "100% FREE UNLIMITED"
      },
      zh: {
        subtitle: "AI 编程 Agent 本地算力账单透视与死循环熔断看板（100% 免费离线）",
        refresh: "立即刷新",
        totalSpend: "累计 Agent 花费",
        estWaste: "死循环预估损耗",
        anomalies: "异常死循环会话",
        sessionsScanned: "扫描会话与 Token",
        proTitle: "100% 免费开放 · 自动 SIGSTOP 预算熔断守护指令（免激活码直用）",
        activateBtn: "验证可选凭证",
        alertsTitle: "死循环与改写震荡告警（ERROR_LOOP ≥ 3 · FILE_THRASHING ≥ 5）",
        sessionsTitle: "高耗能会话排行榜",
        colProject: "项目 / 会话 ID",
        colCost: "费用 (美元 / 人民币)",
        colTokens: "Token 用量",
        colSteps: "步数 / 工具 / 报错",
        colFlags: "熔断告警",
        noAlerts: "当前扫描会话未发现连续报错死循环或同文件高频改写。",
        freeMsg: "全部功能（含 watch --budget --pid 自动熔断）已 100% 免费开放；企业定制联系 3152557994@qq.com",
        proActive: "已绑支持凭证",
        freeBadge: "100% 免费全功能版"
      }
    };

    let lang = localStorage.getItem("ag_hud_lang") || (navigator.language && navigator.language.startsWith("zh") ? "zh" : "en");

    function esc(s) {
      return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function applyLang() {
      const dict = I18N[lang];
      document.querySelectorAll("[data-i18n]").forEach((el) => {
        const key = el.getAttribute("data-i18n");
        if (dict[key]) el.textContent = dict[key];
      });
    }

    function fmtNum(n) {
      return Number(n || 0).toLocaleString();
    }

    async function loadSummary() {
      const res = await fetch("/api/summary" + window.location.search);
      const data = await res.json();
      const st = data.stats || {};
      const lic = data.license || {};
      const dict = I18N[lang];

      document.getElementById("totalCostUsd").textContent = "$" + Number(st.totalCostUsd || 0).toFixed(2);
      document.getElementById("totalCostCny").textContent = "¥" + Number(st.totalCostCny || 0).toFixed(2) + " CNY";
      document.getElementById("wasteUsd").textContent = "$" + Number(st.estimatedWasteUsd || 0).toFixed(2);
      document.getElementById("wasteCny").textContent = "¥" + Number(st.estimatedWasteCny || 0).toFixed(2) + " CNY";
      document.getElementById("anomalyCount").textContent = String((data.anomalies || []).length);
      document.getElementById("anomalyBreakdown").textContent =
        "ERROR_LOOP: " + (st.errorLoopSessions || 0) + " · THRASH: " + (st.fileThrashingSessions || 0);
      document.getElementById("sessionCount").textContent = String(st.sessionCount || 0);
      document.getElementById("tokenCount").textContent =
        fmtNum(st.totalTokens || 0) + " tokens (" + (st.nativeSessions || 0) + " native / " + (st.estimatedSessions || 0) + " est)";

      document.getElementById("demoPill").style.display = data.isDemo ? "inline-flex" : "none";
      const licPill = document.getElementById("licensePill");
      const licMeta = document.getElementById("licenseMeta");
      if (lic.active) {
        licPill.className = "pill pro";
        licPill.textContent = dict.proActive;
        licMeta.textContent = (lic.payload?.e || "pro") + " · plan=" + (lic.payload?.plan || "pro");
      } else {
        licPill.className = "pill free";
        licPill.textContent = dict.freeBadge;
        licMeta.textContent = dict.freeMsg;
      }

      document.getElementById("lastUpdated").textContent = "Updated " + (data.generatedAt || "").replace("T", " ").slice(0, 19);

      const alertsBox = document.getElementById("alertsBox");
      const anomalies = data.anomalies || [];
      if (anomalies.length === 0) {
        alertsBox.innerHTML = '<div class="mono" style="color:var(--green);font-size:12px">' + esc(dict.noAlerts) + '</div>';
      } else {
        alertsBox.innerHTML = anomalies.slice(0, 12).map((s) => {
          const loopTxt = (s.errorLoops || []).map((l) => "ERROR_LOOP x" + l.streak + ": " + l.sample).join(" | ");
          const thrashTxt = (s.fileThrashing || []).map((f) => "FILE_THRASHING (" + f.count + "x): " + f.file).join(" | ");
          return '<div class="alert-item">' +
            '<span class="badge b-cyan">' + esc(s.agent) + '</span>' +
            '<strong class="mono">' + esc(s.label) + '</strong> ' +
            '<span class="mono" style="color:var(--amber)">$' + Number(s.costUsd || 0).toFixed(2) + ' / ¥' + Number(s.costCny || 0).toFixed(2) + '</span>' +
            '<div class="mono" style="margin-top:4px;color:#fca5a5">' + esc([loopTxt, thrashTxt].filter(Boolean).join(" · ")) + '</div>' +
          '</div>';
        }).join("");
      }

      const tbody = document.getElementById("sessionsBody");
      tbody.innerHTML = (data.sessions || []).slice(0, 40).map((s) => {
        const flags = (s.alerts || []).map((a) =>
          a === "ERROR_LOOP"
            ? '<span class="badge b-red">ERROR_LOOP</span>'
            : '<span class="badge b-amber">FILE_THRASHING</span>'
        ).join("") || '<span class="badge b-green">CLEAN</span>';
        const tokTag = s.tokenSource === "native" ? "native" : "est";
        return '<tr>' +
          '<td><span class="badge b-cyan">' + esc(s.agent) + '</span><div class="mono" style="font-size:11px;color:var(--muted)">' + esc(s.model) + '</div></td>' +
          '<td><div class="mono" style="font-weight:700">' + esc(s.label) + '</div><div class="mono" style="font-size:11px;color:var(--muted)">' + esc(s.sessionId) + '</div></td>' +
          '<td class="mono"><strong>$' + Number(s.costUsd || 0).toFixed(3) + '</strong><div style="font-size:11px;color:var(--muted)">¥' + Number(s.costCny || 0).toFixed(2) + '</div></td>' +
          '<td class="mono">' + fmtNum(s.totalTokens) + '<div style="font-size:11px;color:var(--muted)">' + tokTag + '</div></td>' +
          '<td class="mono">' + s.stepCount + ' / ' + s.toolCallCount + ' / ' + s.errorCount + '</td>' +
          '<td>' + flags + '</td>' +
        '</tr>';
      }).join("");
    }

    document.getElementById("langBtn").addEventListener("click", () => {
      lang = lang === "en" ? "zh" : "en";
      localStorage.setItem("ag_hud_lang", lang);
      applyLang();
      loadSummary();
    });

    document.getElementById("refreshBtn").addEventListener("click", loadSummary);

    document.getElementById("activateBtn").addEventListener("click", async () => {
      const token = document.getElementById("tokenInput").value.trim();
      const statusEl = document.getElementById("activateStatus");
      if (!token) {
        statusEl.className = "status-msg err";
        statusEl.textContent = "Please paste an OPC1. license token.";
        return;
      }
      try {
        const res = await fetch("/api/activate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token })
        });
        const data = await res.json();
        if (res.ok && data.ok) {
          statusEl.className = "status-msg ok";
          statusEl.textContent = "Pro activated for " + (data.license?.payload?.e || "user") + "!";
          document.getElementById("tokenInput").value = "";
          await loadSummary();
        } else {
          statusEl.className = "status-msg err";
          statusEl.textContent = "Activation failed: " + (data.reason || data.error || "INVALID_KEY");
        }
      } catch (err) {
        statusEl.className = "status-msg err";
        statusEl.textContent = "Request failed: " + err.message;
      }
    });

    applyLang();
    loadSummary();
    setInterval(loadSummary, 5000);
  </script>
</body>
</html>`;
}

/**
 * Start the local HUD server on `127.0.0.1:17895` (or custom port).
 */
export async function startHudServer(options = {}) {
  const {
    host = "127.0.0.1",
    port = 17895,
    dir = null,
    homeDir = os.homedir(),
    demo = false,
    licensePath = null,
    expectedProduct = PRODUCT_SLUG,
    pubSpkiBase64 = PUBLIC_SPKI_BASE64,
    eventsPath = getEventsFilePath(),
  } = options;

  const html = renderHudHtml();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${host}:${port}`);

    if (req.method === "GET" && reqUrl.pathname === "/") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(html);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/health") {
      sendJson(res, 200, { ok: true, service: "agent-guard-hud", version: "1.0.0" });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/summary") {
      const useDemo = demo || reqUrl.searchParams.get("demo") === "1";
      const summary = useDemo
        ? buildDemoSessions()
        : scanSessions({ dir, homeDir, demoIfEmpty: true });
      const license = getLicenseStatus({ licensePath, expectedProduct, pubSpkiBase64 });
      const events = readRecentBreakerEvents(eventsPath, 20);

      sendJson(res, 200, {
        ok: true,
        generatedAt: new Date().toISOString(),
        license,
        upgradeHint: license.active ? null : PRO_UPGRADE_MESSAGE,
        events,
        ...summary,
      });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/activate") {
      try {
        const body = await readJsonBody(req);
        const token = typeof body?.token === "string" ? body.token : "";
        const result = activateLicense(token, {
          licensePath,
          expectedProduct,
          pubSpkiBase64,
        });
        if (!result.ok) {
          sendJson(res, 400, {
            ok: false,
            reason: result.reason || "INVALID_LICENSE",
            error: result.message || `License rejected (${result.reason || "INVALID_LICENSE"})`,
          });
          return;
        }
        const license = getLicenseStatus({ licensePath, expectedProduct, pubSpkiBase64 });
        sendJson(res, 200, { ok: true, license });
      } catch (err) {
        sendJson(res, 400, { ok: false, reason: "BAD_REQUEST", error: err.message });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not Found" });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  const close = () =>
    new Promise((resolve, reject) => {
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      server.close((err) => (err ? reject(err) : resolve()));
    });

  return { server, host, port: actualPort, url, close };
}
