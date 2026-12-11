// 用量报表页。版式与环形图几何迁移自 Agent2API 的报表实现：
// 手写 SVG、零图表库，满足 CSP script-src 'self'。
// 纯函数（donutSlicePath/colorMap）可被 node --test 直接导入；DOM 绑定集中在 initReportControls。
import { CLIENTS, FIELDS, todayISO, reportSummary, hourlyReport, heatCells, dashboard } from "./analytics.mjs";
import { dailyChart } from "./trends.mjs";
import { enhanceSelect } from "./select.mjs";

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
  chart.append(
    svg("circle", {
      cx,
      cy,
      r: round1((outerR + innerR) / 2),
      fill: "none",
      stroke: "#f2f5f3",
      "stroke-width": round1(outerR - innerR),
    }),
  );
  let angle = 0;
  const legend = element("div", undefined, "donut-legend");
  // hover 高亮（recharts 同款：悬停项保持原色、其余变暗），扇区与图例联动。
  const sliceNodes = new Map();
  const highlight = (name) => {
    for (const [key, node] of sliceNodes)
      node.setAttribute("fill-opacity", !name || key === name ? "1" : "0.28");
  };
  const highlightReset = () => highlight("");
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
    item.onmouseenter = () => highlight(row.name);
    item.onmouseleave = highlightReset;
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
      stroke: "#ffffff",
      "stroke-width": 1.5,
    });
    path.append(
      svg(
        "title",
        {},
        `${display(slice.name)} · ${exact(slice.tokens)} Token（${percent(slice.share)}）`,
      ),
    );
    // 「其他」聚合扇区在图例中没有对应行，不参与 hover 联动。
    if (!slice.other) {
      sliceNodes.set(slice.name, path);
      path.onmouseenter = () => highlight(slice.name);
      path.onmouseleave = highlightReset;
    }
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
    const nameCell = element("td");
    const nameWrap = element("span", undefined, "report-model-cell");
    const dot = element("i", undefined, "report-model-dot");
    dot.style.backgroundColor = colors.get(m.name) || GRAY;
    nameWrap.append(dot, document.createTextNode(m.name));
    nameCell.append(nameWrap);
    const tokens = element("td", format(m.tokens));
    tokens.title = `${exact(m.tokens)} Token`;
    const avg = element("td", format(Math.round(m.tokens / m.activeDays)));
    avg.title = `${exact(m.tokens)} Token / ${m.activeDays} 天有记录`;
    row.append(
      nameCell,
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
    valueLabels: true,
  });
}

// 近 24 小时双轴折线（几何迁移自 Agent2API 报表 trend 版式）：
// 左轴缓存占比（蓝线，0–100%），右轴 Token（琥珀线），横轴北京时间整点。
const HOURLY_LEFT = 63;
const HOURLY_RIGHT = 737;
const HOURLY_TOP = 28;
const HOURLY_BOTTOM = 183;
const STEP_LADDER = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

// 纵轴上限向下/向上取好读刻度（先选步长再乘 4 段），避免最高点贴顶与标签重影。
export function axisMax(peak) {
  if (!(peak > 0)) return 4;
  const raw = peak / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / pow;
  const step = STEP_LADDER.find((item) => item >= norm - 1e-9) ?? 10;
  return step * pow * 4;
}

// 点标注抽稀：24 个整点全标会连成一片数字，按容器宽度取步长；
// 首末两个有数据的点无论如何都标（Agent2API renderPointLabel 同款语义）。
export function pointLabelStride(count, width) {
  if (count <= 1) return 1;
  const minGap = 44;
  return Math.max(1, Math.ceil((count * minGap) / Math.max(width, minGap)));
}
export function pointLabelIndexes(slots, width) {
  const count = slots.length;
  if (!count) return [];
  const step = width / Math.max(count - 1, 1);
  const minGap = 50;
  const stride = pointLabelStride(count, width);
  const indexes = new Set();
  slots.forEach((slot, i) => {
    if (slot.tokens > 0 && i % stride === 0) indexes.add(i);
  });
  const dataIndexes = slots
    .map((s, i) => (s.tokens > 0 ? i : -1))
    .filter((i) => i >= 0);
  if (!dataIndexes.length) return [];
  indexes.add(dataIndexes[0]);
  indexes.add(dataIndexes[dataIndexes.length - 1]);
  const first = dataIndexes[0];
  const last = dataIndexes[dataIndexes.length - 1];
  // 相邻标注至少拉开 minGap 像素，首末两点无论如何都标；末点挤掉前一个普通标注。
  const kept = [first];
  for (const i of [...indexes].sort((a, b) => a - b)) {
    if (i <= first || i === last) continue;
    if ((i - kept[kept.length - 1]) * step >= minGap) kept.push(i);
  }
  if (last !== first) {
    if (kept.length > 1 && (last - kept[kept.length - 1]) * step < minGap)
      kept.pop();
    kept.push(last);
  }
  return kept;
}

