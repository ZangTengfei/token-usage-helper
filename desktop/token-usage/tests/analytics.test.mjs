import test from "node:test";
import assert from "node:assert/strict";
import {
  dashboard,
  heatCells,
  normalizeLocalSnapshot,
  todayISO,
  shiftDate,
  streak,
  modelBreakdown,
  reportPeriod,
  reportTrend,
  reportSummary,
  tokenTotal,
} from "../renderer/analytics.mjs";
import { UsageController } from "../core.mjs";
const now = new Date("2026-09-17T04:00:00Z");
const row = (date, client = "codex", n = 10, model = "model") => ({
  date,
  client,
  model,
  input: n,
  output: 2,
  cache_read: 20,
  cache_write: 3,
  reasoning: 1,
});
const snapshot = {
  version: 1,
  collector: "tokscale@4.17.0",
  captured_at: now.toISOString(),
  rows: [
    row("2026-09-17"),
    row("2026-09-16", "claude", 100, "other"),
    row("2026-09-11"),
    row("2026-09-10"),
    row("2026-08-19"),
    row("2026-08-18"),
  ],
};
test("rolling dates use Shanghai, including leap/year boundaries", () => {
  assert.equal(todayISO(new Date("2026-12-31T16:00:00Z")), "2027-01-01");
  assert.equal(shiftDate("2024-03-01", -1), "2024-02-29");
  const r = dashboard(snapshot, { now });
  assert.equal(r.metrics.today.total, 36);
  assert.equal(r.metrics.week.total, 36 + 126 + 36);
  assert.equal(r.metrics.month.total, 36 + 126 + 36 + 36 + 36);
  assert.equal(r.days.length, 90);
});
test("tool/cache filters and all breakdowns agree", () => {
  const r = dashboard(snapshot, {
    now,
    client: "codex",
    includeCache: false,
    range: 7,
  });
  assert.equal(r.total, 26);
  assert.equal(
    r.days.reduce((s, d) => s + d.total, 0),
    r.total,
  );
  assert.equal(
    r.models.reduce((s, d) => s + d.tokens, 0),
    r.total,
  );
  assert.equal(
    r.tools.reduce((s, d) => s + d.tokens, 0),
    r.total,
  );
  assert.equal(
    r.buckets.input + r.buckets.output + r.buckets.reasoning,
    r.total,
  );
  assert.equal(r.metrics.week.total, 26);
  assert.ok(r.cacheRatio > 0);
});
test("missing and explicit zero records remain distinct; no unrecorded tool becomes a zero", () => {
  const zero = {
    ...row("2026-09-17"),
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    reasoning: 0,
  };
  const r = dashboard({ rows: [zero] }, { now, range: 7 });
  assert.equal(r.days.at(-1).known, true);
  assert.equal(r.days.at(-1).level, 0);
  assert.equal(r.days[0].known, false);
  assert.equal(r.days[0].level, -1);
  assert.equal(
    dashboard({ rows: [zero] }, { now, client: "claude" }).metrics.today.days,
    0,
  );
});
test("calendar columns align Monday and exclude placeholder dates", () => {
  const r = dashboard(snapshot, { now });
  const cells = heatCells(r.days);
  assert.equal(cells.length % 7, 0);
  assert.equal(cells.filter(Boolean).length, 90);
  for (let i = 0; i < cells.length; i++)
    if (cells[i])
      assert.equal((new Date(cells[i].date).getUTCDay() + 6) % 7, i % 7);
});
test("large outliers do not erase small positive heat levels", () => {
  const r = dashboard(
    { rows: [row("2026-09-17", "codex", 1), row("2026-09-16", "codex", 1e11)] },
    { now },
  );
  assert.ok(r.days.at(-1).level >= 1);
  assert.equal(r.days.at(-2).level, 5);
});
test("old summaries do not fabricate a daily history", () => {
  const r = dashboard(null, { now });
  assert.ok(r.days.every((d) => !d.known));
  assert.equal(r.metrics.today.days, 0);
});
test("snapshot whitelist, malformed values and duplicate rejection", () => {
  const r = normalizeLocalSnapshot(
    {
      ...snapshot,
      prompt: "secret",
      rows: [{ ...row("2026-09-17"), path: "/private", message: "secret" }],
    },
    now,
  );
  assert.ok(!JSON.stringify(r).includes("secret"));
  assert.ok(!JSON.stringify(r).includes("/private"));
  assert.throws(() =>
    normalizeLocalSnapshot({ rows: [row("2026-09-31")] }, now),
  );
  assert.throws(() =>
    normalizeLocalSnapshot(
      { rows: [{ ...row("2026-09-17"), input: NaN }] },
      now,
    ),
  );
  assert.throws(() =>
    normalizeLocalSnapshot(
      { rows: [row("2026-09-17"), row("2026-09-17")] },
      now,
    ),
  );
});
function currentSnapshot() {
  const today = todayISO();
  return {
    version: 1,
    collector: "tokscale@4.17.0",
    captured_at: new Date().toISOString(),
    rows: [row(today)],
  };
}
test("offline upload preserves local statistics without advancing upload timestamp", async () => {
  const saves = [];
  const c = new UsageController({
    settings: { token: "secret", lastSyncedAt: "2026-01-01T00:00:00Z" },
    save: async (x) => saves.push(x),
    collect: async () => currentSnapshot(),
    api: async () => {
      throw Error("offline");
    },
    open: async () => {},
  });
  await c.sync();
  assert.equal(c.state().snapshot.rows.length, 1);
  assert.ok(c.state().lastCollectedAt);
  assert.equal(c.state().lastSyncedAt, "2026-01-01T00:00:00Z");
  assert.equal(c.state().pendingUpload, true);
  assert.ok(!JSON.stringify(c.state()).includes("secret"));
  assert.ok(saves.length);
});
test("unlinked local read and explicit read-only action never upload", async () => {
  let calls = 0;
  const c = new UsageController({
    save: async () => {},
    collect: async () => currentSnapshot(),
    api: async () => {
      calls++;
      return { ok: true };
    },
    open: async () => {},
  });
  await c.sync();
  assert.equal(calls, 0);
  assert.equal(c.state().snapshot.rows.length, 1);
  c.settings.token = "secret";
  await c.sync({ upload: false });
  assert.equal(calls, 0);
  assert.equal(c.state().lastSyncedAt, null);
});
test("empty/read-error never erase previously cached rows or claim success", async () => {
  const cached = currentSnapshot();
  const c = new UsageController({
    settings: { snapshot: cached, lastCollectedAt: cached.captured_at },
    save: async () => {},
    collect: async () => ({ rows: [] }),
    open: async () => {},
  });
  await c.sync();
  assert.equal(c.settings.snapshot, cached);
  assert.match(c.state().message, /未发现/);
  assert.equal(c.state().lastCollectedAt, cached.captured_at);
});
test("successful upload clears pending while preserving separate collection time", async () => {
  const c = new UsageController({
    settings: { token: "secret" },
    save: async () => {},
    collect: async () => currentSnapshot(),
    api: async () => ({ ok: true }),
    open: async () => {},
  });
  await c.sync();
  assert.equal(c.state().pendingUpload, false);
  assert.ok(c.state().lastCollectedAt);
  assert.ok(c.state().lastSyncedAt);
});

