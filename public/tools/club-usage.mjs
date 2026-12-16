#!/usr/bin/env node
// AI Club usage helper. Only aggregate statistics leave the computer.
import {
  open,
  readFile,
  writeFile,
  mkdir,
  mkdtemp,
  rm,
  chmod,
  access,
  stat,
  lstat,
  link,
  copyFile,
  rename,
  realpath,
  readdir,
} from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, dirname, relative, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { once } from "node:events";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { spawn } from "node:child_process";
import { createZstdDecompress } from "node:zlib";

export const COLLECTOR = "tokscale@4.23.1";
const CODEX_MAX_DECODED_BYTES = String(16 * 1024 * 1024 * 1024);
const COMPACT_ZST_BYTES = 32 * 1024 * 1024;
const COMPACT_JSONL_BYTES = 128 * 1024 * 1024;
const MAX_CODEX_RECORD_BYTES = 16 * 1024 * 1024;
const COMPACT_SUFFIX = ".aiclub-compact.jsonl";
const GROUP_TIMEOUT_MS = 180_000;
const TOTAL_COLLECT_TIMEOUT_MS = 300_000;
let compactTempSeq = 0;

const configDir =
  process.env.CLUB_USAGE_CONFIG_DIR ||
  join(homedir(), ".config", "aiclub-usage");
