//! Stage in-window Codex rollouts and compact oversized or cross-volume archives.
//!
//! Tokscale walks every historical `YYYY/MM/DD` folder under `.codex/sessions`
//! regardless of `--since`, and aborts compressed `.jsonl.zst` rollouts whose
//! decoded stream exceeds its 1 GiB limit without caching them. Pruning
//! pre-window folders and compacting oversized/cross-device rollouts into
//! metadata-only JSONL prevents multi-minute rescans and 180s sync timeouts.
use chrono::{Datelike, NaiveDate};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::{BufWriter, Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const COMPACT_ZST_BYTES: u64 = 32 * 1024 * 1024;
const COMPACT_JSONL_BYTES: u64 = 128 * 1024 * 1024;
const MAX_RECORD_BYTES: usize = 16 * 1024 * 1024;
const COMPACT_SUFFIX: &str = ".aiclub-compact.jsonl";

fn pick(value: &Value, keys: &[&str]) -> Map<String, Value> {
    keys.iter()
        .filter_map(|k| {
            value
                .get(*k)
                .filter(|v| !v.is_null())
                .map(|v| ((*k).into(), v.clone()))
        })
        .collect()
}

pub fn sanitize_entry(row: &Value) -> Option<Value> {
    let kind = row.get("type")?.as_str()?;
    let mut clean = Map::new();
    clean.insert("type".into(), json!(kind));
    if let Some(ts) = row.get("timestamp").filter(|v| !v.is_null()) {
        clean.insert("timestamp".into(), ts.clone());
    }
    match kind {
        "session_meta" => {
            let p = row.get("payload")?.as_object()?;
            clean.insert(
                "payload".into(),
                Value::Object(pick(
                    &Value::Object(p.clone()),
                    &[
                        "id",
                        "timestamp",
                        "forked_from_id",
                        "originator",
                        "model",
                        "model_name",
                        "model_info",
                        "source",
                        "thread_source",
                        "model_provider",
                    ],
                )),
            );
        }
        "turn_context" => {
            let p = row.get("payload")?.as_object()?;
            clean.insert(
                "payload".into(),
                Value::Object(pick(
                    &Value::Object(p.clone()),
                    &[
                        "turn_id",
                        "model",
                        "model_name",
                        "model_info",
                        "service_tier",
                    ],
                )),
            );
        }
        "token_usage_record" => {
            let p = row.get("payload")?.as_object()?;
            clean.insert(
                "payload".into(),
                Value::Object(pick(
                    &Value::Object(p.clone()),
                    &[
                        "usage",
                        "response_id",
                        "thread_id",
                        "turn_id",
                        "service_tier",
                        "model",
                        "model_name",
                        "model_info",
                    ],
                )),
            );
        }
        "compacted" => {
            clean.insert("payload".into(), json!({}));
        }
        "event_msg" => {
            let payload = row.get("payload")?;
            let sub = payload.get("type")?.as_str()?;
            let out = match sub {
                "token_count" => {
                    let mut m = pick(
                        payload,
                        &[
                            "type",
                            "service_tier",
                            "model",
                            "model_name",
                            "model_info",
                            "turn_id",
                        ],
                    );
                    if let Some(info) = payload.get("info").filter(|v| v.is_object()) {
                        m.insert(
                            "info".into(),
                            Value::Object(pick(
                                info,
                                &[
                                    "total_token_usage",
                                    "last_token_usage",
                                    "model",
                                    "model_name",
                                    "service_tier",
                                ],
                            )),
                        );
                    }
                    m
                }
                "task_started" | "task_complete" | "turn_aborted" => {
                    pick(payload, &["type", "turn_id", "started_at"])
                }
                "thread_settings_applied" => {
                    let mut m = pick(payload, &["type", "service_tier"]);
                    if let Some(ts) = payload.get("thread_settings").filter(|v| v.is_object()) {
                        m.insert(
                            "thread_settings".into(),
                            Value::Object(pick(ts, &["model_provider_id", "service_tier"])),
                        );
                    }
                    m
                }
                "user_message" => {
                    let marker = payload
                        .get("message")
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.starts_with('<'));
                    let mut m = Map::new();
                    m.insert("type".into(), json!("user_message"));
                    m.insert("message".into(), json!(if marker { "<" } else { "u" }));
                    m
                }
                _ => return None,
            };
            clean.insert("payload".into(), Value::Object(out));
        }
        "thread.started" | "turn.started" | "turn.completed" => {
            for k in ["thread_id", "model", "usage"] {
                if let Some(v) = row.get(k).filter(|v| !v.is_null()) {
                    clean.insert(k.into(), v.clone());
                }
            }
        }
        _ => return None,
    }
    Some(Value::Object(clean))
}

