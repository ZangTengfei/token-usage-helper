import { CLIENTS, UPLOAD_CLIENTS } from "./source-catalog.mjs";
export { CLIENTS };
export const FIELDS = [
  "input",
  "output",
  "cache_read",
  "cache_write",
  "reasoning",
];
/// 解析 `GET /api/token-usage/capabilities` 返回的服务端支持来源；格式不对时返回 null，由调用方退回内置清单。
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
/// 可上传来源 = 本机目录标为 upload 的来源 ∩ 服务端支持列表；拿不到服务端列表时用内置 UPLOAD_CLIENTS。
export function uploadClients(serverClients = null) {
  return Array.isArray(serverClients)
    ? UPLOAD_CLIENTS.filter((id) => serverClients.includes(id))
    : [...UPLOAD_CLIENTS];
}
/// 上传载荷：去掉小时数据与不可上传的来源，避免服务端整包拒绝；本机快照不受影响。
/// omitted：本机目录尚未开放上传（暂无社区榜单）；unsupported：本机已开放但服务端暂不支持。
export function uploadPayload(snapshot, serverClients = null) {
  const { hours: _hours, ...rest } = snapshot;
  const allowed = uploadClients(serverClients);
  const rows = rest.rows.filter((row) => allowed.includes(row.client));
  const present = (id) => rest.rows.some((row) => row.client === id);
  const omitted = Object.keys(CLIENTS).filter(
    (id) => !UPLOAD_CLIENTS.includes(id) && present(id),
  );
  const unsupported = UPLOAD_CLIENTS.filter(
    (id) => !allowed.includes(id) && present(id),
  );
  return { payload: { ...rest, rows }, omitted, unsupported };
}
/// 同步完成后的提示：区分「暂无社区榜单」与「服务端暂不支持」，后者逐个点名。
export function uploadNote({ omitted = [], unsupported = [] } = {}) {
  const parts = [];
  if (unsupported.length)
    parts.push(
      `社区服务端暂不支持 ${unsupported.map((id) => CLIENTS[id] || id).join("、")}，这些来源仅在本机统计。`,
    );
  if (omitted.length)
    parts.push(`${sourceNote(omitted)} 暂无社区榜单，仅在本机统计。`);
  return parts.join("");
}
/// 提示文案里的来源列表：最多点名 3 个，其余折叠为数量。
export function sourceNote(ids) {
  const names = ids.slice(0, 3).map((id) => CLIENTS[id]);
  return ids.length > 3
    ? `${names.join("、")} 等 ${ids.length} 个来源`
    : names.join("、");
}
export const HOUR_RE = /^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):00$/;
export function todayISO(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}
export function shiftDate(date, delta) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}
export function tokenTotal(row, includeCache = true) {
  return (
    row.input +
    row.output +
    row.reasoning +
    (includeCache ? row.cache_read + row.cache_write : 0)
  );
}
function validationError(reason, diagnostic = {}) {
  const parts = [];
  if (diagnostic.client)
    parts.push(`统计来源：${CLIENTS[diagnostic.client] || diagnostic.client}`);
  if (diagnostic.date) parts.push(`异常日期：${diagnostic.date}`);
  if (diagnostic.field) parts.push(`异常字段：${diagnostic.field}`);
  parts.push(reason);
  return Object.assign(new Error(parts.join(" · ")), {
    diagnostic: {
      client: diagnostic.client || null,
      clientLabel: diagnostic.client
        ? CLIENTS[diagnostic.client] || diagnostic.client
        : null,
      date: diagnostic.date || null,
      field: diagnostic.field || null,
      reason,
      suggestion: diagnostic.suggestion || "请检查对应工具的原始记录后重新读取。",
    },
  });
}

export function uploadBatchSummary(payload) {
  const rows = Array.isArray(payload?.rows) ? payload.rows : [];
  const clients = [];
  let minDate = null;
  let maxDate = null;
  for (const r of rows) {
    if (r?.client && !clients.includes(r.client)) clients.push(r.client);
    if (r?.date) {
      if (!minDate || r.date < minDate) minDate = r.date;
      if (!maxDate || r.date > maxDate) maxDate = r.date;
    }
  }
  return {
    rows: rows.length,
    clients,
    minDate,
    maxDate,
    collector: payload?.collector || null,
  };
}

