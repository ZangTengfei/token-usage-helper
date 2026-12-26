import { DEFAULT_CLIENTS } from "./renderer/source-catalog.mjs";
import { safeAvatarUrl } from "./renderer/profile.mjs";
import { THEMES, normalizeTheme } from "./renderer/theme.mjs";
import {
  CLIENTS,
  todayISO,
  shiftDate,
  normalizeLocalSnapshot,
  uploadPayload,
  uploadNote,
  parseCapabilities,
  uploadBatchSummary,
} from "./renderer/analytics.mjs";
import { randomBytes, createHash } from "node:crypto";
export const DEFAULT_SITE = "https://changzhouai.club";
// 服务端支持来源列表的缓存：成功结果 6 小时内复用；失败（旧服务端 404、超时、格式不对）10 分钟后再试。
export const CAPABILITIES_TTL_MS = 6 * 60 * 60_000;
export const CAPABILITIES_RETRY_MS = 10 * 60_000;
export const CAPABILITIES_TIMEOUT_MS = 5_000;
export function siteOrigin(raw) {
  const u = new URL(raw);
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.pathname !== "/" ||
    !(
      u.protocol === "https:" ||
      (u.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
    )
  )
    throw new Error("请输入 HTTPS 社区地址，或本机测试地址。");
  return u.origin;
}
export const digest = (value) =>
  createHash("sha256").update(value).digest("hex");
