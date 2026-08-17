// Local-only control panel for the shuiyuan-auto-reply-bot Worker.
//
// Runs on the operator's machine (node panel/server.mjs, or npm run panel) and
// shells out to the local `wrangler` CLI to read remote state (D1, deployments,
// live logs) plus the worker's public /health endpoint. Nothing here is part of
// the Worker bundle: wrangler only packages the import graph of src/index.ts,
// so this directory is never uploaded to Cloudflare.
//
// Binds to 127.0.0.1 only. Mutating actions (deploy / rollback / dry-run
// toggle) require an explicit confirm string and can be disabled entirely via
// panel/config.json {"allow_deploy": false}.

import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER_TOML = path.join(ROOT, "wrangler.toml");
const INDEX_HTML = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.html");

const DEFAULTS = {
  port: Number(process.env.PANEL_PORT ?? 8788),
  // No baked-in URL: this repo is publishable, and the operator's worker host
  // is account-specific. Set it via panel/config.json or PANEL_WORKER_URL.
  worker_url: process.env.PANEL_WORKER_URL ?? "",
  allow_deploy: process.env.PANEL_ALLOW_DEPLOY !== "false",
};
let settings = { ...DEFAULTS };
try {
  const local = JSON.parse(await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "config.json"), "utf8"));
  settings = { ...DEFAULTS, ...local };
} catch { /* no local config: defaults apply */ }

const TAIL_MAX_MS = 10 * 60 * 1000;
let activeTail = null;

// ---------- helpers ----------

function run(command, args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; if (stdout.length > 400_000) stdout = stdout.slice(-200_000); });
    child.stderr.on("data", (chunk) => { stderr += chunk; if (stderr.length > 200_000) stderr = stderr.slice(-100_000); });
    child.on("error", (error) => { clearTimeout(timer); resolve({ ok: false, error: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, stdout, stderr }); });
  });
}

const wrangler = (args, options) => run("npx", ["wrangler", ...args], options);

function json(res, body, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(request) {
  let body = "";
  for await (const chunk of request) body += chunk;
  if (!body.trim()) return {};
  try { return JSON.parse(body); } catch { return null; }
}

// A minimal wrangler.toml reader: the [vars] block with triple-quoted values
// (BOT_SYSTEM_PROMPT) skipped, plus the section headers we surface.
function parseWranglerToml(text) {
  const lines = text.split("\n");
  const vars = {};
  const sections = [];
  let section = "";
  let inMultiline = false;
  for (const line of lines) {
    if (inMultiline) { if (line.includes('"""')) inMultiline = false; continue; }
    if (line.trim().startsWith('"""')) { inMultiline = true; continue; }
    const header = /^\[+([^\]]*)\]+/.exec(line.trim());
    if (header) { section = header[1]; if (section && !sections.includes(section)) sections.push(section); continue; }
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"(.*)"\s*$/.exec(line);
    if (match && section === "vars") vars[match[1]] = match[2];
  }
  const main = /^name\s*=\s*"(.+)"/m.exec(text)?.[1] ?? null;
  const crons = /crons\s*=\s*\[(.+)\]/.exec(text)?.[1]?.match(/"([^"]+)"/g)?.map((value) => value.replace(/"/g, "")) ?? [];
  return { name: main, crons, vars, sections };
}

// Deployment-limit checklist, computed from the private local configuration.
function productionReadiness(vars) {
  const checks = [
    { key: "BOT_MAX_REPLIES_PER_HOUR", want: "3", note: "测试值 30；生产恢复 3 前先与图片限额 30/小时协调（见 README Image generation）" },
    { key: "BOT_MAX_AI_ATTEMPTS_PER_HOUR", want: "6", note: "测试值 50；生产恢复 6" },
    { key: "BOT_TOPIC_COOLDOWN_SECONDS", want: "3600", note: "测试值 0（关闭冷却）；生产恢复 3600" },
    { key: "BOT_BACKOFF_MINUTES", want: "1,2,4,8,16,30,60", note: "测试值全零（每分钟重试）；生产恢复默认退避" },
  ];
  return checks.map((check) => ({ ...check, current: vars[check.key] ?? null, ready: vars[check.key] === check.want }))
    .concat([{ key: "BOT_DRY_RUN_DEFAULT", want: "false", current: vars.BOT_DRY_RUN_DEFAULT ?? null, ready: vars.BOT_DRY_RUN_DEFAULT !== "true", note: "true = 停机模式（只轮询不动作）" }]);
}

// ---------- API handlers ----------

async function apiHealth(res) {
  if (!settings.worker_url) return json(res, { ok: false, error: "panel/config.json 里没有配置 worker_url（或设了 PANEL_WORKER_URL 环境变量）" }, 200);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`${settings.worker_url}/health`, { signal: controller.signal });
    const body = await response.json().catch(() => ({}));
    json(res, { ok: true, status: response.status, body });
  } catch (error) {
    json(res, { ok: false, error: error instanceof Error ? error.message : String(error) }, 200);
  } finally { clearTimeout(timer); }
}

async function apiConfig(res) {
  try {
    const text = await readFile(WRANGLER_TOML, "utf8");
    const parsed = parseWranglerToml(text);
    json(res, { ok: true, worker_url: settings.worker_url, allow_deploy: settings.allow_deploy, ...parsed, readiness: productionReadiness(parsed.vars) });
  } catch (error) { json(res, { ok: false, error: String(error) }); }
}

