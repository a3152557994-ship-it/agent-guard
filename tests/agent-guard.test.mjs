import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

import {
  scanSessions,
  parseSessionFile,
  buildDemoSessions,
} from "../src/scanner.mjs";
import {
  PUBLIC_SPKI_BASE64,
  verifyLicense,
  activateLicense,
  getLicenseStatus,
} from "../src/license.mjs";
import {
  runWatch,
  evaluateBreakConditions,
  triggerCircuitBreak,
  checkTargetPidSafety,
} from "../src/breaker.mjs";
import { startHudServer } from "../src/hud-server.mjs";

function makeTempDir(prefix = "ag-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function toBase64Url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function createEphemeralKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubSpkiB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  return { publicKey, privateKey, pubSpkiB64 };
}

function signTestToken(privateKey, payloadOverrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    v: 1,
    p: "agent-guard",
    e: "buyer@example.com",
    plan: "pro",
    iat: nowSec,
    exp: 0,
    ...payloadOverrides,
  };
  const payloadB64 = toBase64Url(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = crypto.sign(null, Buffer.from(`OPC1.${payloadB64}`, "utf8"), privateKey);
  return {
    token: `OPC1.${payloadB64}.${toBase64Url(sig)}`,
    payload,
    payloadB64,
    sigB64: toBase64Url(sig),
  };
}

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

test("scanner parses Claude Code JSONL and detects ERROR_LOOP + FILE_THRASHING", () => {
  const dir = makeTempDir();
  const file = path.join(dir, "claude-session.jsonl");
  const rows = [
    {
      type: "assistant",
      sessionId: "claude-001",
      cwd: "/projects/payments",
      timestamp: "2026-11-15T10:00:00Z",
      message: {
        id: "msg_1",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 12000, cache_read_input_tokens: 50000, cache_creation_input_tokens: 2000, output_tokens: 800 },
        content: [
          { type: "tool_use", name: "Edit", input: { file_path: "/projects/payments/index.ts" } },
          { type: "tool_use", name: "Edit", input: { file_path: "/projects/payments/index.ts" } },
          { type: "tool_use", name: "Write", input: { file_path: "/projects/payments/index.ts" } },
          { type: "tool_use", name: "Edit", input: { file_path: "/projects/payments/index.ts" } },
          { type: "tool_use", name: "MultiEdit", input: { file_path: "/projects/payments/index.ts" } },
        ],
      },
    },
    {
      type: "user",
      sessionId: "claude-001",
      timestamp: "2026-11-15T10:00:05Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", is_error: true, content: "TypeError: invalid signature" }],
      },
    },
    {
      type: "user",
      sessionId: "claude-001",
      timestamp: "2026-11-15T10:00:10Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", is_error: true, content: "Command exited with code 1" }],
      },
    },
    {
      type: "user",
      sessionId: "claude-001",
      timestamp: "2026-11-15T10:00:15Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", is_error: true, content: "Test suite failed again" }],
      },
    },
  ];
  writeJsonl(file, rows);

  const res = parseSessionFile(file);
  assert.equal(res.agent, "claude-code");
  assert.equal(res.sessionId, "claude-001");
  assert.equal(res.tokenSource, "native");
  assert.equal(res.totalTokens, 64800);
  assert.equal(res.toolCallCount, 5);
  assert.equal(res.hasErrorLoop, true);
  assert.equal(res.maxConsecutiveErrors, 3);
  assert.equal(res.hasFileThrashing, true);
  assert.equal(res.fileThrashing[0].count, 5);
  assert.ok(res.costUsd > 0);
  assert.ok(res.costCny > res.costUsd);
});

