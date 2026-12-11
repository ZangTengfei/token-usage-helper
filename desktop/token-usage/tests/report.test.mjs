import test from "node:test";
import assert from "node:assert/strict";
import {
  donutSlicePath,
  donutSlices,
  colorMap,
  pointLabelIndexes,
  axisMax,
} from "../renderer/report.mjs";
import { valueLabelMode } from "../renderer/trends.mjs";

const CX = 110;
const CY = 110;
const OUTER = 96.8;
const INNER = 68.2;

test("full circle splits into two half arcs so the hole survives nonzero fill", () => {
  const d = donutSlicePath(CX, CY, OUTER, INNER, 0, 360);
  // 外圈两段顺时针 + 内圈两段逆时针
  assert.equal(d.match(/ A /g).length, 4);
  assert.match(d, /A 96.8 96.8 0 1 1 /);
  assert.match(d, /A 68.2 68.2 0 1 0 /);
  assert.match(d, / Z/);
});

test("partial slices use clockwise sweep with large-arc past 180 degrees", () => {
  const quarter = donutSlicePath(CX, CY, OUTER, INNER, 0, 90);
  assert.match(quarter, /A 96.8 96.8 0 0 1 /);
  assert.match(quarter, /A 68.2 68.2 0 0 0 /);
  const threeQuarters = donutSlicePath(CX, CY, OUTER, INNER, 0, 270);
  assert.match(threeQuarters, /A 96.8 96.8 0 1 1 /);
});

test("slices start from twelve o'clock", () => {
  const d = donutSlicePath(CX, CY, OUTER, INNER, 0, 90);
  const [mx, my] = d.match(/^M ([\d.]+) ([\d.]+)/).slice(1);
  assert.equal(Number(mx), CX);
  assert.ok(Number(my) < CY);
});

test("colorMap assigns colors in list order, skipping zero-token rows", () => {
  const map = colorMap([
    { name: "a", tokens: 5 },
    { name: "b", tokens: 0 },
    { name: "c", tokens: 1 },
    { name: "a", tokens: 9 },
  ]);
  assert.deepEqual([...map.keys()], ["a", "c"]);
  assert.notEqual(map.get("a"), map.get("c"));
});

test("colorMap tolerates junk input and cycles past the palette", () => {
  assert.deepEqual([...colorMap(null).keys()], []);
  assert.deepEqual([...colorMap(undefined).keys()], []);
  const many = Array.from({ length: 20 }, (_, i) => ({
    name: `m${i}`,
    tokens: 10,
  }));
  const map = colorMap(many);
  assert.equal(map.size, 20);
  assert.equal(map.get("m0"), map.get("m16"));
});

test("donutSlices merges sub-threshold slices into one aggregated 'other'", () => {
  // 总量 10000，阈值 1%（=100 Token）：E 0.5% 被合并，D 1.5% 保留
  const rows = [
    { name: "a", tokens: 8000 },
    { name: "b", tokens: 1500 },
    { name: "c", tokens: 300 },
    { name: "d", tokens: 150 },
    { name: "e", tokens: 50 },
  ];
  const { slices, total } = donutSlices(rows);
  assert.equal(total, 10000);
  assert.deepEqual(slices.map((s) => s.name), ["a", "b", "c", "d", "其他（1 项）"]);
  const other = slices.at(-1);
  assert.equal(other.tokens, 50);
  assert.equal(other.share, 0.005);
  assert.equal(other.other, true);
  // 聚合后扇区占比之和仍为 1
  assert.ok(
    Math.abs(slices.reduce((sum, s) => sum + s.share, 0) - 1) < 1e-9,
  );
});

test("donutSlices keeps a slice exactly at the threshold", () => {
  const { slices } = donutSlices([
    { name: "a", tokens: 9900 },
    { name: "b", tokens: 100 },
  ]);
  assert.deepEqual(slices.map((s) => s.name), ["a", "b"]);
});

test("donutSlices aggregates everything when all slices are small", () => {
  const { slices } = donutSlices(
    [
      { name: "a", tokens: 5 },
      { name: "b", tokens: 3 },
      { name: "c", tokens: 2 },
    ],
    0.9,
  );
  assert.equal(slices.length, 1);
  assert.equal(slices[0].name, "其他（3 项）");
  assert.equal(slices[0].tokens, 10);
});

test("donutSlices returns nothing for empty or zero-token input", () => {
  assert.deepEqual(donutSlices([]).slices, []);
  assert.deepEqual(donutSlices([{ name: "a", tokens: 0 }]).slices, []);
  assert.deepEqual(donutSlices(null).slices, []);
});

test("pointLabelIndexes thins dense series but always keeps first and last data points", () => {
  const slots = Array.from({ length: 24 }, (_, i) => ({ tokens: i % 2 ? 100 : 0 }));
  const indexes = pointLabelIndexes(slots, 640);
  assert.equal(indexes[0], 1);
  assert.equal(indexes.at(-1), 23);
  assert.ok(indexes.length <= 9);
  // 全部为零时不产生任何标注
  assert.deepEqual(
    pointLabelIndexes(Array.from({ length: 24 }, () => ({ tokens: 0 })), 640),
    [],
  );
  // 稀松序列逐步长 1 全标
  const small = [{ tokens: 1 }, { tokens: 2 }, { tokens: 3 }];
  assert.deepEqual(pointLabelIndexes(small, 640), [0, 1, 2]);
});

test("valueLabelMode degrades inline to vertical to peak as days grow", () => {
  assert.equal(valueLabelMode(0), "none");
  assert.equal(valueLabelMode(1), "inline");
  assert.equal(valueLabelMode(12), "inline");
  assert.equal(valueLabelMode(13), "vertical");
  assert.equal(valueLabelMode(30), "vertical");
  assert.equal(valueLabelMode(31), "peak");
  assert.equal(valueLabelMode(90), "peak");
});

test("pointLabelIndexes drops labels that would collide in pixels, keeping endpoints", () => {
  // 数据集中在 20/22/23 三个相邻整点：23 为末点必标，挤掉过近的 22
  const slots = Array.from({ length: 24 }, (_, i) => ({
    tokens: [20, 22, 23].includes(i) ? 100 : 0,
  }));
  assert.deepEqual(pointLabelIndexes(slots, 640), [20, 23]);
});

test("axisMax rounds peak up to clean 4-segment intervals", () => {
  assert.equal(axisMax(0), 4);
  assert.equal(axisMax(1_425_000), 1_600_000);
  assert.equal(axisMax(90), 100);
  assert.equal(axisMax(100), 100);
});
