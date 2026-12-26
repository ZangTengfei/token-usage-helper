import test from "node:test";
import assert from "node:assert/strict";
import {
  UsageController,
  siteOrigin,
  summary,
  request,
  CAPABILITIES_TTL_MS,
  CAPABILITIES_RETRY_MS,
  CAPABILITIES_TIMEOUT_MS,
} from "../core.mjs";
import { todayISO } from "../renderer/analytics.mjs";
import { UPLOAD_CLIENTS } from "../renderer/source-catalog.mjs";
const id = "11111111-1111-4111-8111-111111111111";
// 用当天日期，避免写死的日期滑出近 90 天窗口后测试失效。
const snapshot = {
  rows: [
    {
      date: todayISO(),
      client: "codex",
      model: "fixture-model",
      input: 80,
      output: 25,
      cache_read: 20,
      cache_write: 0,
      reasoning: 5,
    },
  ],
};
function fixture(overrides = {}) {
  const calls = [],
    saved = [],
    opened = [];
  const c = new UsageController({
    settings: { site: "http://127.0.0.1:3107" },
    save: async (x) => saved.push(x),
    open: async (x) => opened.push(x),
    collect: async () => snapshot,
    api: async (_site, path, body, token) => {
      calls.push({ path, body, token });
      if (body?.action === "start")
        return {
          id,
          code: "11111111",
          expires_at: new Date(Date.now() + 600000).toISOString(),
        };
      if (body?.action === "poll")
        return { state: "approved", nickname: "Tester" };
      return { ok: true };
    },
    ...overrides,
  });
  return { c, calls, saved, opened };
}
test("login requires browser approval, hashes only on start; no credentials in renderer state", async () => {
  const { c, calls, saved, opened } = fixture();
  await c.start("My computer");
  assert.match(opened[0], /token-usage\/connect\?id=/);
  assert.equal(c.state().linked, false);
  assert.equal(calls[0].body.token_hash.length, 64);
  assert.ok(!JSON.stringify(c.state()).includes(c.pending.token));
  assert.ok(!JSON.stringify(c.state()).includes(c.pending.secret));
  assert.equal(saved.length, 0);
  await c.poll();
  assert.equal(c.state().linked, true);
  assert.equal(saved.at(-1).token.startsWith("club_usage_"), true);
  assert.equal(calls.filter((x) => x.path.endsWith("/sync")).length, 1);
  assert.equal(c.state().summary.total, 130);
});
test("pause stops upload after an in-flight collection; no automatic sync while paused", async () => {
  let release;
  const { c, calls } = fixture({
    settings: { site: "https://changzhouai.club", token: "test" },
    collect: () => new Promise((r) => (release = r)),
  });
  const flight = c.sync();
  await c.pause();
  release(snapshot);
  await flight;
  assert.equal(calls.length, 0);
  await c.tick();
  assert.equal(calls.length, 0);
});
test("sync is single flight and tick does not retry every three seconds on failure", async () => {
  let release;
  let collections = 0;
  const { c } = fixture({
    settings: { token: "test" },
    collect: () => {
      collections++;
      return new Promise((r) => (release = r));
    },
    api: async () => {
      throw new Error("offline");
    },
  });
  const flight = c.sync();
  await c.sync();
  release(snapshot);
  await flight;
  await c.tick();
  assert.equal(collections, 1);
  assert.match(c.state().message, /offline/);
});
test("changing site while connected forbidden; localhost only HTTP; no credentials in URL", async () => {
  const { c } = fixture({ settings: { token: "test" } });
  await assert.rejects(() => c.setSite("https://example.com"));
  assert.throws(() => siteOrigin("http://example.com"));
  assert.throws(() => siteOrigin("https://u:p@example.com"));
  assert.throws(() => siteOrigin("file:///tmp/test"));
  assert.equal(siteOrigin("http://127.0.0.1:3107"), "http://127.0.0.1:3107");
});
test("failed credential persistence never marks app connected or starts upload", async () => {
  const { c, calls } = fixture({
    save: async () => {
      throw new Error("Keychain locked");
    },
  });
  await c.start("My computer");
  await c.poll();
  assert.equal(c.state().linked, false);
  assert.equal(calls.filter((x) => x.path.endsWith("/sync")).length, 0);
});
test("expired/denied connection never uploads", async () => {
  const { c, calls } = fixture();
  await c.start("My computer");
  c.pending.expires_at = new Date(0).toISOString();
  await c.poll();
  assert.equal(c.pending, null);
  assert.equal(c.state().linked, false);
  assert.equal(calls.length, 1);
});
test("cancel pending approval discards concurrent poll result", async () => {
  let finish;
  const { c } = fixture({
    api: async (_site, _path, body) => {
      if (body.action === "start")
        return {
          id,
          code: "11111111",
          expires_at: new Date(Date.now() + 600000).toISOString(),
        };
      if (body.action === "poll") return new Promise((r) => (finish = r));
      return { state: "denied" };
    },
  });
  await c.start("My computer");
  const poll = c.poll();
  await c.cancel();
  finish({ state: "approved", nickname: "Wrong account" });
  await poll;
  assert.equal(c.state().linked, false);
  assert.equal(c.pending, null);
});
test("logout revokes the credential and clears the local account", async () => {
  const { c, calls, saved } = fixture({
    settings: { token: "test", nickname: "member" },
  });
  await c.disconnect();
  assert.equal(calls[0].path, "/api/token-usage/device");
  assert.equal(c.state().linked, false);
  assert.ok(!saved.at(-1).token);
});
test("Shanghai day and week use disjoint normalized counts", () => {
  const fixed = { rows: [{ ...snapshot.rows[0], date: "2026-09-16" }] };
  const s = summary(fixed, new Date("2026-09-15T16:01:00Z"));
  assert.equal(s.today, 130);
  assert.equal(s.week, 130);
  assert.equal(s.month, 130);
});