test("scanner parses Codex CLI JSONL without double counting cumulative token_count", () => {
  const dir = makeTempDir();
  const file = path.join(dir, "codex-rollout.jsonl");
  const patchInput = "*** Begin Patch\n*** Update File: /repo/src/engine.rs\n@@\n-1\n+2\n*** End Patch";

  const rows = [
    { timestamp: "2026-11-15T11:00:00Z", type: "session_meta", payload: { session_id: "cx-99", cwd: "/repo/rust-core" } },
    { timestamp: "2026-11-15T11:00:01Z", type: "turn_context", payload: { collaboration_mode: { model: "gpt-6.1-codex" } } },
    {
      timestamp: "2026-11-15T11:00:02Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 10000, cached_input_tokens: 4000, cache_write_input_tokens: 0, output_tokens: 200 },
        },
      },
    },
    {
      timestamp: "2026-11-15T11:00:03Z",
      type: "response_item",
      payload: { type: "custom_tool_call", name: "apply_patch", input: patchInput },
    },
    {
      timestamp: "2026-11-15T11:00:04Z",
      type: "response_item",
      payload: { type: "custom_tool_call", name: "apply_patch", input: patchInput },
    },
    {
      timestamp: "2026-11-15T11:00:05Z",
      type: "response_item",
      payload: { type: "custom_tool_call", name: "apply_patch", input: patchInput },
    },
    {
      timestamp: "2026-11-15T11:00:06Z",
      type: "response_item",
      payload: { type: "custom_tool_call", name: "apply_patch", input: patchInput },
    },
    {
      timestamp: "2026-11-15T11:00:07Z",
      type: "response_item",
      payload: { type: "custom_tool_call", name: "apply_patch", input: patchInput },
    },
    {
      timestamp: "2026-11-15T11:00:08Z",
      type: "response_item",
      payload: { type: "custom_tool_call_output", output: [{ type: "input_text", text: "Process exited with code 101\nerror[E0308]: mismatched types" }] },
    },
    {
      timestamp: "2026-11-15T11:00:09Z",
      type: "response_item",
      payload: { type: "custom_tool_call_output", output: [{ type: "input_text", text: "Process exited with code 101\nerror[E0308]: mismatched types" }] },
    },
    {
      timestamp: "2026-11-15T11:00:10Z",
      type: "response_item",
      payload: { type: "custom_tool_call_output", output: [{ type: "input_text", text: "Process exited with code 101\nerror[E0308]: mismatched types" }] },
    },
    {
      timestamp: "2026-11-15T11:00:11Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 30000, cached_input_tokens: 20000, cache_write_input_tokens: 0, output_tokens: 1500 },
        },
      },
    },
  ];
  writeJsonl(file, rows);

  const res = parseSessionFile(file);
  assert.equal(res.agent, "codex-cli");
  assert.equal(res.sessionId, "cx-99");
  assert.equal(res.model, "gpt-6.1-codex");
  // Cumulative max snapshot: uncached(10000) + cached(20000) + output(1500) = 31500
  assert.equal(res.totalTokens, 31500);
  assert.equal(res.hasErrorLoop, true);
  assert.equal(res.hasFileThrashing, true);
  assert.equal(res.fileThrashing[0].count, 5);
});

test("scanner parses Antigravity transcript.jsonl, deduplicates transcript_full.jsonl, and avoids read_file false positives", () => {
  const dir = makeTempDir();
  const logsDir = path.join(dir, "brain", "abc12345-0000", ".system_generated", "logs");
  const transcriptFile = path.join(logsDir, "transcript.jsonl");
  const fullFile = path.join(logsDir, "transcript_full.jsonl");

  const rows = [
    {
      step_index: 0,
      source: "USER",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-15T12:00:00Z",
      content: "Fix bug",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-15T12:00:02Z",
      input_tokens: 5000,
      cache_read_tokens: 3000,
      output_tokens: 400,
      tool_calls: [
        { name: "read_file", args: { Path: "\"/app/errors.ts\"" } },
        { name: "write_file", args: { Path: "\"/app/handler.ts\"", Content: "\"v1\"" } },
        { name: "edit_file", args: { Path: "\"/app/handler.ts\"", Target: "\"v1\"", Replacement: "\"v2\"" } },
        { name: "edit_file", args: { Path: "\"/app/handler.ts\"", Target: "\"v2\"", Replacement: "\"v3\"" } },
        { name: "edit_file", args: { Path: "\"/app/handler.ts\"", Target: "\"v3\"", Replacement: "\"v4\"" } },
        { name: "edit_file", args: { Path: "\"/app/handler.ts\"", Target: "\"v4\"", Replacement: "\"v5\"" } },
      ],
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-15T12:00:03Z",
      content: "Created At: 2026-11-15T20:00:03+08:00\nCompleted At: 2026-11-15T20:00:03+08:00\nShowing lines 1-5 of 5\n1: export const msg = 'Error: sample string in source code';",
    },
    {
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-15T12:00:04Z",
      content: "Created At: 2026-11-15T20:00:04+08:00\nCompleted At: 2026-11-15T20:00:04+08:00\nCommand exited with code 1\nCommand output:\nSyntaxError: Unexpected token",
    },
    {
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      status: "ERROR",
      created_at: "2026-11-15T12:00:05Z",
      content: "Encountered error in step execution: file does not exist",
    },
    {
      step_index: 5,
      source: "SYSTEM",
      type: "ERROR_MESSAGE",
      status: "DONE",
      created_at: "2026-11-15T12:00:06Z",
      error: "API error: unexpected EOF",
    },
  ];

  writeJsonl(transcriptFile, rows);
  writeJsonl(fullFile, rows); // should be skipped when transcript.jsonl exists

  const summary = scanSessions({ dir });
  assert.equal(summary.scannedFiles, 1);
  assert.equal(summary.stats.sessionCount, 1);
  const s = summary.sessions[0];
  assert.equal(s.agent, "antigravity");
  assert.equal(s.totalTokens, 8400);
  assert.equal(s.tokenSource, "native");
  assert.equal(s.errorCount, 3); // step 2 read_file must NOT count as error
  assert.equal(s.hasErrorLoop, true);
  assert.equal(s.hasFileThrashing, true);
  assert.equal(s.fileThrashing[0].count, 5);
});

