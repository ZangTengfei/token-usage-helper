import { aggregate, CLIENTS, shiftDate, todayISO } from "./analytics.mjs";
import { applyTheme, initTheme } from "./theme.mjs";

const $ = (id) => document.getElementById(id);
const compact = new Intl.NumberFormat("zh-CN", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const exact = (n) => n.toLocaleString("zh-CN") + " Token";
const dayLabel = (date) =>
  Number(date.slice(5, 7)) + " 月 " + Number(date.slice(8)) + " 日";
let state,
  days,
  selected = 6,
  group = "tools";

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const bars = Array.from({ length: 7 }, (_, i) => {
  const button = element("button");
  button.append(element("span", null, "column"), element("span"));
  button.onclick = () => {
    selected = i;
    renderDay();
  };
  $("chart").append(button);
  return button;
});

// Reuse the main window's accounting rules. Keep only seven buckets and never
// ask the collector to run when the panel opens or a filter changes.
function summarize() {
  const today = todayISO();
  const buckets = new Map(
    Array.from({ length: 7 }, (_, i) => [shiftDate(today, i - 6), []]),
  );
  for (const row of state?.snapshot?.rows || [])
    buckets.get(row.date)?.push(row);
  days = Array.from(buckets, ([date, rows]) => ({
    date,
    ...aggregate(rows, $("cache").checked),
  }));
  const max = Math.max(1, ...days.map((d) => d.total));
  const week = days.reduce((n, d) => n + d.total, 0);
  const known = days.some((d) => d.recordCount);
  $("week").textContent = known ? "合计 " + compact.format(week) : "暂无记录";
  $("week").title = known ? exact(week) : "";
  days.forEach(({ date, total, recordCount }, i) => {
    const button = bars[i],
      column = button.firstChild;
    column.style.height = recordCount
      ? Math.max(3, (total / max) * 100) + "%"
      : "0";
    column.classList.toggle("missing", !recordCount);
    button.lastChild.textContent = i === 6 ? "今天" : date.slice(8);
    button.title =
      dayLabel(date) + " · " + (recordCount ? exact(total) : "暂无记录");
    button.setAttribute("aria-label", button.title);
  });
  renderDay();
}

function entry({ name, tokens, share }) {
  const row = element("div", null, "entry");
  const label = element("div", null, "name");
  const tool = group === "tools" && Object.hasOwn(CLIENTS, name);
  if (tool) {
    const icon = element("img");
    icon.alt = "";
    icon.src = "icons/" + name + ".webp";
    label.append(icon);
  }
  label.title = tool ? CLIENTS[name] : name;
  label.append(element("span", label.title));
  const rail = element("span", null, "rail");
  const fill = element("i");
  fill.style.width = share * 100 + "%";
  rail.append(fill);
  const amount = element("span", compact.format(tokens), "tokens");
  amount.title = exact(tokens);
  const percent = share < 0.01 ? "<1%" : Math.round(share * 100) + "%";
  row.append(label, rail, amount, element("span", percent, "muted"));
  return row;
}

function renderDay() {
  const day = days[selected],
    yesterday = days[5];
  $("title").textContent =
    (selected === 6 ? "今日" : dayLabel(day.date)) + " Token";
  const amount = $("amount");
  amount.replaceChildren();
  amount.title = day.recordCount ? exact(day.total) : "";
  if (!day.recordCount) amount.textContent = "—";
  else
    for (const { type, value } of compact.formatToParts(day.total))
      amount.append(type === "compact" ? element("small", value) : value);
  amount.classList.toggle("long", amount.textContent.length > 8);
  $("comparison").textContent =
    selected === 6 && yesterday.recordCount
      ? "昨日全天 " + compact.format(yesterday.total)
      : "";
  bars.forEach((button, i) =>
    button.setAttribute("aria-pressed", i === selected),
  );
  for (const id of ["tools", "models"])
    $(id).setAttribute("aria-pressed", id === group);
  const top = day[group].filter((item) => item.tokens > 0).slice(0, 3);
  if (top.length) $("ranking").replaceChildren(...top.map(entry));
  else {
    const text = day.recordCount
      ? "当前统计范围内用量为 0"
      : !state?.snapshot
        ? "点击下方刷新，读取本机记录"
        : selected === 6
          ? "今天还没有用量记录"
          : "当天没有用量记录";
    $("ranking").replaceChildren(element("div", text, "empty"));
  }
}

function statusText(s) {
  if (s.busy)
    return s.stage === "reading"
      ? "读取中"
      : s.stage === "uploading"
        ? "同步中"
        : "处理中";
  if (
    s.uploadError?.stage === "reading" ||
    Object.entries(s.sourceStatus || {}).some(
      ([id, info]) => s.sources?.[id] && info?.state === "error",
    )
  )
    return "读取失败";
  if (s.uploadError) return "同步失败";
  if (s.credentialPending) return "等待授权";
  if (s.sourcesChanged) return "来源已变更";
  if (!s.linked) return "仅本机";
  if (!s.enabled) return "同步已暂停";
  if (s.pendingUpload) return "待上传";
  return s.lastSyncedAt ? "已同步" : "尚未同步";
}

function renderStatus() {
  if (!state) return;
  const status = statusText(state);
  const date = new Date(
    state.lastCollectedAt || state.snapshot?.captured_at || NaN,
  );
  let updated = "尚未读取";
  if (Number.isFinite(date.getTime())) {
    const iso = todayISO(date);
    updated =
      (iso === todayISO() ? "" : iso.slice(5).replace("-", "/") + " ") +
      clock.format(date) +
      " 更新";
  }
  $("status").textContent = updated + " · " + status;
  $("status").title = state.message || $("status").textContent;
  $("status").classList.toggle(
    "warn",
    status.endsWith("失败") || !!state.credentialPending,
  );
  const refresh = $("refresh");
  refresh.disabled = state.busy;
  refresh.setAttribute("aria-busy", !!state.busy);
  refresh.title = !state.linked
    ? "读取本机记录"
    : status === "同步失败"
      ? "重新同步"
      : "读取并同步";
  refresh.setAttribute("aria-label", refresh.title);
}

function message(text = "") {
  $("message").textContent = text;
  $("message").hidden = !text;
}

function receive(next) {
  applyTheme(next.theme);
  state = next;
  message();
  summarize();
  renderStatus();
}

async function act(action, value) {
  menu(false);
  message();
  try {
    const result = await window.clubUsage.action(action, value);
    if (!result.ok && !(action === "sync" && state?.uploadError))
      message(result.message);
  } catch (error) {
    message(String(error));
  }
}

function menu(show) {
  $("menu").hidden = !show;
  $("more").setAttribute("aria-expanded", show);
}

$("cache").onchange = summarize;
for (const id of ["tools", "models"])
  $(id).onclick = () => {
    group = id;
    renderDay();
  };
$("refresh").onclick = () => act("sync");
$("open").onclick = () => act("open", "overview");
$("board").onclick = () => act("open", "leaderboard");
$("settings").onclick = () => act("open", "settings");
$("quit").onclick = () => act("quit");
$("more").onclick = () => menu($("menu").hidden);
document.addEventListener("click", (event) => {
  if (!event.target.closest("#more, #menu")) menu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if ($("menu").hidden) act("tray-hide");
  else {
    menu(false);
    $("more").focus();
  }
});
window.addEventListener("blur", () => menu(false));
window.addEventListener("focus", () => {
  selected = 6;
  if (days[6].date !== todayISO()) summarize();
  else renderDay();
  renderStatus();
});
initTheme();
summarize();
window.clubUsage.subscribe(receive);
window.clubUsage
  .state()
  .then((initial) => {
    if (!state) receive(initial);
  })
  .catch((error) => message(String(error)));

let lastHeight = 0;
new ResizeObserver(() => {
  const height = Math.ceil($("panel").getBoundingClientRect().height);
  if (height === lastHeight) return;
  lastHeight = height;
  window.clubUsage.action("tray-height", height).catch(() => {});
}).observe($("panel"));
