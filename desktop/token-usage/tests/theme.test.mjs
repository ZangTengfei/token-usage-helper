import test from "node:test";
import assert from "node:assert/strict";
import {
  THEMES,
  DEFAULT_THEME,
  normalizeTheme,
  resolveTheme,
  isDarkTheme,
  cssVar,
} from "../renderer/theme.mjs";

test("theme helpers normalize values and stay safe outside the browser", () => {
  assert.deepEqual(THEMES, ["system", "light", "dark"]);
  assert.equal(DEFAULT_THEME, "system");
  assert.equal(normalizeTheme("dark"), "dark");
  assert.equal(normalizeTheme("light"), "light");
  assert.equal(normalizeTheme("system"), "system");
  assert.equal(normalizeTheme(undefined), "system");
  assert.equal(normalizeTheme("invalid"), "system");
  assert.equal(resolveTheme("dark"), "dark");
  assert.equal(resolveTheme("light"), "light");
  assert.equal(resolveTheme("system"), "light");
  assert.equal(isDarkTheme(), false);
  assert.equal(cssVar("--chart-grid", "#dfe6e3"), "#dfe6e3");
});
