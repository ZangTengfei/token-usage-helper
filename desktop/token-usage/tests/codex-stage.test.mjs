import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  utimes,
  chmod,
  stat,
  rm,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { zstdCompressSync } from "node:zlib";
import {
  collect,
  stageCodex,
  cleanupCodexLinks,
  compactCodexFile,
  dateWindow,
} from "../../../public/tools/club-usage.mjs";

const nativeRequire = createRequire(
  new URL("../../token-usage-tauri/package.json", import.meta.url),
);
const executable = join(
  dirname(
    nativeRequire.resolve(
      process.platform === "win32"
        ? "@tokscale/cli-win32-x64-msvc"
        : "@tokscale/cli-darwin-arm64",
    ),
  ),
  process.platform === "win32" ? "tokscale.exe" : "tokscale",
);

function shift(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

test("Codex staging preserves resumed sessions, tolerates broken/truncated archives, handles write errors, and cleans up hardlinks", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-stage-fixture-"));
  const stage = await mkdtemp(join(tmpdir(), "codex-stage-target-"));
  const truncCodex = await mkdtemp(join(tmpdir(), "codex-trunc-src-"));
  const truncStage = await mkdtemp(join(tmpdir(), "codex-trunc-stage-"));
  try {
    const { until: today } = dateWindow();
    const expired = shift(today, -120);
    const cutoff = shift(today, -92);
    const stamp = `${today}T02:00:01Z`;
    const oldStamp = `${expired}T02:00:01Z`;
    const oldDate = new Date(oldStamp);
    const settledDate = new Date(Date.now() - 3_600_000);

    // 1. Pre-window YYYY/MM/DD archive with pre-cutoff mtime must be pruned without reading.
    const [ey, em, ed] = expired.split("-");
    const expiredDir = join(home, ".codex/sessions", ey, em, ed);
    await mkdir(expiredDir, { recursive: true });
    const expiredPath = join(
      expiredDir,
      `rollout-${expired}T02-00-01-01900000-0000-7000-8000-000000000001.jsonl.zst`,
    );
    await writeFile(
      expiredPath,
      Buffer.from("CORRUPT_EXPIRED_ARCHIVE_MUST_BE_SKIPPED"),
    );
    await utimes(expiredPath, oldDate, oldDate);

    // 2. Old directory date + recent mtime (resumed session) MUST be staged and counted.
    const resumedName = `rollout-${expired}T03-00-01-01900000-0000-7000-8000-000000000009.jsonl`;
    const resumedPath = join(expiredDir, resumedName);
    await writeFile(
      resumedPath,
      [
        JSON.stringify({
          timestamp: oldStamp,
          type: "session_meta",
          payload: {
            id: "01900000-0000-7000-8000-000000000009",
            timestamp: oldStamp,
            cwd: "/PRIVATE_PROJECT_PATH",
            model_provider: "openai",
          },
        }),
        JSON.stringify({
          timestamp: stamp,
          type: "turn_context",
          payload: {
            turn_id: "resume-1",
            model: "gpt-5-mini",
            cwd: "/PRIVATE_PROJECT_PATH",
          },
        }),
        JSON.stringify({
          timestamp: stamp,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 60,
                cached_input_tokens: 10,
                output_tokens: 20,
                reasoning_output_tokens: 5,
              },
              last_token_usage: {
                input_tokens: 60,
                cached_input_tokens: 10,
                output_tokens: 20,
                reasoning_output_tokens: 5,
              },
            },
          },
        }),
      ].join("\n") + "\n",
    );
    await utimes(resumedPath, settledDate, settledDate);

    // 3. Active .jsonl.zst rollout + corrupt/unreadable .jsonl.zst (skipped without failing sync).
    const [ty, tm, td] = today.split("-");
    const activeDir = join(home, ".codex/sessions", ty, tm, td);
    await mkdir(activeDir, { recursive: true });
    const brokenZst = join(
      activeDir,
      `rollout-${today}T01-00-01-01900000-0000-7000-8000-000000000099.jsonl.zst`,
    );
    await writeFile(
      brokenZst,
      Buffer.concat([
        Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
        Buffer.from("CORRUPT_HEADER"),
      ]),
    );
    await utimes(brokenZst, settledDate, settledDate);

    if (process.platform !== "win32") {
      const deniedPath = join(
        activeDir,
        `rollout-${today}T01-30-01-01900000-0000-7000-8000-000000000098.jsonl.zst`,
      );
      await writeFile(deniedPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
      await chmod(deniedPath, 0o000);
    }

    const zstName = `rollout-${today}T02-00-01-01900000-0000-7000-8000-000000000002.jsonl.zst`;
    const zstPath = join(activeDir, zstName);
    const records =
      [
        JSON.stringify({
          timestamp: stamp,
          type: "session_meta",
          payload: {
            id: "01900000-0000-7000-8000-000000000002",
            timestamp: stamp,
            cwd: "/PRIVATE_PROJECT_PATH",
            model_provider: "openai",
          },
        }),
        JSON.stringify({
          timestamp: stamp,
          type: "event_msg",
          payload: { type: "user_message", message: "PRIVATE_PROMPT_BODY" },
        }),
        `{"type":"response_item","payload":{"output":"${"X".repeat(17 * 1024 * 1024)}"}}`,
        JSON.stringify({
          timestamp: stamp,
          type: "turn_context",
          payload: {
            turn_id: "turn-1",
            model: "gpt-5-codex",
            cwd: "/PRIVATE_PROJECT_PATH",
          },
        }),
        JSON.stringify({
          timestamp: stamp,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 150,
                cached_input_tokens: 50,
                output_tokens: 40,
                reasoning_output_tokens: 10,
              },
              last_token_usage: {
                input_tokens: 150,
                cached_input_tokens: 50,
                output_tokens: 40,
                reasoning_output_tokens: 10,
              },
            },
          },
        }),
      ].join("\n") + "\n";
    const compressedValid = zstdCompressSync(Buffer.from(records));
    await writeFile(zstPath, compressedValid);
    await utimes(zstPath, settledDate, settledDate);

    // Direct streaming compaction strips >16 MiB lines and private prompt/cwd strings.
    const directOut = join(stage, "compact-check.jsonl");
    assert.deepEqual(await compactCodexFile(zstPath, directOut), {
      kept: 4,
      complete: true,
    });
    const cleaned = await readFile(directOut, "utf8");
    assert.doesNotMatch(cleaned, /PRIVATE|XXXX/);
    await rm(directOut, { force: true });

    // 4. Write-stream error handling: rejects cleanly with Chinese Error, zero unhandled events or leftover tmp.
    const badDestDir = join(stage, "bad-dest");
    await mkdir(badDestDir, { recursive: true });
    let badDest;
    if (process.platform === "win32") {
      badDest = join(badDestDir, "invalid<>name.jsonl");
    } else {
      await chmod(badDestDir, 0o555);
      badDest = join(badDestDir, "denied.jsonl");
    }
    await assert.rejects(
      compactCodexFile(zstPath, badDest),
      /无法提取 Codex 会话用量元数据/,
    );
    if (process.platform !== "win32") await chmod(badDestDir, 0o700);
    assert.deepEqual(await readdir(badDestDir), []);
    await rm(badDestDir, { recursive: true, force: true });

    // 5. Truncated zstd archive keeps already-decoded lines and omits incomplete entry from manifest.json.
    const truncDir = join(truncCodex, "sessions", ty, tm, td);
    await mkdir(truncDir, { recursive: true });
    const truncPath = join(
      truncDir,
      `rollout-${today}T04-00-01-01900000-0000-7000-8000-000000000077.jsonl.zst`,
    );
    await writeFile(
      truncPath,
      Buffer.concat([compressedValid, compressedValid.subarray(0, 10)]),
    );
    await utimes(truncPath, settledDate, settledDate);
    assert.equal(
      await stageCodex(truncCodex, truncStage, cutoff, {
        compactZstBytes: 1,
        compactJsonlBytes: 1,
      }),
      1,
    );
    const truncManifest = JSON.parse(
      await readFile(join(truncStage, "manifest.json"), "utf8"),
    );
    assert.deepEqual(truncManifest, {});
    const truncOut = join(
      truncStage,
      ".codex/sessions",
      ty,
      tm,
      td,
      `rollout-${today}T04-00-01-01900000-0000-7000-8000-000000000077.jsonl.zst.aiclub-compact.jsonl`,
    );
    const truncLines = (await readFile(truncOut, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.equal(truncLines.length, 4);

    // 6. Stage with mixed thresholds, verify hardlink cleanup & end-to-end tokscale reading compacted output!
    assert.equal(
      await stageCodex(join(home, ".codex"), stage, cutoff, {
        compactZstBytes: 1,
      }),
      2,
    );
    const manifest = JSON.parse(
      await readFile(join(stage, "manifest.json"), "utf8"),
    );
    assert.equal(Object.keys(manifest).length, 1);
    const stagedLink = join(stage, ".codex/sessions", ey, em, ed, resumedName);
    const stagedCompact = join(
      stage,
      ".codex/sessions",
      ty,
      tm,
      td,
      `${zstName}.aiclub-compact.jsonl`,
    );
    assert.equal((await stat(stagedLink)).isFile(), true);
    assert.equal((await stat(stagedCompact)).isFile(), true);
    await cleanupCodexLinks(stage);
    await assert.rejects(stat(stagedLink));
    assert.equal((await stat(stagedCompact)).isFile(), true);

    const snapshot = await collect(executable, ["codex"], home, {
      codexStageOptions: { compactZstBytes: 1, compactJsonlBytes: 1 },
    });
    assert.deepEqual(snapshot.rows, [
      {
        date: today,
        client: "codex",
        model: "gpt-5-codex",
        input: 100,
        output: 30,
        cache_read: 50,
        cache_write: 0,
        reasoning: 10,
      },
      {
        date: today,
        client: "codex",
        model: "gpt-5-mini",
        input: 50,
        output: 15,
        cache_read: 10,
        cache_write: 0,
        reasoning: 5,
      },
    ]);

    // 7. Non-timeout failure on multi-client others batch must NOT retry individually.
    const failDir = await mkdtemp(join(tmpdir(), "codex-fail-batch-"));
    const prevNodeOpts = process.env.NODE_OPTIONS;
    try {
      const countFile = join(failDir, "count.txt");
      const preload = join(failDir, "preload.cjs");
      await writeFile(
        preload,
        `require("node:fs").appendFileSync(${JSON.stringify(countFile)}, "1\\n"); process.exit(2);\n`,
      );
      process.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
      await assert.rejects(
        collect(process.execPath, ["gemini", "kimi", "qwen"], home),
        /采集失败/,
      );
      const invocations = (await readFile(countFile, "utf8"))
        .trim()
        .split(/\r?\n/)
        .filter(Boolean).length;
      assert.equal(invocations, 1);
    } finally {
      if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = prevNodeOpts;
      await rm(failDir, { recursive: true, force: true });
    }

    // Deleting active source files immediately evicts staged copies.
    if (process.platform !== "win32") {
      await chmod(activeDir, 0o700).catch(() => {});
    }
    await rm(join(home, ".codex"), { recursive: true, force: true });
    assert.equal(await stageCodex(join(home, ".codex"), stage, cutoff), 0);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(stage, { recursive: true, force: true });
    await rm(truncCodex, { recursive: true, force: true });
    await rm(truncStage, { recursive: true, force: true });
  }
});
