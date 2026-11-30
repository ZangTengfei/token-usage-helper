import test from "node:test";
import assert from "node:assert/strict";
import { normalizeHours, mergeHours } from "../../../public/tools/club-usage.mjs";
import { normalizeLocalSnapshot, hourlyReport } from "../renderer/analytics.mjs";

// 北京时间 2026-11-30 07:30 → 整点锚 07:00
const now = new Date("2026-11-29T23:30:00Z");
const hourOf = (offset) => {
  const ms = Date.parse("2026-11-30T07:00:00+08:00") - offset * 3_600_000;
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 13).replace("T", " ") + ":00";
};
const entry = (hour, input = 100, cacheRead = 20) => ({
  hour,
  clients: ["codex"],
  models: ["gpt-test"],
  input,
  output: 30,
  cacheRead,
  cacheWrite: 5,
  messageCount: 3,
  turnCount: 1,
  cost: 0.4,
});

test("normalizeHours keeps the 48h window, merges slots and converts to snake_case", () => {
  const hours = normalizeHours(
    { entries: [entry(hourOf(1), 100, 20), entry(hourOf(1), 50, 10), entry(hourOf(50), 999, 999)] },
    now,
  );
  // 50 小时前的条目出窗，同小时的两天被合并
  assert.equal(hours.length, 1);
  assert.equal(hours[0].hour, hourOf(1));
  assert.equal(hours[0].input, 150);
  assert.equal(hours[0].cache_read, 30);
  assert.equal(hours[0].cache_write, 10);
  assert.deepEqual(hours[0].clients, ["codex"]);
});

test("normalizeHours rejects malformed numeric fields and bad hour keys", () => {
  assert.deepEqual(
    normalizeHours({ entries: [{ ...entry(hourOf(1)), input: -5 }] }, now),
    [],
  );
  assert.deepEqual(
    normalizeHours({ entries: [{ ...entry(hourOf(1)), cacheRead: 1.5 }] }, now),
    [],
  );
  assert.deepEqual(
    normalizeHours({ entries: [{ ...entry(hourOf(1)), hour: "2026-11-30 25:00" }] }, now),
    [],
  );
  assert.deepEqual(normalizeHours(null, now), []);
  assert.deepEqual(normalizeHours({ entries: "junk" }, now), []);
});

test("mergeHours merges the same slot across collector groups", () => {
  const hours = mergeHours([
    normalizeHours({ entries: [entry(hourOf(1), 100, 20)] }, now),
    normalizeHours({ entries: [{ ...entry(hourOf(1), 200, 5), clients: ["workbuddy"] }] }, now),
    normalizeHours({ entries: [entry(hourOf(2), 7, 0)] }, now),
  ]);
  assert.equal(hours.length, 2);
  const merged = hours.find((h) => h.hour === hourOf(1));
  assert.equal(merged.input, 300);
  assert.deepEqual(merged.clients, ["codex", "workbuddy"]);
  // 上限守住：数值溢出与条数超限都整组降级为空
  assert.deepEqual(
    mergeHours([
      normalizeHours({ entries: [entry(hourOf(1), 1e12, 0)] }, now),
      normalizeHours({ entries: [entry(hourOf(1), 1e12, 0)] }, now),
    ]),
    [],
  );
});

test("normalizeLocalSnapshot accepts optional hours and enforces the same contract", () => {
  const snapshot = {
    version: 1,
    collector: "tokscale@4.23.1",
    captured_at: now.toISOString(),
    rows: [],
    hours: [{ hour: hourOf(1), clients: ["codex"], models: ["gpt-test"], input: 1, output: 2, cache_read: 3, cache_write: 4 }],
  };
  const clean = normalizeLocalSnapshot(snapshot, now);
  assert.equal(clean.hours.length, 1);
  // 旧快照无 hours 字段保持兼容
  assert.equal(normalizeLocalSnapshot({ ...snapshot, hours: undefined }, now).hours, undefined);
  // 小时键非法 / 超窗口 / 重复都拒绝
  for (const broken of [
    { ...snapshot, hours: [{ ...snapshot.hours[0], hour: "2026-11-30 24:00" }] },
    { ...snapshot, hours: [{ ...snapshot.hours[0], hour: "2026-11-27 09:00" }] },
    { ...snapshot, hours: [snapshot.hours[0], snapshot.hours[0]] },
    { ...snapshot, hours: [{ ...snapshot.hours[0], input: -1 }] },
  ])
    assert.throws(() => normalizeLocalSnapshot(broken, now), /小时数据无效/);
});

test("hourlyReport pads the last 24 beijing hours and marks availability", () => {
  const hours = normalizeHours({ entries: [entry(hourOf(3), 100, 20)] }, now);
  const report = hourlyReport(hours, now);
  assert.equal(report.slots.length, 24);
  assert.equal(report.slots.at(-1).label, "07:00");
  assert.equal(report.hasData, true);
  const active = report.slots.find((s) => s.hour === hourOf(3));
  assert.equal(active.tokens, 155);
  assert.ok(Math.abs(active.cacheShare - (20 + 5) / 155) < 1e-9);
  // 无用量小时的缓存占比没有意义，给 null 断线
  const idle = report.slots.find((s) => s.hour === hourOf(23));
  assert.equal(idle.tokens, 0);
  assert.equal(idle.cacheShare, null);
  // 快照缺 hours 字段 → 无数据态（前端显示说明文案）
  assert.equal(hourlyReport(undefined, now).hasData, false);
  assert.equal(hourlyReport([], now).hasData, false);
  // 全零小时数据也不算有数据
  assert.equal(
    hourlyReport([{ hour: hourOf(1), clients: [], models: [], input: 0, output: 0, cache_read: 0, cache_write: 0 }], now)
      .hasData,
    false,
  );
});