fn might_contain_metadata(line: &[u8]) -> bool {
    const HINTS: &[&[u8]] = &[
        b"session_meta",
        b"turn_context",
        b"token_count",
        b"token_usage_record",
        b"compacted",
        b"task_started",
        b"task_complete",
        b"turn_aborted",
        b"thread_settings_applied",
        b"user_message",
        b"turn.completed",
        b"turn.started",
        b"thread.started",
    ];
    HINTS.iter().any(|h| line.windows(h.len()).any(|w| w == *h))
}

fn is_rollout_filename(name: &str) -> bool {
    if name.ends_with(COMPACT_SUFFIX) || name.ends_with(".tmp") {
        return false;
    }
    match name.split_once(".jsonl") {
        Some((stem, suffix)) if !stem.is_empty() => {
            suffix.is_empty()
                || (suffix.starts_with('.')
                    && !suffix.ends_with(".json")
                    && !suffix.ends_with(".json.migrated"))
        }
        _ => false,
    }
}

fn is_zst_filename(name: &str) -> bool {
    name.ends_with(".jsonl.zst") || name.ends_with(".jsonl.zstd")
}

fn filename_rollout_date(name: &str) -> Option<NaiveDate> {
    let rest = name.strip_prefix("rollout-")?;
    NaiveDate::parse_from_str(rest.get(..10)?, "%Y-%m-%d").ok()
}

fn mtime_ns(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn now_ns() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn compact_stream<R: Read>(mut reader: R, destination: &Path) -> std::io::Result<usize> {
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut temp = tempfile::NamedTempFile::new_in(destination.parent().unwrap_or(Path::new(".")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o600))?;
    }
    let mut writer = BufWriter::new(temp.as_file_mut());
    let mut chunk = [0u8; 64 * 1024];
    let mut line = Vec::with_capacity(8 * 1024);
    let mut discarding = false;
    let mut kept = 0usize;

    let mut process_line =
        |raw: &[u8], out: &mut BufWriter<&mut fs::File>| -> std::io::Result<()> {
            let trimmed = raw.strip_suffix(b"\r").unwrap_or(raw);
            if trimmed.is_empty() || !might_contain_metadata(trimmed) {
                return Ok(());
            }
            if let Ok(val) = serde_json::from_slice::<Value>(trimmed) {
                if let Some(clean) = sanitize_entry(&val) {
                    serde_json::to_writer(&mut *out, &clean)?;
                    out.write_all(b"\n")?;
                    kept += 1;
                }
            }
            Ok(())
        };

    loop {
        let read = match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            // A truncated or partially written zstd frame should preserve already
            // decoded usage records rather than aborting the whole 90-day sync.
            Err(_) => break,
        };
        let mut slice = &chunk[..read];
        while !slice.is_empty() {
            if let Some(nl) = slice.iter().position(|&b| b == b'\n') {
                if !discarding {
                    if line.len() + nl <= MAX_RECORD_BYTES {
                        if line.is_empty() {
                            process_line(&slice[..nl], &mut writer)?;
                        } else {
                            line.extend_from_slice(&slice[..nl]);
                            process_line(&line, &mut writer)?;
                        }
                    }
                }
                line.clear();
                discarding = false;
                slice = &slice[nl + 1..];
            } else {
                if !discarding {
                    if line.len() + slice.len() <= MAX_RECORD_BYTES {
                        line.extend_from_slice(slice);
                    } else {
                        line.clear();
                        discarding = true;
                    }
                }
                break;
            }
        }
    }
    if !discarding && !line.is_empty() {
        process_line(&line, &mut writer)?;
    }
    writer.flush()?;
    drop(writer);
    temp.persist(destination).map_err(|e| e.error)?;
    Ok(kept)
}

