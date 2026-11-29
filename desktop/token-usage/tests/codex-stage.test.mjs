import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { zstdCompressSync } from "node:zlib";
import {
  collect,
  stageCodex,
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

test("Codex staging prunes pre-window folders, compacts oversized zstd rollouts without leaking secrets, and evicts deleted files", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-stage-fixture-"));
  const stage = await mkdtemp(join(tmpdir(), "codex-stage-target-"));
  try {
    const { until: today } = dateWindow();
    const expired = shift(today, -120);
    const cutoff = shift(today, -92);
    const stamp = `${today}T02:00:01Z`;

    // 1. Pre-window YYYY/MM/DD archive should be skipped by directory date without reading.
    const [ey, em, ed] = expired.split("-");
    const expiredDir = join(home, ".codex/sessions", ey, em, ed);
    await mkdir(expiredDir, { recursive: true });
    await writeFile(
      join(
        expiredDir,
        `rollout-${expired}T02-00-01-01900000-0000-7000-8000-000000000001.jsonl.zst`,
      ),
      Buffer.from("CORRUPT_EXPIRED_ARCHIVE_MUST_BE_SKIPPED"),
    );

    // 2. Active .jsonl.zst rollout with >16 MiB tool output blob and private fields.
    const [ty, tm, td] = today.split("-");
    const activeDir = join(home, ".codex/sessions", ty, tm, td);
    await mkdir(activeDir, { recursive: true });
    const zstPath = join(
      activeDir,
      `rollout-${today}T02-00-01-01900000-0000-7000-8000-000000000002.jsonl.zst`,
    );
    const records = [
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
    await writeFile(zstPath, zstdCompressSync(Buffer.from(records)));

    // Direct streaming compaction strips >16 MiB lines and private prompt/cwd strings.
    const directOut = join(stage, "compact-check.jsonl");
    assert.equal(await compactCodexFile(zstPath, directOut), 4);
    const cleaned = await readFile(directOut, "utf8");
    assert.doesNotMatch(cleaned, /PRIVATE|XXXX/);
    await rm(directOut, { force: true });

    assert.equal(await stageCodex(join(home, ".codex"), stage, cutoff), 1);
    const snapshot = await collect(executable, ["codex"], home);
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
    ]);

    // Deleting the source file immediately removes it from the staged view.
    await rm(zstPath, { force: true });
    assert.equal(await stageCodex(join(home, ".codex"), stage, cutoff), 0);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(stage, { recursive: true, force: true });
  }
});