test("resume during a cancelled read queues exactly one fresh sync", async () => {
  let release,
    reads = 0,
    uploads = 0;
  const c = new UsageController({
    settings: { token: "secret" },
    save: async () => {},
    collect: () =>
      ++reads === 1
        ? new Promise((r) => (release = r))
        : Promise.resolve(currentSnapshot()),
    api: async (_site, path) => {
      if (path === "/api/token-usage/sync") uploads++;
      return { ok: true };
    },
    open: async () => {},
  });
  const flight = c.sync();
  await c.pause();
  await c.pause();
  release(currentSnapshot());
  await flight;
  assert.equal(reads, 2);
  assert.equal(uploads, 1);
  assert.equal(c.state().pendingUpload, false);
});
test("acknowledged upload is not mislabeled as network failure when saving status fails", async () => {
  let writes = 0;
  const c = new UsageController({
    settings: { token: "secret" },
    save: async () => {
      if (++writes === 2) throw Error("disk unavailable");
    },
    collect: async () => currentSnapshot(),
    api: async () => ({ ok: true }),
    open: async () => {},
  });
  await c.sync();
  assert.ok(c.state().lastSyncedAt);
  assert.match(c.state().message, /社区已接收/);
});

test("new collector provenance and expanded source survive offline normalization", () => {
  const current = {
    ...snapshot,
    collector: "tokscale@4.20.1",
    rows: [row("2026-09-17", "cline")],
  };
  const clean = normalizeLocalSnapshot(current, now);
  assert.equal(clean.collector, "tokscale@4.20.1");
  assert.equal(clean.rows[0].client, "cline");
  assert.equal(
    normalizeLocalSnapshot(snapshot, now).collector,
    "tokscale@4.17.0",
  );
  assert.equal(dashboard(current, { now }).tools[0].name, "cline");
});

