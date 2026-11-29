// 用量报表页。版式与环形图几何迁移自 Agent2API 的报表实现：
// 手写 SVG、零图表库，满足 CSP script-src 'self'。
// 纯函数（donutSlicePath/colorMap）可被 node --test 直接导入；DOM 绑定集中在 initReportControls。
import { CLIENTS, FIELDS, todayISO, reportSummary } from "./analytics.mjs";
import { dailyChart } from "./trends.mjs";

const $ = (id) => document.getElementById(id);
const format = (n) =>
  new Intl.NumberFormat("zh-CN", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(n);
const exact = (n) => new Intl.NumberFormat("zh-CN").format(n);
const percent = (n) =>
  new Intl.NumberFormat("zh-CN", {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(n);
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// 前 8 色与总览每日堆叠图一致，后 8 色为延伸；模型数超过色板时循环使用。
const COLORS = [
  "#198664",
  "#3576b7",
  "#ce7a26",
  "#8266b4",
  "#268698",
  "#b45078",
  "#748747",
  "#82909a",
  "#3f8f6a",
  "#5c6fb5",
  "#a8863a",
  "#9a5aa8",
  "#2e9c8a",
  "#c05e86",
  "#6f8a35",
  "#6c7a86",
];
const GRAY = "#82909a";
const DONUT = { size: 220, inner: 0.62, outer: 0.88, padAngle: 2 };
// 扇区内的百分比标签只在 ≥3% 时画（再小就叠成一团）。
const LABEL_MIN = 0.03;

function svg(tag, attrs = {}, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs))
    node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}
const round1 = (n) => Math.round(n * 10) / 10;

// 环形图扇区路径，从 12 点方向顺时针。整圆必须拆成两段半圆并配 evenodd
// 填充（默认 nonzero 会渲染成实心圆盘，中心读数压在色块上）。
export function donutSlicePath(cx, cy, outer, inner, startAngle, endAngle) {
  const rad = (angle) => ((angle - 90) * Math.PI) / 180;
  const point = (radius, angle) => [
    round1(cx + radius * Math.cos(rad(angle))),
    round1(cy + radius * Math.sin(rad(angle))),
  ];
  const sweep = endAngle - startAngle;
  if (sweep >= 359.999) {
    const [ox1, oy1] = point(outer, 0);
    const [ox2, oy2] = point(outer, 180);
    const [ix1, iy1] = point(inner, 0);
    const [ix2, iy2] = point(inner, 180);
    return (
      `M ${ox1} ${oy1} A ${outer} ${outer} 0 1 1 ${ox2} ${oy2}` +
      ` A ${outer} ${outer} 0 1 1 ${ox1} ${oy1} Z` +
      ` M ${ix1} ${iy1} A ${inner} ${inner} 0 1 0 ${ix2} ${iy2}` +
      ` A ${inner} ${inner} 0 1 0 ${ix1} ${iy1} Z`
    );
  }
  const [ox1, oy1] = point(outer, startAngle);
  const [ox2, oy2] = point(outer, endAngle);
  const [ix2, iy2] = point(inner, endAngle);
  const [ix1, iy1] = point(inner, startAngle);
  const large = sweep > 180 ? 1 : 0;
  return (
    `M ${ox1} ${oy1} A ${outer} ${outer} 0 ${large} 1 ${ox2} ${oy2}` +
    ` L ${ix2} ${iy2} A ${inner} ${inner} 0 ${large} 0 ${ix1} ${iy1} Z`
  );
}

// 颜色分配：列表原序、跳过全零行、同名只占一号——保证环形图与趋势图同一模型同色。
export function colorMap(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!(Number(row?.tokens) > 0) || map.has(row.name)) continue;
    map.set(row.name, COLORS[map.size % COLORS.length]);
  }
  return map;
}

// 环形图扇区视图：占比低于阈值的小项合并为一条「其他（N 项）」（语义对齐
// Agent2API 上游的 DONUT_THRESHOLDS/DEFAULT_DONUT_SETTINGS，默认 1%）；
// 右侧图例仍渲染全量条目，总量与各项占比不受聚合影响。
export function donutSlices(rows, threshold = 0.01) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r.tokens > 0);
  const total = list.reduce((sum, r) => sum + r.tokens, 0);
  if (!list.length || !total) return { slices: [], total: 0 };
  const slices = list
    .filter((r) => r.tokens / total >= threshold)
    .map((r) => ({ name: r.name, tokens: r.tokens, share: r.tokens / total }));
  const small = list.filter((r) => r.tokens / total < threshold);
  if (small.length) {
    const tokens = small.reduce((sum, r) => sum + r.tokens, 0);
    slices.push({
      name: `其他（${small.length} 项）`,
      tokens,
      share: tokens / total,
      other: true,
    });
  }
  return { slices, total };
}

