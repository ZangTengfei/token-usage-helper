// Run after prepare:app. Exercise the packaged renderer and bridge without a live account.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { shiftDate, todayISO } from "../../token-usage/renderer/analytics.mjs";

const dist = fileURLToPath(new URL("../dist/renderer/", import.meta.url));
const output = fileURLToPath(
  new URL("../../../output/playwright/mac-tray/", import.meta.url),
);
await mkdir(output, { recursive: true });
const now = new Date("2026-12-26T12:02:00Z");
const row = (offset, client, model, input, cache_read = 0) => ({
  date: shiftDate(todayISO(now), offset),
  client,
  model,
  input,
  cache_read,
  cache_write: 0,
  output: 0,
  reasoning: 0,
});
const rows = [
  row(-7, "codex", "excluded", 987654321),
  row(-6, "codex", "a", 5120000),
  row(-5, "codex", "a", 8310000),
  row(-4, "codex", "a", 3730000),
  row(-3, "codex", "a", 11940000),
  row(-2, "codex", "a", 6780000),
  row(-1, "codex", "a", 10362000),
  row(0, "codex", "a", 1490000, 7245000),
  row(0, "claude", "b", 1720000, 1363000),
  row(0, "gemini", "c", 530000, 498000),
];
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({
    viewport: { width: 380, height: 520 },
    deviceScaleFactor: 1,
    colorScheme: "light",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.clock.setFixedTime(now);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin !== "http://tauri.localhost" ||
      !url.pathname.startsWith("/renderer/")
    )
      return route.abort();
    return route.fulfill({
      path: join(dist, url.pathname.slice("/renderer/".length)),
    });
  });
  await page.addInitScript(
    (initial) => {
      window.actions = [];
      window.__TAURI__ = {
        event: {
          listen: async (name, listener) => {
            if (name === "usage-changed")
              window.update = (patch) =>
                listener({ payload: { ...initial, ...patch } });
            return () => {};
          },
        },
        core: {
          invoke: async (command, args) => {
            if (command === "usage_state") return initial;
            if (command !== "usage_action") throw new Error(command);
            if (args.action === "tray-height") window.panelHeight = args.value;
            else window.actions.push(args);
            return { ok: true };
          },
        },
      };
    },
    {
      linked: true,
      enabled: true,
      lastCollectedAt: now.toISOString(),
      lastSyncedAt: now.toISOString(),
      snapshot: { rows },
    },
  );
  await page.goto("http://tauri.localhost/renderer/tray-mac.html");
  const text = (selector) => page.locator(selector).textContent();
  const update = (patch) =>
    page.evaluate((value) => window.update(value), patch);
  const actions = () => page.evaluate(() => window.actions);
  await page.waitForFunction(
    () =>
      window.panelHeight && document.querySelectorAll(".entry").length === 3,
  );
  const height = await page.evaluate(() => window.panelHeight);
  assert.ok(height >= 400 && height <= 520);
  await page.setViewportSize({ width: 380, height });
  assert.equal(await text("#amount"), "1284.6万");
  assert.equal(await text("#week"), "合计 5908.8万");
  assert.equal(await text("#status"), "20:02 更新 · 已同步");
  assert.equal(await page.locator("#status.warn").count(), 0);
  assert.deepEqual(await page.locator(".name").allTextContents(), [
    "Codex",
    "Claude Code",
    "Gemini CLI",
  ]);
  assert.equal(
    await page.evaluate(() =>
      [...document.images].every((i) => i.naturalWidth > 0),
    ),
    true,
  );
  await page.screenshot({
    path: join(output, "tray.png"),
    omitBackground: true,
  });
  const theme = () => page.locator("html").getAttribute("data-resolved-theme");
  const panelColor = () =>
    page.locator("#panel").evaluate((panel) => getComputedStyle(panel).backgroundColor);
  await update({ theme: "dark" });
  assert.equal(await theme(), "dark");
  assert.equal(await panelColor(), "rgb(20, 28, 25)");
  await page.screenshot({
    path: join(output, "tray-dark.png"),
    omitBackground: true,
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await update({ theme: "light" });
  assert.equal(await theme(), "light");
  assert.equal(await panelColor(), "rgb(252, 253, 254)");
  await update({ theme: "system" });
  assert.equal(await theme(), "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => document.documentElement.dataset.resolvedTheme === "light");
  await page.locator("#chart button").nth(5).click();
  assert.equal(await text("#amount"), "1036.2万");
  await page.locator("#chart button").last().click();
  await page.click("#cache");
  assert.equal(await text("#amount"), "374万");
  await page.click("#models");
  assert.equal(await text(".entry:first-child .name"), "b");
  const long = "<img>".repeat(24);
  await update({
    snapshot: {
      rows: [
        ...rows,
        row(0, "opencode", long, 2000000),
        row(0, "kimi", "b", 400000),
      ],
    },
  });
  assert.equal(await page.locator(".entry").count(), 3);
  assert.equal(await text(".entry:first-child .name"), "b");
  assert.equal(await text(".entry:nth-child(2) .name"), long);
  assert.equal(await page.locator("#ranking img").count(), 0);
  assert.equal(
    await page.evaluate(
      () =>
        document.body.scrollWidth > innerWidth ||
        document.documentElement.scrollHeight > innerHeight,
    ),
    false,
  );
  await update({
    snapshot: { rows: [row(-1, "codex", "zero", 0)] },
    linked: false,
  });
  assert.equal(await text("#amount"), "—");
  assert.match(await text("#status"), /仅本机/);
  await page.locator("#chart button").nth(5).click();
  assert.equal(await text("#amount"), "0");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  assert.equal(await text("#amount"), "—");
  await update({ snapshot: null, lastCollectedAt: null, linked: false });
  assert.match(await text("#ranking"), /读取本机记录/);
  await update({ enabled: false });
  assert.match(await text("#status"), /同步已暂停/);
  await update({ pendingUpload: true });
  assert.match(await text("#status"), /待上传/);
  await update({ uploadError: { stage: "reading" } });
  assert.match(await text("#status"), /读取失败/);
  await update({ busy: true, stage: "reading" });
  assert.equal(await page.isDisabled("#refresh"), true);
  await update({ uploadError: { stage: "uploading" } });
  assert.match(await text("#status"), /同步失败/);
  assert.equal(await page.locator("#status.warn").count(), 1);
  assert.equal(await page.getAttribute("#refresh", "title"), "重新同步");
  assert.equal(await text("#amount"), "374万");
  assert.deepEqual(await actions(), []);
  await page.click("#refresh");
  await page.click("#open");
  await page.click("#more");
  await page.keyboard.press("Escape");
  assert.equal(await page.isVisible("#menu"), false);
  for (const id of ["settings", "board", "quit"]) {
    await page.click("#more");
    await page.click("#" + id);
  }
  await page.keyboard.press("Escape");
  assert.deepEqual(await actions(), [
    { action: "sync", value: null },
    { action: "open", value: "overview" },
    { action: "open", value: "settings" },
    { action: "open", value: "leaderboard" },
    { action: "quit", value: null },
    { action: "tray-hide", value: null },
  ]);
  await page.clock.setFixedTime(new Date("2026-12-26T16:00:01Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  assert.equal(await text("#amount"), "—");
  assert.match(await text("#comparison"), /374万/);
  assert.deepEqual(errors, []);
  console.log(
    "PASS Mac tray: totals, charts, ranking, dates, status, navigation, size, and themes",
    height,
  );
} finally {
  await browser.close();
}