test("scanner falls back to character-length token estimation when usage fields are absent", () => {
  const dir = makeTempDir();
  const file = path.join(dir, "no-usage.jsonl");
  writeJsonl(file, [
    { role: "user", content: "Please optimize my billing webhook handler so it never double-charges." },
    { role: "assistant", content: "Sure, I have added an idempotency key check and unit tests for duplicate delivery." },
  ]);

  const res = parseSessionFile(file);
  assert.equal(res.tokenSource, "estimated");
  assert.ok(res.totalTokens > 20);
  assert.ok(res.costUsd > 0);
});

test("buildDemoSessions produces valid summary with anomalies", () => {
  const demo = buildDemoSessions();
  assert.equal(demo.isDemo, true);
  assert.ok(demo.sessions.length >= 3);
  assert.ok(demo.anomalies.length >= 2);
  assert.ok(demo.stats.totalCostUsd > 0);
});

test("Ed25519 license verification, tamper rejection, product mismatch, expiry, and activation persistence", () => {
  // Confirm production SPKI base64 key parses cleanly
  const prodKey = crypto.createPublicKey({
    key: Buffer.from(PUBLIC_SPKI_BASE64, "base64"),
    format: "der",
    type: "spki",
  });
  assert.equal(prodKey.asymmetricKeyType, "ed25519");

  const { privateKey, pubSpkiB64 } = createEphemeralKeypair();

  // Valid token for agent-guard
  const valid = signTestToken(privateKey, { p: "agent-guard", e: "dev@acme.io" });
  const okRes = verifyLicense(valid.token, "agent-guard", pubSpkiB64);
  assert.equal(okRes.valid, true);
  assert.equal(okRes.payload.e, "dev@acme.io");

  // Wildcard "*" product allowed
  const wild = signTestToken(privateKey, { p: "*" });
  assert.equal(verifyLicense(wild.token, "agent-guard", pubSpkiB64).valid, true);

  // Tampered payload rejected
  const tamperedPayload = toBase64Url(Buffer.from(JSON.stringify({ ...valid.payload, e: "hacker@evil.com" }), "utf8"));
  const tamperedToken = `OPC1.${tamperedPayload}.${valid.sigB64}`;
  const tamperRes = verifyLicense(tamperedToken, "agent-guard", pubSpkiB64);
  assert.equal(tamperRes.valid, false);
  assert.equal(tamperRes.reason, "BAD_SIGNATURE");

  // Wrong product rejected
  const wrongProd = signTestToken(privateKey, { p: "geo-doctor" });
  const prodRes = verifyLicense(wrongProd.token, "agent-guard", pubSpkiB64);
  assert.equal(prodRes.valid, false);
  assert.equal(prodRes.reason, "PRODUCT_MISMATCH");

  // Expired token rejected
  const expired = signTestToken(privateKey, { exp: Math.floor(Date.now() / 1000) - 60 });
  const expRes = verifyLicense(expired.token, "agent-guard", pubSpkiB64);
  assert.equal(expRes.valid, false);
  assert.equal(expRes.reason, "EXPIRED");

  // Activation + persistence roundtrip
  const cfgDir = makeTempDir();
  const licensePath = path.join(cfgDir, "license.json");
  assert.equal(getLicenseStatus({ licensePath, pubSpkiBase64: pubSpkiB64 }).active, false);

  const act = activateLicense(valid.token, { licensePath, pubSpkiBase64: pubSpkiB64 });
  assert.equal(act.ok, true);
  assert.equal(fs.existsSync(licensePath), true);

  const status = getLicenseStatus({ licensePath, pubSpkiBase64: pubSpkiB64 });
  assert.equal(status.active, true);
  assert.equal(status.tier, "pro");
  assert.equal(status.payload.e, "dev@acme.io");
});