export function normalizeLocalSnapshot(value, now = new Date()) {
  if (!value || !Array.isArray(value.rows))
    throw validationError("缺少每日模型统计列表。", {
      field: "rows",
      suggestion: "请重新读取本机记录。",
    });
  if (value.rows.length > 5000)
    throw validationError(
      `每日模型统计共 ${value.rows.length} 条，超过单次上限 5000 条。`,
      {
        field: "rows",
        suggestion: "请减少启用的统计来源后重试。",
      },
    );
  const today = todayISO(now),
    start = shiftDate(today, -89),
    keys = new Set();
  const rows = value.rows.map((row) => {
    const client = typeof row?.client === "string" ? row.client : null;
    const date = typeof row?.date === "string" ? row.date : null;
    if (!client || !Object.hasOwn(CLIENTS, client))
      throw validationError(`未识别的统计来源：${String(row?.client)}。`, {
        client: client || undefined,
        date: date || undefined,
        field: "client",
        suggestion: "请更新工具并重新采集。",
      });
    if (
      !date ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date
    )
      throw validationError(
        `日期格式无效：${String(row?.date)}（期望 YYYY-MM-DD）。`,
        {
          client,
          date: date || undefined,
          field: "date",
          suggestion: "检查原始统计记录中的日期字段。",
        },
      );
    if (date > today)
      throw validationError(`统计日期 ${date} 超过当前日期 ${today}。`, {
        client,
        date,
        field: "date",
        suggestion: "检查本机系统时间及原始统计记录。",
      });
    if (date < start)
      throw validationError(
        `统计日期 ${date} 早于近 90 天窗口起始日期 ${start}。`,
        {
          client,
          date,
          field: "date",
          suggestion: "请重新读取本机记录以裁剪过期数据。",
        },
      );
    if (
      typeof row.model !== "string" ||
      !row.model.trim() ||
      row.model.length > 120
    )
      throw validationError(
        typeof row.model !== "string" || !row.model.trim()
          ? "模型名称为空。"
          : `模型名称长度超过 120 字符限制（当前 ${row.model.length}）。`,
        {
          client,
          date,
          field: "model",
          suggestion: "检查对应工具的模型名称记录。",
        },
      );
    const clean = { date, client, model: row.model };
    for (const f of FIELDS) {
      if (!Number.isSafeInteger(row[f]) || row[f] < 0 || row[f] > 1e12)
        throw validationError(
          `期望 0 到 1000000000000 的非负整数，实际值为 ${String(row[f])}。`,
          {
            client,
            date,
            field: f,
            suggestion: "检查对应工具的原始日志用量数值。",
          },
        );
      clean[f] = row[f];
    }
    if (row.unavailable !== undefined) {
      if (
        !Array.isArray(row.unavailable) ||
        row.unavailable.length > FIELDS.length ||
        row.unavailable.some((f) => !FIELDS.includes(f)) ||
        new Set(row.unavailable).size !== row.unavailable.length
      )
        throw validationError("缺失分项标记无效或存在重复项。", {
          client,
          date,
          field: "unavailable",
          suggestion: "请重新读取本机记录。",
        });
      if (row.unavailable.length) clean.unavailable = [...row.unavailable];
    }
    const key = JSON.stringify([clean.date, clean.client, clean.model]);
    if (keys.has(key))
      throw validationError(
        `存在重复统计记录（${clean.date} · ${clean.model}）。`,
        {
          client,
          date,
          field: "date, client, model",
          suggestion: "请重新读取本机记录以重新聚合。",
        },
      );
    keys.add(key);
    return clean;
  });
  if (rows.reduce((n, r) => n + tokenTotal(r), 0) > 1e12)
    throw validationError("近 90 天 Token 总量超出内测上限 1000000000000。", {
      field: "total",
      suggestion: "请检查是否存在异常大额记录或减少统计来源。",
    });
  // 小时数据可选；条目校验与 Rust 侧 model.rs::HourRow 同口径（仅最近 48 小时）。
  let hours;
  if (value.hours !== undefined) {
    if (!Array.isArray(value.hours) || value.hours.length > 48)
      throw new Error("本机统计的小时数据无效。");
    const yesterday = shiftDate(today, -1);
    hours = value.hours.map((hour) => {
      const day = hour?.hour?.slice(0, 10);
      if (
        !hour ||
        typeof hour.hour !== "string" ||
        !HOUR_RE.test(hour.hour) ||
        day < yesterday ||
        day > today ||
        !Array.isArray(hour.clients) ||
        hour.clients.length > 24 ||
        !Array.isArray(hour.models) ||
        hour.models.length > 24 ||
        ![...hour.clients, ...hour.models].every(
          (name) =>
            typeof name === "string" &&
            name.trim() &&
            name.length <= 60,
        )
      )
        throw new Error("本机统计的小时数据无效。");
      const cleanHour = { hour: hour.hour, clients: hour.clients, models: hour.models };
      for (const f of ["input", "output", "cache_read", "cache_write"]) {
        if (!Number.isSafeInteger(hour[f]) || hour[f] < 0 || hour[f] > 1e12)
          throw new Error("本机统计的小时数据无效。");
        cleanHour[f] = hour[f];
      }
      return cleanHour;
    });
    const hourKeys = new Set();
    if (hours.some((h) => hourKeys.has(h.hour) || !hourKeys.add(h.hour)))
      throw new Error("本机统计的小时数据无效。");
  }
  const captured = value.captured_at || now.toISOString();
  if (!Number.isFinite(Date.parse(captured)))
    throw new Error("本机统计时间不正确。");
  return {
    version: 1,
    collector: value.collector || "tokscale@4.17.0",
    captured_at: captured,
    rows,
    ...(hours && hours.length ? { hours } : {}),
  };
}
export function aggregate(rows, includeCache = true, field = null) {
  const buckets = Object.fromEntries(FIELDS.map((f) => [f, 0])),
    tools = new Map(),
    models = new Map();
  for (const r of rows) {
    for (const f of FIELDS) buckets[f] += r[f];
    const n = field ? r[field] : tokenTotal(r, includeCache);
    tools.set(r.client, (tools.get(r.client) || 0) + n);
    models.set(r.model, (models.get(r.model) || 0) + n);
  }
  const total = field ? buckets[field] : rows.reduce((n, r) => n + tokenTotal(r, includeCache), 0),
    all = rows.reduce((n, r) => n + tokenTotal(r), 0);
  const rank = (map) =>
    [...map]
      .map(([name, tokens]) => ({
        name,
        tokens,
        share: total ? tokens / total : 0,
      }))
      .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  return {
    total,
    buckets,
    unavailable: [...new Set(rows.flatMap(r => r.unavailable || []))],
    cacheRatio: rows.some(r => r.unavailable?.some(f => f.startsWith("cache_"))) ? null : all ? (buckets.cache_read + buckets.cache_write) / all : null,
    tools: rank(tools),
    models: rank(models),
    recordCount: rows.length,
  };
}
export function dashboard(
  snapshot,
  { client = "all", includeCache = true, range = 90, now = new Date() } = {},
) {
  const today = todayISO(now),
    count = [1, 7, 30, 90].includes(Number(range)) ? Number(range) : 90,
    start = shiftDate(today, 1 - count);
  const rows = (snapshot?.rows || []).filter(
    (r) =>
      r.date >= shiftDate(today, -89) &&
      r.date <= today &&
      (client === "all" || r.client === client),
  );
  return summarizeDays(rows, client, includeCache, start, today, count);
}