function donut(host, rows, colors, { display = (name) => name, empty, clickable, threshold = 0.01 } = {}) {
  host.replaceChildren();
  const legendRows = (rows || []).filter((r) => r.tokens > 0);
  const { slices, total } = donutSlices(rows, threshold);
  if (!legendRows.length) {
    host.append(element("p", empty, "empty"));
    return;
  }
  const { size, inner, outer } = DONUT;
  const cx = size / 2;
  const cy = size / 2;
  const outerR = (size / 2) * outer;
  const innerR = (size / 2) * inner;
  const chart = svg("svg", {
    viewBox: `0 0 ${size} ${size}`,
    class: "donut-chart",
    role: "img",
    "aria-label": `${display(legendRows[0].name)} 等 ${legendRows.length} 项的用量环形图，共 ${exact(total)} Token`,
  });
  let angle = 0;
  const legend = element("div", undefined, "donut-legend");
  for (const row of legendRows) {
    const share = row.tokens / total;
    const item = element(
      "button",
      undefined,
      "donut-item" + (clickable ? " clickable" : ""),
    );
    item.type = "button";
    const dot = element("i");
    dot.style.backgroundColor = colors.get(row.name) || GRAY;
    const name = element("span", display(row.name), "donut-name");
    name.title = display(row.name);
    const tokens = element("b", format(row.tokens));
    tokens.title = `${exact(row.tokens)} Token`;
    item.append(dot, name, tokens, element("small", percent(share)));
    if (clickable) item.onclick = () => clickable(row.name);
    legend.append(item);
  }
  for (const slice of slices) {
    const sweep = slice.share * 360;
    // 间隙从两端各让出半个，但不超过本段自身的四分之一：占比极小的段不至于被吃没。
    const gap = slices.length > 1 ? Math.min(DONUT.padAngle / 2, sweep / 4) : 0;
    const start = angle + gap;
    const end = angle + sweep - gap;
    angle += sweep;
    const fill = slice.other ? GRAY : (colors.get(slice.name) || GRAY);
    const path = svg("path", {
      d: donutSlicePath(cx, cy, outerR, innerR, start, end),
      fill,
      "fill-rule": "evenodd",
    });
    path.append(
      svg(
        "title",
        {},
        `${display(slice.name)} · ${exact(slice.tokens)} Token（${percent(slice.share)}）`,
      ),
    );
    chart.append(path);
    if (slice.share >= LABEL_MIN) {
      const mid = ((start + end) / 2 - 90) * (Math.PI / 180);
      const r = (outerR + innerR) / 2;
      chart.append(
        svg(
          "text",
          {
            x: round1(cx + r * Math.cos(mid)),
            y: round1(cy + r * Math.sin(mid) + 3),
            "text-anchor": "middle",
            class: "donut-percent",
          },
          `${Math.round(slice.share * 100)}%`,
        ),
      );
    }
  }
  chart.append(
    svg("text", { x: cx, y: cy - 4, "text-anchor": "middle", class: "donut-total" }, format(total)),
    svg("text", { x: cx, y: cy + 16, "text-anchor": "middle", class: "donut-total-sub" }, "总 Token"),
  );
  host.append(chart, legend);
}

const RANGES = [
  ["today", "今日"],
  ["7", "近 7 天"],
  ["30", "近 30 天"],
  ["90", "近 90 天"],
];
const FIELD_LABELS = {
  input: "输入",
  output: "输出",
  cache_read: "缓存读取",
  cache_write: "缓存写入",
  reasoning: "推理",
};
const rangeLabel = () => RANGES.find(([key]) => key === state.range)?.[1] || state.range;

let state = { client: "all", range: "30", includeCache: true, trendModel: "" };
let latest = null;
let signature = "";
let summary = null;
let colors = new Map();