test("circuit breaker enforces Pro gating, dry-run logging, safe PID checks, and SIGSTOP mock", async () => {
  const dir = makeTempDir();
  const logFile = path.join(dir, "logs", "runaway.jsonl");
  const licensePath = path.join(dir, "cfg", "license.json");
  const eventsPath = path.join(dir, "cfg", "events.jsonl");

  writeJsonl(logFile, [
    { type: "tool_result", is_error: true, content: "err 1" },
    { type: "tool_result", is_error: true, content: "err 2" },
    { type: "tool_result", is_error: true, content: "err 3" },
  ]);

  // Free tier locked
  const locked = await runWatch({
    dir: path.join(dir, "logs"),
    budgetUsd: 5,
    once: true,
    licensePath,
    eventsPath,
  });
  assert.equal(locked.ok, false);
  assert.equal(locked.locked, true);
  assert.match(locked.message, /\$19 \/ ¥49/);

  // Pro activated -> dry-run detects ERROR_LOOP and logs event
  const { privateKey, pubSpkiB64 } = createEphemeralKeypair();
  const { token } = signTestToken(privateKey);
  activateLicense(token, { licensePath, pubSpkiBase64: pubSpkiB64 });

  const watchRes = await runWatch({
    dir: path.join(dir, "logs"),
    budgetUsd: 5,
    pid: 99999,
    once: true,
    enforce: false,
    licensePath,
    pubSpkiBase64: pubSpkiB64,
    eventsPath,
  });
  assert.equal(watchRes.ok, true);
  assert.equal(watchRes.triggered, true);
  assert.equal(watchRes.event.reason, "ERROR_LOOP");
  assert.equal(watchRes.event.mode, "dry-run");
  assert.equal(watchRes.event.recoveryCmd, "kill -CONT 99999");
  assert.equal(fs.existsSync(eventsPath), true);

  // Critical PID protection
  assert.equal(checkTargetPidSafety(1).safe, false);
  assert.equal(checkTargetPidSafety(process.pid).safe, false);
  assert.equal(checkTargetPidSafety(4242, () => "/sbin/launchd").safe, false);

  // Enforce mode calls SIGSTOP on safe non-critical PID
  const signals = [];
  const ev = triggerCircuitBreak({
    pid: 55123,
    enforce: true,
    reason: "BUDGET_EXCEEDED",
    eventsPath,
    resolveCmdFn: () => "/usr/local/bin/claude",
    killFn: (pid, sig) => signals.push({ pid, sig }),
  });
  assert.equal(ev.mode, "enforced");
  assert.equal(ev.stopped, true);
  assert.equal(ev.recoveryCmd, "kill -CONT 55123");
  assert.deepEqual(signals, [{ pid: 55123, sig: "SIGSTOP" }]);
});

