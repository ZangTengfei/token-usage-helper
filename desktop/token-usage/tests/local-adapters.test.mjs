import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  collectLocalSources,
  detectLocalSources,
} from "../../../public/tools/local-usage-adapters.mjs";
import { collect, dateWindow } from "../../../public/tools/club-usage.mjs";
import { normalizeLocalSnapshot, dashboard } from "../renderer/analytics.mjs";
const sources = ["zcode", "teleagent", "qoder", "kiro", "penguin", "stepcode"];
const day = dateWindow().until,
  iso = day + "T02:00:01Z",
  ms = Date.parse(iso);
const substitute = (text) =>
  text
    .replaceAll("$DAY", day)
    .replaceAll("$ISO", iso)
    .replaceAll('"$MS"', String(ms))
    .replaceAll("$MS", String(ms));
async function home(t) {
  const p = await mkdtemp(join(tmpdir(), "club-local-adapters-"));
  t.after(() => rm(p, { recursive: true, force: true }));
  return p;
}
async function log(root, path, rows) {
  const dest = join(root, path);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(
    dest,
    rows.map(JSON.stringify).join("\n") + "\n{incomplete-tail",
  );
}
const sorted = (rows) =>
  rows
    .toSorted((a, b) =>
      JSON.stringify([a.client, a.model]).localeCompare(
        JSON.stringify([b.client, b.model]),
      ),
    )
    .map((r) => ({
      ...r,
      ...(r.unavailable ? { unavailable: r.unavailable.toSorted() } : {}),
    }));
