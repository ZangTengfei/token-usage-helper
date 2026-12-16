import test from "node:test";
import assert from "node:assert/strict";
import {
  upload,
  fetchCapabilities,
  resetCapabilitiesCache,
  uploadPayload as helperUploadPayload,
} from "../../../public/tools/club-usage.mjs";
import {
  parseCapabilities,
  uploadClients,
  uploadPayload,
  uploadNote,
} from "../renderer/analytics.mjs";
import { UPLOAD_CLIENTS } from "../renderer/source-catalog.mjs";

const NEW_SOURCES = ["penguin", "stepcode", "minimax", "raccoon", "muse", "commandcode", "mimocode"];
const row = (client) => ({
  date: "2026-12-01",
  client,
  model: "m",
  input: 1,
  output: 1,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
});
const snap = (...clients) => ({
  version: 1,
  collector: "club-usage@1",
  captured_at: "2026-12-01T00:00:00.000Z",
  rows: clients.map(row),
  hours: [],
});

test("issue #25 sources are open for upload in the catalog", () => {
  for (const id of NEW_SOURCES) assert.ok(UPLOAD_CLIENTS.includes(id), id);
});

test("parseCapabilities accepts only a non-empty string list", () => {
  assert.deepEqual(parseCapabilities({ clients: ["codex", " penguin ", "codex"] }), ["codex", "penguin"]);
  assert.equal(parseCapabilities(null), null);
  assert.equal(parseCapabilities({ ok: true }), null);
  assert.equal(parseCapabilities({ clients: [] }), null);
  assert.equal(parseCapabilities({ clients: ["codex", 1] }), null);
  assert.equal(parseCapabilities({ clients: "codex" }), null);
});

test("upload clients are the catalog intersected with the server list, else the catalog", () => {
  assert.deepEqual(uploadClients(["penguin", "codex", "future-tool"]), ["codex", "penguin"]);
  assert.deepEqual(uploadClients(null), UPLOAD_CLIENTS);
});

test("uploadPayload separates server-unsupported sources and names every one", () => {
  const { payload, omitted, unsupported } = uploadPayload(
    snap("codex", "penguin", "stepcode", "minimax", "muse"),
    UPLOAD_CLIENTS.filter((id) => !NEW_SOURCES.includes(id)),
  );
  assert.deepEqual(payload.rows.map((r) => r.client), ["codex"]);
  assert.equal(Object.hasOwn(payload, "hours"), false);
  assert.deepEqual(omitted, []);
  assert.deepEqual(unsupported, ["penguin", "stepcode", "minimax", "muse"]);
  assert.equal(
    uploadNote({ omitted, unsupported }),
    "社区服务端暂不支持 PenguinHarness、StepCode、MiniMax Code、Muse Code，这些来源仅在本机统计。",
  );
  assert.equal(uploadNote({}), "");
  // 无服务端列表时退回内置清单：新来源照常上传。
  assert.deepEqual(
    uploadPayload(snap("codex", "penguin"), null).payload.rows.map((r) => r.client),
    ["codex", "penguin"],
  );
});

function fakeFetch(capabilities) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/api/token-usage/capabilities")) return capabilities();
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  return { impl, calls };
}
const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
const cfg = { site: "http://127.0.0.1:3107", token: "tok" };

test("helper upload intersects with the server list and reports unsupported sources", async () => {
  resetCapabilitiesCache();
  const { impl, calls } = fakeFetch(async () => json(200, { clients: ["codex"], collectors: [], limits: { rows: 1, days: 90 } }));
  const result = await upload(cfg, snap("codex", "penguin"), impl);
  const sent = JSON.parse(calls.find((c) => c.url.endsWith("/sync")).init.body);
  assert.deepEqual(sent.rows.map((r) => r.client), ["codex"]);
  assert.deepEqual(result.unsupported, ["penguin"]);
  assert.equal(result.uploaded, 1);
});

for (const [name, response] of [
  ["404 from an older server", async () => json(404, { error: "not_found" })],
  ["a network failure", async () => { throw new Error("timeout"); }],
  ["a malformed body", async () => json(200, { clients: "codex" })],
]) {
  test(`helper upload falls back to the built-in list on ${name}`, async () => {
    resetCapabilitiesCache();
    const { impl, calls } = fakeFetch(response);
    const result = await upload(cfg, snap("codex", "penguin"), impl);
    const sent = JSON.parse(calls.find((c) => c.url.endsWith("/sync")).init.body);
    assert.deepEqual(sent.rows.map((r) => r.client), ["codex", "penguin"]);
    assert.deepEqual(result.unsupported, []);
  });
}

test("helper caches capabilities and refetches after unsupported_source", async () => {
  resetCapabilitiesCache();
  let capabilityCalls = 0;
  let reject = true;
  const impl = async (url) => {
    if (url.endsWith("/capabilities")) {
      capabilityCalls++;
      return json(200, { clients: UPLOAD_CLIENTS });
    }
    if (reject) return json(400, { error: "unsupported_source", message: "不支持的来源", clients: ["penguin"] });
    return json(200, { ok: true });
  };
  await assert.rejects(upload(cfg, snap("codex", "penguin"), impl), /不支持的来源/);
  reject = false;
  await upload(cfg, snap("codex"), impl);
  await upload(cfg, snap("codex"), impl);
  assert.equal(capabilityCalls, 2);
  // 失败结果 10 分钟内不重复请求。
  resetCapabilitiesCache();
  let failures = 0;
  const failing = async () => { failures++; return json(404, {}); };
  assert.equal(await fetchCapabilities(cfg.site, failing, 0), null);
  assert.equal(await fetchCapabilities(cfg.site, failing, 9 * 60_000), null);
  assert.equal(failures, 1);
  await fetchCapabilities(cfg.site, failing, 10 * 60_000);
  assert.equal(failures, 2);
  assert.deepEqual(helperUploadPayload(snap("codex"), null).unsupported, []);
});