async function apiD1(res, sql) {
  const result = await wrangler(["d1", "execute", "BOT_MEMORY", "--remote", "--json", "--command", sql], { timeoutMs: 90_000 });
  if (!result.ok) return json(res, { ok: false, error: (result.stderr || result.stdout || "").slice(-2000) });
  try {
    const parsed = JSON.parse(result.stdout);
    json(res, { ok: true, rows: parsed[0]?.results ?? [] });
  } catch { json(res, { ok: false, error: "无法解析 wrangler 输出", raw: result.stdout.slice(-2000) }); }
}

async function apiDeployments(res) {
  const result = await wrangler(["deployments", "list"], { timeoutMs: 60_000 });
  json(res, { ok: result.ok, output: (result.stdout || result.stderr).slice(-6000) });
}

async function apiToggleDryRun(res, request) {
  const body = await readBody(request);
  if (body === null) return json(res, { ok: false, error: "invalid JSON" }, 400);
  const enabled = body.enabled === true;
  const text = await readFile(WRANGLER_TOML, "utf8");
  const updated = text.replace(/^BOT_DRY_RUN_DEFAULT\s*=\s*".*"/m, `BOT_DRY_RUN_DEFAULT = "${enabled ? "true" : "false"}"`);
  if (updated === text && !/^BOT_DRY_RUN_DEFAULT/m.test(text)) return json(res, { ok: false, error: "wrangler.toml 中没有 BOT_DRY_RUN_DEFAULT" }, 400);
  await writeFile(WRANGLER_TOML, updated);
  json(res, { ok: true, BOT_DRY_RUN_DEFAULT: enabled ? "true" : "false", reminder: "已写入本地 wrangler.toml；需要 npm run deploy 才会生效。true = 停机模式。" });
}

async function apiDeploy(res, request) {
  if (!settings.allow_deploy) return json(res, { ok: false, error: "面板已禁用部署（panel/config.json allow_deploy:false）" }, 403);
  const body = await readBody(request);
  if (body?.confirm !== "deploy") return json(res, { ok: false, error: "需要 confirm:\"deploy\"" }, 400);
  const result = await wrangler(["deploy"], { timeoutMs: 5 * 60_000 });
  json(res, { ok: result.ok, output: (result.stdout || result.stderr).slice(-6000) });
}

async function apiRollback(res, request) {
  if (!settings.allow_deploy) return json(res, { ok: false, error: "面板已禁用部署（panel/config.json allow_deploy:false）" }, 403);
  const body = await readBody(request);
  if (body?.confirm !== "rollback") return json(res, { ok: false, error: "需要 confirm:\"rollback\"" }, 400);
  const result = await wrangler(["rollback"], { timeoutMs: 5 * 60_000 });
  json(res, { ok: result.ok, output: (result.stdout || result.stderr).slice(-6000) });
}

function stopTail() { if (activeTail) { activeTail.kill("SIGTERM"); activeTail = null; } }

function apiTail(res, request) {
  stopTail();
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
  res.write("event: start\ndata: {\"ok\":true}\n\n");
  const child = spawn("npx", ["wrangler", "tail", "--format", "json"], { cwd: ROOT });
  activeTail = child;
  const timer = setTimeout(() => { child.kill("SIGTERM"); }, TAIL_MAX_MS);
  const forward = (chunk) => {
    for (const line of String(chunk).split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      res.write(`data: ${JSON.stringify({ raw: trimmed.slice(0, 4000) })}\n\n`);
    }
  };
  child.stdout.on("data", forward);
  child.stderr.on("data", forward);
  child.on("close", () => { clearTimeout(timer); res.write("event: end\ndata: {}\n\n"); res.end(); if (activeTail === child) activeTail = null; });
  request.on("close", () => { clearTimeout(timer); child.kill("SIGTERM"); if (activeTail === child) activeTail = null; });
}

// ---------- server ----------

const server = createServer(async (request, res) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const route = `${request.method} ${url.pathname}`;
  try {
    if (route === "GET /") {
      const html = await readFile(INDEX_HTML, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    if (route === "GET /api/health") return await apiHealth(res);
    if (route === "GET /api/config") return await apiConfig(res);
    if (route === "GET /api/d1/stats") return await apiD1(res, "SELECT (SELECT COUNT(*) FROM conversations) AS conversations, (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM memories) AS memories, (SELECT COUNT(*) FROM pending_replies) AS pending_replies");
    if (route === "GET /api/d1/drafts") return await apiD1(res, "SELECT source_post_id, topic_id, created_at, LENGTH(reply) AS reply_chars, image_short_url IS NOT NULL AS has_image, search_refs IS NOT NULL AS has_refs FROM pending_replies ORDER BY created_at DESC LIMIT 50");
    if (route === "GET /api/deployments") return await apiDeployments(res);
    if (route === "GET /api/tail") return apiTail(res, request);
    if (route === "POST /api/tail/stop") { stopTail(); return json(res, { ok: true }); }
    if (route === "POST /api/toggle-dry-run") return await apiToggleDryRun(res, request);
    if (route === "POST /api/deploy") return await apiDeploy(res, request);
    if (route === "POST /api/rollback") return await apiRollback(res, request);
    json(res, { ok: false, error: "not_found" }, 404);
  } catch (error) {
    json(res, { ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});

server.listen(settings.port, "127.0.0.1", () => {
  console.log(`[panel] http://127.0.0.1:${settings.port}  (worker: ${settings.worker_url})`);
  console.log("[panel] 仅监听本机回环；deploy/rollback 需输入确认词；可用 panel/config.json 覆盖配置");
});