export function hourlyChart(host, slots) {
  const root = svg("svg", {
    viewBox: "0 0 800 217",
    role: "img",
    "aria-label": "近 24 小时用量趋势",
  });
  host.replaceChildren(root);
  const maxTokens = axisMax(Math.max(1, ...slots.map((s) => s.tokens)));
  for (let i = 0; i <= 4; i++) {
    const y = HOURLY_BOTTOM - (i * (HOURLY_BOTTOM - HOURLY_TOP)) / 4;
    root.append(
      svg("line", {
        x1: HOURLY_LEFT,
        x2: HOURLY_RIGHT,
        y1: y,
        y2: y,
        stroke: i === 0 ? "#d2dcd8" : "#e8eeeb",
        ...(i === 0 ? {} : { "stroke-dasharray": "3 4" }),
      }),
      svg(
        "text",
        { x: HOURLY_LEFT - 8, y: y + 4, "text-anchor": "end", fill: "#2f6ea8", "font-size": 11 },
        `${i * 25}%`,
      ),
      svg(
        "text",
        { x: HOURLY_RIGHT + 8, y: y + 4, fill: "#b3671c", "font-size": 11 },
        format((maxTokens * i) / 4),
      ),
    );
  }
  const step = (HOURLY_RIGHT - HOURLY_LEFT) / (slots.length - 1);
  const x = (i) => HOURLY_LEFT + i * step;
  const tokenY = (tokens) => HOURLY_BOTTOM - ((HOURLY_BOTTOM - HOURLY_TOP) * tokens) / maxTokens;
  const shareY = (share) => HOURLY_BOTTOM - (HOURLY_BOTTOM - HOURLY_TOP) * share;
  // 横轴标签：0/6/12/18/23 五个整点
  for (const i of [0, 6, 12, 18, 23]) {
    root.append(
      svg(
        "text",
        { x: x(i), y: HOURLY_BOTTOM + 22, "text-anchor": "middle", fill: "#53645f", "font-size": 12 },
        slots[i].label,
      ),
    );
  }
  const points = (getter) =>
    slots
      .map((slot, i) => (getter(slot) === null ? null : `${x(i)},${getter(slot)}`))
      .filter(Boolean)
      .join(" ");
  // 缓存占比折线：无用量的小时没有命中率，断线处理
  const sharePoints = [];
  slots.forEach((slot, i) => {
    if (slot.cacheShare !== null) sharePoints.push(`${x(i)},${shareY(slot.cacheShare)}`);
  });
  if (sharePoints.length > 1)
    root.append(
      svg("polyline", {
        points: sharePoints.join(" "),
        fill: "none",
        stroke: "#3576b7",
        "stroke-width": 2,
        "stroke-linejoin": "round",
      }),
    );
  if (slots.some((s) => s.tokens > 0))
    root.append(
      svg("polyline", {
        points: points((s) => tokenY(s.tokens)),
        fill: "none",
        stroke: "#ce7a26",
        "stroke-width": 2,
        "stroke-linejoin": "round",
      }),
    );
  slots.forEach((slot, i) => {
    const info = [
      slot.label,
      `${slot.tokens.toLocaleString()} Token`,
      slot.cacheShare === null ? "" : `缓存占比 ${Math.round(slot.cacheShare * 100)}%`,
      slot.clients.length ? `工具 ${slot.clients.join("、")}` : "",
      slot.models.length ? `模型 ${slot.models.join("、")}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const hit = svg("circle", {
      cx: x(i),
      cy: HOURLY_BOTTOM,
      r: 14,
      fill: "transparent",
    });
    hit.setAttribute("aria-label", info);
    hit.append(svg("title", {}, info));
    root.append(hit);
    if (slot.cacheShare !== null)
      root.append(
        svg("circle", {
          cx: x(i),
          cy: shareY(slot.cacheShare),
          r: 3.5,
          fill: "#3576b7",
          stroke: "#ffffff",
          "stroke-width": 1.5,
        }),
      );
    if (slot.tokens)
      root.append(
        svg("circle", {
          cx: x(i),
          cy: tokenY(slot.tokens),
          r: 3.5,
          fill: "#ce7a26",
          stroke: "#ffffff",
          "stroke-width": 1.5,
        }),
      );
  });
  // 点标注：Token 标点上方、缓存占比标点下方；首末点向内锚定，不探出绘图区。
  const labels = pointLabelIndexes(slots, HOURLY_RIGHT - HOURLY_LEFT);
  const firstData = labels[0];
  const lastData = labels[labels.length - 1];
  for (const i of labels) {
    const slot = slots[i];
    const anchor = i === firstData ? "start" : i === lastData ? "end" : "middle";
    const attrs = {
      "text-anchor": anchor,
      class: "hourly-point-label",
      fill: "#53645f",
    };
    root.append(
      svg(
        "text",
        { ...attrs, x: x(i), y: tokenY(slot.tokens) - 8 },
        format(slot.tokens),
      ),
    );
    if (slot.cacheShare !== null)
      root.append(
        svg(
          "text",
          { ...attrs, x: x(i), y: shareY(slot.cacheShare) + 16 },
          `${Math.round(slot.cacheShare * 100)}%`,
        ),
      );
  }
}

// 活跃热力图：与总览页同一份样式类与 level 分档；固定 90 天窗口、不随报表
// 档位变化（Agent2API 的热力图也固定 365 天），但跟随工具筛选与缓存口径。
// 365 天版需要更长的数据留存，本项目快照只有 90 天，按用户拍板直接用 90 天窗口。
function renderHeatmap(current) {
  const days = dashboard(current.snapshot, {
    client: state.client,
    range: 90,
    includeCache: state.includeCache,
  }).days;
  const cells = heatCells(days),
    weeks = cells.length / 7,
    grid = $("report-heat"),
    months = $("report-heat-months");
  grid.replaceChildren();
  months.replaceChildren();
  grid.style.gridTemplateColumns = `repeat(${weeks},minmax(0,1fr))`;
  months.style.gridTemplateColumns = `repeat(${weeks},minmax(0,1fr))`;
  let month = "";
  for (let w = 0; w < weeks; w++) {
    const first = cells.slice(w * 7, w * 7 + 7).find(Boolean);
    const next = first?.date.slice(0, 7) || "";
    months.append(
      element("span", next !== month ? `${Number(next.slice(5))}月` : ""),
    );
    month = next;
  }
  grid.replaceChildren();
  for (const d of cells) {
    if (!d) {
      const blank = element("span", undefined, "heat-blank");
      blank.setAttribute("aria-hidden", "true");
      grid.append(blank);
      continue;
    }
    const cell = element(
      "button",
      undefined,
      d.level === -1 ? "unknown" : d.level === 0 ? "zero" : `level-${d.level}`,
    );
    cell.type = "button";
    cell.disabled = true;
    cell.tabIndex = -1;
    cell.dataset.date = d.date;
    const description = `${d.date}，${d.known ? exact(d.total) + " Token" : "未发现记录"}`;
    cell.title = description;
    cell.setAttribute("aria-label", description);
    grid.append(cell);
  }
  $("report-heat-subtitle").textContent = `${days[0].date} — ${days[days.length - 1].date} · 北京时间`;
}

function renderHourly(current) {
  const hourly = hourlyReport(current.snapshot?.hours);
  $("report-hourly-empty").hidden = hourly.hasData;
  if (!hourly.hasData) {
    $("report-hourly").replaceChildren();
    $("report-hourly-legend").replaceChildren();
    return;
  }
  hourlyChart($("report-hourly"), hourly.slots);
  $("report-hourly-legend").replaceChildren(
    (() => {
      const item = element("span");
      const dot = element("i");
      dot.style.backgroundColor = "#3576b7";
      item.append(dot, document.createTextNode("缓存占比"));
      return item;
    })(),
    (() => {
      const item = element("span");
      const dot = element("i");
      dot.style.backgroundColor = "#ce7a26";
      item.append(dot, document.createTextNode("Token"));
      return item;
    })(),
  );
}

function setTrendModel(name) {
  state.trendModel = name;
  renderTable();
  refreshTrend();
}

// 缓存占比迷你趋势：多日时渲染逐日面积折线；单日（如今日档）时渲染命中比例条。
function renderCacheSparkline() {
  const host = $("report-cache-sparkline");
  host.replaceChildren();
  const days = summary.days.filter((d) => d.known);
  const points = days
    .map((d) => d.cacheRatio)
    .filter((r) => r !== null);
  if (points.length < 2) {
    if (summary.cacheRatio === null) return;
    const cacheSum = summary.buckets.cache_read + summary.buckets.cache_write;
    const track = element("div", undefined, "report-cache-track");
    const fill = element("div", undefined, "report-cache-fill");
    fill.style.width = `${Math.min(100, Math.round(summary.cacheRatio * 1000) / 10)}%`;
    track.append(fill);
    const meta = element(
      "span",
      `缓存 ${format(cacheSum)} · 总计 ${format(cacheSum + summary.buckets.input + summary.buckets.output + summary.buckets.reasoning)}`,
      "sparkline-note",
    );
    host.append(track, meta);
    return;
  }
  const W = 260;
  const H = 56;
  const minR = Math.round(Math.min(...points) * 100);
  const maxR = Math.round(Math.max(...points) * 100);
  const root = svg("svg", {
    viewBox: `0 0 ${W} ${H}`,
    role: "img",
    "aria-label": `缓存占比逐日趋势，区间 ${minR}% 至 ${maxR}%`,
  });
  const step = (W - 12) / (days.length - 1 || 1);
  const coords = [];
  days.forEach((d, i) => {
    if (d.cacheRatio === null) return;
    coords.push([round1(6 + i * step), round1(H - 6 - (H - 12) * d.cacheRatio)]);
  });
  const first = coords[0];
  const last = coords[coords.length - 1];
  const area = `M ${first[0]} ${H - 4} L ${coords.map(([px, py]) => `${px} ${py}`).join(" L ")} L ${last[0]} ${H - 4} Z`;
  root.append(
    svg("path", { d: area, fill: "#3576b718" }),
    svg("polyline", {
      points: coords.map(([px, py]) => `${px},${py}`).join(" "),
      fill: "none",
      stroke: "#3576b7",
      "stroke-width": 1.8,
      "stroke-linejoin": "round",
    }),
    svg("circle", { cx: last[0], cy: last[1], r: 3, fill: "#3576b7", stroke: "#ffffff", "stroke-width": 1.2 }),
  );
  host.append(
    root,
    element(
      "span",
      `${rangeLabel()}逐日波动 · ${minR === maxR ? `${maxR}%` : `${minR}%–${maxR}%`}`,
      "sparkline-note",
    ),
  );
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
  renderHeatmap(current);
  renderTable();
  refreshTrend();
  renderHourly(current);
  $("report-cache-rate").textContent =
    summary.cacheRatio === null
      ? "—"
      : percent(summary.cacheRatio);
  renderCacheSparkline();
}

// 页内筛选绑定；由 app.js 在 DOM 就绪后调用一次。返回增强下拉句柄供切页统一收起。
export function initReportControls() {
  const select = $("report-client");
  for (const [id, name] of Object.entries(CLIENTS)) {
    const option = element("option", name);
    option.value = id;
    select.append(option);
  }
  const selectControl = enhanceSelect(select);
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
  return selectControl;
}
