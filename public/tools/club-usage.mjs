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
import { Writable } from "node:stream";
import { spawn } from "node:child_process";
import { createZstdDecompress } from "node:zlib";

export const COLLECTOR = "tokscale@4.23.1";
const CODEX_MAX_DECODED_BYTES = String(16 * 1024 * 1024 * 1024);
const COMPACT_ZST_BYTES = 32 * 1024 * 1024;
const COMPACT_JSONL_BYTES = 128 * 1024 * 1024;
const MAX_CODEX_RECORD_BYTES = 16 * 1024 * 1024;
const COMPACT_SUFFIX = ".aiclub-compact.jsonl";

const configDir =
  process.env.CLUB_USAGE_CONFIG_DIR ||
  join(homedir(), ".config", "aiclub-usage");
const configFile = join(configDir, "config.json");
// BEGIN GENERATED USAGE SOURCES
// prettier-ignore
export const SUPPORTED_CLIENTS = ["codex","claude","opencode","gemini","kimi","qwen","openclaw","dsh","cline","roocode","kilocode","copilot","hermes","pi","goose","droid","workbuddy","zcode","teleagent","qoder","kiro","antigravity"];
// prettier-ignore
export const DEFAULT_CLIENTS = ["codex","claude","opencode"];
// prettier-ignore
const LOCAL_CLIENTS = ["zcode","teleagent","qoder","kiro"];
// END GENERATED USAGE SOURCES
const allowedClients = new Set(SUPPORTED_CLIENTS);
const antigravityClients = ["antigravity", "antigravity-cli", "antigravity-extension"];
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
function shiftISODate(date, deltaDays) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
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
      const client = antigravityClients.includes(source.client)
        ? "antigravity"
        : source.client;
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

const CODEX_METADATA_HINTS = [
  "session_meta",
  "turn_context",
  "token_count",
  "token_usage_record",
  "compacted",
  "task_started",
  "task_complete",
  "turn_aborted",
  "thread_settings_applied",
  "user_message",
  "turn.completed",
  "turn.started",
  "thread.started",
];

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

function shouldPruneCodexDir(relPosix, cutoffDate) {
  const parts = relPosix.split("/").filter(Boolean);
  if (parts.length === 1 && /^\d{4}$/.test(parts[0]))
    return parts[0] < cutoffDate.slice(0, 4);
  if (parts.length === 2 && /^\d{4}$/.test(parts[0]) && /^\d{2}$/.test(parts[1]))
    return `${parts[0]}-${parts[1]}` < cutoffDate.slice(0, 7);
  if (
    parts.length >= 3 &&
    /^\d{4}$/.test(parts[0]) &&
    /^\d{2}$/.test(parts[1]) &&
    /^\d{2}$/.test(parts[2])
  ) {
    const day = `${parts[0]}-${parts[1]}-${parts[2]}`;
    const d = new Date(`${day}T00:00:00Z`);
    return (
      Number.isFinite(d.getTime()) &&
      d.toISOString().slice(0, 10) === day &&
      day < cutoffDate
    );
  }
  return false;
}