function summarizeDays(rows, client, includeCache, start, today, count) {
  const daily = new Map();
  for (const row of rows) {
    if (!daily.has(row.date)) daily.set(row.date, []);
    daily.get(row.date).push(row);
  }
  const days = Array.from({ length: count }, (_, i) => {
    const date = shiftDate(start, i),
      records = daily.get(date) || [];
    return {
      date,
      known: records.length > 0,
      ...aggregate(records, includeCache),
    };
  });
  // Relative rank bands keep both ordinary variation and extreme outliers visible.
  const values = [
    ...new Set(days.filter((d) => d.known && d.total > 0).map((d) => d.total)),
  ].sort((a, b) => a - b);
  for (const d of days)
    d.level = !d.known
      ? -1
      : d.total === 0
        ? 0
        : values.length === 1
          ? 3
          : 1 + Math.round((values.indexOf(d.total) / (values.length - 1)) * 4);
  const metric = (length) => {
    const first = shiftDate(today, 1 - length),
      r = rows.filter((r) => r.date >= first);
    return {
      ...aggregate(r, includeCache),
      days: new Set(r.map((x) => x.date)).size,
      length,
    };
  };
  return {
    today,
    start,
    days,
    includeCache,
    client,
    range: count,
    metrics: { today: metric(1), week: metric(7), month: metric(30) },
    ...aggregate(
      rows.filter((r) => r.date >= start),
      includeCache,
    ),
  };
}
export function heatCells(days) {
  if (!days.length) return [];
  const leading = (new Date(`${days[0].date}T00:00:00Z`).getUTCDay() + 6) % 7;
  const result = [...Array(leading).fill(null), ...days];
  while (result.length % 7) result.push(null);
  return result;
}

// 连续活跃天数：今天没有记录不断签，从昨天起往前数（与 Agent2API 报表同语义）。
export function streak(days) {
  let count = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    const day = days[i];
    if (i === days.length - 1 && !(day.known && day.total > 0)) continue;
    if (!day.known || day.total <= 0) break;
    count++;
  }
  return count;
}

