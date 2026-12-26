import { CLIENTS } from "./analytics.mjs";
import { cssVar, isDarkTheme } from "./theme.mjs";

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
const darkColors = [
  "#2ec486",
  "#5ba3f0",
  "#f09a4a",
  "#a78bfa",
  "#38bfd1",
  "#e879a0",
  "#9bc058",
  "#94a8b3",
];
const short = new Intl.NumberFormat("zh-CN", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const exact = (n) => new Intl.NumberFormat("zh-CN").format(n);
const STEP_LADDER = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
function niceAxisMax(peak) {
  if (!(peak > 0)) return 4;
  const raw = peak / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / pow;
  const step = STEP_LADDER.find((item) => item >= norm - 1e-9) ?? 10;
  return step * pow * 4;
}
const left = 63,
  top = 28,
  bottom = 183;
function svg(tag, attrs = {}, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs))
    node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}
function chart(host, name, width) {
  const root = svg("svg", {
    viewBox: `0 0 ${width} 217`,
    role: "group",
    "aria-label": name,
  });
  host.replaceChildren(root);
  return root;
}
function axis(root, max, right) {
  const gridStroke = cssVar("--chart-grid", "#dfe6e3");
  for (let i = 0; i <= 4; i++) {
    const y = bottom - (i * (bottom - top)) / 4;
    root.append(
      svg("line", {
        x1: left,
        x2: right,
        y1: y,
        y2: y,
        stroke: gridStroke,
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
      {
        x,
        y,
        "text-anchor": anchor,
        fill: cssVar("--chart-axis-text", "#53645f"),
        "font-size": 12,
      },
      text,
    ),
  );
}
function pointInfo(node, text, nativeTitle) {
  node.setAttribute("aria-label", text);
  if (nativeTitle) node.append(svg("title", {}, text));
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
// 柱顶标注降级：≤7 天在柱顶水平标注，>7 天仅标峰值柱，彻底告别杂乱竖排标签。
export function valueLabelMode(dayCount) {
  if (!(dayCount > 0)) return "none";
  if (dayCount <= 7) return "inline";
  return "peak";
}

function showTooltip(tip, host, svgX, svgY, htmlBuilder) {
  if (!tip) return;
  tip.replaceChildren(...htmlBuilder());
  tip.hidden = false;
  const width = host.querySelector("svg").viewBox.baseVal.width;
  const half = tip.offsetWidth / 2;
  tip.style.left = `${Math.max(half, Math.min(host.clientWidth - half, svgX / width * host.clientWidth))}px`;
  tip.style.top = `${Math.max(8, Math.round((svgY / 217) * (host.clientHeight || 200)) - 10)}px`;

}

function hideTooltip(tip) {
  if (tip) tip.hidden = true;
}

// 堆叠柱状图。options 可省略（总览页用法）；报表页通过 options 传宿主容器、
// 按名取色、单模型筛选、柱顶标注（valueLabels）与悬浮 Tooltip（tooltipHost）。
export function dailyChart(report, dimension, selectDay, options = {}) {
  const host =
    typeof options.host === "string"
      ? document.getElementById(options.host)
      : (options.host ?? document.getElementById("daily-stack"));
  const legendHost =
    typeof options.legendHost === "string"
      ? document.getElementById(options.legendHost)
      : (options.legendHost ?? document.getElementById("daily-stack-legend"));
  const tipHost =
    typeof options.tooltipHost === "string"
      ? document.getElementById(options.tooltipHost)
      : options.tooltipHost;
  hideTooltip(tipHost);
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
  const activeColors = isDarkTheme() ? darkColors : colors;
  const otherColor = cssVar("--chart-other", "#82909a");
  const colorOf = (name, index) =>
    name === "其他"
      ? otherColor
      : colorFor
        ? colorFor(named[index].name) || activeColors[index]
        : activeColors[index];
  legend(
    legendHost,
    names.map((n, i) => [n, colorOf(n, i)]),
  );
  if (!series.length) {
    host.textContent = filter ? "当前范围该模型暂无用量。" : "当前范围暂无用量。";
    return;
  }
  const width = options.shape ? Math.max(360, host.clientWidth) : 800;
  const right = options.shape ? width - 32 : 740;
  const root = chart(host, "每日 Token 用量", width);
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
  if (options.shape && report.days.length === 1) {
    // 单日没有跨日趋势，按同一比例尺横向比较各系列。
    legendHost.replaceChildren();
    const max = Math.max(...perDay[0]);
    const rows = names.map((name, index) => {
      const row = document.createElement("div");
      row.className = "day-compare";
      const label = document.createElement("span");
      label.textContent = name;
      const track = document.createElement("div");
      const fill = document.createElement("i");
      fill.style.width = `${100 * perDay[0][index] / max}%`;
      fill.style.background = colorOf(name, index);
      track.append(fill);
      const value = document.createElement("b");
      value.textContent = exact(perDay[0][index]);
      row.append(label, track, value);
      return row;
    });
    host.replaceChildren(...rows);
    return;
  }
  const line = options.shape === "line";
  const rawMax = Math.max(...perDay.map(v => line ? Math.max(...v) : v.reduce((a,b) => a+b, 0)));
  const max = options.valueLabels ? niceAxisMax(rawMax * 1.08) : rawMax;
  axis(root, max, right);
  const step = (right - left) / report.days.length;
  const barWidth = Math.min(48, step * 0.72);
  const labelMode = options.valueLabels ? valueLabelMode(report.days.length) : "none";
  const sums = perDay.map((v) => v.reduce((a, b) => a + b, 0));
  const peakIndex = sums.reduce(
    (best, sum, i) => (sum > (sums[best] || 0) ? i : best),
    0,
  );
  const ordinate = n => bottom - (bottom - top) * n / max;
  if (line) {
    names.forEach((name, j) => {
      let path = "";
      const color = colorOf(name, j);
      perDay.forEach((values, i) => {
        if (!report.days[i].known) return;
        const x = left + (i + 0.5) * step;
        const y = ordinate(values[j]);
        path += `${i && report.days[i-1].known ? "L" : "M"}${x},${y} `;
        root.append(svg("circle", { cx: x, cy: y, r: step < 12 ? 1.8 : 3, fill: color }));
      });
      root.append(svg("path", { d: path, stroke: color, "stroke-width": 2,
        "stroke-linejoin": "round", fill: "none", class: "daily-line" }));
    });
  }
  if (options.mean > 0 && (!line || names.length === 1)) {
    const y = ordinate(options.mean);
    root.append(svg("line", { x1: left, x2: right, y1: y, y2: y,
      stroke: cssVar("--chart-mean-line", "#70837c"), "stroke-dasharray": "5 4" }));
    label(root, right + 3, y + 4, "均", "start");
  }
  const dayGroups = [];
  const highlightDay = (activeIdx) => {
    dayGroups.forEach((g, idx) => {
      g.style.opacity = activeIdx < 0 || idx === activeIdx ? "1" : "0.42";
    });
  };
  report.days.forEach((day, i) => {
    const values = perDay[i];
    const x = left + (i + 0.5) * step;
    let y = bottom;
    const group = svg("g", {
      class: "trend-bar-group",
      ...(selectDay ? { tabindex: 0, role: "button" } : {}),
    });
    pointInfo(
      group,
      [
        day.date,
        day.known ? sums[i].toLocaleString() + " Token" : "无记录",
        ...values.flatMap((n, j) =>
          n ? [names[j] + " " + n.toLocaleString()] : [],
        ),
      ].join(" · "),
      !tipHost,
    );
    const hoverGuide = svg("rect", {
      x: x - Math.max(barWidth / 2 + 3, step * 0.42),
      y: top,
      width: Math.min(step, Math.max(barWidth + 6, step * 0.84)),
      height: bottom - top,
      rx: 6,
      fill: cssVar("--chart-hover-bg", "#0b85520d"),
      class: "trend-hover-guide",
    });
    hoverGuide.style.opacity = "0";
    group.append(hoverGuide);
    if (report.days.length === 1) {
      group.append(
        svg("rect", {
          x: x - barWidth / 2,
          y: top,
          width: barWidth,
          height: bottom - top,
          rx: 6,
          fill: cssVar("--chart-single-bg", "#f3f7f5"),
        }),
      );
    }
    group.append(
      svg("rect", {
        x: x - step / 2,
        y: top,
        width: step,
        height: bottom - top,
        fill: "transparent",
      }),
    );
    const nonZeroIndexes = values
      .map((n, j) => (n > 0 ? j : -1))
      .filter((j) => j >= 0);
    const topSegment = nonZeroIndexes[nonZeroIndexes.length - 1];
    if (line) y = ordinate(Math.max(...values));
    else values.forEach((n, j) => {
      if (!n) return;
      const h = ((bottom - top) * n) / max;
      y -= h;
      const isTop = j === topSegment;
      group.append(
        svg("rect", {
          x: x - barWidth / 2,
          y,
          width: barWidth,
          height: h,
          rx: isTop ? Math.min(4, barWidth / 4) : 0,
          fill: colorOf(names[j], j),
        }),
      );
    });
    // 柱顶标注：≤7 天横排，>7 天仅峰值；带微胶囊底色，视觉更利落。
    const sum = sums[i];
    if (labelMode !== "none" && sum > 0 && (!line || names.length === 1)) {
      const text = short.format(sum);
      if ((labelMode === "inline" && step > 56) || i === peakIndex) {
        group.append(
          svg(
            "text",
            {
              x,
              y: Math.max(top - 6, y - 6),
              "text-anchor": "middle",
              fill: cssVar("--chart-value-text", "#31413c"),
              "font-size": 11,
              "font-weight": 600,
              class: "trend-value-label",
            },
            text,
          ),
        );
      }
    }
    if (tipHost) {
      group.onmouseenter = () => {
        highlightDay(i);
        hoverGuide.style.opacity = "1";
        showTooltip(tipHost, host, x, Math.min(y, bottom - 28), () => {
          const nodes = [];
          const head = document.createElement("div");
          head.className = "tip-title";
          head.textContent = day.date;
          const total = document.createElement("strong");
          total.className = "tip-total";
          total.textContent = day.known ? `${exact(sum)} Token` : "无记录";
          nodes.push(head, total);
          values.forEach((n, j) => {
            if (!n) return;
            const row = document.createElement("div");
            row.className = "tip-row";
            const dot = document.createElement("i");
            dot.style.backgroundColor = colorOf(names[j], j);
            const labelEl = document.createElement("span");
            labelEl.textContent = names[j];
            const valEl = document.createElement("b");
            valEl.textContent = short.format(n);
            row.append(dot, labelEl, valEl);
            nodes.push(row);
          });
          return nodes;
        });
      };
      group.onmouseleave = () => {
        highlightDay(-1);
        hoverGuide.style.opacity = "0";
        hideTooltip(tipHost);
      };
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
    dayGroups.push(group);
    root.append(group);
    if (
      i === report.days.length - 1 ||
      (i % Math.ceil(report.days.length / 6) === 0 &&
        report.days.length - 1 - i >= Math.ceil(report.days.length / 12))
    )
      label(root, x, bottom + 22, day.date.slice(5));
  });
}