export async function compactCodexFile(sourcePath, destinationPath) {
  await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
  const tempPath = `${destinationPath}.${process.pid}.tmp`;
  const magicBuf = Buffer.alloc(4);
  const fh = await open(sourcePath, "r");
  let isZst = false;
  try {
    const { bytesRead } = await fh.read(magicBuf, 0, 4, 0);
    isZst =
      bytesRead === 4 &&
      magicBuf[0] === 0x28 &&
      magicBuf[1] === 0xb5 &&
      magicBuf[2] === 0x2f &&
      magicBuf[3] === 0xfd;
  } finally {
    await fh.close();
  }

  const rawStream = createReadStream(sourcePath);
  const stream = isZst ? rawStream.pipe(createZstdDecompress()) : rawStream;
  if (isZst) rawStream.on("error", (err) => stream.destroy(err));
  const out = createWriteStream(tempPath, { mode: 0o600 });
  let chunks = [];
  let buffered = 0;
  let discarding = false;
  let kept = 0;

  function emitLine(buf) {
    const end = buf.length && buf[buf.length - 1] === 0x0d ? buf.length - 1 : buf.length;
    if (!end) return;
    const text = buf.subarray(0, end).toString("utf8");
    if (!CODEX_METADATA_HINTS.some((h) => text.includes(h))) return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const clean = sanitizeCodexEntry(parsed);
    if (clean) {
      out.write(JSON.stringify(clean) + "\n");
      kept++;
    }
  }

  try {
    for await (const chunk of stream) {
      let slice = chunk;
      while (slice.length > 0) {
        const nl = slice.indexOf(0x0a);
        if (nl !== -1) {
          if (!discarding) {
            const head = slice.subarray(0, nl);
            if (buffered + head.length <= MAX_CODEX_RECORD_BYTES) {
              emitLine(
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
    }
    if (!discarding && buffered > 0) emitLine(Buffer.concat(chunks));
  } catch {
    // Truncated zstd frames retain already extracted metadata lines.
  } finally {
    rawStream.destroy();
    stream.destroy();
    await new Promise((res, rej) => {
      out.end(() => res());
      out.on("error", rej);
    });
  }
  await rename(tempPath, destinationPath);
  return kept;
}

export async function stageCodex(
  codexRoot,
  stageHome,
  cutoffDate = shiftISODate(dateWindow().until, -92),
) {
  await mkdir(stageHome, { recursive: true, mode: 0o700 });
  const targetCodex = join(stageHome, ".codex");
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
    } catch (e) {
      if (e.code === "ENOENT") return;
      throw new Error("无法读取 Codex 会话目录。");
    }
    if (ancestors.has(canonicalDir)) return;
    ancestors.add(canonicalDir);
    try {
      let entries;
      try {
        entries = await readdir(curDir);
      } catch (e) {
        if (e.code === "ENOENT") return;
        throw new Error("无法读取 Codex 会话目录。");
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
          if (subKind === "sessions" && shouldPruneCodexDir(relPosix, cutoffDate))
            continue;
          await walkSource(subKind, srcRoot, fullPath, ancestors);
        } else if (st.isFile() && isCodexRolloutName(name)) {
          const srcLen = st.size;
          const srcMtime = Math.trunc(st.mtimeMs);
          const fDate = rolloutFilenameDate(name);
        if (
          fDate &&
          fDate < cutoffDate &&
          srcMtime < cutoffMs
        )
          continue;
          let canonicalFile;
          try {
            canonicalFile = await realpath(fullPath);
          } catch {
            continue;
          }
          const isZst = name.endsWith(".jsonl.zst") || name.endsWith(".jsonl.zstd");
          const forceCompact = isZst
            ? srcLen >= COMPACT_ZST_BYTES
            : srcLen >= COMPACT_JSONL_BYTES;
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
              await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
              await rm(dst, { force: true });
              try {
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
          if (!cached) await compactCodexFile(canonicalFile, dst);
          newManifest[relCompact] = [srcLen, srcMtime];
          activeRel.add(relCompact);
          stagedFiles++;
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
        if (await sweepStale(p, relKey)) await rm(p, { recursive: true, force: true });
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
  const tmpManifest = `${manifestPath}.${process.pid}.tmp`;
  await writeFile(tmpManifest, JSON.stringify(newManifest), { mode: 0o600 });
  await rename(tmpManifest, manifestPath);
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

export async function collect(executable, clients = DEFAULT_CLIENTS, home) {
  if (
    !Array.isArray(clients) ||
    !clients.length ||
    clients.some((c) => !allowedClients.has(c)) ||
    new Set(clients).size !== clients.length
  )
    throw new Error("请选择至少一个受支持的统计来源。");
  const directory = await mkdtemp(join(tmpdir(), "aiclub-usage-"));
  try {
    const regular = clients.filter(
      (client) => client !== "workbuddy" && !LOCAL_CLIENTS.includes(client),
    );
    const { since, until } = dateWindow();
    const cutoffDate = shiftISODate(until, -92);
    const batches = [];

    const codexPair = regular.filter(
      (c) => c === "codex" || c === "openclaw",
    );
    if (codexPair.length) {
      if (home) {
        const stagedHome = join(directory, "codex-home");
        await stageCodex(join(home, ".codex"), stagedHome, cutoffDate);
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
        await stageCodex(codexRoot, stageHome, cutoffDate);
        batches.push({
          clients: codexPair,
          codexHome: join(stageHome, ".codex"),
        });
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
      const staged = join(directory, "workbuddy-home");
      if (await stageWorkBuddy(home || homedir(), staged))
        batches.push({ clients: ["workbuddy"], home: staged });
    }

    const local = clients.filter((client) => LOCAL_CLIENTS.includes(client));
    const rows = [];
    let provenance = COLLECTOR;
    if (local.length) {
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
      const path = join(directory, "graph.json");
      await rm(path, { force: true });
      const { since: batchSince, until: batchUntil } = dateWindow();
      // No login, submit, task summary, or external-account adapters are invoked.
      const args = [
        ...(executable ? [] : ["--yes", COLLECTOR]),
        "graph",
        "--client",
        batch.clients
          .flatMap((client) =>
            client === "antigravity" ? antigravityClients : [client],
          )
          .join(","),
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
        child.stderr.on("data", (data) => {
          error = (error + data.toString()).slice(-2000);
        });
        const timer = setTimeout(() => {
          if (process.platform === "win32" && child.pid) {
            spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            });
          }
          child.kill();
        }, 180_000);
        child.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          code === 0
            ? accept()
            : reject(
                new Error(
                  `采集失败（${code ?? "超时"}），请稍后重试。${error ? "\n" + error : ""}`,
                ),
              );
        });
      });
      const snapshot = normalizeGraph(JSON.parse(await readFile(path, "utf8")));
      if (snapshot.rows.some((row) => !batch.clients.includes(row.client)))
        throw new Error("采集器返回了未开启来源的数据，已停止同步。");
      return snapshot.rows;
    }

    for (const batch of batches) {
      try {
        rows.push(...(await runBatch(batch)));
      } catch (err) {
        const paired =
          batch.clients.every((c) => c === "claude" || c === "opencode") ||
          batch.clients.every((c) => c === "codex" || c === "openclaw");
        if (batch.clients.length > 1 && !paired) {
          for (const client of batch.clients)
            rows.push(...(await runBatch({ clients: [client], home: batch.home })));
        } else {
          throw err;
        }
      }
    }

    rows.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.client.localeCompare(b.client) ||
        a.model.localeCompare(b.model),
    );
    return {
      version: 1,
      collector: provenance,
      captured_at: new Date().toISOString(),
      rows,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
export async function upload(cfg, snapshot) {
  const response = await fetch(
    `${validateSite(cfg.site)}/api/token-usage/sync`,
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify(snapshot),
    },
  );
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`网站没有返回有效数据（HTTP ${response.status}）。`);
  }
  if (!response.ok)
    throw new Error(data.message || `上传失败（HTTP ${response.status}）。`);
  if (data.ok !== true) throw new Error("网站没有确认同步成功，请稍后重试。");
  return data;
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
    `${new Date().toLocaleString("zh-CN")} ${result.unchanged ? "快照已存在" : "同步成功"} · ${snapshot.rows.length} 条统计 · ${cfg.site}/token-usage`,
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