pub(crate) fn compact_file(source: &Path, destination: &Path) -> std::io::Result<usize> {
    let mut file = fs::File::open(source)?;
    let mut magic = [0u8; 4];
    let n = file.read(&mut magic)?;
    use std::io::{Seek, SeekFrom};
    file.seek(SeekFrom::Start(0))?;
    if n == 4 && magic == [0x28, 0xb5, 0x2f, 0xfd] {
        let decoder = zstd::stream::read::Decoder::new(file)?;
        compact_stream(decoder, destination)
    } else {
        compact_stream(file, destination)
    }
}

fn should_prune_sessions_dir(rel: &Path, cutoff: NaiveDate) -> bool {
    let parts: Vec<&str> = rel
        .components()
        .filter_map(|c| c.as_os_str().to_str())
        .collect();
    match parts.as_slice() {
        [y] if y.len() == 4 && y.bytes().all(|b| b.is_ascii_digit()) => y
            .parse::<i32>()
            .is_ok_and(|year| year < cutoff.year_ce().1 as i32),
        [y, m]
            if y.len() == 4
                && m.len() == 2
                && y.bytes().all(|b| b.is_ascii_digit())
                && m.bytes().all(|b| b.is_ascii_digit()) =>
        {
            let cut_ym = cutoff.format("%Y-%m").to_string();
            format!("{y}-{m}") < cut_ym
        }
        [y, m, d, ..]
            if y.len() == 4
                && m.len() == 2
                && d.len() == 2
                && y.bytes().all(|b| b.is_ascii_digit())
                && m.bytes().all(|b| b.is_ascii_digit())
                && d.bytes().all(|b| b.is_ascii_digit()) =>
        {
            NaiveDate::parse_from_str(&format!("{y}-{m}-{d}"), "%Y-%m-%d")
                .is_ok_and(|date| date < cutoff)
        }
        _ => false,
    }
}

struct StageCtx<'a> {
    target_codex: &'a Path,
    cutoff_date: NaiveDate,
    cutoff_ns: u64,
    now_ns: u64,
    old_manifest: BTreeMap<String, (u64, u64)>,
    new_manifest: BTreeMap<String, (u64, u64)>,
    active_rel: HashSet<PathBuf>,
    staged_files: usize,
}

fn walk_source(
    sub_kind: &str,
    src_root: &Path,
    cur_dir: &Path,
    ancestors: &mut HashSet<PathBuf>,
    ctx: &mut StageCtx<'_>,
) -> Result<(), String> {
    let canonical_dir = match fs::canonicalize(cur_dir) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("无法读取 Codex 会话目录。".into()),
    };
    if !ancestors.insert(canonical_dir.clone()) {
        return Ok(());
    }
    let entries = match fs::read_dir(cur_dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            ancestors.remove(&canonical_dir);
            return Ok(());
        }
        Err(_) => {
            ancestors.remove(&canonical_dir);
            return Err("无法读取 Codex 会话目录。".into());
        }
    };
    for entry in entries {
        let entry = entry.map_err(|_| "无法读取 Codex 会话目录。")?;
        let path = entry.path();
        let meta = match fs::metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => continue,
        };
        let rel = path.strip_prefix(src_root).unwrap_or(&path);
        if meta.is_dir() {
            if sub_kind == "sessions" && should_prune_sessions_dir(rel, ctx.cutoff_date) {
                continue;
            }
            walk_source(sub_kind, src_root, &path, ancestors, ctx)?;
        } else if meta.is_file() {
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if !is_rollout_filename(name) {
                continue;
            }
            let src_len = meta.len();
            let src_mtime = mtime_ns(&meta);
            if filename_rollout_date(name).is_some_and(|d| d < ctx.cutoff_date)
                && src_mtime < ctx.cutoff_ns
            {
                continue;
            }
            let canonical_file = match fs::canonicalize(&path) {
                Ok(p) => p,
                Err(_) => continue,
            };
            let zst = is_zst_filename(name);
            let force_compact = if zst {
                src_len >= COMPACT_ZST_BYTES
            } else {
                src_len >= COMPACT_JSONL_BYTES
            };
            let settled = ctx.now_ns.saturating_sub(src_mtime) > 2_000_000_000;

            if !force_compact {
                let rel_dst = Path::new(sub_kind).join(rel);
                let dst = ctx.target_codex.join(&rel_dst);
                let reusable = settled
                    && fs::symlink_metadata(&dst).is_ok_and(|dm| {
                        dm.file_type().is_file()
                            && dm.len() == src_len
                            && mtime_ns(&dm) == src_mtime
                    });
                let linked = if reusable {
                    true
                } else {
                    if let Some(parent) = dst.parent() {
                        fs::create_dir_all(parent).map_err(|_| "无法创建 Codex 缓存目录。")?;
                    }
                    let _ = fs::remove_file(&dst);
                    fs::hard_link(&canonical_file, &dst).is_ok()
                };
                if linked {
                    ctx.active_rel.insert(rel_dst);
                    ctx.staged_files += 1;
                    continue;
                }
            }

            let compact_name = format!("{name}{COMPACT_SUFFIX}");
            let rel_compact = Path::new(sub_kind).join(rel.with_file_name(compact_name));
            let key = rel_compact.to_string_lossy().replace('\\', "/");
            let dst = ctx.target_codex.join(&rel_compact);
            let cached = settled
                && ctx.old_manifest.get(&key) == Some(&(src_len, src_mtime))
                && fs::symlink_metadata(&dst).is_ok_and(|dm| dm.file_type().is_file());
            if !cached {
                compact_file(&canonical_file, &dst)
                    .map_err(|_| "无法提取 Codex 会话用量元数据。")?;
            }
            ctx.new_manifest.insert(key, (src_len, src_mtime));
            ctx.active_rel.insert(rel_compact);
            ctx.staged_files += 1;
        }
    }
    ancestors.remove(&canonical_dir);
    Ok(())
}