test("new sources are opt-in, preferences persist and only selected clients reach collector", async () => {
  let selected;
  const { c, saved, calls } = fixture({
    collect: async (clients) => {
      selected = clients;
      return snapshot;
    },
  });
  assert.equal(c.state().sources.gemini, false);
  await c.setSource({ client: "gemini", enabled: true });
  assert.equal(saved.at(-1).sources.gemini, true);
  assert.equal(c.state().sourcesChanged, true);
  await c.sync({ upload: false });
  assert.deepEqual(selected.sort(), ["claude", "codex", "gemini", "opencode"]);
  assert.equal(c.state().sourcesChanged, false);
  assert.equal(c.state().sourceStatus.codex.state, "found");
  assert.equal(c.state().sourceStatus.gemini.state, "empty");
  assert.equal(calls.length, 0);
  await assert.rejects(c.setSource({ client: "cursor", enabled: true }));
  await c.setSource({ client: "gemini", enabled: false });
  await c.setSource({ client: "claude", enabled: false });
  await c.setSource({ client: "opencode", enabled: false });
  await assert.rejects(
    c.setSource({ client: "codex", enabled: false }),
    /至少/,
  );
});

test("missing enabled source blocks a partial snapshot; deliberately disabling it permits replacement", async () => {
  const kimi = { ...snapshot.rows[0], client: "kimi" };
  const old = { rows: [...snapshot.rows, kimi] };
  const { c, calls } = fixture({
    settings: { token: "secret", snapshot: old, sources: { kimi: true } },
  });
  await c.sync();
  assert.equal(c.state().snapshot, old);
  assert.equal(c.state().sourceStatus.kimi.state, "missing");
  assert.equal(calls.length, 0);
  await c.setSource({ client: "kimi", enabled: false });
  await c.sync();
  const syncs = calls.filter((x) => x.path === "/api/token-usage/sync");
  assert.equal(syncs.length, 1);
  assert.ok(syncs[0].body.rows.every((row) => row.client !== "kimi"));
});

test("source changes cannot race an active read or a pending configuration save", async () => {
  let release;
  const { c } = fixture({
    collect: () =>
      new Promise((r) => {
        release = r;
      }),
  });
  const flight = c.sync();
  await assert.rejects(c.setSource({ client: "kimi", enabled: true }), /等待/);
  release(snapshot);
  await flight;
  let finish;
  c.save = () =>
    new Promise((r) => {
      finish = r;
    });
  const setting = c.setSource({ client: "kimi", enabled: true });
  assert.equal(c.busy, true);
  await c.sync();
  assert.equal(c.state().sources.kimi, false);
  finish();
  await setting;
  assert.equal(c.state().sources.kimi, true);
});