const configFile = join(configDir, "config.json");
// BEGIN GENERATED USAGE SOURCES
// prettier-ignore
export const SUPPORTED_CLIENTS = ["codex","claude","opencode","gemini","kimi","qwen","openclaw","dsh","cline","roocode","kilocode","copilot","hermes","pi","goose","droid","workbuddy","zcode","teleagent","qoder","kiro","penguin","stepcode","minimax","raccoon","antigravity","muse","commandcode","mimocode"];
// prettier-ignore
export const DEFAULT_CLIENTS = ["codex","claude","opencode"];
// prettier-ignore
const LOCAL_CLIENTS = ["zcode","teleagent","qoder","kiro","penguin","stepcode","minimax","raccoon"];
// prettier-ignore
export const UPLOAD_CLIENTS = ["codex","claude","opencode","gemini","kimi","qwen","openclaw","dsh","cline","roocode","kilocode","copilot","hermes","pi","goose","droid","workbuddy","zcode","teleagent","qoder","kiro","penguin","stepcode","minimax","raccoon","antigravity","muse","commandcode","mimocode","cursor"];
// END GENERATED USAGE SOURCES
const allowedClients = new Set(SUPPORTED_CLIENTS);
const antigravityClients = ["antigravity", "antigravity-cli", "antigravity-extension"];
const mimocodeClients = ["micode", "micode-desktop", "mcode"];
function expandTokscaleClients(clients) {
  return clients.flatMap((client) =>
    client === "antigravity"
      ? antigravityClients
      : client === "mimocode"
        ? mimocodeClients
        : [client],
  );
}
function normalizeTokscaleClient(client) {
  if (antigravityClients.includes(client)) return "antigravity";
  if (mimocodeClients.includes(client)) return "mimocode";
  return client;
}
function tokscaleConfigDir(home = homedir(), env = process.env) {
  return (
    env.TOKSCALE_CONFIG_DIR ||
    join(
      process.platform === "win32"
        ? env.APPDATA || join(home, "AppData/Roaming")
        : (process.platform === "linux" && env.XDG_CONFIG_HOME) ||
            join(home, ".config"),
      "tokscale",
    )
  );
}
function editorRoots(home) {
  return [
    join(home, "Library/Application Support/Code/User/globalStorage"),
    join(home, ".config/Code/User/globalStorage"),
    join(home, "AppData/Roaming/Code/User/globalStorage"),
    join(home, ".vscode-server/data/User/globalStorage"),
  ];
}
// Directory hints only: presence does not prove that any logs are parseable.
export async function detectSources(home = homedir(), env = process.env) {
  const tokscaleConfig = tokscaleConfigDir(home, env);
  const roots = {
    claude: ["projects", "transcripts"].map((p) =>
      join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), p),
    ),
    codex: ["sessions", "archived_sessions"].map((p) =>
      join(env.CODEX_HOME || join(home, ".codex"), p),
    ),
    opencode: [
      join(env.XDG_DATA_HOME || join(home, ".local/share"), "opencode"),
    ],
    gemini: [join(env.GEMINI_CLI_HOME || join(home, ".gemini"), "tmp")],
    antigravity: [
      join(home, ".gemini/antigravity/conversations"),
      join(env.GEMINI_CLI_HOME || join(home, ".gemini"), "antigravity-cli/conversations"),
      join(tokscaleConfig, "antigravity-cache/sessions"),
    ],
    kimi: [join(home, ".kimi/sessions"), join(home, ".kimi-code/sessions")],
    qwen: [join(home, ".qwen/projects")],
    cline: editorRoots(home).map((p) =>
      join(p, "saoudrizwan.claude-dev/tasks"),
    ),
    roocode: editorRoots(home).map((p) =>
      join(p, "rooveterinaryinc.roo-cline/tasks"),
    ),
    kilocode: editorRoots(home).map((p) => join(p, "kilocode.kilo-code/tasks")),
    copilot: [join(home, ".copilot")],
    hermes: [env.HERMES_HOME || join(home, ".hermes")],
    pi: [env.PI_CODING_AGENT_DIR || join(home, ".pi/agent")],
    goose: [
      env.GOOSE_PATH_ROOT || join(home, ".local/share/goose"),
      join(home, "Library/Application Support/goose"),
      join(home, ".local/share/Block/goose"),
      join(home, "Library/Application Support/Block/goose"),
      join(home, "AppData/Roaming/Block/goose/data"),
    ],
    droid: [env.DROID_SESSIONS_DIR || join(home, ".factory/sessions")],
    workbuddy: [".workbuddy", ".workbuddy-ai"].map((p) =>
      join(home, p, "projects"),
    ),
    dsh: [env.DSH_HOME || join(home, ".dsh")],
    muse: [join(home, ".local/share/muse/sessions")],
    commandcode: [join(home, ".commandcode/projects")],
    mimocode: [join(env.XDG_DATA_HOME || join(home, ".local/share"), "mimocode")],
    openclaw: [".openclaw", ".clawdbot", ".moltbot", ".moldbot"].map((p) =>
      join(home, p, "agents"),
    ),
  };
  const native = Object.fromEntries(
    await Promise.all(
      Object.entries(roots).map(async ([id, paths]) => {
        const results = await Promise.all(
          paths.map(async (path) => {
            try {
              return (await stat(path)).isDirectory() ? "found" : "absent";
            } catch (error) {
              return error.code === "ENOENT" ? "absent" : "unavailable";
            }
          }),
        );
        return [
          id,
          results.includes("found")
            ? "found"
            : results.includes("unavailable")
              ? "unavailable"
              : "absent",
        ];
      }),
    ),
  );
  const { detectLocalSources } = await import("./local-usage-adapters.mjs");
  return { ...native, ...(await detectLocalSources(home, env)) };
}
export function dateWindow(now = new Date()) {
  const until = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const first = new Date(`${until}T00:00:00Z`);
  first.setUTCDate(first.getUTCDate() - 89);
  return { since: first.toISOString().slice(0, 10), until };
}
// tokscale `hourly --json` 的小时条目：只保留最近 48 小时（北京时间）窗口、
// 同一小时合并 clients/models 并累加数值；字段转 snake_case 与 rows 一致。
// CLI 输出不含推理分项，此处保持原样不杜撰。无效输入一律返回空数组（降级）。
export function normalizeHours(value, now = new Date()) {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const start = new Date(`${format.format(now)}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 1);
  const days = new Set([
    start.toISOString().slice(0, 10),
    format.format(now),
  ]);
  const merged = new Map();
  for (const entry of Array.isArray(value?.entries) ? value.entries : []) {
    const hour = typeof entry?.hour === "string" ? entry.hour : "";
    if (!/^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):00$/.test(hour)) continue;
    if (!days.has(hour.slice(0, 10))) continue;
    const item = merged.get(hour) || { hour, clients: [], models: [], input: 0, output: 0, cache_read: 0, cache_write: 0 };
    for (const key of ["clients", "models"]) {
      for (const rawName of Array.isArray(entry[key]) ? entry[key] : []) {
        const trimmed = typeof rawName === "string" ? rawName.trim() : "";
        const name = key === "clients" ? normalizeTokscaleClient(trimmed) : trimmed;
        if (name && !item[key].includes(name))
          item[key].push(name.slice(0, 60));
      }
      if (item[key].length > 24) return [];
    }
    const amount = (field, source) => {
      const n = entry[source];
      if (!Number.isSafeInteger(n) || n < 0 || n > 1e12) return false;
      item[field] += n;
      return true;
    };
    if (
      !amount("input", "input") ||
      !amount("output", "output") ||
      !amount("cache_read", "cacheRead") ||
      !amount("cache_write", "cacheWrite")
    )
      return [];
    merged.set(hour, item);
  }
  const hours = [...merged.values()].sort((a, b) => (a.hour < b.hour ? -1 : 1));
  return hours.length <= 48 ? hours : [];
}
// 跨采集组合并小时条目（regular 与 workbuddy 组可能在同一小时都有用量）。
export function mergeHours(groups) {
  const merged = new Map();
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const hour of Array.isArray(group) ? group : []) {
      const item = merged.get(hour.hour) || {
        hour: hour.hour,
        clients: [],
        models: [],
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 0,
      };
      for (const key of ["clients", "models"]) {
        for (const name of hour[key] || []) {
          if (!item[key].includes(name)) item[key].push(name);
        }
        if (item[key].length > 24) return [];
      }
      for (const field of ["input", "output", "cache_read", "cache_write"]) {
        item[field] += hour[field] || 0;
        if (item[field] > 1e12) return [];
      }
      merged.set(hour.hour, item);
    }
  }
  const hours = [...merged.values()].sort((a, b) => (a.hour < b.hour ? -1 : 1));
  return hours.length <= 48 ? hours : [];
}
async function runHourly(executable, group, directory, windowsNpx, timeoutMs = 180_000) {
  const waitMs = Math.min(180_000, timeoutMs);
  if (waitMs <= 0) return [];
  const { until } = dateWindow();
  const start = new Date(`${until}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 1);
  const since = start.toISOString().slice(0, 10);
  const args = [
    ...(executable ? [] : ["--yes", COLLECTOR]),
    "hourly",
    "--client",
    expandTokscaleClients(group.clients).join(","),
    "--since",
    since,
    "--until",
    until,
    "--hide-zero",
    "--no-spinner",
    "--offline",
    "--json",
  ];
  if (group.home) args.push("--home", group.home);
  const child = spawn(
    executable ||
      (process.platform === "win32" ? process.execPath : "npx"),
    !executable && process.platform === "win32"
      ? [windowsNpx, ...args]
      : args,
    {
      env: {
        ...process.env,
        TZ: "Asia/Shanghai",
        TOKSCALE_CODEX_MAX_DECODED_BYTES: CODEX_MAX_DECODED_BYTES,
        ...(group.codexHome ? { CODEX_HOME: group.codexHome } : {}),
      },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    },
  );
  let stdout = "";
  child.stdout.on("data", (data) => {
    stdout = (stdout + data.toString()).slice(-2_000_000);
  });
  const code = await new Promise((accept) => {
    const timer = setTimeout(() => child.kill(), waitMs);
    child.on("error", () => accept(-1));
    child.on("close", (value) => {
      clearTimeout(timer);
      accept(value ?? -1);
    });
  });
  if (code !== 0 || !stdout) return [];
  try {
    return normalizeHours(JSON.parse(stdout));
  } catch {
    return [];
  }
}
export function normalizeGraph(graph, now = new Date()) {
  if (graph?.meta?.version !== "4.23.1" || !Array.isArray(graph.contributions))
    throw new Error("采集器格式已改变，请更新社区助手。");
  const { since, until } = dateWindow(now);
  // dateRange describes days with records, not the requested window. A new
  // member may have only one day of logs; validate each day below instead.
  const merged = new Map();
  for (const day of graph.contributions) {
    if (
      typeof day.date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(day.date) ||
      day.date < since ||
      day.date > until ||
      !Array.isArray(day.clients)
    )
      throw new Error("采集日期或数据格式不正确。");
    for (const source of day.clients) {
      const client = normalizeTokscaleClient(source.client);
      if (
        !allowedClients.has(client) ||
        typeof source.modelId !== "string" ||
        !source.modelId.trim() ||
        source.modelId.length > 120
      )
        throw new Error("采集器返回了不支持的工具或模型。");
      // Tokscale 4.23.1 normalizes these into disjoint buckets, including Codex reasoning.
      const row = {
        date: day.date,
        client,
        model: source.modelId.trim(),
        input: source.tokens?.input,
        output: source.tokens?.output,
        cache_read: source.tokens?.cacheRead,
        cache_write: source.tokens?.cacheWrite,
        reasoning: source.tokens?.reasoning,
      };
      const fields = [
        "input",
        "output",
        "cache_read",
        "cache_write",
        "reasoning",
      ];
      for (const key of fields)
        if (!Number.isSafeInteger(row[key]) || row[key] < 0 || row[key] > 1e12)
          throw new Error("采集器返回了异常 Token 数量。");
      const key = JSON.stringify([row.date, row.client, row.model]);
      const previous = merged.get(key);
      if (previous) {
        for (const field of fields) {
          previous[field] += row[field];
          if (previous[field] > 1e12) throw new Error("单日用量超出限制。");
        }
      } else merged.set(key, row);
    }
  }
  if (merged.size > 5000) throw new Error("统计条目超出内测限制。");
  return {
    version: 1,
    collector: COLLECTOR,
    captured_at: now.toISOString(),
    rows: [...merged.values()],
  };
}
export function validateSite(raw) {
  const url = new URL(raw);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["/", ""].includes(url.pathname)
  )
    throw new Error("请输入网站根地址。");
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
  )
    throw new Error("社区地址必须使用 HTTPS（本机测试除外）。");
  return url.origin;
}
async function config() {
  let data;
  try {
    data = JSON.parse(await readFile(configFile, "utf8"));
  } catch {
    throw new Error("请先运行 setup 绑定社区账号。");
  }
  if (!/^club_usage_[A-Za-z0-9_-]{43}$/.test(data.token))
    throw new Error("凭证格式不正确，请重新 setup。");
  return { ...data, site: validateSite(data.site) };
}
async function ask(text, secret = false) {
  process.stdout.write(text);
  const output = secret
    ? new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      })
    : process.stdout;
  const rl = createInterface({
    input: process.stdin,
    output,
    terminal: Boolean(process.stdin.isTTY),
  });
  try {
    return (await rl.question("")).trim();
  } finally {
    rl.close();
    if (secret) process.stdout.write("\n");
  }
}
async function setup(args) {
  const siteFlag = args.indexOf("--site");
  const site = validateSite(
    siteFlag >= 0 ? args[siteFlag + 1] : "https://changzhouai.club",
  );
  console.log(`请在 ${site}/token-usage#connect 登录并生成专用上传凭证。`);
  console.log("每个账号仅保留一个数据源，首次同步会替换原统计。");
  const token = await ask("粘贴上传凭证（输入不显示）：", true);
  if (!/^club_usage_[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error("凭证格式不正确。");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await writeFile(configFile, JSON.stringify({ site, token }) + "\n", {
    mode: 0o600,
  });
  await chmod(configFile, 0o600);
  console.log("已保存到本机。运行 preview 预览统计，运行 sync 上传。");
}
// Stage only usage metadata. Never expose session_usage.used (context occupancy)
// to Tokscale's WorkBuddy SQLite fallback, or copy conversation text to temp files.
export async function stageWorkBuddy(home, target) {
  const usageKeys = [
    "cachedMissTokens",
    "cacheMissTokens",
    "input_tokens",
    "inputTokens",
    "prompt_tokens",
    "total_tokens",
    "totalTokens",
    "output_tokens",
    "outputTokens",
    "completion_tokens",
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cacheTokens",
    "prompt_cache_hit_tokens",
    "cached_tokens",
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "cachedWriteTokens",
    "prompt_cache_write_tokens",
    "completion_thinking_tokens",
    "completionThinkingTokens",
    "reasoningTokens",
  ];
  const pick = (value, keys) =>
    Object.fromEntries(
      keys
        .filter((key) => value?.[key] !== undefined)
        .map((key) => [key, value[key]]),
    );
  const usage = (value) =>
    pick(
      value,
      usageKeys.filter((key) => Number.isSafeInteger(value?.[key])),
    );
  let records = 0;
  async function walk(source, destination) {
    let entries;
    try {
      entries = await readdir(source, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(source, entry.name),
        out = join(destination, entry.name);
      if (entry.isDirectory()) await walk(path, out);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const fallback = Math.trunc((await stat(path)).mtimeMs);
        const input = createReadStream(path, { encoding: "utf8" });
        const lines = createInterface({ input, crlfDelay: Infinity });
        input.on("error", () => lines.close());
        const rows = [];
        try {
          for await (const line of lines) {
            let row;
            try {
              row = JSON.parse(line);
            } catch {
              continue;
            }
            if (
              !row ||
              !(
                row.type === "function_call" ||
                (row.type === "message" && row.role === "assistant")
              )
            )
              continue;
            const clean = pick(row, [
              "id",
              "type",
              "role",
              "status",
              "sessionId",
            ]);
            clean.timestamp = row.timestamp ?? fallback;
            if (row.message)
              clean.message = {
                ...pick(row.message, ["model"]),
                usage: usage(row.message.usage),
              };
            if (row.providerData)
              clean.providerData = {
                ...pick(row.providerData, [
                  "model",
                  "requestModelId",
                  "messageId",
                  "traceId",
                ]),
                ...(row.providerData.usage
                  ? { usage: usage(row.providerData.usage) }
                  : {}),
                ...(row.providerData.rawUsage
                  ? { rawUsage: usage(row.providerData.rawUsage) }
                  : {}),
              };
            // Preserve usage precedence: an absent message.usage must stay absent.
            if (clean.message && !row.message.usage) delete clean.message.usage;
            rows.push(JSON.stringify(clean));
          }
          if (input.errored) throw input.errored;
        } finally {
          lines.close();
          input.destroy();
        }
        if (rows.length) {
          await mkdir(destination, { recursive: true, mode: 0o700 });
          await writeFile(out, rows.join("\n") + "\n", { mode: 0o600 });
          records += rows.length;
        }
      }
    }
  }
  try {
    for (const root of [".workbuddy", ".workbuddy-ai"])
      await walk(join(home, root, "projects"), join(target, root, "projects"));
  } catch {
    throw new Error("WorkBuddy 调用记录读取失败，已保留原统计。");
  }
  return records;
}

const pickDefined = (value, keys) =>
  Object.fromEntries(
    keys
      .filter((k) => value?.[k] !== undefined && value?.[k] !== null)
      .map((k) => [k, value[k]]),
  );

export function sanitizeCodexEntry(row) {
  if (!row || typeof row.type !== "string") return null;
  const clean = { type: row.type };
  if (row.timestamp !== undefined && row.timestamp !== null)
    clean.timestamp = row.timestamp;
  const p = row.payload;
  switch (row.type) {
    case "session_meta":
      if (!p || typeof p !== "object") return null;
      clean.payload = pickDefined(p, [
        "id",
        "timestamp",
        "forked_from_id",
        "originator",
        "model",
        "model_name",
        "model_info",
        "source",
        "thread_source",
        "model_provider",
      ]);
      return clean;
    case "turn_context":
      if (!p || typeof p !== "object") return null;
      clean.payload = pickDefined(p, [
        "turn_id",
        "model",
        "model_name",
        "model_info",
        "service_tier",
      ]);
      return clean;
    case "token_usage_record":
      if (!p || typeof p !== "object") return null;
      clean.payload = pickDefined(p, [
        "usage",
        "response_id",
        "thread_id",
        "turn_id",
        "service_tier",
        "model",
        "model_name",
        "model_info",
      ]);
      return clean;
    case "compacted":
      clean.payload = {};
      return clean;
    case "event_msg": {
      if (!p || typeof p !== "object" || typeof p.type !== "string")
        return null;
      if (p.type === "token_count") {
        const out = pickDefined(p, [
          "type",
          "service_tier",
          "model",
          "model_name",
          "model_info",
          "turn_id",
        ]);
        if (p.info && typeof p.info === "object")
          out.info = pickDefined(p.info, [
            "total_token_usage",
            "last_token_usage",
            "model",
            "model_name",
            "service_tier",
          ]);
        clean.payload = out;
        return clean;
      }
      if (["task_started", "task_complete", "turn_aborted"].includes(p.type)) {
        clean.payload = pickDefined(p, ["type", "turn_id", "started_at"]);
        return clean;
      }
      if (p.type === "thread_settings_applied") {
        const out = pickDefined(p, ["type", "service_tier"]);
        if (p.thread_settings && typeof p.thread_settings === "object")
          out.thread_settings = pickDefined(p.thread_settings, [
            "model_provider_id",
            "service_tier",
          ]);
        clean.payload = out;
        return clean;
      }
      if (p.type === "user_message") {
        clean.payload = {
          type: "user_message",
          message:
            typeof p.message === "string" && p.message.startsWith("<")
              ? "<"
              : "u",
        };
        return clean;
      }
      return null;
    }
    case "thread.started":
    case "turn.started":
    case "turn.completed":
      for (const k of ["thread_id", "model", "usage"])
        if (row[k] !== undefined && row[k] !== null) clean[k] = row[k];
      return clean;
    default:
      return null;
  }
}

const CODEX_METADATA_NEEDLES = [
  "token_",
  "turn_",
  "task_",
  "user_message",
  "session_meta",
  "compacted",
  "thread_settings_applied",
  "turn.completed",
  ".started",
].map((s) => Buffer.from(s));

function isCodexRolloutName(name) {
  if (name.endsWith(COMPACT_SUFFIX) || name.endsWith(".tmp")) return false;
  const idx = name.indexOf(".jsonl");
  if (idx <= 0) return false;
  const suffix = name.slice(idx + 6);
  return (
    suffix === "" ||
    (suffix.startsWith(".") &&
      !suffix.endsWith(".json") &&
      !suffix.endsWith(".json.migrated"))
  );
}

function rolloutFilenameDate(name) {
  const m = /^rollout-(\d{4}-\d{2}-\d{2})/.exec(name);
  if (!m) return null;
  const d = new Date(`${m[1]}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === m[1]
    ? m[1]
    : null;
}

function sessionsDirDate(relPosix) {
  const parts = relPosix.split("/").filter(Boolean);
  if (
    parts.length >= 3 &&
    /^\d{4}$/.test(parts[0]) &&
    /^\d{2}$/.test(parts[1]) &&
    /^\d{2}$/.test(parts[2])
  ) {
    const day = `${parts[0]}-${parts[1]}-${parts[2]}`;
    const d = new Date(`${day}T00:00:00Z`);
    if (Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === day)
      return day;
  }
  return null;
}

function createZstFrameTracker() {
  let state = "idle";
  let seenFrame = false;
  let skip = 0;
  let lastBlock = false;
  let hasChecksum = false;
  const hdr = Buffer.alloc(8);
  let hdrLen = 0;
  return {
    push(chunk) {
      let i = 0;
      while (i < chunk.length && state !== "invalid") {
        if (skip > 0) {
          const step = Math.min(skip, chunk.length - i);
          skip -= step;
          i += step;
          if (skip === 0) {
            if (state === "frame_hdr_rest") {
              state = "block_hdr";
              hdrLen = 0;
            } else if (state === "block_body") {
              if (lastBlock) {
                if (hasChecksum) {
                  state = "checksum";
                  skip = 4;
                } else state = "idle";
              } else {
                state = "block_hdr";
                hdrLen = 0;
              }
            } else if (state === "checksum" || state === "skippable_body") {
              state = "idle";
            }
          }
          continue;
        }
        if (state === "idle") {
          hdrLen = 0;
          state = "magic";
        }
        if (state === "magic") {
          hdr[hdrLen++] = chunk[i++];
          if (hdrLen === 4) {
            const m = hdr.readUInt32LE(0);
            if (m === 0xfd2fb528) {
              seenFrame = true;
              state = "fhd";
            } else if ((m & 0xfffffff0) >>> 0 === 0x184d2a50) {
              seenFrame = true;
              state = "skippable_len";
              hdrLen = 0;
            } else state = "invalid";
          }
        } else if (state === "skippable_len") {
          hdr[hdrLen++] = chunk[i++];
          if (hdrLen === 4) {
            skip = hdr.readUInt32LE(0);
            state = skip === 0 ? "idle" : "skippable_body";
          }
        } else if (state === "fhd") {
          const fhd = chunk[i++];
          const fcsFlag = fhd >>> 6;
          const singleSeg = (fhd >>> 5) & 1;
          hasChecksum = ((fhd >>> 2) & 1) === 1;
          const dictBytes = [0, 1, 2, 4][fhd & 3];
          const fcsBytes = fcsFlag === 0 ? (singleSeg ? 1 : 0) : 1 << fcsFlag;
          skip = (singleSeg ? 0 : 1) + dictBytes + fcsBytes;
          if (skip === 0) {
            state = "block_hdr";
            hdrLen = 0;
          } else state = "frame_hdr_rest";
        } else if (state === "block_hdr") {
          hdr[hdrLen++] = chunk[i++];
          if (hdrLen === 3) {
            const bh = hdr[0] | (hdr[1] << 8) | (hdr[2] << 16);
            lastBlock = (bh & 1) === 1;
            const btype = (bh >>> 1) & 3;
            const bsize = bh >>> 3;
            if (btype === 3) {
              state = "invalid";
              break;
            }
            const compLen = btype === 1 ? 1 : bsize;
            if (compLen === 0) {
              if (lastBlock) {
                if (hasChecksum) {
                  state = "checksum";
                  skip = 4;
                } else state = "idle";
              } else hdrLen = 0;
            } else {
              state = "block_body";
              skip = compLen;
            }
          }
        }
      }
    },
    isComplete() {
      return seenFrame && state === "idle" && skip === 0;
    },
  };
}

export async function compactCodexFile(sourcePath, destinationPath) {
  const tempPath = `${destinationPath}.${process.pid}.${++compactTempSeq}.tmp`;
  let rawStream = null;
  let zstStream = null;
  let out = null;
  try {
    await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
    const magicBuf = Buffer.alloc(4);
    const fh = await open(sourcePath, "r");
    let hasZstMagic = false;
    try {
      const { bytesRead } = await fh.read(magicBuf, 0, 4, 0);
      hasZstMagic =
        bytesRead === 4 &&
        magicBuf[0] === 0x28 &&
        magicBuf[1] === 0xb5 &&
        magicBuf[2] === 0x2f &&
        magicBuf[3] === 0xfd;
    } finally {
      await fh.close();
    }
    const expectsZst =
      sourcePath.endsWith(".jsonl.zst") || sourcePath.endsWith(".jsonl.zstd");
    if (expectsZst && !hasZstMagic)
      throw new Error("无效的 zstd 会话归档。");

    rawStream = createReadStream(sourcePath);
    let rawReadErr = null;
    rawStream.on("error", (err) => {
      rawReadErr ??= err;
    });
    const frameTracker = hasZstMagic ? createZstFrameTracker() : null;
    if (frameTracker) rawStream.on("data", (c) => frameTracker.push(c));
    if (hasZstMagic) {
      zstStream = createZstdDecompress();
      rawStream.on("error", (err) => zstStream.destroy(err));
      rawStream.pipe(zstStream);
    }
    const input = zstStream || rawStream;

    out = createWriteStream(tempPath, { mode: 0o600 });
    let writeErr = null;
    out.on("error", (err) => {
      writeErr ??= err;
    });

    let chunks = [];
    let buffered = 0;
    let discarding = false;
    let kept = 0;
    let decodedAny = false;
    let complete = true;
    let outBatch = "";

    function collectLine(buf) {
      const lineSlice =
        buf.length && buf[buf.length - 1] === 0x0d
          ? buf.subarray(0, buf.length - 1)
          : buf;
      if (!lineSlice.length) return;
      if (!CODEX_METADATA_NEEDLES.some((n) => lineSlice.includes(n))) return;
      let parsed;
      try {
        parsed = JSON.parse(lineSlice.toString("utf8"));
      } catch {
        return;
      }
      const clean = sanitizeCodexEntry(parsed);
      if (clean) {
        outBatch += JSON.stringify(clean) + "\n";
        kept++;
      }
    }

    async function flushBatch() {
      if (!outBatch) return;
      const data = outBatch;
      outBatch = "";
      if (writeErr) throw writeErr;
      if (!out.write(data)) await once(out, "drain");
      if (writeErr) throw writeErr;
    }

    try {
      for await (const chunk of input) {
        if (chunk.length > 0) decodedAny = true;
        let slice = chunk;
        while (slice.length > 0) {
          const nl = slice.indexOf(0x0a);
          if (nl !== -1) {
            if (!discarding) {
              const head = slice.subarray(0, nl);
              if (buffered + head.length <= MAX_CODEX_RECORD_BYTES) {
                collectLine(
                  chunks.length ? Buffer.concat([...chunks, head]) : head,
                );
              }
            }
            chunks = [];
            buffered = 0;
            discarding = false;
            slice = slice.subarray(nl + 1);
          } else {
            if (!discarding) {
              if (buffered + slice.length <= MAX_CODEX_RECORD_BYTES) {
                chunks.push(slice);
                buffered += slice.length;
              } else {
                chunks = [];
                buffered = 0;
                discarding = true;
              }
            }
            break;
          }
        }
        await flushBatch();
      }
      if (!discarding && buffered > 0) {
        collectLine(Buffer.concat(chunks));
        await flushBatch();
      }
    } catch (streamErr) {
      if (writeErr) throw writeErr;
      if (rawReadErr) throw rawReadErr;
      if (hasZstMagic && decodedAny) {
        complete = false;
        await flushBatch();
      } else {
        throw streamErr;
      }
    }

    if (frameTracker && !frameTracker.isComplete()) {
      if (!decodedAny) throw new Error("不完整的 zstd 会话归档。");
      complete = false;
    }
    rawStream.destroy();
    zstStream?.destroy();
    if (writeErr) throw writeErr;
    out.end();
    await finished(out);
    await rename(tempPath, destinationPath);
    return { kept, complete };
  } catch (err) {
    rawStream?.destroy();
    zstStream?.destroy();
    if (out) {
      out.destroy();
      await finished(out).catch(() => {});
    }
    await rm(tempPath, { force: true }).catch(() => {});
    throw new Error(
      `无法提取 Codex 会话用量元数据：${err?.message || "读写失败"}`,
      { cause: err },
    );
  }
}

export async function cleanupCodexLinks(stageHome) {
  const targetCodex = join(stageHome, ".codex");
  async function sweepNonCompact(cur) {
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return true;
    }
    let empty = true;
    for (const entry of entries) {
      const p = join(cur, entry.name);
      if (entry.isSymbolicLink()) {
        await rm(p, { force: true });
        continue;
      }
      if (entry.isDirectory()) {
        if (await sweepNonCompact(p))
          await rm(p, { recursive: true, force: true });
        else empty = false;
      } else if (entry.name.endsWith(COMPACT_SUFFIX)) {
        empty = false;
      } else {
        await rm(p, { force: true });
      }
    }
    return empty;
  }
  let allEmpty = true;
  for (const sub of ["sessions", "archived_sessions"]) {
    const subDir = join(targetCodex, sub);
    if (await sweepNonCompact(subDir))
      await rm(subDir, { recursive: true, force: true });
    else allEmpty = false;
  }
  if (allEmpty) await rm(targetCodex, { recursive: true, force: true });
}

export async function stageCodex(
  codexRoot,
  stageHome,
  cutoffDate = dateWindow().since,
  options = {},
) {
  const {
    compactZstBytes = COMPACT_ZST_BYTES,
    compactJsonlBytes = COMPACT_JSONL_BYTES,
  } = options;
  try {
    await mkdir(stageHome, { recursive: true, mode: 0o700 });
  } catch {
    throw new Error("无法创建 Codex 采集缓存目录。");
  }
  const targetCodex = join(stageHome, ".codex");
  try {
    await mkdir(targetCodex, { recursive: true, mode: 0o700 });
  } catch {
    throw new Error("无法创建 Codex 采集缓存目录。");
  }
  const manifestPath = join(stageHome, "manifest.json");
  let oldManifest = {};
  try {
    oldManifest = JSON.parse(await readFile(manifestPath, "utf8")) || {};
  } catch {
    oldManifest = {};
  }
  const newManifest = {};
  const activeRel = new Set();
  const cutoffMs = Date.parse(`${cutoffDate}T00:00:00+08:00`);
  const nowMs = Date.now();
  let stagedFiles = 0;

  async function walkSource(subKind, srcRoot, curDir, ancestors) {
    let canonicalDir;
    try {
      canonicalDir = await realpath(curDir);
    } catch {
      return;
    }
    if (ancestors.has(canonicalDir)) return;
    ancestors.add(canonicalDir);
    try {
      let entries;
      try {
        entries = await readdir(curDir);
      } catch {
        return;
      }
      for (const name of entries) {
        const fullPath = join(curDir, name);
        let st;
        try {
          st = await stat(fullPath);
        } catch {
          continue;
        }
        const relPosix = relative(srcRoot, fullPath).split("\\").join("/");
        if (st.isDirectory()) {
          await walkSource(subKind, srcRoot, fullPath, ancestors);
        } else if (st.isFile() && isCodexRolloutName(name)) {
          const srcLen = st.size;
          const srcMtime = Math.trunc(st.mtimeMs);
          const sessionDate =
            rolloutFilenameDate(name) ||
            (subKind === "sessions" ? sessionsDirDate(relPosix) : null);
          if (sessionDate && sessionDate < cutoffDate && srcMtime < cutoffMs)
            continue;
          let canonicalFile;
          try {
            canonicalFile = await realpath(fullPath);
          } catch {
            continue;
          }
          const isZst =
            name.endsWith(".jsonl.zst") || name.endsWith(".jsonl.zstd");
          const forceCompact = isZst
            ? srcLen >= compactZstBytes
            : srcLen >= compactJsonlBytes;
          const settled = nowMs - srcMtime > 2000;

          if (!forceCompact) {
            const relKey = posix.join(subKind, relPosix);
            const dst = join(targetCodex, ...relKey.split("/"));
            let linked = false;
            if (settled) {
              try {
                const dm = await lstat(dst);
                if (
                  dm.isFile() &&
                  dm.size === srcLen &&
                  Math.trunc(dm.mtimeMs) === srcMtime
                )
                  linked = true;
              } catch {}
            }
            if (!linked) {
              try {
                await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
                await rm(dst, { force: true });
                await link(canonicalFile, dst);
                linked = true;
              } catch {
                linked = false;
              }
            }
            if (linked) {
              activeRel.add(relKey);
              stagedFiles++;
              continue;
            }
          }

          const relCompact = posix.join(subKind, `${relPosix}${COMPACT_SUFFIX}`);
          const dst = join(targetCodex, ...relCompact.split("/"));
          const prev = oldManifest[relCompact];
          let cached = false;
          if (
            settled &&
            Array.isArray(prev) &&
            prev[0] === srcLen &&
            prev[1] === srcMtime
          ) {
            try {
              cached = (await lstat(dst)).isFile();
            } catch {
              cached = false;
            }
          }
          if (cached) {
            newManifest[relCompact] = [srcLen, srcMtime];
            activeRel.add(relCompact);
            stagedFiles++;
          } else {
            try {
              const outcome = await compactCodexFile(canonicalFile, dst);
              if (outcome.complete)
                newManifest[relCompact] = [srcLen, srcMtime];
              activeRel.add(relCompact);
              stagedFiles++;
            } catch {
              // Skip unreadable or broken individual rollout files without aborting sync.
            }
          }
        }
      }
    } finally {
      ancestors.delete(canonicalDir);
    }
  }

  for (const sub of ["sessions", "archived_sessions"]) {
    const src = join(codexRoot, sub);
    await walkSource(sub, src, src, new Set());
  }

  async function sweepStale(cur, prefix) {
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return true;
    }
    let empty = true;
    for (const entry of entries) {
      const p = join(cur, entry.name);
      const relKey = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        await rm(p, { force: true });
        continue;
      }
      if (entry.isDirectory()) {
        if (await sweepStale(p, relKey))
          await rm(p, { recursive: true, force: true });
        else empty = false;
      } else if (!activeRel.has(relKey)) {
        await rm(p, { force: true });
      } else {
        empty = false;
      }
    }
    return empty;
  }

  for (const sub of ["sessions", "archived_sessions"]) {
    const subDir = join(targetCodex, sub);
    if (await sweepStale(subDir, sub))
      await rm(subDir, { recursive: true, force: true });
  }
  const tmpManifest = `${manifestPath}.${process.pid}.${++compactTempSeq}.tmp`;
  try {
    await writeFile(tmpManifest, JSON.stringify(newManifest), { mode: 0o600 });
    await rename(tmpManifest, manifestPath);
  } catch {
    await rm(tmpManifest, { force: true }).catch(() => {});
  }
  return stagedFiles;
}

async function mirrorRegularTree(src, dst) {
  let entries;
  try {
    entries = await readdir(src, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const sp = join(src, entry.name);
    const dp = join(dst, entry.name);
    if (entry.isDirectory()) await mirrorRegularTree(sp, dp);
    else if (entry.isFile()) {
      await mkdir(dst, { recursive: true, mode: 0o700 });
      try {
        await link(sp, dp);
      } catch {
        await copyFile(sp, dp);
      }
    }
  }
}

export async function collect(
  executable,
  clients = DEFAULT_CLIENTS,
  home,
  options = {},
) {
  if (
    !Array.isArray(clients) ||
    !clients.length ||
    clients.some((c) => !allowedClients.has(c)) ||
    new Set(clients).size !== clients.length
  )
    throw new Error("请选择至少一个受支持的统计来源。");
  const {
    codexStageOptions,
    groupTimeoutMs = GROUP_TIMEOUT_MS,
    totalTimeoutMs = TOTAL_COLLECT_TIMEOUT_MS,
  } = options;
  const deadline = Date.now() + totalTimeoutMs;
  function remainingMs() {
    const rem = deadline - Date.now();
    if (rem <= 0) {
      const err = new Error("采集超时，请稍后重试。");
      err.timedOut = true;
      throw err;
    }
    return rem;
  }

  const directory = await mkdtemp(join(tmpdir(), "aiclub-usage-"));
  let persistentCodexStage = null;
  try {
    const regular = clients.filter(
      (client) => client !== "workbuddy" && !LOCAL_CLIENTS.includes(client),
    );
    const { since, until } = dateWindow();
    const cutoffDate = since;
    const batches = [];
    const codexEnabled = regular.includes("codex");
    if (!home && !codexEnabled) {
      const staleStage = join(
        tokscaleConfigDir(homedir()),
        "aiclub-codex-stage-cli",
      );
      await rm(staleStage, { recursive: true, force: true }).catch(() => {});
    }

    const codexPair = regular.filter(
      (c) => c === "codex" || c === "openclaw",
    );
    if (codexPair.length) {
      remainingMs();
      if (codexEnabled) {
        if (home) {
          const stagedHome = join(directory, "codex-home");
          await stageCodex(
            join(home, ".codex"),
            stagedHome,
            cutoffDate,
            codexStageOptions,
          );
          if (codexPair.includes("openclaw")) {
            for (const name of [".openclaw", ".clawdbot", ".moltbot", ".moldbot"])
              await mirrorRegularTree(join(home, name), join(stagedHome, name));
          }
          batches.push({ clients: codexPair, home: stagedHome });
        } else {
          const sourceHome = homedir();
          const codexRoot = process.env.CODEX_HOME || join(sourceHome, ".codex");
          const stageHome = join(
            tokscaleConfigDir(sourceHome),
            "aiclub-codex-stage-cli",
          );
          await stageCodex(codexRoot, stageHome, cutoffDate, codexStageOptions);
          persistentCodexStage = stageHome;
          batches.push({
            clients: codexPair,
            codexHome: join(stageHome, ".codex"),
          });
        }
      } else {
        batches.push({ clients: codexPair, home });
      }
    }

    const claudePair = regular.filter(
      (c) => c === "claude" || c === "opencode",
    );
    if (claudePair.length) batches.push({ clients: claudePair, home });

    const others = regular.filter(
      (c) => !["codex", "openclaw", "claude", "opencode"].includes(c),
    );
    if (others.length) batches.push({ clients: others, home });

    if (clients.includes("workbuddy")) {
      remainingMs();
      const staged = join(directory, "workbuddy-home");
      if (await stageWorkBuddy(home || homedir(), staged))
        batches.push({ clients: ["workbuddy"], home: staged });
    }

    const local = clients.filter((client) => LOCAL_CLIENTS.includes(client));
    const rows = [];
    const collectedHours = [];
    let provenance = COLLECTOR;
    if (local.length) {
      remainingMs();
      const adapter = await import("./local-usage-adapters.mjs");
      rows.push(
        ...(await adapter.collectLocalSources(
          home || homedir(),
          local,
          since,
          until,
          home ? {} : process.env,
        )),
      );
      provenance = adapter.LOCAL_COLLECTOR;
    }

    const windowsNpx = join(
      dirname(process.execPath),
      "node_modules",
      "npm",
      "bin",
      "npx-cli.js",
    );
    if (batches.length && !executable && process.platform === "win32") {
      try {
        await access(windowsNpx);
      } catch {
        throw new Error("未找到 npm，请使用包含 npm 的 Node.js 官方安装包。");
      }
    }

    async function runBatch(batch) {
      const waitMs = Math.min(groupTimeoutMs, remainingMs());
      const path = join(directory, "graph.json");
      await rm(path, { force: true });
      const { since: batchSince, until: batchUntil } = dateWindow();
      // No login, submit, task summary, or external-account adapters are invoked.
      const args = [
        ...(executable ? [] : ["--yes", COLLECTOR]),
        "graph",
        "--client",
        expandTokscaleClients(batch.clients).join(","),
        "--since",
        batchSince,
        "--until",
        batchUntil,
        "--no-spinner",
        "--offline",
        "--output",
        path,
      ];
      if (batch.home) args.push("--home", batch.home);
      await new Promise((accept, reject) => {
        const child = spawn(
          executable ||
            (process.platform === "win32" ? process.execPath : "npx"),
          !executable && process.platform === "win32"
            ? [windowsNpx, ...args]
            : args,
          {
            env: {
              ...process.env,
              TZ: "Asia/Shanghai",
              TOKSCALE_CODEX_MAX_DECODED_BYTES: CODEX_MAX_DECODED_BYTES,
              ...(batch.codexHome ? { CODEX_HOME: batch.codexHome } : {}),
            },
            stdio: ["ignore", "ignore", "pipe"],
            windowsHide: true,
          },
        );
        let error = "";
        let timedOut = false;
        child.stderr.on("data", (data) => {
          error = (error + data.toString()).slice(-2000);
        });
        const timer = setTimeout(() => {
          timedOut = true;
          if (process.platform === "win32" && child.pid) {
            try {
              const killer = spawn(
                "taskkill",
                ["/PID", String(child.pid), "/T", "/F"],
                {
                  stdio: "ignore",
                  windowsHide: true,
                },
              );
              killer.on("error", () => {});
            } catch {}
          }
          child.kill();
        }, waitMs);
        child.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0 && !timedOut) {
            accept();
          } else if (timedOut) {
            const timeoutErr = new Error(
              `采集超时，请稍后重试。${error ? "\n" + error : ""}`,
            );
            timeoutErr.timedOut = true;
            reject(timeoutErr);
          } else {
            reject(
              new Error(
                `采集失败（${code ?? "未知"}），请稍后重试。${error ? "\n" + error : ""}`,
              ),
            );
          }
        });
      });
      const snapshot = normalizeGraph(JSON.parse(await readFile(path, "utf8")));
      if (snapshot.rows.some((row) => !batch.clients.includes(row.client)))
        throw new Error("采集器返回了未开启来源的数据，已停止同步。");
      return snapshot.rows;
    }

    const hourlyBatches = [];
    for (const batch of batches) {
      try {
        rows.push(...(await runBatch(batch)));
        hourlyBatches.push(batch);
      } catch (err) {
        const paired =
          batch.clients.every((c) => c === "claude" || c === "opencode") ||
          batch.clients.every((c) => c === "codex" || c === "openclaw");
        if (err?.timedOut && batch.clients.length > 1 && !paired) {
          for (const client of batch.clients) {
            const single = { clients: [client], home: batch.home };
            rows.push(...(await runBatch(single)));
            hourlyBatches.push(single);
          }
        } else {
          throw err;
        }
      }
    }
    // 小时数据与日粒度同源同口径（同批次 client、同 --home / CODEX_HOME）；
    // 在所有日维度批次完成后仅用剩余预算采集，避免挤占日维度采集时间，失败静默降级为空。
    for (const batch of hourlyBatches) {
      const leftMs = remainingMs();
      if (leftMs < 5_000) break;
      collectedHours.push(
        ...(await runHourly(executable, batch, directory, windowsNpx, leftMs)),
      );
    }

    rows.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.client.localeCompare(b.client) ||
        a.model.localeCompare(b.model),
    );
    const snapshot = {
      version: 1,
      collector: provenance,
      captured_at: new Date().toISOString(),
      rows,
    };
    if (collectedHours.length) snapshot.hours = mergeHours([collectedHours]);
    return snapshot;
  } finally {
    if (persistentCodexStage) {
      await cleanupCodexLinks(persistentCodexStage).catch(() => {});
    }
    await rm(directory, { recursive: true, force: true });
  }
}
// 服务端支持来源列表：`watch` 长期运行时成功结果 6 小时内复用，失败（旧服务端 404、超时、格式不对）10 分钟后再试。
const CAPABILITIES_TTL_MS = 6 * 60 * 60_000;
const CAPABILITIES_RETRY_MS = 10 * 60_000;
let capabilitiesCache = null;
export function resetCapabilitiesCache() {
  capabilitiesCache = null;
}
export function parseCapabilities(data) {
  const clients = data?.clients;
  if (
    !Array.isArray(clients) ||
    !clients.length ||
    !clients.every((id) => typeof id === "string" && id.trim())
  )
    return null;
  return [...new Set(clients.map((id) => id.trim()))];
}
/// 拉取 `GET /api/token-usage/capabilities`；拿不到时返回 null，由 uploadPayload 退回内置 UPLOAD_CLIENTS。
export async function fetchCapabilities(site, fetchImpl = fetch, now = Date.now()) {
  const origin = validateSite(site);
  const cached = capabilitiesCache;
  if (
    cached?.site === origin &&
    now - cached.fetchedAt <
      (cached.clients ? CAPABILITIES_TTL_MS : CAPABILITIES_RETRY_MS)
  )
    return cached.clients;
  let clients = null;
  try {
    const response = await fetchImpl(`${origin}/api/token-usage/capabilities`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) clients = parseCapabilities(await response.json());
  } catch {
    /* 网络失败、超时或非 JSON：退回内置清单。 */
  }
  capabilitiesCache = { site: origin, clients, fetchedAt: now };
  return clients;
}
// 上传来源 = 本机目录标为 upload 的来源 ∩ 服务端支持列表；新增来源与小时数据仅在本机使用，避免服务端整包拒绝。
// omitted：本机目录尚未开放上传；unsupported：本机已开放但服务端暂不支持。
export function uploadPayload(snapshot, serverClients = null) {
  const { hours: _hours, ...rest } = snapshot;
  const allowed = Array.isArray(serverClients)
    ? UPLOAD_CLIENTS.filter((id) => serverClients.includes(id))
    : UPLOAD_CLIENTS;
  const rows = rest.rows.filter((row) => allowed.includes(row.client));
  const present = (id) => rest.rows.some((row) => row.client === id);
  const omitted = SUPPORTED_CLIENTS.filter(
    (id) => !UPLOAD_CLIENTS.includes(id) && present(id),
  );
  const unsupported = UPLOAD_CLIENTS.filter(
    (id) => !allowed.includes(id) && present(id),
  );
  return { payload: { ...rest, rows }, omitted, unsupported };
}
export async function upload(cfg, snapshot, fetchImpl = fetch) {
  // 即使过滤后没有可上传的记录也照常提交：服务端按设备整份替换，空快照才能清掉此前上传的数据。
  const serverClients = await fetchCapabilities(cfg.site, fetchImpl);
  const { payload, omitted, unsupported } = uploadPayload(snapshot, serverClients);
  const response = await fetchImpl(
    `${validateSite(cfg.site)}/api/token-usage/sync`,
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify(payload),
    },
  );
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`网站没有返回有效数据（HTTP ${response.status}）。`);
  }
  if (!response.ok) {
    // 支持列表可能已过期：下次同步重新拉取。
    if (data?.error === "unsupported_source" || data?.code === "unsupported_source")
      resetCapabilitiesCache();
    throw new Error(data.message || `上传失败（HTTP ${response.status}）。`);
  }
  if (data.ok !== true) throw new Error("网站没有确认同步成功，请稍后重试。");
  return { ...data, omitted, unsupported, uploaded: payload.rows.length };
}
async function sync() {
  const cfg = await config();
  const snapshot = await collect();
  // Protect an existing snapshot from accidental deletion when logs are unavailable.
  if (!snapshot.rows.length)
    throw new Error(
      "未找到可上传的用量，已保留服务器原统计。请确认在使用 AI 工具的电脑上运行。",
    );
  const result = await upload(cfg, snapshot);
  console.log(
    `${new Date().toLocaleString("zh-CN")} ${result.unchanged ? "快照已存在" : "同步成功"} · ${result.uploaded} 条统计 · ${cfg.site}/token-usage`,
  );
  if (result.unsupported?.length)
    console.log(
      `社区服务端暂不支持 ${result.unsupported.join("、")}，这些来源仅在本机统计。`,
    );
  if (result.omitted?.length)
    console.log(
      `另有 ${result.omitted.length} 个来源（${result.omitted.join("、")}）暂无社区榜单，仅在本机统计。`,
    );
}
async function main() {
  const [command = "help", ...args] = process.argv.slice(2);
  if (command === "setup") return setup(args);
  if (command === "preview") {
    console.log(JSON.stringify(await collect(), null, 2));
    return;
  }
  if (command === "sync") return sync();
  if (command === "watch") {
    console.log("每小时同步；按 Ctrl+C 停止。电脑休眠期间暂停，恢复后继续。");
    while (true) {
      try {
        await sync();
      } catch (e) {
        console.error(e.message);
      }
      await new Promise((r) => setTimeout(r, 3_600_000));
    }
  }
  if (command === "status") {
    const cfg = await config();
    console.log(
      `已配置社区：${cfg.site}\n凭证保存在本机。服务端有效性在 sync 时检查。`,
    );
    return;
  }
  if (command === "logout") {
    await rm(configFile, { force: true });
    console.log("已删除本机凭证。请在网站点击“停止设备上传”撤销服务器凭证。");
    return;
  }
  if (command !== "help") throw new Error("未知命令，请运行 help 查看帮助。");
  console.log(
    `AI Club Token 用量助手（内测）\n\nnode club-usage.mjs setup [--site https://changzhouai.club]\nnode club-usage.mjs preview   只预览白名单统计，不上传\nnode club-usage.mjs sync      同步一次最近 90 天快照\nnode club-usage.mjs watch     每小时同步，需保持运行\nnode club-usage.mjs status    查看已配置的网站\nnode club-usage.mjs logout    删除本机凭证\n\n采集器固定为 ${COLLECTOR}。默认采集 Claude Code、Codex、OpenCode；桌面版可另行开启 Gemini CLI、Kimi CLI、Qwen CLI、OpenClaw、DeepSeek Harness。\n上传不含对话、代码、项目路径或其他平台凭证。\n可用系统计划任务每小时执行 sync，实现后台运行。`,
  );
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
