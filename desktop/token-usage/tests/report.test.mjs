import test from "node:test";
import assert from "node:assert/strict";
import { donutSlicePath, colorMap } from "../renderer/report.mjs";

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
