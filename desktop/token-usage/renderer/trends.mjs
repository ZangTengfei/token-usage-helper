import { CLIENTS } from "./analytics.mjs";

const colors = [
  "#198664",
  "#3576b7",
  "#ce7a26",
  "#8266b4",
  "#268698",
  "#b45078",
  "#748747",
  "#82909a",
];
const short = new Intl.NumberFormat("zh-CN", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const left = 63,
  right = 740,
  top = 28,
  bottom = 183;
function svg(tag, attrs = {}, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs))
    node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}
function chart(host, name) {
  const root = svg("svg", {
    viewBox: "0 0 800 217",
    role: "group",
    "aria-label": name,
  });
  host.replaceChildren(root);
  return root;
}
function axis(root, max) {
  for (let i = 0; i <= 4; i++) {
    const y = bottom - (i * (bottom - top)) / 4;
    root.append(
      svg("line", {
        x1: left,
        x2: right,
        y1: y,
        y2: y,
        stroke: "#dfe6e3",
        "stroke-dasharray": "3 4",
      }),
    );
    label(
      root,
      left - 8,
      y + 4,
      short.format((max * i) / 4),
      "end",
    );
  }
}
function label(root, x, y, text, anchor = "middle") {
  root.append(
    svg(
      "text",
      { x, y, "text-anchor": anchor, fill: "#53645f", "font-size": 12 },
      text,
    ),
  );
}
function pointInfo(node, text) {
  node.setAttribute("aria-label", text);
  node.append(svg("title", {}, text));
}
function legend(host, names) {
  host.replaceChildren(
    ...names.map(([name, color]) => {
      const item = document.createElement("span"),
        dot = document.createElement("i");
      dot.style.backgroundColor = color;
      item.append(dot, document.createTextNode(name));
      return item;
    }),
  );
}
// 柱顶标注三级降级（Agent2API 报表 trend 同款语义）：
// 柱多且窄时横排放不下——先换竖排，再挤就只标峰值。
export function valueLabelMode(dayCount) {
  if (!(dayCount > 0)) return "none";
  if (dayCount <= 12) return "inline";
  if (dayCount <= 30) return "vertical";
  return "peak";
}

// 堆叠柱状图。options 可省略（总览页用法）；报表页通过 options 传宿主容器、
// 按名取色、单模型筛选与柱顶标注（valueLabels）。selectDay 不传时柱子只作展示、不可点。
export function dailyChart(report, dimension, selectDay, options = {}) {
  const host =
    typeof options.host === "string"
      ? document.getElementById(options.host)
      : (options.host ?? document.getElementById("daily-stack"));
  const legendHost =
    typeof options.legendHost === "string"
      ? document.getElementById(options.legendHost)
      : (options.legendHost ?? document.getElementById("daily-stack-legend"));
  const colorFor = options.colorFor;
  const filter = options.filter || "";
  const key = dimension === "model" ? "models" : "tools";
  let series = report[key].filter((r) => r.tokens > 0);
  if (filter) series = series.filter((r) => r.name === filter);
  const named = series.slice(0, !filter && series.length > 8 ? 7 : 8);
  const display = (name) =>
    key === "tools" ? CLIENTS[name] || name : name;
  const names = named.map((r) => display(r.name));
  if (!filter && series.length > 8) names.push("其他");
  const colorOf = (name, index) =>
    name === "其他"
      ? "#82909a"
      : colorFor
        ? colorFor(name) || "#82909a"
        : colors[index];
  legend(
    legendHost,
    names.map((n, i) => [n, colorOf(n, i)]),
  );
  if (!series.length) {
    host.textContent = filter ? "当前范围该模型暂无用量。" : "当前范围暂无用量。";
    return;
  }
  const root = chart(host, "每日 Token 用量");
  const indexes = new Map(named.map((r, i) => [r.name, i]));
  // 其他桶只在未筛选且超出 8 个系列时存在；筛选时非目标模型直接跳过。
  const otherAt = !filter && series.length > 8 ? names.length - 1 : -1;
  const perDay = report.days.map((day) => {
    const values = names.map(() => 0);
    for (const row of day[key]) {
      if (!row.tokens) continue;
      const at = indexes.get(row.name);
      if (at === undefined) {
        if (otherAt >= 0) values[otherAt] += row.tokens;
        continue;
      }
      values[at] += row.tokens;
    }
    return values;
  });
  const max = Math.max(...perDay.map((v) => v.reduce((a, b) => a + b, 0)));
  axis(root, max);
  const step = (right - left) / report.days.length;
  const barWidth = Math.min(44, step * 0.72);
  const labelMode = options.valueLabels ? valueLabelMode(report.days.length) : "none";
  const sums = perDay.map((v) => v.reduce((a, b) => a + b, 0));
  const peakIndex = sums.reduce(
    (best, sum, i) => (sum > (sums[best] || 0) ? i : best),
    0,
  );
  report.days.forEach((day, i) => {
    const values = perDay[i];
    const x = left + (i + 0.5) * step;
    let y = bottom;
    const group = svg("g", selectDay ? { tabindex: 0, role: "button" } : {});
    pointInfo(
      group,
      [
        day.date,
        day.known ? day.total.toLocaleString() + " Token" : "无记录",
        ...values.flatMap((n, j) =>
          n ? [names[j] + " " + n.toLocaleString()] : [],
        ),
      ].join(" · "),
    );
    group.append(
      svg("rect", {
        x: x - step / 2,
        y: top,
        width: step,
        height: bottom - top,
        fill: "transparent",
      }),
    );
    values.forEach((n, j) => {
      if (!n) return;
      const h = ((bottom - top) * n) / max;
      y -= h;
      group.append(
        svg("rect", {
          x: x - barWidth / 2,
          y,
          width: barWidth,
          height: h,
          rx: 2,
          fill: colorOf(names[j], j),
        }),
      );
    });
    // 柱顶标注：横排/竖排/只标峰值（三级降级），零值柱不标。
    const sum = sums[i];
    if (labelMode !== "none" && sum > 0) {
      const text = short.format(sum);
      if (labelMode === "inline" || (labelMode === "peak" && i === peakIndex)) {
        group.append(
          svg(
            "text",
            {
              x,
              y: y - 4,
              "text-anchor": "middle",
              fill: "#53645f",
              "font-size": 11,
              class: "trend-value-label",
            },
            text,
          ),
        );
      } else if (labelMode === "vertical") {
        group.append(
          svg(
            "text",
            {
              x,
              y: y - 4,
              "text-anchor": "middle",
              fill: "#53645f",
              "font-size": 10,
              class: "trend-value-label",
              transform: `rotate(-90 ${x} ${y - 4})`,
            },
            text,
          ),
        );
      }
    }
    if (selectDay) {
      group.onclick = () => selectDay(day.date);
      group.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          selectDay(day.date);
        }
      };
    }
    root.append(group);
    if (
      i === report.days.length - 1 ||
      (i % Math.ceil(report.days.length / 6) === 0 &&
        report.days.length - 1 - i >= Math.ceil(report.days.length / 12))
    )
      label(root, x, bottom + 22, day.date.slice(5));
  });
}