export function summary(snapshot, now = new Date()) {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const monday = new Date(`${date}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const weekStart = monday.toISOString().slice(0, 10),
    monthStart = date.slice(0, 8) + "01";
  const result = {
    today: 0,
    week: 0,
    month: 0,
    total: 0,
    tools: { claude: 0, codex: 0, opencode: 0 },
  };
  for (const r of snapshot.rows) {
    const total =
      r.input + r.output + r.cache_read + r.cache_write + r.reasoning;
    result.total += total;
    result.tools[r.client] = (result.tools[r.client] || 0) + total;
    if (r.date === date) result.today += total;
    if (r.date >= weekStart) result.week += total;
    if (r.date >= monthStart) result.month += total;
  }
  return result;
}
export async function request(
  site,
  path,
  body,
  token,
  method = "POST",
  fetchImpl = fetch,
) {
  let response;
  try {
    response = await fetchImpl(siteOrigin(site) + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    const cause = err?.cause;
    const detail =
      cause?.code || cause?.message
        ? ` (${cause.code || cause.message})`
        : "";
    throw new Error(`${err?.message || "网络请求失败"}${detail}`, {
      cause: err,
    });
  }
  let headerRequestId = null;
  for (const name of [
    "x-request-id",
    "x-vercel-id",
    "cf-ray",
    "x-trace-id",
    "x-amzn-requestid",
  ]) {
    const v = response.headers?.get?.(name);
    if (v && v.trim()) {
      headerRequestId = v.trim();
      break;
    }
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw Object.assign(new Error("社区服务暂未就绪，请稍后重试。"), {
      status: response.status,
      code: "INVALID_RESPONSE",
      requestId: headerRequestId,
    });
  }
  if (!response.ok) {
    // 与 Rust parse_api_error 保持一致：依次查找顶层、details/detail 与 errors[0]。
    const detail = data?.details || data?.detail || {};
    const firstError = Array.isArray(data?.errors) ? data.errors[0] : null;
    const pick = (...keys) => {
      for (const src of [data, detail, firstError]) {
        for (const k of keys) {
          if (typeof src?.[k] === "string" && src[k].trim())
            return src[k].trim().slice(0, 300);
        }
      }
      return null;
    };
    const client = pick("client", "source", "tool");
    const rawClients = Array.isArray(data?.clients)
      ? data.clients
      : Array.isArray(detail?.clients)
        ? detail.clients
        : Array.isArray(data?.sources)
          ? data.sources
          : [];
    const clients = rawClients
      .filter((s) => typeof s === "string" && s.trim())
      .map((s) => s.trim());
    if (client && !clients.includes(client)) clients.unshift(client);
    throw Object.assign(
      new Error(pick("message", "error_description", "errorMessage") || "暂时无法连接社区，请稍后重试。"),
      {
        status: response.status,
        code: pick("code", "errorCode", "error"),
        requestId: pick("requestId", "request_id", "traceId", "trace_id") || headerRequestId,
        client,
        clients,
        date: pick("date", "day"),
        field: pick("field", "column"),
        reason: pick("reason"),
        suggestion: pick("suggestion", "hint"),
      },
    );
  }
  return data;
}
export class UsageController {
  #settingsWrites = Promise.resolve();
  #persistedSettings;
  #theme;

  constructor({
    settings = {},
    detectedSources = {},
    save,
    collect,
    api = request,
    open,
    changed = () => {},
  }) {
    const { theme, ...usageSettings } = settings;
    this.#theme = normalizeTheme(theme);
    this.settings = { site: DEFAULT_SITE, enabled: true, ...usageSettings };
    this.settings.site = siteOrigin(this.settings.site);
    this.settings.sources = Object.fromEntries(
      Object.keys(CLIENTS).map((id) => [
        id,
        typeof settings.sources?.[id] === "boolean"
          ? settings.sources[id]
          : DEFAULT_CLIENTS.includes(id),
      ]),
    );
    this.detectedSources = detectedSources;
    this.save = save;
    this.collect = collect;
    this.api = api;
    this.open = open;
    this.changed = changed;
    this.pending = null;
    this.busy = false;
    this.polling = false;
    this.message = "";
    this.uploadError = null;
    this.generation = 0;
    this.lastAttempt = 0;
    this.resumeRequested = false;
    this.capabilities = null;
  }
  /// 服务端支持的上传来源；拿不到时返回 null，由 uploadPayload 退回内置 UPLOAD_CLIENTS。
  async uploadCapabilities(now = Date.now()) {
    const site = this.settings.site;
    const cached = this.capabilities;
    if (
      cached?.site === site &&
      now - cached.fetchedAt <
        (cached.clients ? CAPABILITIES_TTL_MS : CAPABILITIES_RETRY_MS)
    )
      return cached.clients;
    let clients = null;
    let timer;
    try {
      const data = await Promise.race([
        this.api(site, "/api/token-usage/capabilities", null, undefined, "GET"),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("capabilities timeout")),
            CAPABILITIES_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
      clients = parseCapabilities(data);
    } catch {
      /* 旧服务端（404）、网络失败或超时：退回内置清单。 */
    } finally {
      clearTimeout(timer);
    }
    if (site === this.settings.site)
      this.capabilities = { site, clients, fetchedAt: now };
    return clients;
  }
  state() {
    return {
      site: this.settings.site,
      theme: this.theme,
      linked: Boolean(this.settings.token),
      nickname: this.settings.nickname || "",
      avatarUrl: safeAvatarUrl(this.settings.avatarUrl),
      enabled: this.settings.enabled,
      busy: this.busy,
      message: this.message,
      uploadError: this.uploadError,
      lastSyncedAt: this.settings.lastSyncedAt || null,
      summary: this.settings.summary || null,
      snapshot: this.settings.snapshot || null,
      lastCollectedAt: this.settings.lastCollectedAt || null,
      pendingUpload: Boolean(this.settings.pendingUpload),
      sources: { ...this.settings.sources },
      detectedSources: { ...this.detectedSources },
      sourceStatus: this.settings.sourceStatus || {},
      sourcesChanged: Boolean(this.settings.sourcesChanged),
      stage: this.stage || "idle",
      connection: this.pending
        ? { code: this.pending.code, expiresAt: this.pending.expires_at }
        : null,
    };
  }
  emit() {
    this.changed(this.state());
  }
  get theme() {
    return this.#theme;
  }
  #writeSettings(settings, theme) {
    const pending = this.#settingsWrites.then(async () => {
      // Theme changes patch the last successful write. Usage saves use the
      // theme committed when they reach the front of the queue.
      const next = {
        ...(settings ?? this.#persistedSettings ?? this.settings),
        theme: theme ?? this.#theme,
      };
      await this.save(next);
      this.#persistedSettings = next;
      this.#theme = next.theme;
    });
    this.#settingsWrites = pending.catch(() => {});
    return pending;
  }
  async persist() {
    await this.#writeSettings({ ...this.settings });
    this.emit();
  }
  async leaderboard(period) {
    if (!["today", "7d", "30d", "all"].includes(period))
      throw new Error("无效的榜单周期。");
    const site = this.settings.site;
    const data = await this.api(site, `/api/token-usage/leaderboard?period=${period}`, null, undefined, "GET");
    return { ok: true, site, data };
  }
  async refreshProfile(force = false) {
    const token = this.settings.token,
      site = this.settings.site;
    const interval = force ? 60_000 : 3_600_000;
    if (
      !token ||
      this.busy ||
      this.profileRefreshing ||
      (this.lastProfileAttempt &&
        Date.now() - this.lastProfileAttempt < interval)
    )
      return;
    this.profileRefreshing = true;
    this.lastProfileAttempt = Date.now();
    try {
      const result = await this.api(
        site,
        "/api/token-usage/device",
        null,
        token,
        "GET",
      );
      if (token !== this.settings.token || site !== this.settings.site) return;
      if (this.busy) {
        this.lastProfileAttempt = 0;
        return;
      }
      if (typeof result.nickname !== "string" || !("avatar_url" in result))
        return;
      this.settings.nickname = result.nickname || "社区成员";
      this.settings.avatarUrl = safeAvatarUrl(result.avatar_url);
      await this.persist();
    } catch {
      /* Cached identity and local usage remain available offline. */
    } finally {
      this.profileRefreshing = false;
    }
  }
  async start(name) {
    if (this.settings.token) throw new Error("请先退出当前账号再重新连接。");
    if (this.pending) {
      await this.open(
        `${this.settings.site}/token-usage/connect?id=${this.pending.id}`,
      );
      return;
    }
    if (this.busy) return;
    this.busy = true;
    this.message = "正在打开社区登录…";
    this.emit();
    try {
      const token = `club_usage_${randomBytes(32).toString("base64url")}`,
        secret = randomBytes(32).toString("base64url");
      const result = await this.api(
        this.settings.site,
        "/api/token-usage/connect",
        {
          action: "start",
          name: name.slice(0, 60),
          token_hash: digest(token),
          poll_hash: digest(secret),
        },
      );
      if (
        !/^[a-f0-9-]{36}$/.test(result.id) ||
        typeof result.code !== "string" ||
        !Number.isFinite(Date.parse(result.expires_at))
      )
        throw new Error("社区返回了无效的连接，请重试。");
      this.pending = { ...result, token, secret };
      this.message = "在浏览器中确认连接，完成后这里会自动更新。";
      this.emit();
      await this.open(
        `${this.settings.site}/token-usage/connect?id=${result.id}`,
      );
    } finally {
      this.busy = false;
      this.emit();
    }
  }
  async cancel() {
    if (!this.pending) return;
    const p = this.pending;
    this.pending = null;
    this.busy = true;
    this.emit();
    try {
      await this.api(this.settings.site, "/api/token-usage/connect", {
        action: "cancel",
        id: p.id,
        secret: p.secret,
      });
      this.message = "已取消连接。";
    } catch (e) {
      this.message = "网络暂不可用，连接会在十分钟内自动过期。";
      throw e;
    } finally {
      this.busy = false;
      this.emit();
    }
  }
  async poll() {
    if (!this.pending || this.polling) return;
    const pending = this.pending;
    if (Date.parse(pending.expires_at) <= Date.now()) {
      this.pending = null;
      this.message = "连接已过期，请重新登录。";
      this.emit();
      return;
    }
    this.polling = true;
    try {
      const result = await this.api(
        this.settings.site,
        "/api/token-usage/connect",
        { action: "poll", id: pending.id, secret: pending.secret },
      );
      if (this.pending !== pending) return;
      if (result.state === "approved") {
        const next = {
          ...this.settings,
          token: pending.token,
          nickname: result.nickname || "社区成员",
          enabled: true,
        };
        // Save encrypted credentials before marking the login complete.
        await this.#writeSettings(next);
        this.settings = next;
        this.settings.avatarUrl = "";
        this.lastProfileAttempt = 0;
        this.pending = null;
        this.message = "已连接，正在同步你的用量。";
        this.generation++;
        this.emit();
        await this.sync();
      } else if (["denied", "expired", "superseded"].includes(result.state)) {
        this.pending = null;
        this.message =
          result.state === "denied"
            ? "你已取消连接。"
            : "连接已失效，请重新登录。";
        this.emit();
      }
    } catch (e) {
      if (e.status !== 429) {
        this.message = e.message;
        this.emit();
      }
    } finally {
      this.polling = false;
    }
  }
  async sync({ upload = true } = {}) {
    if (this.busy) return;
    const generation = this.generation,
      token = this.settings.token;
    this.busy = true;
    this.lastAttempt = Date.now();
    this.stage = "reading";
    this.message = "正在读取本机记录…";
    this.uploadError = null;
    this.emit();
    let sourceReadComplete = false;
    let uploadPayloadRef = null;
    try {
      const clients = Object.keys(CLIENTS).filter(
        (id) => this.settings.sources[id],
      );
      const snapshot = normalizeLocalSnapshot(await this.collect(clients));
      if (generation !== this.generation) return;
      if (snapshot.rows.some((row) => !clients.includes(row.client)))
        throw new Error("采集结果含未开启的来源，已保留原统计。");
      const checkedAt = new Date().toISOString();
      this.settings.sourceStatus = Object.fromEntries(
        clients.map((id) => [
          id,
          {
            state: snapshot.rows.some((row) => row.client === id)
              ? "found"
              : "empty",
            checkedAt,
            rows: snapshot.rows.filter((row) => row.client === id).length,
          },
        ]),
      );
      sourceReadComplete = true;
      // A previously present source disappearing can mean inaccessible or moved logs.
      // Do not replace the full server snapshot with this partial scan.
      const missing = clients.filter(
        (id) =>
          this.settings.snapshot?.rows?.some(
            (row) =>
              row.client === id && row.date >= shiftDate(todayISO(), -89),
          ) && !snapshot.rows.some((row) => row.client === id),
      );
      if (missing.length) {
        for (const id of missing)
          this.settings.sourceStatus[id].state = "missing";
        throw new Error(
          `${missing.map((id) => CLIENTS[id]).join("、")} 未发现既有记录；已保留上次统计，请检查日志或关闭该来源后重试。`,
        );
      }
      if (!snapshot.rows.length)
        throw new Error(
          "未发现可用记录，已保留上次统计。使用 AI 工具后再读取。",
        );
      // Local statistics are useful even when offline or not logged in.
      const next = {
        ...this.settings,
        snapshot,
        summary: summary(snapshot),
        lastCollectedAt: new Date().toISOString(),
        pendingUpload: true,
        sourcesChanged: false,
      };
      await this.#writeSettings(next);
      if (generation !== this.generation) return;
      this.settings = {
        ...this.settings,
        sourcesChanged: false,
        snapshot: next.snapshot,
        summary: next.summary,
        lastCollectedAt: next.lastCollectedAt,
        pendingUpload: true,
      };
      this.emit();
      if (!upload || !token) {
        this.message = "本机统计已更新；尚未上传社区。";
        return;
      }
      this.stage = "uploading";
      // 只上传本机目录与服务端都支持的来源；其余留在本机，避免整包被服务端拒绝。
      const serverClients = await this.uploadCapabilities();
      if (generation !== this.generation) return;
      const { payload, omitted, unsupported } = uploadPayload(
        snapshot,
        serverClients,
      );
      uploadPayloadRef = payload;
      // 即使过滤后没有可上传的记录也照常提交：服务端按设备整份替换，空快照才能清掉此前上传的数据。
      this.message = "本机统计已保存，正在上传社区…";
      this.emit();
      const result = await this.api(
        this.settings.site,
        "/api/token-usage/sync",
        payload,
        token,
      );
      if (result.ok !== true)
        throw Object.assign(
          new Error("社区尚未确认同步成功，请稍后重试。"),
          { status: 200, code: "UNCONFIRMED_SYNC" },
        );
      if (generation !== this.generation) return;
      this.settings.lastSyncedAt = new Date().toISOString();
      this.settings.pendingUpload = false;
      this.uploadError = null;
      this.stage = "saving-upload";
      this.message = `读取与上传均已完成。${uploadNote({ omitted, unsupported })}`;
      await this.persist();
    } catch (e) {
      if (generation === this.generation) {
        if (this.stage === "reading") {
          const checkedAt = new Date().toISOString();
          this.settings.sourceStatus ||= {};
          if (!sourceReadComplete)
            for (const id of Object.keys(CLIENTS).filter(
              (id) => this.settings.sources[id],
            ))
              this.settings.sourceStatus[id] = { state: "error", checkedAt };
          try {
            await this.#writeSettings({ ...this.settings });
          } catch {
            /* Retain the original read/save error. */
          }
        }
        if (e.status === 401) {
          this.settings.enabled = false;
          this.uploadError = null;
          this.message =
            "社区连接已失效，本机统计已保留。请退出账号后重新登录。";
          await this.persist();
        } else {
          if (this.stage === "uploading") {
            // 支持列表可能已过期：下次同步重新拉取，再按最新列表过滤。
            const unsupportedSource = e.code === "unsupported_source";
            if (unsupportedSource) this.capabilities = null;
            const client = e.client || e.diagnostic?.client || null;
            const clients = Array.isArray(e.clients) && e.clients.length
              ? e.clients
              : client
                ? [client]
                : [];
            this.uploadError = {
              title: "本机统计已保存，上传失败",
              client,
              clientLabel: client ? CLIENTS[client] || client : null,
              clients,
              date: e.date || e.diagnostic?.date || null,
              field: e.field || e.diagnostic?.field || null,
              reason: e.reason || e.diagnostic?.reason || e.message,
              suggestion:
                e.suggestion ||
                e.diagnostic?.suggestion ||
                (unsupportedSource
                  ? "社区服务端暂不支持部分来源，已刷新支持列表；点击「重新同步」后不支持的来源将仅在本机统计。"
                  : null) ||
                (e.status === 0 || !e.status
                  ? "请检查网络连接或代理设置后点击「重新同步」。"
                  : client || e.date || e.field
                    ? "请检查对应统计来源的本机记录与系统时间，修复后点击「重新同步」。"
                    : "服务端未返回具体出错字段。可展开「查看详情」核对失败批次，或「复制诊断信息」反馈排查。"),
              httpStatus: e.status ?? 0,
              serverCode: e.code || null,
              requestId: e.requestId || null,
              batch: uploadPayloadRef ? uploadBatchSummary(uploadPayloadRef) : null,
              stage: "uploading",
              occurredAt: new Date().toISOString(),
              rawMessage: e.message,
            };
          } else if (e.diagnostic) {
            const d = e.diagnostic;
            this.uploadError = {
              title: "本机读取校验失败",
              client: d.client,
              clientLabel: d.clientLabel,
              clients: d.client ? [d.client] : [],
              date: d.date,
              field: d.field,
              reason: d.reason,
              suggestion: d.suggestion,
              httpStatus: null,
              serverCode: "CLIENT_VALIDATION",
              requestId: null,
              batch: null,
              stage: this.stage,
              occurredAt: new Date().toISOString(),
              rawMessage: e.message,
            };
          }
          this.message =
            this.stage === "saving-upload"
              ? `社区已接收用量，但本机上传状态未保存：${e.message}`
              : this.stage === "uploading"
                ? `本机统计可查看，上传未完成：${e.message}`
                : `本机读取未完成：${e.message}`;
        }
      }
    } finally {
      this.busy = false;
      this.stage = "idle";
      this.emit();
      if (
        this.resumeRequested &&
        this.settings.enabled &&
        this.settings.token
      ) {
        this.resumeRequested = false;
        await this.sync();
      }
    }
  }
  async setSource(value) {
    if (this.busy) throw new Error("请等待读取或同步完成后再修改来源。");
    if (
      !value ||
      value.client === "cursor" ||
      !Object.hasOwn(CLIENTS, value.client) ||
      typeof value.enabled !== "boolean"
    )
      throw new Error("无效的统计来源设置。");
    const sources = { ...this.settings.sources, [value.client]: value.enabled };
    if (!Object.values(sources).some(Boolean))
      throw new Error("请至少保留一个统计来源；如需停止上传，请暂停自动同步。");
    const next = { ...this.settings, sources, sourcesChanged: true };
    const generation = this.generation;
    this.busy = true;
    this.emit();
    try {
      await this.#writeSettings(next);
      if (generation !== this.generation)
        throw new Error("同步状态已改变，请重新设置来源。");
      this.generation++;
      this.settings = next;
      this.message = "来源设置已保存，下次成功读取和同步后生效。";
    } finally {
      this.busy = false;
      this.emit();
    }
  }
  async pause() {
    this.generation++;
    this.settings.enabled = !this.settings.enabled;
    this.message = this.settings.enabled
      ? "已恢复自动同步。"
      : "自动同步已暂停。";
    await this.persist();
    if (!this.settings.enabled) this.resumeRequested = false;
    else if (this.busy) this.resumeRequested = true;
    else await this.sync();
  }
  async tick() {
    await this.poll();
    if (
      this.settings.token &&
      this.settings.enabled &&
      Date.now() -
        Math.max(
          this.lastAttempt,
          Date.parse(this.settings.lastSyncedAt || "") || 0,
        ) >=
        3_600_000
    )
      await this.sync();
  }
  async disconnect() {
    if (!this.settings.token) return;
    this.generation++;
    this.settings.enabled = false;
    this.resumeRequested = false;
    await this.persist();
    try {
      await this.api(
        this.settings.site,
        "/api/token-usage/device",
        null,
        this.settings.token,
        "DELETE",
      );
    } catch (e) {
      if (e.status !== 401)
        throw new Error("暂时无法撤销连接，已暂停同步。联网后请重试退出。");
    }
    delete this.settings.token;
    delete this.settings.nickname;
    delete this.settings.avatarUrl;
    delete this.settings.lastSyncedAt;
    this.settings.pendingUpload = Boolean(this.settings.snapshot);
    this.uploadError = null;
    this.message = "已退出账号，并停止这台电脑上传。";
    await this.persist();
  }
  async setTheme(value) {
    if (!THEMES.includes(value)) throw new Error("无效的外观主题设置。");
    await this.#writeSettings(null, value);
    this.emit();
  }
  async setSite(value) {
    if (this.settings.token || this.pending || this.busy)
      throw new Error("请先退出或取消连接，再修改社区地址。");
    this.settings.site = siteOrigin(value);
    delete this.settings.lastSyncedAt;
    this.settings.pendingUpload = Boolean(this.settings.snapshot);
    await this.persist();
  }
}