test("shared SQLite/JSONL corpus: real counters, platform roots, dedup, incomplete/credits/text exclusion and provenance", async (t) => {
  const root = await home(t),
    f = JSON.parse(
      substitute(
        await readFile(
          new URL("./fixtures/local-adapters.json", import.meta.url),
          "utf8",
        ),
      ),
    );
  for (const entry of f.databases) {
    const path = join(root, entry.path);
    await mkdir(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    db.exec(entry.schema);
    for (const r of entry.rows) {
      const fields = Object.keys(r);
      db.prepare(
        `INSERT INTO ${entry.table} (${fields.join(",")}) VALUES(${fields.map(() => "?").join(",")})`,
      ).run(
        ...Object.values(r).map((v) =>
          typeof v === "string" ? substitute(v) : v,
        ),
      );
    }
    db.close();
  }
  for (const entry of f.logs) await log(root, entry.path, entry.rows);
  const detected = await detectLocalSources(root);
  for (const id of sources) assert.equal(detected[id], "found");
  const mirrored = join(root, ".kiro/sessions/cli/mirror.json");
  await mkdir(dirname(mirrored), { recursive: true });
  await writeFile(mirrored, "{incomplete mirror must not be read when DB exists");
  const actual = await collectLocalSources(
    root,
    sources,
    dateWindow().since,
    day,
  );
  assert.deepEqual(sorted(actual), sorted(f.expected));
  assert.doesNotMatch(JSON.stringify(actual), /PRIVATE|credits|session|uuid/);
  const snapshot = await collect(undefined, sources, root); // Custom-only collection must never invoke npx/Tokscale.
  assert.equal(snapshot.collector, "club-usage@1");
  assert.deepEqual(
    sorted(normalizeLocalSnapshot(snapshot).rows),
    sorted(f.expected),
  );
  assert.deepEqual(
    dashboard(snapshot, { client: "qoder" }).unavailable.toSorted(),
    ["cache_write", "reasoning"],
  );
});
test("ZCode legacy JSONL requires numerical usage; authoritative cache totals split correctly", async (t) => {
  const root = await home(t);
  await log(root, ".zcode/projects/p/session.jsonl", [
    { role: "user", content: "PRIVATE".repeat(100) },
    { role: "assistant", content: "PRIVATE".repeat(100) },
    {
      role: "assistant",
      model: "glm-fixture",
      sessionId: "s",
      timestamp: iso,
      usage: {
        input: 100,
        output: 30,
        cache_read: 20,
        cache_write: 5,
        reasoning: 5,
        total: 130,
      },
    },
  ]);
  const r = await collectLocalSources(root, ["zcode"], dateWindow().since, day);
  assert.deepEqual(r, [
    {
      date: day,
      client: "zcode",
      model: "glm-fixture",
      input: 75,
      output: 25,
      cache_read: 20,
      cache_write: 5,
      reasoning: 5,
    },
  ]);
});
test("unmeasured Qoder credits and text create no zero-token rows; absent adapters stay absent", async (t) => {
  const root = await home(t);
  const detected = await detectLocalSources(root);
  for (const id of [...sources, "raccoon"]) assert.equal(detected[id], "absent");
  await log(root, ".qoder-cn/projects/p/s.jsonl", [
    {
      type: "assistant",
      timestamp: iso,
      message: {
        model: "q",
        usage: { input_tokens: 0, output_tokens: 0, credits: 9 },
      },
    },
  ]);
  assert.deepEqual(
    await collectLocalSources(root, ["qoder"], dateWindow().since, day),
    [],
  );
});
test("invalid counters or unsupported existing schema fail without overwriting prior snapshots", async (t) => {
  const root = await home(t);
  await log(root, ".qoder/projects/p/s.jsonl", [
    {
      type: "assistant",
      timestamp: iso,
      message: {
        usage: {
          prompt_tokens: 5,
          completion_tokens: 2,
          cache_read_input_tokens: 10,
        },
      },
    },
  ]);
  await assert.rejects(
    collectLocalSources(root, ["qoder"], dateWindow().since, day),
    /缓存/,
  );
  const path = join(root, ".zcode/cli/db/db.sqlite");
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE unrelated(id)");
  db.close();
  await assert.rejects(
    collectLocalSources(root, ["zcode"], dateWindow().since, day),
    /结构/,
  );
});

test("ambiguous generic overlap fails safely and absent cache metrics stay unknown", async (t) => {
  const root = await home(t);
  await log(root, ".zcode/projects/p/s.jsonl", [
    {
      role: "assistant",
      timestamp: iso,
      usage: { input: 100, output: 30, cache_read: 20 },
    },
  ]);
  await assert.rejects(
    collectLocalSources(root, ["zcode"], dateWindow().since, day),
    /总量/,
  );
  await log(root, ".qoder/projects/p/s.jsonl", [
    {
      type: "assistant",
      timestamp: iso,
      message: {
        usage: {
          input: 100,
          output: 30,
          cache_read: 20,
        },
      },
    },
  ]);
  await assert.rejects(
    collectLocalSources(root, ["qoder"], dateWindow().since, day),
    /口径/,
  );
});

test('a standalone downloaded helper still runs help without companion modules', async t => {
  const { copyFile, realpath } = await import('node:fs/promises');
  const { spawnSync } = await import('node:child_process');
  const root = await home(t),path = join(root,'club-usage.mjs');
  await copyFile(new URL('../../../public/tools/club-usage.mjs',import.meta.url),path);
  const result=spawnSync(process.execPath,[await realpath(path),'help'],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/preview/);
});

test("Kiro CLI snapshots deduplicate copies, exclude credits/context/text and protect invalid counters", async (t) => {
  const root = await home(t), dir = join(root, ".kiro/sessions/cli");
  await mkdir(dir, { recursive: true });
  const session = {session_id: "PRIVATE_SESSION", session_state: {
    rts_model_state: {model_info: {model_id: "kiro-cli"}},
    conversation_metadata: {user_turn_metadatas: [
      {end_timestamp: ms / 1000, input_token_count: 80, output_token_count: 30, cache_read_input_token_count: 20, cache_write_input_token_count: 5},
      {end_timestamp: iso, input_token_count: 0, output_token_count: 0, context_usage_percentage: 60, assistant_response_length: 9999, metering_usage: [{unit: "credit", value: 10}]},
      {end_timestamp: iso, input_token_count: 7},
      {input_token_count: 900, output_token_count: 900},
    ]},
  }};
  await writeFile(join(dir, "s.json"), JSON.stringify(session));
  await writeFile(join(dir, "copy.json"), JSON.stringify(session));
  await writeFile(join(dir, "s.jsonl"), JSON.stringify({kind: "AssistantMessage", data: {content: "PRIVATE_TEXT"}}));
  const rows = await collectLocalSources(root, ["kiro"], dateWindow().since, day);
  assert.deepEqual(rows, [{date: day, client: "kiro", model: "kiro-cli", input: 87, output: 30, cache_read: 20, cache_write: 5, reasoning: 0, unavailable: ["cache_read", "cache_write", "output", "reasoning"]}]);
  session.session_state.conversation_metadata.user_turn_metadatas[0].input_token_count = -1;
  await writeFile(join(dir, "s.json"), JSON.stringify(session));
  await assert.rejects(collectLocalSources(root, ["kiro"], dateWindow().since, day), /非负整数/);
  // Disabled sources never open incompatible Kiro metadata.
  assert.deepEqual(await collectLocalSources(root, ["qoder"], dateWindow().since, day), []);
});

test("ZCode completed status retains 90-day history even when old rows have no completion timestamp", async (t) => {
  const root = await home(t), p = join(root, '.zcode/cli/db/db.sqlite');
  await mkdir(dirname(p), {recursive:true});
  const db = new DatabaseSync(p);
  db.exec(`CREATE TABLE model_usage(id TEXT PRIMARY KEY,session_id TEXT,model_id TEXT,status TEXT,started_at INTEGER,completed_at INTEGER,input_tokens INTEGER,output_tokens INTEGER,computed_total_tokens INTEGER);`);
  const insert = db.prepare('INSERT INTO model_usage VALUES(?,?,?,?,?,?,?,?,?)');
  for(let i=0;i<91;i++) {
    const time = ms-i*86400000;
    insert.run(`call-${i}`,'private-session','zcode-history','completed',time,i<7?time:null,100,30,130);
  }
  for(const status of ['running','failed','cancelled',null])
    insert.run(`skip-${status}`,'private-session','zcode-history',status,ms,ms,1000,300,1300);
  db.close();
  // DB remains authoritative: do not add mirrored transcript counts.
  await log(root,'.zcode/projects/p/mirror.jsonl',[{role:'assistant',timestamp:iso,model:'zcode-history',usage:{input:999,output:999}}]);
  const snapshot = await collect(undefined,['zcode'],root);
  assert.equal(snapshot.rows.length,90);
  for(const range of [7,30,90]) {
    const d = dashboard(snapshot,{client:'zcode',range});
    assert.equal(d.days.filter(day=>day.known).length,range);
    assert.equal(d.days.reduce((n,day)=>n+day.total,0),range*130);
  }
});

test('Qoder CLI SDK usage needs no total or Credits; cache buckets are separate from input', async t => {
  const root = await home(t);
  const usage = {input_tokens:100,output_tokens:30,cache_read_input_tokens:20,cache_creation_input_tokens:5};
  const call = u => ({type:'assistant',timestamp:iso,sessionId:'s',message:{id:'call',model:'qoder-sdk',usage:u}});
  await log(root,'.qoder/projects/p/s.jsonl',[call(usage)]);
  const rows = await collectLocalSources(root,['qoder'],dateWindow().since,day);
  assert.equal(rows.length,1);
  assert.deepEqual([rows[0].input,rows[0].output,rows[0].cache_read,rows[0].cache_write],[100,30,20,5]);
  await log(root,'.qoder/projects/p/s.jsonl',[call({...usage,credits:999})]);
  assert.deepEqual(await collectLocalSources(root,['qoder'],dateWindow().since,day),rows);
});

test('Qoder CLI distinguishes native SDK, OpenAI and explicit totals; Credits cannot bypass ambiguity', async t => {
  const root = await home(t);
  const cases = [
    [{input_tokens:100,output_tokens:30,cache_read_input_tokens:20,cache_creation_input_tokens:5,total_tokens:130},[75,30,20,5,0]],
    [{input_tokens:100,output_tokens:30,cache_read_input_tokens:20,cache_creation_input_tokens:5,total_tokens:155},[100,30,20,5,0]],
    [{prompt_tokens:100,completion_tokens:30,cache_read_input_tokens:20,cache_creation_input_tokens:5},[75,30,20,5,0]],
    [{input_tokens:100,output_tokens:30,cache_read_input_tokens:20,reasoning_tokens:5},[100,25,20,0,5]],
    [{input_tokens:0,output_tokens:0,cache_creation_input_tokens:123},[0,0,0,123,0]],
  ];
  for (const [usage,expected] of cases) {
    await log(root,'.qoder/projects/p/s.jsonl',[{type:'assistant',timestamp:iso,message:{id:'call',usage}}]);
    const [row] = await collectLocalSources(root,['qoder'],dateWindow().since,day);
    assert.deepEqual(['input','output','cache_read','cache_write','reasoning'].map(k=>row[k]),expected);
  }
  for(const extra of [{},{credits:99}]) {
    await log(root,'.qoder/projects/p/s.jsonl',[{type:'assistant',timestamp:iso,message:{usage:{input:100,output:30,cache_read:20,...extra}}}]);
    await assert.rejects(collectLocalSources(root,['qoder'],dateWindow().since,day),/口径无法识别/);
  }
});

test("PenguinHarness respects PENGUIN_HOME, WAL mode, filters aborted/purpose and rejects invalid rows", async (t) => {
  const root = await home(t);
  const custom = join(root, "custom-penguin");
  const dbPath = join(custom, "web.db");
  await mkdir(custom, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE usage_records(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      date TEXT NOT NULL,
      project_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      origin_session_id TEXT,
      provider TEXT NOT NULL,
      model_id TEXT NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      output INTEGER NOT NULL,
      total INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'completed',
      purpose TEXT
    );`);
  const insert = db.prepare(
    "INSERT INTO usage_records(ts,date,project_id,agent_id,session_id,provider,model_id,cache_read,cache_write,output,total,status,purpose) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
  );
  insert.run(iso, day, "default_project", "default_agent", "PRIVATE_SESSION", "penguin-go", "gemini-4-hydrogen", 100, 40, 10, 150, "completed", null);
  insert.run(iso, day, "default_project", "default_agent", "PRIVATE_SESSION", "penguin-go", "gemini-4-hydrogen", 0, 0, 0, 0, "aborted", null);
  insert.run(iso, day, "default_project", "default_agent", "PRIVATE_SESSION", "penguin-go", "gemini-4-hydrogen", 0, 1000, 0, 1000, "completed", "builtin:web_search");
  insert.run("2020-01-01T00:00:00Z", "2020-01-01", "default_project", "default_agent", "PRIVATE_SESSION", "penguin-go", "gemini-4-hydrogen", 500, 500, 50, 1050, "completed", null);
  assert.deepEqual((await detectLocalSources(root, { PENGUIN_HOME: custom })).penguin, "found");
  const rows = await collectLocalSources(root, ["penguin"], dateWindow().since, day, { PENGUIN_HOME: custom });
  assert.deepEqual(rows, [{
    date: day,
    client: "penguin",
    model: "gemini-4-hydrogen",
    input: 0,
    output: 10,
    cache_read: 100,
    cache_write: 40,
    reasoning: 0,
    unavailable: ["input", "reasoning"],
  }]);
  insert.run(iso, day, "default_project", "default_agent", "s", "penguin-go", "gemini-4-hydrogen", -1, 10, 5, 14, "completed", null);
  await assert.rejects(
    collectLocalSources(root, ["penguin"], dateWindow().since, day, { PENGUIN_HOME: custom }),
    /非负整数/
  );
  db.close();
});

test("StepCode respects STEPCODE_HOME, dedupes calls, deducts reasoning from output, and rejects invalid totals", async (t) => {
  const root = await home(t);
  const custom = join(root, "custom-stepcode");
  const logDir = join(custom, "agent/sessions/--test-workspace--");
  await mkdir(logDir, { recursive: true });
  const file = join(logDir, "session.jsonl");
  const lines = [
    { type: "session", id: "sc-sess", timestamp: iso },
    { type: "model_change", id: "mc", timestamp: iso, modelId: "step-5" },
    {
      type: "message",
      id: "msg1",
      timestamp: iso,
      message: {
        role: "assistant",
        model: "step-5",
        usage: { input: 100, output: 50, cacheRead: 30, cacheWrite: 10, reasoning: 15, totalTokens: 190 },
      },
    },
    // Duplicate call
    {
      type: "message",
      id: "msg1",
      timestamp: iso,
      message: {
        role: "assistant",
        model: "step-5",
        usage: { input: 100, output: 50, cacheRead: 30, cacheWrite: 10, reasoning: 15, totalTokens: 190 },
      },
    },
    // Zero-token call
    {
      type: "message",
      id: "zero",
      timestamp: iso,
      message: {
        role: "assistant",
        model: "step-5",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 },
      },
    },
    // Historical record
    {
      type: "message",
      id: "old",
      timestamp: "2020-01-01T00:00:00Z",
      message: {
        role: "assistant",
        model: "step-5",
        usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 70 },
      },
    },
  ];
  await writeFile(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  assert.deepEqual((await detectLocalSources(root, { STEPCODE_HOME: custom })).stepcode, "found");
  const rows = await collectLocalSources(root, ["stepcode"], dateWindow().since, day, { STEPCODE_HOME: custom });
  assert.deepEqual(rows, [{
    date: day,
    client: "stepcode",
    model: "step-5",
    input: 100,
    output: 35,
    cache_read: 30,
    cache_write: 10,
    reasoning: 15,
  }]);

  // Inconsistent total must reject
  const badFile = join(logDir, "bad.jsonl");
  await writeFile(
    badFile,
    JSON.stringify({
      type: "message",
      id: "bad",
      timestamp: iso,
      message: {
        role: "assistant",
        model: "step-5",
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 999 },
      },
    }) + "\n",
  );
  await assert.rejects(
    collectLocalSources(root, ["stepcode"], dateWindow().since, day, { STEPCODE_HOME: custom }),
    /总量与分项不一致/
  );

  // Reasoning > output must reject
  await writeFile(
    badFile,
    JSON.stringify({
      type: "message",
      id: "bad2",
      timestamp: iso,
      message: {
        role: "assistant",
        model: "step-5",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 10 },
      },
    }) + "\n",
  );
  await assert.rejects(
    collectLocalSources(root, ["stepcode"], dateWindow().since, day, { STEPCODE_HOME: custom }),
    /推理分项超过输出总量/
  );
});

test("Raccoon (商汤小浣熊) respects RACCOON_HOME, extracts usage_metadata & stages, dedupes turns, and rejects inconsistent totals", async (t) => {
  const root = await home(t);
  const custom = join(root, "custom-raccoon");
  await mkdir(custom, { recursive: true });
  const dbPath = join(custom, "local-chat.sqlite3");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      type TEXT,
      turn_id TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at_ms INTEGER,
      updated_at_ms INTEGER,
      payload_json TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO sessions(id, payload_json) VALUES (?, ?)").run(
    "s1",
    JSON.stringify({ workspace_binding: { modelBinding: { model: "sn-glm-5-3-flash" } } }),
  );
  db.prepare("INSERT INTO sessions(id, payload_json) VALUES (?, ?)").run(
    "s2",
    JSON.stringify({ clientBinding: { modelBinding: { model: "sn-sensenova-6-8-flash" } } }),
  );
  const insertMsg = db.prepare(
    "INSERT INTO messages(session_id, role, type, turn_id, active, created_at_ms, updated_at_ms, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  // 1. usage_metadata.token_usage
  insertMsg.run(
    "s1", "assistant", "think", "t1", 1, ms, ms,
    JSON.stringify({
      usage_metadata: {
        token_usage: { promptTokens: 1000, completionTokens: 200, totalTokens: 1200 },
        completed_at: ms,
      },
    }),
  );
  // 2. duplicate local_agent_progress for same turn_id t1 -> must NOT double-count
  insertMsg.run(
    "s1", "assistant", "local_agent_progress", "t1", 1, ms, ms,
    JSON.stringify({
      content: JSON.stringify({
        usage: { tokenUsage: { promptTokens: 1000, completionTokens: 200, totalTokens: 1200 } },
        updatedAt: ms - 10,
      }),
    }),
  );
  // 3. stages format on s2
  insertMsg.run(
    "s2", "assistant", "text", "t2", 1, ms, ms,
    JSON.stringify({
      stages: [
        { type: "think", content: "private" },
        {
          type: "local_agent_progress",
          content: {
            usage: { tokenUsage: { promptTokens: 500, completionTokens: 50, totalTokens: 550 } },
            updatedAt: ms,
          },
        },
      ],
    }),
  );
  // 4. inactive message -> excluded
  insertMsg.run(
    "s1", "assistant", "think", "t3", 0, ms, ms,
    JSON.stringify({
      usage_metadata: {
        token_usage: { promptTokens: 9999, completionTokens: 9999, totalTokens: 19998 },
        completed_at: ms,
      },
    }),
  );
  // 5. old out-of-window message -> excluded
  insertMsg.run(
    "s1", "assistant", "think", "t4", 1, 1577836800000, 1577836800000,
    JSON.stringify({
      usage_metadata: {
        token_usage: { promptTokens: 888, completionTokens: 112, totalTokens: 1000 },
        completed_at: 1577836800000,
      },
    }),
  );
  db.close();

  assert.equal((await detectLocalSources(root)).raccoon, "absent");
  assert.equal((await detectLocalSources(root, { RACCOON_HOME: custom })).raccoon, "found");
  const rows = await collectLocalSources(root, ["raccoon"], dateWindow().since, day, { RACCOON_HOME: custom });
  assert.deepEqual(rows, [
    {
      date: day,
      client: "raccoon",
      model: "sn-glm-5-3-flash",
      input: 1000,
      output: 200,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
      unavailable: ["cache_read", "cache_write", "reasoning"],
    },
    {
      date: day,
      client: "raccoon",
      model: "sn-sensenova-6-8-flash",
      input: 500,
      output: 50,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
      unavailable: ["cache_read", "cache_write", "reasoning"],
    },
  ]);

  // Inconsistent totalTokens must reject
  const badDb = new DatabaseSync(dbPath);
  badDb.prepare(
    "INSERT INTO messages(session_id, role, type, turn_id, active, created_at_ms, updated_at_ms, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "s1", "assistant", "think", "bad1", 1, ms, ms,
    JSON.stringify({
      usage_metadata: {
        token_usage: { promptTokens: 100, completionTokens: 50, totalTokens: 999 },
        completed_at: ms,
      },
    }),
  );
  badDb.close();
  await assert.rejects(
    collectLocalSources(root, ["raccoon"], dateWindow().since, day, { RACCOON_HOME: custom }),
    /总量与分项不一致/,
  );
});

test("MiniMax Code respects MINIMAX_HOME, combines v1 sqlite.db and v2 messages.jsonl, dedupes, and rejects inconsistent totals", async (t) => {
  const root = await home(t);
  const custom = join(root, "custom-minimax");
  await mkdir(custom, { recursive: true });
  const day = dateWindow().until;
  const ms = Date.parse(day + "T02:00:00.000Z");

  // v1 sqlite.db
  const dbPath = join(custom, "sqlite.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE token_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      framework_type TEXT NOT NULL,
      turn_id TEXT,
      model TEXT,
      ts INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.prepare(
    "INSERT INTO token_usage(session_id, agent_name, framework_type, turn_id, model, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("mvs_1", "coder", "opencode", "msg_1", "minimax/MiniMax-M2.7", ms, 2000, 150, 0, 500, 0);
  // Historical v1 record outside window
  db.prepare(
    "INSERT INTO token_usage(session_id, agent_name, framework_type, turn_id, model, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("mvs_old", "coder", "opencode", "msg_old", "minimax/MiniMax-M2.7", Date.parse("2020-01-01T00:00:00Z"), 999, 99, 0, 0, 0);
  db.close();

  // v2 sessions/YYYY/MM/DD/<session>/messages.jsonl
  const sessionDir = join(custom, "v2/sessions/2026/10/19/15-35-20-session_abc");
  await mkdir(sessionDir, { recursive: true });
  const v2Msg = {
    message_id: "msg-v2-1",
    turn_id: "t1",
    message: {
      role: "assistant",
      model: "MiniMax-M3.1-Flash",
      timestamp: ms,
      usage: { input: 3000, output: 200, cacheRead: 1000, cacheWrite: 50, totalTokens: 4250 },
    },
  };
  // A second billed call in the same turn (tool loop) must count on its own.
  const v2SameTurn = {
    message_id: "msg-v2-2",
    turn_id: "t1",
    message: {
      role: "assistant",
      model: "MiniMax-M3.1-Flash",
      timestamp: ms,
      usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 550 },
    },
  };
  const v2Zero = {
    message_id: "msg-v2-zero",
    turn_id: "t2",
    message: {
      role: "assistant",
      model: "MiniMax-M3.1-Flash",
      timestamp: ms,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    },
  };
  await writeFile(
    join(sessionDir, "messages.jsonl"),
    [v2Msg, v2Msg, v2SameTurn, v2Zero].map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
  // Non-messages.jsonl files must be ignored
  await writeFile(
    join(sessionDir, "ledger.jsonl"),
    JSON.stringify({
      message_id: "msg-ledger",
      message: {
        role: "assistant",
        model: "MiniMax-M3.1-Flash",
        timestamp: ms,
        usage: { input: 9999, output: 999, cacheRead: 0, cacheWrite: 0, totalTokens: 10998 },
      },
    }) + "\n",
  );

  assert.equal((await detectLocalSources(root, { MINIMAX_HOME: custom })).minimax, "found");
  const rows = await collectLocalSources(root, ["minimax"], dateWindow().since, day, { MINIMAX_HOME: custom });
  assert.deepEqual(rows, [
    {
      date: day,
      client: "minimax",
      model: "minimax/MiniMax-M2.7",
      input: 2000,
      output: 150,
      cache_read: 500,
      cache_write: 0,
      reasoning: 0,
    },
    {
      date: day,
      client: "minimax",
      model: "MiniMax-M3.1-Flash",
      input: 3500,
      output: 250,
      cache_read: 1000,
      cache_write: 50,
      reasoning: 0,
      unavailable: ["reasoning"],
    },
  ]);

  // Inconsistent totalTokens must reject
  await writeFile(
    join(sessionDir, "messages.jsonl"),
    JSON.stringify({
      message_id: "msg-bad",
      message: {
        role: "assistant",
        model: "MiniMax-M3.1-Flash",
        timestamp: ms,
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 999 },
      },
    }) + "\n",
  );
  await assert.rejects(
    collectLocalSources(root, ["minimax"], dateWindow().since, day, { MINIMAX_HOME: custom }),
    /总量与分项不一致/,
  );
});