test("profile image URLs cannot load local files, scripts or credential URLs", async () => {
  const { safeAvatarUrl } = await import("../renderer/profile.mjs");
  for (const url of [
    "file:///private/a.png",
    "javascript:alert(1)",
    "data:image/svg+xml,test",
    "http://example.com/a.png",
    "https://name:secret@example.com/a.png",
  ])
    assert.equal(safeAvatarUrl(url), "");
  assert.equal(
    safeAvatarUrl("https://example.com/a.png"),
    "https://example.com/a.png",
  );
});

test("streak counts consecutive active days and forgives an empty today", () => {
  const day = (date, total, known = true) => ({ date, known, total });
  assert.equal(
    streak([day("2026-09-15", 5), day("2026-09-16", 7), day("2026-09-17", 3)]),
    3,
  );
  // 今天没记录不断签，从昨天起算
  assert.equal(
    streak([day("2026-09-15", 5), day("2026-09-16", 7), day("2026-09-17", 0)]),
    2,
  );
  // 昨天也没记录，则连续中断
  assert.equal(
    streak([day("2026-09-15", 5), day("2026-09-16", 0), day("2026-09-17", 0)]),
    0,
  );
  assert.equal(streak([day("2026-09-16", 0), day("2026-09-17", 0)]), 0);
  assert.equal(streak([day("2026-09-17", 0)]), 0);
  // 未发现记录（known=false）与总量为 0 同等对待
  assert.equal(
    streak([day("2026-09-16", 5), day("2026-09-17", 0, false)]),
    1,
  );
  assert.equal(streak([]), 0);
});

test("modelBreakdown sums fields per model and tracks last used date", () => {
  const list = modelBreakdown(snapshot.rows);
  assert.deepEqual(list.map((m) => m.name), ["model", "other"]);
  const model = list[0];
  assert.equal(model.tokens, 36 * 5);
  assert.equal(model.last, "2026-09-17");
  assert.equal(model.activeDays, 5);
  assert.equal(model.fields.input, 50);
  assert.equal(model.fields.cache_read, 100);
  const other = list[1];
  assert.equal(other.fields.input, 100);
  // 不含缓存口径只影响 tokens（排序随之翻转），不影响分项
  const noCache = modelBreakdown(snapshot.rows, false);
  assert.equal(noCache[0].name, "other");
  assert.equal(noCache[0].tokens, 103);
  assert.equal(noCache[0].fields.cache_read, 20);
  assert.equal(
    noCache.find((m) => m.name === "model").tokens,
    13 * 5,
  );
});