// 每个模型的分项用量、活跃天数与最近使用日期；tokens 跟随 includeCache 口径，分项始终是原始记录。
export function modelBreakdown(rows, includeCache = true) {
  const map = new Map();
  for (const r of rows) {
    let item = map.get(r.model);
    if (!item)
      map.set(
        r.model,
        (item = {
          name: r.model,
          last: "",
          days: new Set(),
          unavailable: new Set(),
          tokens: 0,
          fields: Object.fromEntries(FIELDS.map((f) => [f, 0])),
        }),
      );
    if (r.date > item.last) item.last = r.date;
    item.days.add(r.date);
    for (const f of r.unavailable || []) item.unavailable.add(f);
    item.tokens += tokenTotal(r, includeCache);
    for (const f of FIELDS) item.fields[f] += r[f];
  }
  return [...map.values()]
    .map((item) => ({
      name: item.name,
      tokens: item.tokens,
      last: item.last,
      activeDays: item.days.size,
      unavailable: [...item.unavailable],
      fields: item.fields,
    }))
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
}

// 报表只使用北京时间最近 90 个自然日，起止日都计入。
export function reportPeriod(range, now = new Date()) {
  const today = todayISO(now);
  const first = shiftDate(today, -89);
  if (typeof range === "object" && range) {
    const { start, end } = range;
    const valid = (date) => /^\d{4}-\d{2}-\d{2}$/.test(date) &&
      date >= first && date <= today && Number.isFinite(Date.parse(date)) &&
      shiftDate(date, 0) === date;
    if (!valid(start) || !valid(end) || start > end)
      throw new RangeError("请选择近 90 天内的有效日期，开始日期不能晚于结束日期。");
    return { start, end };
  }
  if (range === "yesterday") {
    const yesterday = shiftDate(today, -1);
    return { start: yesterday, end: yesterday };
  }
  if (range === "month") return { start: today.slice(0, 8) + "01", end: today };
  const count = range === "today" ? 1 : [7, 30, 90].includes(Number(range)) ? Number(range) : 30;
  return { start: shiftDate(today, 1 - count), end: today };
}

export function reportSummary(
  snapshot,
  { client = "all", range = 30, includeCache = true, now = new Date() } = {},
) {
  const { start, end } = reportPeriod(range, now);
  const count = (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
  const rows = (snapshot?.rows || []).filter((r) =>
    r.date >= start && r.date <= end && (client === "all" || r.client === client));
  const base = summarizeDays(rows, client, includeCache, start, end, count);
  return {
    ...base,
    rows,
    end,
    activeDays: base.days.filter((d) => d.known && d.total > 0).length,
    streak: streak(base.days),
    dailyAvg: Math.round(base.total / count),
    breakdown: modelBreakdown(rows, includeCache),
  };
}

// 保留报表日期轴。筛选模型时，其它模型的记录不能让无数据的日期变成零。
export function reportTrend(summary, metric, model = "") {
  const field = FIELDS.includes(metric) ? metric : null;
  if (!field && !model) return summary;
  const rows = summary.rows.filter(r => (!model || r.model === model) &&
    !(field && r.unavailable?.includes(field) && !r[field]));
  const byDate = new Map();
  for (const r of rows) {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  }
  return {
    ...aggregate(rows, summary.includeCache, field),
    days: summary.days.map(({ date }) => ({
      date, known: byDate.has(date),
      ...aggregate(byDate.get(date) || [], summary.includeCache, field),
    })),
  };
}

// 近 24 小时趋势：把小时条目补零成最近 24 个北京时间整点序列。
// tokens 口径 = 输入+输出+缓存读+缓存写（hourly 采集不含推理分项，图上注明）。
// cacheShare 与总览「缓存占比」同口径；北京时间无夏令时，固定 +08:00 即可。
export function hourlyReport(hours, now = new Date()) {
  const map = new Map();
  for (const item of Array.isArray(hours) ? hours : []) {
    if (item && HOUR_RE.test(item.hour)) map.set(item.hour, item);
  }
  const anchor =
    Math.floor((now.getTime() + 8 * 3600 * 1000) / 3_600_000) * 3_600_000;
  const key = (pseudoUtc) =>
    new Date(pseudoUtc).toISOString().slice(0, 13).replace("T", " ") + ":00";
  const slots = [];
  for (let i = 23; i >= 0; i--) {
    const hour = key(anchor - i * 3_600_000);
    const item = map.get(hour);
    const tokens = item
      ? item.input + item.output + item.cache_read + item.cache_write
      : 0;
    slots.push({
      hour,
      label: hour.slice(11, 13) + ":00",
      known: !!item,
      tokens,
      cacheShare:
        item && tokens
          ? (item.cache_read + item.cache_write) / tokens
          : null,
      clients: item ? item.clients : [],
      models: item ? item.models : [],
    });
  }
  return {
    slots,
    hasData: slots.some((s) => s.tokens > 0),
  };
}

export function syncStatus(state) {
  if (state.busy)
    return state.stage === "reading" ? "正在读取本机" : "正在上传社区";
  if (!state.linked) return "仅本机记录";
  if (!state.enabled)
    return state.pendingUpload ? "同步已暂停 · 待上传" : "自动同步已暂停";
  return state.pendingUpload ? "本机有待上传记录" : "每小时自动同步";
}