test("device profile refresh is scoped, cached and preserves usage offline", async () => {
  let requests = 0,
    offline = false;
  const { c } = fixture({
    settings: {
      token: "private-token",
      nickname: "old",
      snapshot,
      enabled: false,
    },
    api: async (_site, path, body, token, method) => {
      requests++;
      assert.equal(path, "/api/token-usage/device");
      assert.equal(method, "GET");
      assert.equal(token, "private-token");
      if (offline) throw Error("offline");
      return { nickname: "new", avatar_url: "https://example.com/avatar.png" };
    },
  });
  await c.refreshProfile();
  assert.equal(c.state().avatarUrl, "https://example.com/avatar.png");
  assert.equal(c.state().nickname, "new");
  assert.equal(c.state().snapshot, snapshot);
  assert.equal(c.state().enabled, false);
  await c.refreshProfile();
  assert.equal(requests, 1);
  offline = true;
  c.lastProfileAttempt = 0;
  await c.refreshProfile();
  assert.equal(c.state().avatarUrl, "https://example.com/avatar.png");
  assert.ok(!JSON.stringify(c.state()).includes("private-token"));
});
test("a late profile cannot restore a logged out account", async () => {
  let finish;
  const { c } = fixture({
    settings: { token: "old-token", avatarUrl: "https://example.com/old.png" },
    api: async (_site, _path, _body, _token, method) =>
      method === "GET" ? new Promise((r) => (finish = r)) : { ok: true },
  });
  const pending = c.refreshProfile();
  await c.disconnect();
  finish({ nickname: "old", avatar_url: "https://example.com/late.png" });
  await pending;
  assert.equal(c.state().linked, false);
  assert.equal(c.state().avatarUrl, "");
  assert.equal(c.state().nickname, "");
});
test("request surfaces underlying cause details and supports custom fetchImpl", async () => {
  const cause = Object.assign(new Error("connect ETIMEDOUT"), {
    code: "ETIMEDOUT",
  });
  await assert.rejects(
    () =>
      request(
        "https://changzhouai.club",
        "/api/token-usage/sync",
        { ok: true },
        "tok",
        "POST",
        async () => {
          throw new TypeError("fetch failed", { cause });
        },
      ),
    (err) => err.message === "fetch failed (ETIMEDOUT)" && err.cause?.cause === cause,
  );
  const ok = await request(
    "https://changzhouai.club",
    "/api/token-usage/sync",
    { ok: true },
    "tok",
    "POST",
    async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  assert.deepEqual(ok, { ok: true });
});
test("request reads errors[0] even when details is present, matching the Rust parser", async () => {
  await assert.rejects(
    () =>
      request(
        "https://changzhouai.club",
        "/api/token-usage/sync",
        { ok: true },
        "tok",
        "POST",
        async () =>
          new Response(
            JSON.stringify({
              details: { message: "x" },
              errors: [{ client: "zcode", field: "date" }],
              clients: [" zcode "],
            }),
            { status: 422, headers: { "Content-Type": "application/json" } },
          ),
      ),
    (err) =>
      err.client === "zcode" &&
      err.field === "date" &&
      JSON.stringify(err.clients) === JSON.stringify(["zcode"]),
  );
});
test("sync keeps local hours while omitting hours from /api/token-usage/sync payload", async () => {
  let uploaded;
  const today = new Date().toISOString().slice(0, 10);
  const withHours = {
    version: 1,
    collector: "club-usage@1",
    captured_at: new Date().toISOString(),
    rows: [{ ...snapshot.rows[0], date: today }],
    hours: [
      {
        hour: `${today} 10:00`,
        clients: ["codex"],
        models: ["fixture-model"],
        input: 10,
        output: 5,
        cache_read: 0,
        cache_write: 0,
      },
    ],
  };
  const { c } = fixture({
    settings: { token: "tok", enabled: true },
    collect: async () => withHours,
    api: async (_site, path, body) => {
      if (path === "/api/token-usage/sync") uploaded = body;
      return { ok: true };
    },
  });
  await c.sync();
  assert.equal(c.state().snapshot.hours.length, 1);
  assert.equal(Object.hasOwn(uploaded, "hours"), false);
  assert.equal(uploaded.rows.length, 1);
});
const SERVER_CLIENTS_WITHOUT_PENGUIN = UPLOAD_CLIENTS.filter((id) => id !== "penguin");
function penguinSnapshot(withCodex = true) {
  const today = todayISO();
  return {
    version: 1,
    collector: "club-usage@1",
    captured_at: new Date().toISOString(),
    rows: [
      ...(withCodex ? [{ ...snapshot.rows[0], date: today }] : []),
      {
        ...snapshot.rows[0],
        date: today,
        client: "penguin",
        model: "penguin-model",
      },
    ],
  };
}
const penguinSettings = {
  token: "tok",
  enabled: true,
  sources: { codex: true, claude: true, opencode: true, penguin: true },
};
test("sync uploads penguin now that the catalog and server both support it", async () => {
  let uploaded;
  const { c } = fixture({
    settings: penguinSettings,
    collect: async () => penguinSnapshot(),
    api: async (_site, path, body) => {
      if (path === "/api/token-usage/capabilities")
        return { clients: UPLOAD_CLIENTS, collectors: [], limits: { rows: 5000, days: 90 } };
      if (path === "/api/token-usage/sync") uploaded = body;
      return { ok: true };
    },
  });
  await c.sync();
  assert.deepEqual(uploaded.rows.map((r) => r.client), ["codex", "penguin"]);
  assert.equal(c.state().message, "读取与上传均已完成。");
});
test("sync uploads only sources the server supports and names the unsupported ones", async () => {
  let uploaded;
  const { c } = fixture({
    settings: penguinSettings,
    collect: async () => penguinSnapshot(),
    api: async (_site, path, body) => {
      if (path === "/api/token-usage/capabilities")
        return { clients: [...SERVER_CLIENTS_WITHOUT_PENGUIN, "future-tool"] };
      if (path === "/api/token-usage/sync") uploaded = body;
      return { ok: true };
    },
  });
  await c.sync();
  assert.equal(uploaded.rows.length, 1);
  assert.equal(uploaded.rows[0].client, "codex");
  // 本机快照仍保留服务端暂不支持的来源，供总览与报表使用。
  assert.equal(c.state().snapshot.rows.length, 2);
  assert.match(c.state().message, /社区服务端暂不支持 PenguinHarness/);
  assert.doesNotMatch(c.state().message, /暂无社区榜单/);
  assert.equal(c.state().pendingUpload, false);
});
for (const [name, capabilities] of [
  ["404 from an older server", async () => {
    throw Object.assign(new Error("Not Found"), { status: 404 });
  }],
  ["a malformed response", async () => ({ ok: true })],
  ["an empty client list", async () => ({ clients: [] })],
  ["a timeout", () => new Promise(() => {})],
]) {
  test(`capabilities fall back to the built-in UPLOAD_CLIENTS on ${name}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let uploaded;
    const { c } = fixture({
      settings: penguinSettings,
      collect: async () => penguinSnapshot(),
      api: async (_site, path, body) => {
        if (path === "/api/token-usage/capabilities") return capabilities();
        if (path === "/api/token-usage/sync") uploaded = body;
        return { ok: true };
      },
    });
    const flight = c.sync();
    for (let i = 0; i < 20 && !uploaded; i++) {
      await new Promise((r) => setImmediate(r));
      t.mock.timers.tick(CAPABILITIES_TIMEOUT_MS);
    }
    await flight;
    assert.deepEqual(uploaded.rows.map((r) => r.client), ["codex", "penguin"]);
    assert.equal(c.capabilities.clients, null);
  });
}
test("capabilities are cached per site and retried sooner after a failure", async () => {
  let requests = 0;
  let fail = true;
  const { c } = fixture({
    api: async (_site, path) => {
      if (path !== "/api/token-usage/capabilities") return { ok: true };
      requests++;
      if (fail) throw Object.assign(new Error("Not Found"), { status: 404 });
      return { clients: ["codex"] };
    },
  });
  const t0 = 1_000_000;
  assert.equal(await c.uploadCapabilities(t0), null);
  assert.equal(await c.uploadCapabilities(t0 + CAPABILITIES_RETRY_MS - 1), null);
  assert.equal(requests, 1);
  fail = false;
  assert.deepEqual(await c.uploadCapabilities(t0 + CAPABILITIES_RETRY_MS), ["codex"]);
  assert.equal(requests, 2);
  const t1 = t0 + CAPABILITIES_RETRY_MS;
  assert.deepEqual(await c.uploadCapabilities(t1 + CAPABILITIES_TTL_MS - 1), ["codex"]);
  assert.equal(requests, 2);
  await c.uploadCapabilities(t1 + CAPABILITIES_TTL_MS);
  assert.equal(requests, 3);
  // 换站点后不复用上一个站点的列表。
  c.settings.site = "http://localhost:3108";
  await c.uploadCapabilities(t1 + CAPABILITIES_TTL_MS);
  assert.equal(requests, 4);
});
test("unsupported_source rejection drops the cached capabilities so the next sync refetches", async () => {
  let capabilityRequests = 0;
  let reject = true;
  let uploaded;
  const { c } = fixture({
    settings: penguinSettings,
    collect: async () => penguinSnapshot(),
    api: async (_site, path, body) => {
      if (path === "/api/token-usage/capabilities") {
        capabilityRequests++;
        return { clients: capabilityRequests === 1 ? UPLOAD_CLIENTS : SERVER_CLIENTS_WITHOUT_PENGUIN };
      }
      if (reject)
        throw Object.assign(new Error("不支持的来源"), {
          status: 400,
          code: "unsupported_source",
          clients: ["penguin"],
        });
      uploaded = body;
      return { ok: true };
    },
  });
  await c.sync();
  assert.equal(c.state().pendingUpload, true);
  assert.equal(c.state().uploadError.serverCode, "unsupported_source");
  assert.match(c.state().uploadError.suggestion, /暂不支持/);
  assert.equal(c.capabilities, null);
  reject = false;
  await c.sync();
  assert.equal(capabilityRequests, 2);
  assert.deepEqual(uploaded.rows.map((r) => r.client), ["codex"]);
  assert.match(c.state().message, /社区服务端暂不支持 PenguinHarness/);
});
test("sync uploads an empty snapshot when every recorded source is unsupported by the server", async () => {
  // 服务端按设备整份替换；空快照用于清掉此前上传、现已不再记录的来源。
  let uploads = 0;
  let uploaded;
  const { c } = fixture({
    settings: penguinSettings,
    collect: async () => penguinSnapshot(false),
    api: async (_site, path, body) => {
      if (path === "/api/token-usage/capabilities")
        return { clients: SERVER_CLIENTS_WITHOUT_PENGUIN };
      if (path === "/api/token-usage/sync") {
        uploads++;
        uploaded = body;
      }
      return { ok: true };
    },
  });
  await c.sync();
  assert.equal(uploads, 1);
  assert.deepEqual(uploaded.rows, []);
  assert.equal(c.state().pendingUpload, false);
  assert.match(c.state().message, /社区服务端暂不支持 PenguinHarness/);
  assert.equal(c.state().snapshot.rows.length, 1);
});

test("upload failure preserves pendingUpload, surfaces structured error details, and clears on retry", async () => {
  const today = todayISO();
  const snap = {
    version: 1,
    collector: "club-usage@1",
    captured_at: `${today}T10:00:00.000Z`,
    rows: [
      {
        date: today,
        client: "zcode",
        model: "glm-5",
        input: 100,
        output: 20,
        cache_read: 0,
        cache_write: 0,
        reasoning: 0,
      },
    ],
  };
  let shouldFail = true;
  const c = new UsageController({
    settings: {
      token: "tok",
      enabled: true,
      sources: { zcode: true },
    },
    save: async () => {},
    collect: async () => snap,
    api: async (_site, path, _body, _token, _method, fetchImpl) => {
      if (path !== "/api/token-usage/sync") return { ok: true };
      if (shouldFail) {
        return await request(
          "https://changzhouai.club",
          path,
          {},
          "tok",
          "POST",
          async () =>
            new Response(
              JSON.stringify({
                message: "统计日期超过服务器当前日期",
                code: "DATE_OUT_OF_RANGE",
                client: "zcode",
                date: "2026-12-14",
                field: "date",
                reason: "统计日期超过服务器当前日期 2026-12-13",
                suggestion: "检查本机系统时间及原始统计记录。",
              }),
              {
                status: 422,
                headers: {
                  "content-type": "application/json",
                  "x-request-id": "req_test_123",
                },
              },
            ),
        );
      }
      return { ok: true };
    },
  });

  await c.sync();
  const failedState = c.state();
  assert.equal(failedState.pendingUpload, true);
  assert.equal(failedState.uploadError.httpStatus, 422);
  assert.equal(failedState.uploadError.serverCode, "DATE_OUT_OF_RANGE");
  assert.equal(failedState.uploadError.requestId, "req_test_123");
  assert.equal(failedState.uploadError.client, "zcode");
  assert.equal(failedState.uploadError.clientLabel, "ZCode");
  assert.equal(failedState.uploadError.date, "2026-12-14");
  assert.equal(failedState.uploadError.field, "date");
  assert.equal(failedState.uploadError.batch.rows, 1);

  shouldFail = false;
  await c.sync();
  assert.equal(c.state().pendingUpload, false);
  assert.equal(c.state().uploadError, null);
});

test("theme defaults to system, persists valid values, and rejects invalid input", async () => {
  const { c, saved } = fixture({ settings: { theme: "invalid-legacy" } });
  assert.equal(c.state().theme, "system");
  await c.setTheme("dark");
  assert.equal(c.state().theme, "dark");
  assert.equal(saved.at(-1).theme, "dark");
  await c.setTheme("light");
  assert.equal(c.state().theme, "light");
  await assert.rejects(() => c.setTheme("neon"), /无效的外观主题/);
  assert.equal(c.state().theme, "light");
});

test("a failed theme write keeps the committed theme for subsequent usage saves", async () => {
  const started = Promise.withResolvers();
  const write = Promise.withResolvers();
  const saved = [];
  const emitted = [];
  const { c } = fixture({
    settings: { theme: "light" },
    save: async (next) => {
      if (next.theme === "dark") {
        started.resolve();
        await write.promise;
      }
      saved.push(next);
    },
    changed: (state) => emitted.push(state.theme),
  });
  const changing = c.setTheme("dark");
  const failure = assert.rejects(changing, /disk full/);
  await started.promise;
  assert.equal(c.state().theme, "light");
  const pausing = c.pause();
  write.reject(new Error("disk full"));
  await failure;
  await pausing;
  assert.deepEqual(emitted, ["light"]);
  assert.equal(saved.at(-1).theme, "light");
  assert.equal(saved.at(-1).enabled, false);
  await c.setTheme("system");
  assert.equal(c.state().theme, "system");
});

test("theme writes preserve saved usage and carry forward into queued saves", async () => {
  const started = Promise.withResolvers();
  const write = Promise.withResolvers();
  const saved = [];
  const { c } = fixture({
    settings: { theme: "light" },
    save: async (next) => {
      if (!saved.length) {
        started.resolve();
        await write.promise;
      }
      saved.push(next);
    },
  });
  const collecting = c.sync({ upload: false });
  await started.promise;
  const changing = c.setTheme("dark");
  write.resolve();
  await Promise.all([collecting, changing]);
  assert.equal(saved.at(-1).snapshot.rows[0].model, "fixture-model");
  assert.equal(saved.at(-1).theme, "dark");
  await Promise.all([c.setTheme("system"), c.pause()]);
  assert.equal(c.state().theme, "system");
  assert.equal(saved.at(-1).theme, "system");
  assert.equal(saved.at(-1).enabled, false);
  assert.equal(saved.at(-1).snapshot.rows[0].model, "fixture-model");
});
