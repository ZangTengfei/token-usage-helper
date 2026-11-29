//! Stage in-window Codex rollouts and compact oversized or cross-volume archives.
//!
//! Tokscale walks every historical `YYYY/MM/DD` folder under `.codex/sessions`
//! regardless of `--since`, and aborts compressed `.jsonl.zst` rollouts whose
//! decoded stream exceeds its 1 GiB limit without caching them. Skipping
//! untouched pre-window rollouts and compacting oversized/cross-device rollouts
//! into metadata-only JSONL prevents multi-minute rescans and 180s sync timeouts.
use chrono::NaiveDate;
use memchr::memmem::Finder;
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::{BufWriter, Read, Write},
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

pub const COMPACT_ZST_BYTES: u64 = 32 * 1024 * 1024;
pub const COMPACT_JSONL_BYTES: u64 = 128 * 1024 * 1024;
const MAX_RECORD_BYTES: usize = 16 * 1024 * 1024;
pub const COMPACT_SUFFIX: &str = ".aiclub-compact.jsonl";

#[derive(Debug, Clone, Copy)]
pub struct StageOptions {
    pub compact_zst_bytes: u64,
    pub compact_jsonl_bytes: u64,
}

impl Default for StageOptions {
    fn default() -> Self {
        Self {
            compact_zst_bytes: COMPACT_ZST_BYTES,
            compact_jsonl_bytes: COMPACT_JSONL_BYTES,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CompactOutcome {
    pub(crate) kept: usize,
    pub(crate) complete: bool,
}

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
    static FINDERS: OnceLock<[Finder<'static>; 9]> = OnceLock::new();
    let finders = FINDERS.get_or_init(|| {
        [
            Finder::new(b"token_"),
            Finder::new(b"turn_"),
            Finder::new(b"task_"),
            Finder::new(b"user_message"),
            Finder::new(b"session_meta"),
            Finder::new(b"compacted"),
            Finder::new(b"thread_settings_applied"),
            Finder::new(b"turn.completed"),
            Finder::new(b".started"),
        ]
    });
    finders.iter().any(|f| f.find(line).is_some())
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

fn sessions_dir_date(rel: &Path) -> Option<NaiveDate> {
    let mut comps = rel.components().filter_map(|c| c.as_os_str().to_str());
    let (y, m, d) = (comps.next()?, comps.next()?, comps.next()?);
    if y.len() == 4
        && m.len() == 2
        && d.len() == 2
        && y.bytes().all(|b| b.is_ascii_digit())
        && m.bytes().all(|b| b.is_ascii_digit())
        && d.bytes().all(|b| b.is_ascii_digit())
    {
        NaiveDate::parse_from_str(&format!("{y}-{m}-{d}"), "%Y-%m-%d").ok()
    } else {
        None
    }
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

struct TrackIoReader<R> {
    inner: R,
    io_error: Option<std::io::Error>,
}

impl<R: Read> Read for TrackIoReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self.inner.read(buf) {
            Ok(n) => Ok(n),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => Err(e),
            Err(e) => {
                self.io_error = Some(std::io::Error::new(e.kind(), e.to_string()));
                Err(e)
            }
        }
    }
}

fn compact_to_temp<R: Read>(
    reader: &mut R,
    parent_dir: &Path,
    allow_zst_truncation: bool,
) -> std::io::Result<(tempfile::NamedTempFile, CompactOutcome)> {
    fs::create_dir_all(parent_dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent_dir)?;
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
    let mut decoded_any = false;
    let mut complete = true;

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
            Ok(n) => {
                decoded_any = true;
                n
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            // Preserve already-extracted usage lines when a zstd frame is truncated
            // at EOF, but mark incomplete so it is not permanently cached in manifest.
            Err(_) if allow_zst_truncation && decoded_any => {
                complete = false;
                break;
            }
            Err(e) => return Err(e),
        };
        let mut slice = &chunk[..read];
        while !slice.is_empty() {
            if let Some(nl) = memchr::memchr(b'\n', slice) {
                if !discarding && line.len() + nl <= MAX_RECORD_BYTES {
                    if line.is_empty() {
                        process_line(&slice[..nl], &mut writer)?;
                    } else {
                        line.extend_from_slice(&slice[..nl]);
                        process_line(&line, &mut writer)?;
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
    Ok((temp, CompactOutcome { kept, complete }))
}

pub(crate) fn compact_file(source: &Path, destination: &Path) -> std::io::Result<CompactOutcome> {
    let mut file = fs::File::open(source)?;
    let mut magic = [0u8; 4];
    let mut magic_len = 0usize;
    while magic_len < 4 {
        match file.read(&mut magic[magic_len..]) {
            Ok(0) => break,
            Ok(n) => magic_len += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    use std::io::{Seek, SeekFrom};
    file.seek(SeekFrom::Start(0))?;
    let has_zst_magic = magic_len == 4 && magic == [0x28, 0xb5, 0x2f, 0xfd];
    let expects_zst = source
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(is_zst_filename);
    if expects_zst && !has_zst_magic {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "无效的 zstd 会话归档。",
        ));
    }
    let parent = destination.parent().unwrap_or(Path::new("."));
    if has_zst_magic {
        let mut tracked = TrackIoReader {
            inner: file,
            io_error: None,
        };
        let mut decoder = zstd::stream::read::Decoder::new(&mut tracked)?;
        let res = compact_to_temp(&mut decoder, parent, true);
        drop(decoder);
        if let Some(io_err) = tracked.io_error {
            return Err(io_err);
        }
        let (temp, outcome) = res?;
        temp.persist(destination).map_err(|e| e.error)?;
        Ok(outcome)
    } else {
        let (temp, outcome) = compact_to_temp(&mut file, parent, false)?;
        temp.persist(destination).map_err(|e| e.error)?;
        Ok(outcome)
    }
}

struct StageCtx<'a> {
    target_codex: &'a Path,
    cutoff_date: NaiveDate,
    cutoff_ns: u64,
    now_ns: u64,
    options: StageOptions,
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
) {
    let Ok(canonical_dir) = fs::canonicalize(cur_dir) else {
        return;
    };
    if !ancestors.insert(canonical_dir.clone()) {
        return;
    }
    let Ok(entries) = fs::read_dir(cur_dir) else {
        ancestors.remove(&canonical_dir);
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let meta = match entry.file_type() {
            Ok(ft) if !ft.is_symlink() => entry.metadata(),
            _ => fs::metadata(&path),
        };
        let Ok(meta) = meta else {
            continue;
        };
        let rel = path.strip_prefix(src_root).unwrap_or(&path);
        if meta.is_dir() {
            walk_source(sub_kind, src_root, &path, ancestors, ctx);
        } else if meta.is_file() {
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if !is_rollout_filename(name) {
                continue;
            }
            let src_len = meta.len();
            let src_mtime = mtime_ns(&meta);
            let session_date = filename_rollout_date(name).or_else(|| {
                (sub_kind == "sessions")
                    .then(|| sessions_dir_date(rel))
                    .flatten()
            });
            if session_date.is_some_and(|d| d < ctx.cutoff_date) && src_mtime < ctx.cutoff_ns {
                continue;
            }
            let Ok(canonical_file) = fs::canonicalize(&path) else {
                continue;
            };
            let zst = is_zst_filename(name);
            let force_compact = if zst {
                src_len >= ctx.options.compact_zst_bytes
            } else {
                src_len >= ctx.options.compact_jsonl_bytes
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
                    dst.parent().is_none_or(|p| fs::create_dir_all(p).is_ok()) && {
                        let _ = fs::remove_file(&dst);
                        fs::hard_link(&canonical_file, &dst).is_ok()
                    }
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
            if cached {
                ctx.new_manifest.insert(key, (src_len, src_mtime));
                ctx.active_rel.insert(rel_compact);
                ctx.staged_files += 1;
            } else if let Ok(outcome) = compact_file(&canonical_file, &dst) {
                if outcome.complete {
                    ctx.new_manifest.insert(key, (src_len, src_mtime));
                }
                ctx.active_rel.insert(rel_compact);
                ctx.staged_files += 1;
            }
        }
    }
    ancestors.remove(&canonical_dir);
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

fn sweep_non_compact(cur: &Path) -> bool {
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
            if sweep_non_compact(&path) {
                let _ = fs::remove_dir(&path);
            } else {
                empty = false;
            }
        } else if path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.ends_with(COMPACT_SUFFIX))
        {
            empty = false;
        } else {
            let _ = fs::remove_file(&path);
        }
    }
    empty
}

/// Remove ephemeral raw-rollout hardlinks after tokscale finishes while keeping
/// privacy-stripped `*.aiclub-compact.jsonl` outputs and `manifest.json`.
pub fn cleanup_links(stage_home: &Path) {
    let target_codex = stage_home.join(".codex");
    if !target_codex.exists() {
        return;
    }
    let mut all_empty = true;
    for sub in ["sessions", "archived_sessions"] {
        let dir = target_codex.join(sub);
        if dir.exists() {
            if sweep_non_compact(&dir) {
                let _ = fs::remove_dir(&dir);
            } else {
                all_empty = false;
            }
        }
    }
    if all_empty {
        let _ = fs::remove_dir(&target_codex);
    }
}

pub fn stage(
    codex_root: &Path,
    stage_home: &Path,
    cutoff_date: NaiveDate,
) -> Result<usize, String> {
    stage_with_options(codex_root, stage_home, cutoff_date, StageOptions::default())
}

pub fn stage_with_options(
    codex_root: &Path,
    stage_home: &Path,
    cutoff_date: NaiveDate,
    options: StageOptions,
) -> Result<usize, String> {
    fs::create_dir_all(stage_home).map_err(|_| "无法创建 Codex 采集缓存目录。")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(stage_home, fs::Permissions::from_mode(0o700));
    }
    let target_codex = stage_home.join(".codex");
    fs::create_dir_all(&target_codex).map_err(|_| "无法创建 Codex 采集缓存目录。")?;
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
        options,
        old_manifest,
        new_manifest: BTreeMap::new(),
        active_rel: HashSet::new(),
        staged_files: 0,
    };
    for sub in ["sessions", "archived_sessions"] {
        let src = codex_root.join(sub);
        let mut ancestors = HashSet::new();
        walk_source(sub, &src, &src, &mut ancestors, &mut ctx);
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
