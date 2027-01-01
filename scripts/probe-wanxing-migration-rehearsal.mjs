#!/usr/bin/env node
/**
 * 迁移演练探针：同一个 pack，本地一端与云端一端，各自跑一次可对比的任务。
 *
 * 这个脚本只做四件事，每件都输出可判的结论（pass / fail / skip），不做任何"看起来成功"的兜底：
 *   A1 同源：本地在册的 pack 与云端已部署的 pack 是同一个（按 pack 前缀匹配）
 *   A2 云侧在役：目标 pack 在万星公开目录里有实例，且状态可读
 *   A3 本地真回合：本地起一次真回合，拿到产物（需要 LOCAL_TURN_CMD 提供可执行入口）
 *   A4 云侧真回合 + 账：云端起一次真回合，并把这次回合对到 usage/settlement
 *
 * 用法：
 *   node scripts/probe-wanxing-migration-rehearsal.mjs --scenario A1
 *   node scripts/probe-wanxing-migration-rehearsal.mjs --scenario A2
 *   node scripts/probe-wanxing-migration-rehearsal.mjs --scenario A3 --execute
 *   node scripts/probe-wanxing-migration-rehearsal.mjs --scenario A4 --execute
 *
 * 环境变量：
 *   WANXING_PUBLIC_API   云端公开面（默认 https://wanxing.finddatatech.cloud）
 *   FACET_PACKS_DIR      本地 pack 在册目录（默认 ~/.facet/packs）
 *   REHEARSAL_PACK_MATCH 目标 pack 的匹配子串（默认 pack-wire，即柏讯金融 pack）
 *   LOCAL_TURN_CMD       本地真回合命令（A3 用；输出 JSON 到 stdout）
 *   WANXING_CALLER_KEY   调用键（A4 用；caller-pays 车道）
 *
 * 退出码：0 = 本场景 pass；1 = fail；2 = skip（依赖未提供/未执行）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const args = process.argv.slice(2);
const scenario = (args.find((a) => a.startsWith('--scenario=')) || '').split('=')[1]
  || (args.includes('--scenario') ? args[args.indexOf('--scenario') + 1] : '');
const execute = args.includes('--execute');

const PUBLIC_API = (process.env.WANXING_PUBLIC_API || 'https://wanxing.finddatatech.cloud').replace(/\/$/, '');
const PACKS_DIR = process.env.FACET_PACKS_DIR || path.join(os.homedir(), '.facet', 'packs');
const PACK_MATCH = process.env.REHEARSAL_PACK_MATCH || 'pack-wire';
const PACK_ID = process.env.REHEARSAL_PACK_ID || '';
const RECEIPTS_DIR = process.env.REHEARSAL_RECEIPTS_DIR || 'docs/audit/rehearsal-install-receipts';

/** 本地是否真有这个 pack：收据 packId 对齐 + written 路径全部存在（不看收据里的 ok 字段） */
function localInstall(packId) {
  if (!fs.existsSync(RECEIPTS_DIR)) return { installed: false, reason: `无收据目录 ${RECEIPTS_DIR}` };
  const files = fs.readdirSync(RECEIPTS_DIR).filter((f) => f.endsWith('.json'));
  for (const f of files) {
    let doc;
    try { doc = JSON.parse(fs.readFileSync(path.join(RECEIPTS_DIR, f), 'utf8')); } catch { continue; }
    if (packId && String(doc.packId) !== packId) continue;
    const written = Array.isArray(doc.written) ? doc.written : [];
    const missing = written.filter((w) => !fs.existsSync(w));
    if (written.length && missing.length === 0) {
      return { installed: true, receipt: f, packId: doc.packId, version: doc.version, written };
    }
  }
  return { installed: false, reason: '没有 packId 对齐且 written 路径完整存在的安装收据' };
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj, null, 1) + '\n');
}

function report(name, verdict, detail, extra = {}) {
  emit({ scenario: name, verdict, detail, ...extra });
  return verdict === 'pass' ? 0 : verdict === 'skip' ? 2 : 1;
}

async function cloudAgents() {
  const res = await fetch(`${PUBLIC_API}/api/wanxing/v1/agents`, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`公开目录 ${res.status}`);
  const doc = await res.json();
  return doc.agents || [];
}

function localPacks() {
  if (!fs.existsSync(PACKS_DIR)) return [];
  return fs.readdirSync(PACKS_DIR).filter((d) => fs.statSync(path.join(PACKS_DIR, d)).isDirectory());
}

/** 云端 slug 形如 packs-<packId>-<agentId>，取中间段还原 pack 身份 */
function packIdFromSlug(slug) {
  const m = /^packs-(.+?)-[^-]+$/.exec(String(slug || ''));
  return m ? m[1] : null;
}