fn sweep_stale(root: &Path, cur: &Path, active: &HashSet<PathBuf>) -> bool {
    let Ok(entries) = fs::read_dir(cur) else {
        return true;
    };
    let mut empty = true;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            let _ = fs::remove_file(&path).or_else(|_| fs::remove_dir(&path));
            continue;
        }
        if ft.is_dir() {
            if sweep_stale(root, &path, active) {
                let _ = fs::remove_dir(&path);
            } else {
                empty = false;
            }
        } else {
            let rel = path.strip_prefix(root).unwrap_or(&path);
            if !active.contains(rel) {
                let _ = fs::remove_file(&path);
            } else {
                empty = false;
            }
        }
    }
    empty
}

pub fn stage(
    codex_root: &Path,
    stage_home: &Path,
    cutoff_date: NaiveDate,
) -> Result<usize, String> {
    fs::create_dir_all(stage_home).map_err(|_| "无法创建 Codex 采集缓存目录。")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(stage_home, fs::Permissions::from_mode(0o700));
    }
    let target_codex = stage_home.join(".codex");
    let manifest_path = stage_home.join("manifest.json");
    let old_manifest: BTreeMap<String, (u64, u64)> = fs::read(&manifest_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let cutoff_ns = chrono::DateTime::parse_from_rfc3339(&format!("{cutoff_date}T00:00:00+08:00"))
        .map(|dt| dt.timestamp_nanos_opt().unwrap_or(0).max(0) as u64)
        .unwrap_or(0);
    let mut ctx = StageCtx {
        target_codex: &target_codex,
        cutoff_date,
        cutoff_ns,
        now_ns: now_ns(),
        old_manifest,
        new_manifest: BTreeMap::new(),
        active_rel: HashSet::new(),
        staged_files: 0,
    };
    for sub in ["sessions", "archived_sessions"] {
        let src = codex_root.join(sub);
        let mut ancestors = HashSet::new();
        walk_source(sub, &src, &src, &mut ancestors, &mut ctx)?;
    }
    for sub in ["sessions", "archived_sessions"] {
        let dir = target_codex.join(sub);
        if dir.exists() && sweep_stale(&target_codex, &dir, &ctx.active_rel) {
            let _ = fs::remove_dir(&dir);
        }
    }
    if let Ok(bytes) = serde_json::to_vec(&ctx.new_manifest) {
        if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(stage_home) {
            if tmp.write_all(&bytes).is_ok() {
                let _ = tmp.persist(&manifest_path);
            }
        }
    }
    Ok(ctx.staged_files)
}