test("reportSummary supports today/7/30/90 ranges and degrades junk to 30", () => {
  const today = reportSummary(snapshot, { range: "today", now });
  assert.equal(today.range, 1);
  assert.equal(today.total, 36);
  assert.equal(today.dailyAvg, 36);
  assert.equal(today.streak, 1);
  assert.equal(today.activeDays, 1);

  const week = reportSummary(snapshot, { range: 7, now });
  assert.equal(week.range, 7);
  assert.equal(week.total, 198);
  assert.equal(week.dailyAvg, Math.round(198 / 7));
  assert.equal(week.activeDays, 3);
  assert.equal(week.streak, 2);

  const month = reportSummary(snapshot, { range: "junk", now });
  assert.equal(month.range, 30);
  assert.equal(month.total, 270);

  const all = reportSummary(snapshot, { range: 90, now });
  assert.equal(all.activeDays, 6);
  assert.equal(all.streak, 2);
  assert.equal(all.breakdown.length, 2);
  assert.equal(all.breakdown[0].tokens, 180);
  assert.deepEqual(
    all.models.reduce((s, m) => s + m.tokens, 0),
    all.total,
  );

  const empty = reportSummary(null, { now });
  assert.equal(empty.total, 0);
  assert.equal(empty.streak, 0);
  assert.deepEqual(empty.breakdown, []);
  assert.ok(empty.days.length >= 1);

  // 工具筛选与 dashboard 同口径
  const codex = reportSummary(snapshot, { range: 90, client: "codex", now });
  assert.equal(codex.total, 180);
  assert.deepEqual(codex.breakdown.map((m) => m.name), ["model"]);
  assert.equal(tokenTotal(row("2026-09-17")), 36);
});

test("report periods use Beijing boundaries and enforce 90-day retention", () => {
  const midnight = new Date("2026-12-31T16:00:00Z");
  assert.deepEqual(reportPeriod("month", midnight), { start: "2027-01-01", end: "2027-01-01" });
  assert.deepEqual(reportPeriod("yesterday", midnight), { start: "2026-12-31", end: "2026-12-31" });
  const end = todayISO(now);
  assert.equal(reportPeriod({ start: shiftDate(end, -89), end }, now).end, end);
  for (const range of [
    { start: shiftDate(end, -90), end },
    { start: end, end: shiftDate(end, 1) },
    { start: "2026-07-05", end: "2026-07-01" },
    { start: "2026-06-31", end },
  ]) assert.throws(() => reportPeriod(range, now), RangeError);
});

test("custom period includes both dates, keeps gaps, and scopes all totals", () => {
  const range = { start: "2026-08-19", end: "2026-09-16" };
  const r = reportSummary(snapshot, { range, now });
  assert.equal(r.range, 29);
  assert.equal(r.days[0].date, range.start);
  assert.equal(r.days.at(-1).date, range.end);
  assert.equal(r.total, 234);
  assert.equal(r.activeDays, 4);
  assert.equal(r.breakdown[0].last, "2026-09-16");
  assert.equal(reportSummary(snapshot, { range, client: "codex", includeCache: false, now }).total, 39);
  assert.equal(reportSummary(snapshot, { range: "yesterday", now }).total, 126);
});

test("trend uses recorded field values and attributes a model across tools", () => {
  const records = {rows: [...snapshot.rows, row("2026-09-17", "claude", 50)]};
  const r = reportSummary(records, { now, range: 7, includeCache: false });
  const trend = reportTrend(r, "input", "model");
  assert.equal(trend.total, 70);
  assert.equal(trend.days.at(-2).known, false);
  assert.deepEqual(trend.tools.map(t => t.tokens), [50, 20]);
  assert.equal(reportTrend(r, "cache_read").total, 80);
  assert.equal(reportTrend(r, "total", "model").total, 79);
  assert.equal(r.total, 182);
});