test("HUD server serves HTML dashboard, /api/summary JSON, and /api/activate Pro unlock", async () => {
  const dir = makeTempDir();
  const logsDir = path.join(dir, "logs");
  const licensePath = path.join(dir, "license.json");
  const eventsPath = path.join(dir, "events.jsonl");
  const { privateKey, pubSpkiB64 } = createEphemeralKeypair();
  const { token } = signTestToken(privateKey, { e: "hud@acme.io" });

  writeJsonl(path.join(logsDir, "s1.jsonl"), [
    { role: "user", content: "build app" },
    { role: "assistant", content: "done" },
  ]);

  const hud = await startHudServer({
    port: 0,
    host: "127.0.0.1",
    dir: logsDir,
    licensePath,
    pubSpkiBase64: pubSpkiB64,
    eventsPath,
  });

  try {
    const htmlRes = await fetch(`${hud.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /agent-guard/);

    const sumRes = await fetch(`${hud.url}/api/summary`);
    assert.equal(sumRes.status, 200);
    const summary = await sumRes.json();
    assert.equal(summary.ok, true);
    assert.equal(summary.license.active, false);
    assert.equal(summary.stats.sessionCount, 1);

    // Reject bad key
    const badAct = await fetch(`${hud.url}/api/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "OPC1.invalid.sig" }),
    });
    assert.equal(badAct.status, 400);

    // Accept valid key
    const goodAct = await fetch(`${hud.url}/api/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    assert.equal(goodAct.status, 200);
    const goodData = await goodAct.json();
    assert.equal(goodData.ok, true);
    assert.equal(goodData.license.active, true);
    assert.equal(goodData.license.payload.e, "hud@acme.io");
  } finally {
    await hud.close();
  }
});

test("watchStartTime ignores historical week-old logs and --session scopes active circuit breaking", async () => {
  const dir = makeTempDir("ag-watch-mtime-");
  const logsDir = path.join(dir, "logs");
  const licensePath = path.join(dir, "cfg", "license.json");
  const eventsPath = path.join(dir, "cfg", "events.jsonl");

  const { privateKey, pubSpkiB64 } = createEphemeralKeypair();
  const { token } = signTestToken(privateKey);
  activateLicense(token, { licensePath, pubSpkiBase64: pubSpkiB64 });

  // 1. Write a week-old historical session that exceeded $50 budget AND had an ERROR_LOOP
  const staleLog = path.join(logsDir, "last-week-runaway.jsonl");
  writeJsonl(staleLog, [
    {
      type: "assistant",
      sessionId: "stale-week-old",
      message: {
        id: "m_old",
        model: "claude-opus-4-5",
        usage: { input_tokens: 2_000_000, output_tokens: 500_000 },
      },
    },
    { type: "tool_result", is_error: true, content: "old err 1" },
    { type: "tool_result", is_error: true, content: "old err 2" },
    { type: "tool_result", is_error: true, content: "old err 3" },
  ]);
  const sevenDaysAgoSec = Math.floor((Date.now() - 7 * 86400 * 1000) / 1000);
  fs.utimesSync(staleLog, sevenDaysAgoSec, sevenDaysAgoSec);

  // 2. Write a brand-new healthy active session
  const freshHealthyLog = path.join(logsDir, "fresh-healthy.jsonl");
  writeJsonl(freshHealthyLog, [
    {
      type: "assistant",
      sessionId: "fresh-active-01",
      message: {
        id: "m_new_1",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 2000, output_tokens: 300 },
      },
    },
  ]);

  // Must NOT false-trigger on week-old historical session!
  const cleanWatch = await runWatch({
    dir: logsDir,
    budgetUsd: 5,
    pid: 88888,
    once: true,
    licensePath,
    pubSpkiBase64: pubSpkiB64,
    eventsPath,
  });
  assert.equal(cleanWatch.ok, true);
  assert.equal(cleanWatch.triggered, false, "Should never freeze new process due to historical logs");

  // 3. Now add a second active session in ERROR_LOOP, while scoping --session to fresh-active-01
  const noisyOtherLog = path.join(logsDir, "other-active-loop.jsonl");
  writeJsonl(noisyOtherLog, [
    { session_id: "other-session-99", is_error: true, output: "err A" },
    { session_id: "other-session-99", is_error: true, output: "err B" },
    { session_id: "other-session-99", is_error: true, output: "err C" },
  ]);

  const scopedSafe = await runWatch({
    dir: logsDir,
    budgetUsd: 5,
    sessionId: "fresh-active-01",
    once: true,
    licensePath,
    pubSpkiBase64: pubSpkiB64,
    eventsPath,
  });
  assert.equal(scopedSafe.triggered, false, "--session fresh-active-01 should ignore other-session-99");

  // Without --session (or with --session other-session-99), the newly active loop triggers properly
  const scopedHit = await runWatch({
    dir: logsDir,
    budgetUsd: 5,
    sessionId: "other-session-99",
    once: true,
    licensePath,
    pubSpkiBase64: pubSpkiB64,
    eventsPath,
  });
  assert.equal(scopedHit.triggered, true);
  assert.equal(scopedHit.evaluation.offender.sessionId, "other-session-99");
  assert.equal(scopedHit.event.reason, "ERROR_LOOP");

  // Direct evaluateBreakConditions check with minMtimeMs
  const directEval = evaluateBreakConditions({
    summary: cleanWatch.summary,
    budgetUsd: 5,
    minMtimeMs: Date.now() - 5000,
  });
  assert.equal(directEval.triggered, false);

  fs.rmSync(dir, { recursive: true, force: true });
});
