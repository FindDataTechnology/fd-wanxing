#!/usr/bin/env node
// ── stats-collector (add-stats-plane-v1 D5) ──────────────────────────────────
//
// Local harness consumption collector: parses local logs incrementally
// (parser registry under parsers/), batches hourly, posts to the fleet
// observer's /ingest/local endpoint over tailnet with an fsc_ collector token.
//
//   OBSERVER_URL=http://10.0.0.10:31881 FSC_TOKEN=fsc_… node collector.mjs --once
//   node collector.mjs --interval 3600   # hourly loop
//
// State: ~/.stats-collector/state.json (per-file byte offsets). Skipping a
// vanished file forgets it; a truncated file (size < offset) rescans from 0
// only for that file.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import * as claudeCode from "./parsers/claude-code.js";
import { resolve, resolveBase } from "../wanxing-facade/env.js";

const PARSERS = [claudeCode];

// Harness coverage (observe-harness-dimension 6.1): every execute harness the
// platform can run, explicitly marked supported (has a local-log parser) or
// unsupported + why. An unlisted harness is a blind spot, not "no usage".
export const HARNESS_COVERAGE = {
  "claude-code": { supported: true, parser: "claude-code" },        // local Claude Code transcripts
  "acp-claude-code": { supported: true, parser: "claude-code" },    // ACP-spawned Claude Code, same transcripts
  dsh: { supported: false, reason: "远端 shell 运行位，无本机会话日志可解析" },
  "acp-whitelist": { supported: false, reason: "白名单外部 harness，日志格式未定义" },
};

const STATE_DIR = join(homedir(), ".stats-collector");
const STATE_FILE = join(STATE_DIR, "state.json");

function loadState() {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return { files: {} }; }
}
function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
}

async function runOnce({ observerUrl, token, now = Date.now, fetchImpl = fetch, log = console }) {
  const state = loadState();
  const events = [];
  let skippedTotal = 0;
  for (const parser of PARSERS) {
    for (const file of parser.discover()) {
      try {
        const { events: found, nextOffset, skipped } = parser.parseSince(file, state.files[file]);
        events.push(...found);
        skippedTotal += skipped;
        state.files[file] = { offset: nextOffset, seen: now() };
      } catch (e) {
        // Unreadable/rotated file: forget the site; next appearance rescans.
        delete state.files[file];
        skippedTotal += 1;
      }
    }
  }
  let stored = 0;
  let rejected = false;
  // Heartbeat: ALWAYS post at least once — even with zero events — so the
  // observer can tell "collector running, nothing new" apart from "collector
  // missing" (collector-delivery-failure-visibility). A rejected beat means the
  // collector is not reaching the observer.
  const batches = events.length
    ? Array.from({ length: Math.ceil(events.length / 1000) }, (_, i) => events.slice(i * 1000, (i + 1) * 1000).map((e, k) => ({ ...e, id: `cc:${e.session}:${e.ts}:${i * 1000 + k}` })))
    : [[]]; // one empty batch = a pure heartbeat
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    try {
      const res = await fetchImpl(`${observerUrl.replace(/\/+$/, "")}/ingest/local`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ events: batch }),
      });
      if (!res.ok) { rejected = true; log.error(`post rejected: HTTP ${res.status}`); break; }
      const body = await res.json().catch(() => ({}));
      stored += body.stored ?? batch.length;
    } catch (e) {
      rejected = true;
      log.error(`post failed: ${e.message}`);
      break;
    }
  }
  // Only advance offsets when delivery succeeded — a rejected batch re-reads.
  if (!rejected) saveState(state);
  return { found: events.length, stored, skipped: skippedTotal, delivered: !rejected };
}

async function main() {
  const observerUrl = resolveBase("collector", "observer", process.env).value ?? "";
  const token = resolve("collector", "observer", process.env).token ?? "";
  if (!observerUrl || !token || !token.startsWith("fsc_")) {
    console.error("needs OBSERVER_URL and FSC_TOKEN (fsc_…)");
    process.exit(2);
  }
  const args = process.argv.slice(2);
  if (args.includes("--once") || args.length === 0) {
    const out = await runOnce({ observerUrl, token });
    console.log(JSON.stringify(out));
    // launchd judges "last exit code" (non-zero = fail) — a delivery that
    // did not land must not read green.
    if (!out.delivered) process.exit(1);
    return;
  }
  const i = args.indexOf("--interval");
  const secs = i >= 0 ? Number(args[i + 1]) : 3600;
  console.log(`stats-collector running every ${secs}s`);
  for (;;) {
    try {
      const out = await runOnce({ observerUrl, token });
      console.log(new Date().toISOString(), JSON.stringify(out));
    } catch (e) { console.error("cycle error:", e.message); }
    await new Promise((r) => setTimeout(r, secs * 1000));
  }
}

// --once default; importable for tests
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

export { runOnce, loadState, saveState, STATE_FILE };