function renderCards(current) {
  const empty = !current.snapshot;
  const lastActive = [...summary.days]
    .reverse()
    .find((d) => d.known && d.total > 0);
  $("report-total").textContent = empty ? "—" : format(summary.total);
  $("report-total").title = empty ? "" : `${exact(summary.total)} Token`;
  $("report-total-note").textContent = empty
    ? "等待本机读取"
    : `${rangeLabel()}累计`;
  $("report-daily-avg").textContent = empty ? "—" : format(summary.dailyAvg);
  $("report-daily-avg-note").textContent = empty
    ? ""
    : `按 ${summary.range} 天均摊`;
  $("report-active").textContent = empty ? "—" : `${summary.activeDays} 天`;
  $("report-active-note").textContent = empty
    ? ""
    : `${summary.range} 天中有记录`;
  $("report-streak").textContent = empty ? "—" : `${summary.streak} 天`;
  $("report-streak-note").textContent = empty
    ? ""
    : summary.streak
      ? `截至 ${lastActive.date}`
      : "暂无连续记录";
  const top = summary.models[0];
  $("report-top").textContent = empty || !top ? "—" : top.name;
  $("report-top").title = empty || !top ? "" : top.name;
  $("report-top-note").textContent = empty
    ? ""
    : top
      ? `${percent(top.share)} · ${format(top.tokens)} Token`
      : "当前范围无用量";
}

function renderDonuts() {
  donut($("report-model-donut"), summary.models, colors, {
    empty: "当前范围暂无模型用量。",
    clickable: setTrendModel,
  });
  donut($("report-tool-donut"), summary.tools, colorMap(summary.tools), {
    display: (name) => CLIENTS[name] || name,
    empty: "当前范围暂无工具用量。",
  });
}

function renderTable() {
  const body = $("report-models");
  body.replaceChildren();
  const rows = summary.breakdown;
  if (!rows.length) {
    const row = element("tr"),
      cell = element("td", "当前范围未发现模型记录。", "empty");
    cell.colSpan = 5;
    row.append(cell);
    body.append(row);
    return;
  }
  for (const m of rows) {
    const share = summary.total ? m.tokens / summary.total : 0;
    const row = element(
      "tr",
      undefined,
      state.trendModel === m.name ? "selected" : "",
    );
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute(
      "aria-label",
      `查看 ${m.name} 的每日用量趋势`,
    );
    const tokens = element("td", format(m.tokens));
    tokens.title = `${exact(m.tokens)} Token`;
    const avg = element("td", format(Math.round(m.tokens / m.activeDays)));
    avg.title = `${exact(m.tokens)} Token / ${m.activeDays} 天有记录`;
    row.append(
      element("td", m.name),
      tokens,
      element("td", percent(share)),
      avg,
      element("td", m.last || "—"),
    );
    row.title = FIELDS.map(
      (f) => `${FIELD_LABELS[f]} ${exact(m.fields[f])}`,
    ).join(" · ");
    const toggle = () => setTrendModel(state.trendModel === m.name ? "" : m.name);
    row.onclick = toggle;
    row.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    };
    body.append(row);
  }
}

function refreshTrend() {
  $("report-trend-subtitle").textContent = `${state.trendModel || "全部模型"} · ${rangeLabel()}${
    state.client === "all" ? "" : ` · ${CLIENTS[state.client] || state.client}`
  }`;
  dailyChart(summary, "model", null, {
    host: "report-trend",
    legendHost: "report-trend-legend",
    colorFor: (name) => colors.get(name),
    filter: state.trendModel,
  });
}

function setTrendModel(name) {
  state.trendModel = name;
  renderTable();
  refreshTrend();
}

function invalidate() {
  signature = "";
  renderReport(latest);
}

export function renderReport(current) {
  if (!current || document.getElementById("report-view")?.hidden) return;
  latest = current;
  const key = JSON.stringify([
    current.snapshot?.captured_at,
    current.lastCollectedAt,
    state,
    todayISO(),
  ]);
  if (key === signature) return;
  signature = key;
  summary = reportSummary(current.snapshot, {
    client: state.client,
    range: state.range,
    includeCache: state.includeCache,
  });
  colors = colorMap(summary.models);
  renderCards(current);
  renderDonuts();
  renderTable();
  refreshTrend();
  $("report-cache-rate").textContent =
    summary.cacheRatio === null
      ? "—"
      : percent(summary.cacheRatio);
}

// 页内筛选绑定；由 app.js 在 DOM 就绪后调用一次。
export function initReportControls() {
  const select = $("report-client");
  for (const [id, name] of Object.entries(CLIENTS)) {
    const option = element("option", name);
    option.value = id;
    select.append(option);
  }
  select.onchange = () => {
    state.client = select.value;
    invalidate();
  };
  const buttons = [...document.querySelectorAll("[data-report-range]")];
  for (const button of buttons) {
    button.onclick = () => {
      state.range = button.dataset.reportRange;
      for (const b of buttons)
        b.setAttribute("aria-pressed", String(b === button));
      invalidate();
    };
  }
  $("report-cache").onchange = (event) => {
    state.includeCache = event.target.checked;
    invalidate();
  };
}