async function A1() {
  const agents = await cloudAgents();
  const local = localPacks();
  const cloudPacks = [...new Set(agents.map((a) => packIdFromSlug(a.slug)).filter(Boolean))];
  const inst = localInstall(PACK_ID);
  const matchedLocal = inst.installed ? [inst.packId] : local.filter((p) => p.includes(PACK_MATCH));
  const cloudTargets = PACK_ID
    ? agents.filter((a) => String(a.slug).toLowerCase().startsWith(`packs-${PACK_ID.toLowerCase()}-`))
    : agents.filter((a) => String(a.slug).includes(PACK_MATCH));
  const ok = matchedLocal.length > 0 && cloudTargets.length > 0;
  return report('A1', ok ? 'pass' : 'fail', {
    packs_dir: PACKS_DIR,
    local_packs: local,
    local_matched: matchedLocal,
    cloud_agents_matched: cloudTargets.length,
    cloud_pack_ids: cloudPacks.length,
  }, ok ? { pack_id: PACK_ID, local_install: inst } : {
    remediation: [
      inst.installed
        ? `本地已装 ${inst.packId} v${inst.version}，但云端目录没有 packs-${String(PACK_ID).toLowerCase()}-* 的实例：需要在万星把该 pack 部署一次`
        : '本地没有该 pack 的有效安装收据：先 facet install <packId> --base https://facet.finddatatech.cloud --project <dir>',
      '云端目录 slug 会把 pack id 小写化，因此必须用规范 packId 比对，不能靠名称匹配',
    ],
    local_install: inst,
  });
}

async function A2() {
  const agents = await cloudAgents();
  const targets = PACK_ID
    ? agents.filter((a) => String(a.slug).toLowerCase().startsWith(`packs-${PACK_ID.toLowerCase()}-`))
    : agents.filter((a) => String(a.slug).includes(PACK_MATCH));
  const summary = targets.map((a) => ({ slug: a.slug, name: a.name, status: a.status, turns7d: a.turns7d }));
  const ok = summary.length > 0 && summary.every((t) => Boolean(t.status));
  return report('A2', ok ? 'pass' : 'fail', { matched: summary.length, agents: summary });
}

function A3() {
  const cmd = process.env.LOCAL_TURN_CMD;
  if (!cmd) return report('A3', 'skip', { reason: 'LOCAL_TURN_CMD 未提供：本地真回合没有可执行入口' });
  if (!execute) return report('A3', 'skip', { reason: '未带 --execute' });
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-lc', cmd], { timeout: 180000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve(report('A3', 'fail', { error: String(err.message), stderr: String(stderr).slice(0, 2000) }));
        return;
      }
      let parsed = null;
      try { parsed = JSON.parse(stdout); } catch { /* 产物不是 JSON 也要如实报 */ }
      resolve(report('A3', parsed ? 'pass' : 'fail', { parsed, stdout_head: String(stdout).slice(0, 500) }));
    });
  });
}

async function A4() {
  const key = process.env.WANXING_CALLER_KEY;
  if (!key) return report('A4', 'skip', { reason: 'WANXING_CALLER_KEY 未提供：云端回合与账对不上' });
  if (!execute) return report('A4', 'skip', { reason: '未带 --execute' });
  const agents = await cloudAgents();
  const target = agents.find((a) => String(a.slug).includes(PACK_MATCH) && a.chatable);
  if (!target) return report('A4', 'fail', { reason: `云端没有可对话的 ${PACK_MATCH} 实例` });
  const started = Date.now();
  const res = await fetch(`${PUBLIC_API}/a2a/${target.slug}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      jsonrpc: '2.0', id: `rehearsal-${started}`, method: 'message/send',
      params: { message: { role: 'user', parts: [{ type: 'text', text: '这是万星迁移演练的一次真实回合，请回复一句可核对的话。' }] } },
    }),
    signal: AbortSignal.timeout(180000),
  });
  const body = await res.json().catch(() => ({}));
  const turnOk = res.ok && !body.error;
  return report('A4', turnOk ? 'pass' : 'fail', {
    slug: target.slug, http: res.status, elapsed_ms: Date.now() - started, body_head: JSON.stringify(body).slice(0, 800),
    note: '账对照（usage/settlement 回溯到该回合）由 probe-wanxing-mission-roundtrip 的 A3 承担，本场景只证明回合跑通',
  });
}

async function main() {
  const handoff = { A1, A2, A3, A4 }[scenario];
  if (!handoff) {
    process.stderr.write('未知 --scenario，取值 A1|A2|A3|A4\n');
    process.exit(1);
  }
  try {
    process.exit(await handoff());
  } catch (err) {
    const code = report(scenario, 'fail', { error: String(err && err.message ? err.message : err) });
    process.exit(code);
  }
}

main();
