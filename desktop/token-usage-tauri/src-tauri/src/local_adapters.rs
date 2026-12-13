//! Local usage adapters select metadata only; no credentials or conversation text.
use crate::model::{self, Row};
use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    time::Duration,
};
const FIELDS: [&str; 5] = ["input", "output", "cache_read", "cache_write", "reasoning"];
fn count(v: &Value) -> Result<u64, String> {
    v.as_u64()
        .filter(|n| *n <= 1_000_000_000_000)
        .ok_or("用量字段不是有效非负整数。".into())
}
fn get<'a>(v: &'a Value, keys: &[&str]) -> &'a Value {
    keys.iter()
        .find_map(|key| v.get(*key).filter(|v| !v.is_null()))
        .unwrap_or(&Value::Null)
}
// Recorded Kiro input excludes cache. Missing buckets remain explicitly unavailable.
fn kiro_tokens(meta: &Value) -> Result<Option<(Vec<u64>, Vec<String>)>, String> {
    let nested = get(meta, &["token_usage", "usage"]);
    let aliases: [&[&str]; 5] = [
        &["input_tokens", "uncached_input_tokens", "input_token_count"],
        &["output_tokens", "output_token_count"],
        &[
            "cache_read_input_tokens",
            "cache_read_input_token_count",
            "cache_read_tokens",
            "cache_read",
        ],
        &[
            "cache_write_input_tokens",
            "cache_write_input_token_count",
            "cache_creation_input_tokens",
            "cache_write_tokens",
            "cache_write",
        ],
        &[
            "reasoning_tokens",
            "reasoning_token_count",
            "thinking_tokens",
        ],
    ];
    let mut values = Vec::new();
    let mut unavailable = Vec::new();
    for (i, keys) in aliases.iter().enumerate() {
        let flat = get(meta, keys);
        let raw = if flat.is_null() {
            get(nested, keys)
        } else {
            flat
        };
        if raw.is_null() {
            unavailable.push(FIELDS[i].into());
            values.push(0);
        } else {
            values.push(count(raw)?);
        }
    }
    if values.iter().all(|n| *n == 0) {
        return Ok(None);
    }
    if !unavailable.iter().any(|f| f == "output") {
        values[1] = values[1]
            .checked_sub(values[4])
            .ok_or("Kiro 推理分项超过输出总量。")?;
    }
    Ok(Some((values, unavailable)))
}
// PenguinHarness records cache_read, cache_write, and output only; input and reasoning stay unavailable.
fn penguin_tokens(r: &Value) -> Result<Option<(Vec<u64>, Vec<String>)>, String> {
    let mut values = vec![0u64; 5];
    let mut unavailable = vec!["input".to_string()];
    for (idx, key) in [(1usize, "output"), (2usize, "cache_read"), (3usize, "cache_write")] {
        let raw = &r[key];
        if raw.is_null() {
            unavailable.push(FIELDS[idx].into());
        } else {
            values[idx] = count(raw)?;
        }
    }
    unavailable.push("reasoning".into());
    if values.iter().all(|n| *n == 0) {
        return Ok(None);
    }
    unavailable.sort();
    Ok(Some((values, unavailable)))
}
// StepCode records input, output, cacheRead, cacheWrite, and reasoning in session JSONL.
// Output includes reasoning tokens; reasoning is deducted from output to prevent double counting.
fn stepcode_tokens(u: &Value) -> Result<Option<(Vec<u64>, Vec<String>)>, String> {
    if !u.is_object() {
        return Ok(None);
    }
    let raw_input = u.get("input").or_else(|| u.get("input_tokens")).or_else(|| u.get("prompt_tokens"));
    let raw_output = u.get("output").or_else(|| u.get("output_tokens")).or_else(|| u.get("completion_tokens"));
    let raw_cache_read = u.get("cacheRead").or_else(|| u.get("cache_read")).or_else(|| u.get("cache_read_input_tokens"));
    let raw_cache_write = u.get("cacheWrite").or_else(|| u.get("cache_write")).or_else(|| u.get("cache_creation_input_tokens"));
    let raw_reasoning = u.get("reasoning").or_else(|| u.get("reasoning_tokens")).or_else(|| u.get("thinking"));
    let raw_total = u.get("totalTokens").or_else(|| u.get("total")).or_else(|| u.get("total_tokens"));

    let mut unavailable = Vec::new();
    if raw_input.is_none_or(Value::is_null) { unavailable.push("input".to_string()); }
    if raw_output.is_none_or(Value::is_null) { unavailable.push("output".to_string()); }
    if raw_cache_read.is_none_or(Value::is_null) { unavailable.push("cache_read".to_string()); }
    if raw_cache_write.is_none_or(Value::is_null) { unavailable.push("cache_write".to_string()); }
    if raw_reasoning.is_none_or(Value::is_null) { unavailable.push("reasoning".to_string()); }

    let input = match raw_input { Some(v) if !v.is_null() => count(v)?, _ => 0 };
    let mut output = match raw_output { Some(v) if !v.is_null() => count(v)?, _ => 0 };
    let cache_read = match raw_cache_read { Some(v) if !v.is_null() => count(v)?, _ => 0 };
    let cache_write = match raw_cache_write { Some(v) if !v.is_null() => count(v)?, _ => 0 };
    let reasoning = match raw_reasoning { Some(v) if !v.is_null() => count(v)?, _ => 0 };

    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 && reasoning == 0 {
        return Ok(None);
    }

    if raw_reasoning.is_some_and(|v| !v.is_null()) && raw_output.is_some_and(|v| !v.is_null()) {
        if reasoning > output {
            return Err("StepCode 推理分项超过输出总量。".into());
        }
        output -= reasoning;
    }

    if let Some(t) = raw_total.filter(|v| !v.is_null()) {
        let total = count(t)?;
        let expected = input + output + cache_read + cache_write + reasoning;
        if total != expected {
            return Err("StepCode 总量与分项不一致。".into());
        }
    }

    unavailable.sort();
    let values = vec![input, output, cache_read, cache_write, reasoning];
    Ok(Some((values, unavailable)))
}
// MiniMax Code records separate input, output, cacheRead/cache_read, cacheWrite/cache_write, and optional reasoning.
fn minimax_tokens(u: &Value) -> Result<Option<(Vec<u64>, Vec<String>)>, String> {
    if !u.is_object() {
        return Ok(None);
    }
    let raw_input = u.get("input").or_else(|| u.get("input_tokens")).or_else(|| u.get("prompt_tokens"));
    let raw_output = u.get("output").or_else(|| u.get("output_tokens")).or_else(|| u.get("completion_tokens"));
    let raw_cache_read = u.get("cacheRead").or_else(|| u.get("cache_read")).or_else(|| u.get("cache_read_tokens")).or_else(|| u.get("cache_read_input_tokens"));
    let raw_cache_write = u.get("cacheWrite").or_else(|| u.get("cache_write")).or_else(|| u.get("cache_write_tokens")).or_else(|| u.get("cache_creation_input_tokens"));
    let raw_reasoning = u.get("reasoning").or_else(|| u.get("reasoning_tokens")).or_else(|| u.get("thinking"));
    let raw_total = u.get("totalTokens").or_else(|| u.get("total")).or_else(|| u.get("total_tokens"));

    let mut unavailable = Vec::new();
    if raw_input.is_none_or(Value::is_null) { unavailable.push("input".to_string()); }
    if raw_output.is_none_or(Value::is_null) { unavailable.push("output".to_string()); }
    if raw_cache_read.is_none_or(Value::is_null) { unavailable.push("cache_read".to_string()); }
    if raw_cache_write.is_none_or(Value::is_null) { unavailable.push("cache_write".to_string()); }
    if raw_reasoning.is_none_or(Value::is_null) { unavailable.push("reasoning".to_string()); }

    let input = match raw_input { Some(v) if !v.is_null() => count(v)?, _ => 0 };
    let output = match raw_output { Some(v) if !v.is_null() => count(v)?, _ => 0 };
    let cache_read = match raw_cache_read { Some(v) if !v.is_null() => count(v)?, _ => 0 };
    let cache_write = match raw_cache_write { Some(v) if !v.is_null() => count(v)?, _ => 0 };
    let reasoning = match raw_reasoning { Some(v) if !v.is_null() => count(v)?, _ => 0 };

    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 && reasoning == 0 {
        return Ok(None);
    }

    if let Some(t) = raw_total.filter(|v| !v.is_null()) {
        let total = count(t)?;
        let expected = input + output + cache_read + cache_write + reasoning;
        if total != expected {
            return Err("MiniMax Code 总量与分项不一致。".into());
        }
    }

    unavailable.sort();
    let values = vec![input, output, cache_read, cache_write, reasoning];
    Ok(Some((values, unavailable)))
}
fn raccoon_tokens(u: &Value) -> Result<Option<(Vec<u64>, Vec<String>)>, String> {
    if !u.is_object() {
        return Ok(None);
    }
    let raw_input = get(
        u,
        &["promptTokens", "prompt_tokens", "inputTokens", "input_tokens"],
    );
    let raw_output = get(
        u,
        &[
            "completionTokens",
            "completion_tokens",
            "outputTokens",
            "output_tokens",
        ],
    );
    if raw_input.is_null() || raw_output.is_null() {
        return Ok(None);
    }
    let raw_cache_read = get(
        u,
        &[
            "cacheReadTokens",
            "cache_read_tokens",
            "cache_read_input_tokens",
            "cachedTokens",
            "cached_tokens",
        ],
    );
    let raw_cache_write = get(
        u,
        &[
            "cacheCreationTokens",
            "cache_creation_input_tokens",
            "cache_write_tokens",
        ],
    );
    let raw_reasoning = get(u, &["reasoningTokens", "reasoning_tokens"]);
    let raw_total = get(u, &["totalTokens", "total_tokens", "total"]);

    let raw = [
        raw_input,
        raw_output,
        raw_cache_read,
        raw_cache_write,
        raw_reasoning,
    ];
    let mut unavailable = Vec::new();
    let mut values = Vec::with_capacity(5);
    for (i, &val) in raw.iter().enumerate() {
        if val.is_null() {
            unavailable.push(FIELDS[i].to_string());
            values.push(0);
        } else {
            values.push(count(val)?);
        }
    }
    if values.iter().all(|&v| v == 0) {
        return Ok(None);
    }
    if !raw_total.is_null() {
        let total = count(raw_total)?;
        let expected: u64 = values.iter().sum();
        if total != expected {
            return Err("商汤小浣熊总量与分项不一致。".into());
        }
    }
    unavailable.sort();
    Ok(Some((values, unavailable)))
}
fn tokens(u: &Value, kind: &str, legacy: bool) -> Result<Option<(Vec<u64>, Vec<String>)>, String> {
    if !u.is_object() {
        return Ok(None);
    }
    let raw = if kind == "teleagent" {
        vec![
            &u["input"],
            &u["output"],
            &u["cache"]["read"],
            &u["cache"]["write"],
            &u["reasoning"],
        ]
    } else if kind == "qoder-ide" {
        vec![
            &u["prompt_tokens"],
            &u["completion_tokens"],
            &u["cached_tokens"],
            &u["cache_creation_input_tokens"],
            &u["reasoning_tokens"],
        ]
    } else {
        vec![
            get(
                u,
                &["input", "input_tokens", "prompt_tokens", "inputTokens"],
            ),
            get(
                u,
                &[
                    "output",
                    "output_tokens",
                    "completion_tokens",
                    "outputTokens",
                ],
            ),
            get(
                u,
                &[
                    "cache_read",
                    "cache_read_input_tokens",
                    "input_cache_read",
                    "cache_read_tokens",
                    "cacheReadTokens",
                ],
            ),
            get(
                u,
                &[
                    "cache_write",
                    "cache_creation_input_tokens",
                    "input_cache_creation",
                    "cache_write_tokens",
                    "cacheCreationTokens",
                ],
            ),
            get(u, &["reasoning", "reasoning_tokens", "reasoningTokens"]),
        ]
    };
    if raw[0].is_null() || raw[1].is_null() {
        return Ok(None);
    }
    let missing = raw
        .iter()
        .enumerate()
        .filter(|(_, v)| v.is_null())
        .map(|(i, _)| FIELDS[i].to_string())
        .collect();
    let mut values = raw
        .iter()
        .map(|v| if v.is_null() { Ok(0) } else { count(v) })
        .collect::<Result<Vec<_>, _>>()?;
    if values.iter().all(|v| *v == 0) {
        return Ok(None);
    }
    let total = get(
        u,
        &[
            "computed_total_tokens",
            "total",
            "totalTokens",
            "total_tokens",
        ],
    );
    let total = if total.is_null() {
        None
    } else {
        Some(count(total)?)
    };
    let mut inclusive = kind.starts_with("qoder") || legacy;
    if kind == "zcode" {
        if let Some(total) = total {
            let base = values[0] + values[1];
            let separate = values.iter().sum::<u64>();
            if total == base && separate != base {
                inclusive = true;
            } else if total == separate {
                inclusive = false;
            } else {
                return Err("ZCode 总量与分项不一致。".into());
            }
        }
    }
    if kind == "zcode" && !legacy && total.is_none() && values[2..].iter().any(|v| *v > 0) {
        return Err("ZCode 缺少可核验缓存口径的总量。".into());
    }
    if kind == "qoder-cli" {
        if let Some(total) = total {
            let base = values[0] + values[1];
            let separate = values.iter().sum::<u64>();
            if total == base {
                inclusive = true;
            } else if total == separate {
                inclusive = false;
            } else {
                return Err("Qoder 总量与分项不一致。".into());
            }
        } else {
            // SDK BetaUsage input excludes cache; Credits never selects a token convention.
            let native =
                !get(u, &["input_tokens"]).is_null() && !get(u, &["output_tokens"]).is_null();
            let openai =
                !get(u, &["prompt_tokens"]).is_null() && !get(u, &["completion_tokens"]).is_null();
            if native {
                inclusive = false;
                values[1] = values[1]
                    .checked_sub(values[4])
                    .ok_or("缓存或推理分项超过所属总量。")?;
            } else if !openai && values[2..].iter().any(|v| *v > 0) {
                return Err("Qoder CLI 的用量字段口径无法识别，已保留原统计。".into());
            }
        }
    }
    if inclusive {
        values[0] = values[0]
            .checked_sub(values[2] + values[3])
            .ok_or("缓存分项超过输入总量。")?;
        values[1] = values[1]
            .checked_sub(values[4])
            .ok_or("推理分项超过输出总量。")?;
    }
    Ok(Some((values, missing)))
}
fn epoch(v: &Value) -> Option<i64> {
    let n = v
        .as_i64()
        .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        .or_else(|| {
            v.as_str()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|d| d.timestamp_millis())
        })?;
    (n > 0).then_some(if n < 100_000_000_000 { n * 1000 } else { n })
}
fn object(v: &Value) -> Value {
    if let Some(s) = v.as_str() {
        serde_json::from_str(s).unwrap_or(Value::Null)
    } else {
        v.clone()
    }
}
fn dirs(root: &Path) -> Result<Vec<PathBuf>, String> {
    match fs::read_dir(root) {
        Ok(entries) => entries
            .map(|e| e.map_err(|_| "无法读取用量目录。".to_string()))
            .filter_map(|e| match e {
                Ok(e) => match e.file_type() {
                    Ok(t) if t.is_dir() => Some(Ok(e.path())),
                    Ok(_) => None,
                    Err(_) => Some(Err("无法读取用量目录。".into())),
                },
                Err(e) => Some(Err(e)),
            })
            .collect(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(_) => Err("无法读取用量目录。".into()),
    }
}
pub fn paths(
    home: &Path,
    selected: Option<&[String]>,
) -> Result<BTreeMap<String, (Vec<PathBuf>, Vec<PathBuf>)>, String> {
    let tele = home.join(".local/share/TeleAgent");
    let mut tele_db = vec![tele.join("teleagent.db")];
    tele_db.extend(
        (if selected.is_some_and(|s| !s.iter().any(|c| c == "teleagent")) {
            vec![]
        } else {
            dirs(&tele.join("users"))?
        })
        .iter()
        .map(|p| p.join("teleagent.db")),
    );
    let use_env = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .as_deref()
        == Some(home);
    let appdata = if use_env {
        std::env::var_os("APPDATA").map(PathBuf::from)
    } else {
        None
    };
    let config = if use_env {
        std::env::var_os("QODER_CONFIG_DIR").map(PathBuf::from)
    } else {
        None
    };
    let penguin_home = if use_env {
        std::env::var_os("PENGUIN_HOME").map(PathBuf::from)
    } else {
        None
    };
    let stepcode_home = if use_env {
        std::env::var_os("STEPCODE_HOME").map(PathBuf::from)
    } else {
        None
    };
    let minimax_home = if use_env {
        std::env::var_os("MINIMAX_HOME").map(PathBuf::from)
    } else {
        None
    };
    let raccoon_home = if use_env {
        std::env::var_os("RACCOON_HOME").map(PathBuf::from)
    } else {
        None
    };
    let support = [
        home.join("Library/Application Support"),
        appdata.unwrap_or_else(|| home.join("AppData/Roaming")),
        home.join(".config"),
    ];
    let raccoon_db = match raccoon_home {
        Some(dir) => vec![dir.join("local-chat.sqlite3")],
        None => support
            .iter()
            .map(|p| p.join("office-raccoon/local-chat.sqlite3"))
            .collect(),
    };
    let qoder_db = ["Qoder", "QoderCN"]
        .iter()
        .flat_map(|app| {
            support
                .iter()
                .map(move |p| p.join(app).join("SharedClientCache/cache/db/local.db"))
        })
        .collect();
    Ok(BTreeMap::from([
        (
            "zcode".into(),
            (
                vec![home.join(".zcode/cli/db/db.sqlite")],
                vec![home.join(".zcode/projects")],
            ),
        ),
        ("teleagent".into(), (tele_db, vec![])),
        (
            "kiro".into(),
            (
                vec![
                    home.join("Library/Application Support/kiro-cli/data.sqlite3"),
                    home.join(".local/share/kiro-cli/data.sqlite3"),
                ],
                vec![home.join(".kiro/sessions/cli")],
            ),
        ),
        (
            "qoder".into(),
            (
                qoder_db,
                vec![
                    config
                        .unwrap_or_else(|| home.join(".qoder"))
                        .join("projects"),
                    home.join(".qoder-cn/projects"),
                ],
            ),
        ),
        (
            "penguin".into(),
            (
                vec![penguin_home
                    .unwrap_or_else(|| home.join(".penguin/data"))
                    .join("web.db")],
                vec![],
            ),
        ),
        (
            "stepcode".into(),
            (
                vec![],
                vec![stepcode_home
                    .unwrap_or_else(|| home.join(".stepcode"))
                    .join("agent/sessions")],
            ),
        ),
        (
            "minimax".into(),
            (
                vec![minimax_home
                    .clone()
                    .unwrap_or_else(|| home.join(".minimax"))
                    .join("sqlite.db")],
                vec![minimax_home
                    .unwrap_or_else(|| home.join(".minimax"))
                    .join("v2/sessions")],
            ),
        ),
        ("raccoon".into(), (raccoon_db, vec![])),
    ]))
}
pub fn detect(home: &Path) -> Value {
    let mut result = json!({});
    match paths(home, None) {
        Ok(paths) => {
            for (id, (db, logs)) in paths {
                let mut state = "absent";
                for p in db.iter().chain(logs.iter()) {
                    match fs::metadata(p) {
                        Ok(_) => {
                            state = "found";
                            break;
                        }
                        Err(e) if e.kind() != std::io::ErrorKind::NotFound => state = "unavailable",
                        _ => {}
                    }
                }
                result[id] = json!(state);
            }
        }
        Err(_) => {
            for id in ["zcode", "teleagent", "qoder", "kiro", "penguin", "stepcode", "minimax", "raccoon"] {
                result[id] = json!("unavailable");
            }
        }
    }
    result
}
fn sql_rows(db: &Connection, query: &str, first: i64) -> Result<Vec<Value>, String> {
    let mut statement = db.prepare(query).map_err(|_| "用量表结构不兼容。")?;
    let names = statement
        .column_names()
        .iter()
        .map(|s| s.to_string())
        .collect::<Vec<_>>();
    let rows = statement
        .query_map([first], |r| {
            let mut out = Map::new();
            for (i, key) in names.iter().enumerate() {
                let v = match r.get_ref(i)? {
                    rusqlite::types::ValueRef::Null => Value::Null,
                    rusqlite::types::ValueRef::Integer(n) => json!(n),
                    rusqlite::types::ValueRef::Text(s) => json!(String::from_utf8_lossy(s)),
                    _ => return Err(rusqlite::Error::InvalidQuery),
                };
                out.insert(key.clone(), v);
            }
            Ok(Value::Object(out))
        })
        .map_err(|_| "无法读取用量数据库。")?;
    rows.map(|r| r.map_err(|_| "无法读取用量计数字段。".into()))
        .collect()
}
struct Calls {
    rows: BTreeMap<String, (Row, i64)>,
}
impl Calls {
    fn add(
        &mut self,
        client: &str,
        namespace: &str,
        id: &str,
        session: &str,
        stamp: &Value,
        model: &Value,
        tokens: Option<(Vec<u64>, Vec<String>)>,
        updated: i64,
    ) -> Result<(), String> {
        let (Some(ms), Some((v, unavailable))) = (epoch(stamp), tokens) else {
            return Ok(());
        };
        let date = Utc
            .timestamp_millis_opt(ms)
            .single()
            .ok_or("无效用量时间。")?
            .with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap())
            .date_naive()
            .to_string();
        if date < model::first() || date > model::today().to_string() {
            return Ok(());
        }
        let key = json!([client, namespace, session, id]).to_string();
        let row = Row {
            date,
            client: client.into(),
            model: model
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("未标注模型")
                .trim()
                .into(),
            input: v[0],
            output: v[1],
            cache_read: v[2],
            cache_write: v[3],
            reasoning: v[4],
            unavailable,
        };
        if self.rows.get(&key).is_none_or(|(old_row, old)| {
            updated > *old || updated == *old && row.total() >= old_row.total()
        }) {
            self.rows.insert(key, (row, updated));
        }
        Ok(())
    }
}
fn walk(
    root: &Path,
    client: &str,
    calls: &mut Calls,
    seen: &mut BTreeSet<PathBuf>,
) -> Result<(), String> {
    let entries = match fs::read_dir(root) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("无法读取调用日志目录。".into()),
    };
    for entry in entries {
        let entry = entry.map_err(|_| "无法读取调用日志目录。")?;
        let kind = entry.file_type().map_err(|_| "无法读取调用日志目录。")?;
        if kind.is_dir() {
            walk(&entry.path(), client, calls, seen)?;
        } else if kind.is_file()
            && entry.path().extension().is_some_and(|e| e == "jsonl")
            && (client != "minimax"
                || entry.file_name().to_str() == Some("messages.jsonl"))
        {
            let path = fs::canonicalize(entry.path()).map_err(|_| "无法定位调用日志。")?;
            if !seen.insert(path.clone()) {
                continue;
            }
            let file = fs::File::open(&path).map_err(|_| "无法读取调用日志。")?;
            let mut model = Value::Null;
            let mut session = if client == "minimax" {
                path.parent()
                    .and_then(|p| p.file_name())
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| "messages".into())
            } else {
                path.file_stem().unwrap().to_string_lossy().to_string()
            };
            let mut index = 0;
            for line in BufReader::new(file).lines() {
                let line = line.map_err(|_| "无法读取调用日志。")?;
                let Ok(r) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if r["type"] == "model_change" {
                    if let Some(m) = r.get("modelId").or(r.get("model")) {
                        model = m.clone();
                    }
                }
                let message = r.get("message").filter(|m| m.is_object()).unwrap_or(&r);
                if let Some(m) = message.get("model").or(r.get("model")) {
                    model = m.clone();
                }
                if let Some(s) = r
                    .get("sessionId")
                    .or(r.get("session_id"))
                    .or_else(|| if r["type"] == "session" { r.get("id") } else { None })
                    .and_then(Value::as_str)
                {
                    session = s.into();
                }
                if !(r["role"] == "assistant"
                    || r["type"] == "assistant"
                    || message["role"] == "assistant")
                {
                    continue;
                }
                let fallback = format!("turn:{index}");
                index += 1;
                if r["isSidechain"] == true && message["id"].is_null() && r["uuid"].is_null() {
                    continue;
                }
                // Keyed per message, not per turn: one turn can hold several billed
                // model calls (tool loops), and keying by turn_id would keep only one.
                let id = r
                    .get("message_id")
                    .or_else(|| message.get("id"))
                    .or_else(|| r.get("uuid"))
                    .or_else(|| r.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or(&fallback);
                let usage = message
                    .get("usage")
                    .or(r.get("usage"))
                    .or(r.get("token_usage"))
                    .unwrap_or(&Value::Null);
                let stamp = r
                    .get("timestamp")
                    .or(message.get("timestamp"))
                    .unwrap_or(&Value::Null);
                let namespace = if path.to_string_lossy().contains(".qoder-cn") {
                    "cn"
                } else if client == "qoder" {
                    "intl"
                } else if client == "stepcode" {
                    "stepcode"
                } else if client == "minimax" {
                    "minimax"
                } else {
                    "zcode"
                };
                let call_tokens = if client == "stepcode" {
                    stepcode_tokens(usage)?
                } else if client == "minimax" {
                    minimax_tokens(usage)?
                } else {
                    tokens(
                        usage,
                        if client == "zcode" {
                            "zcode"
                        } else {
                            "qoder-cli"
                        },
                        false,
                    )?
                };
                calls.add(
                    client,
                    namespace,
                    id,
                    &session,
                    stamp,
                    &model,
                    call_tokens,
                    epoch(stamp).unwrap_or(0),
                )?;
            }
        }
    }
    Ok(())
}
fn kiro_files(root: &Path, calls: &mut Calls) -> Result<(), String> {
    let entries = match fs::read_dir(root) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("无法读取 Kiro 会话目录。".into()),
    };
    for entry in entries {
        let entry = entry.map_err(|_| "无法读取 Kiro 会话目录。")?;
        if !entry
            .file_type()
            .map_err(|_| "无法读取 Kiro 会话。")?
            .is_file()
            || !entry.path().extension().is_some_and(|v| v == "json")
        {
            continue;
        }
        let r: Value =
            serde_json::from_slice(&fs::read(entry.path()).map_err(|_| "无法读取 Kiro 会话。")?)
                .map_err(|_| "Kiro 会话尚未写入完整。")?;
        let state = &r["session_state"];
        let Some(turns) = state["conversation_metadata"]["user_turn_metadatas"].as_array() else {
            continue;
        };
        let session = r["session_id"].as_str().ok_or("Kiro 会话缺少标识。")?;
        for (i, turn) in turns.iter().enumerate() {
            calls.add(
                "kiro",
                "kiro",
                &format!("turn:{i}"),
                session,
                &turn["end_timestamp"],
                &state["rts_model_state"]["model_info"]["model_id"],
                kiro_tokens(turn)?,
                epoch(&turn["end_timestamp"]).unwrap_or(0),
            )?;
        }
    }
    Ok(())
}
pub fn collect(home: &Path, clients: &[String]) -> Result<Vec<Row>, String> {
    let all = paths(home, Some(clients))?;
    let mut calls = Calls {
        rows: BTreeMap::new(),
    };
    let mut seen = BTreeSet::new();
    let first = DateTime::parse_from_rfc3339(&format!("{}T00:00:00+08:00", model::first()))
        .unwrap()
        .timestamp_millis();
    for client in clients {
        let (databases, logs) = all.get(client).ok_or("不支持的本地来源。")?;
        let mut has_db = false;
        for path in databases {
            match fs::metadata(path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err(format!("{client} 数据库暂不可访问。")),
                Ok(_) => {}
            }
            let canonical = fs::canonicalize(path).map_err(|_| "无法定位用量数据库。")?;
            if !seen.insert(canonical) {
                continue;
            }
            has_db = true;
            let db = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|_| format!("{client} 用量数据库无法只读打开。"))?;
            db.busy_timeout(Duration::from_secs(1))
                .map_err(|_| "无法设置只读查询。")?;
            db.execute_batch("PRAGMA query_only=ON")
                .map_err(|_| "无法设置只读查询。")?;
            let namespace = if client == "qoder" {
                if path.to_string_lossy().contains("QoderCN") {
                    "cn"
                } else {
                    "intl"
                }
            } else {
                client
            };
            if client == "kiro" {
                // SQL extracts metadata only; never read credentials or message content.
                let query = "SELECT c.conversation_id AS session, CAST(h.key AS TEXT) AS turn,
                    json_extract(c.value,'$.model_info.model_id') AS model,
                    json_extract(h.value,'$.request_metadata') AS meta
                    FROM conversations_v2 c, json_each(c.value,'$.history') h
                    WHERE json_type(h.value,'$.request_metadata')='object'
                    AND CAST(json_extract(h.value,'$.request_metadata.stream_end_timestamp_ms') AS INTEGER)>=?1";
                for r in sql_rows(&db, query, first)? {
                    let m = object(&r["meta"]);
                    calls.add(
                        client,
                        "kiro",
                        r["turn"].as_str().ok_or("Kiro 调用缺少标识。")?,
                        r["session"].as_str().ok_or("Kiro 会话缺少标识。")?,
                        &m["stream_end_timestamp_ms"],
                        &r["model"],
                        kiro_tokens(&m)?,
                        epoch(&m["stream_end_timestamp_ms"]).unwrap_or(0),
                    )?;
                }
            } else if client == "teleagent" {
                for r in sql_rows(&db,"SELECT id,session_id,time_created,time_updated,json_extract(data,'$.modelID') AS model,json_extract(data,'$.tokens') AS tokens,json_extract(data,'$.time.completed') AS completed FROM message WHERE json_extract(data,'$.role')='assistant' AND time_created>=?",first)?{
                    if epoch(&r["completed"]).is_none(){continue;}
                    calls.add(client,namespace,r["id"].as_str().ok_or("调用缺少标识。")?,r["session_id"].as_str().unwrap_or(""),&r["time_created"],&r["model"],tokens(&object(&r["tokens"]),"teleagent",false)?,epoch(&r["time_updated"]).unwrap_or(0))?;
                }
            } else if client == "qoder" {
                for r in sql_rows(&db,"SELECT id,session_id,gmt_create,model_info,token_info FROM chat_message WHERE role='assistant' AND token_info IS NOT NULL AND gmt_create>=?",first)?{
                    let info=object(&r["model_info"]);let model=get(&info,&["model_key","modelKey"]);
                    calls.add(client,namespace,r["id"].as_str().ok_or("调用缺少标识。")?,r["session_id"].as_str().unwrap_or(""),&r["gmt_create"],model,tokens(&object(&r["token_info"]),"qoder-ide",false)?,epoch(&r["gmt_create"]).unwrap_or(0))?;
                }
            } else if client == "penguin" {
                let columns = db
                    .prepare("PRAGMA table_info(usage_records)")
                    .map_err(|_| "无法读取PenguinHarness表结构。")?
                    .query_map([], |r| r.get::<_, String>(1))
                    .map_err(|_| "无法读取PenguinHarness表结构。")?
                    .collect::<Result<BTreeSet<_>, _>>()
                    .map_err(|_| "无法读取PenguinHarness表结构。")?;
                for key in ["id", "ts", "model_id", "cache_read", "cache_write", "output"] {
                    if !columns.contains(key) {
                        return Err("PenguinHarness 用量表结构不兼容。".into());
                    }
                }
                let session_col = if columns.contains("session_id") {
                    "session_id"
                } else {
                    "'' AS session_id"
                };
                let mut filters = vec!["?1 IS NOT NULL"];
                if columns.contains("status") {
                    filters.push("status='completed'");
                }
                if columns.contains("purpose") {
                    filters.push("(purpose IS NULL OR purpose='')");
                }
                let query = format!(
                    "SELECT CAST(id AS TEXT) AS id,{},model_id,ts,cache_read,cache_write,output FROM usage_records WHERE {}",
                    session_col,
                    filters.join(" AND ")
                );
                for r in sql_rows(&db, &query, first)? {
                    calls.add(
                        client,
                        namespace,
                        r["id"].as_str().ok_or("调用缺少标识。")?,
                        r["session_id"].as_str().unwrap_or(""),
                        &r["ts"],
                        &r["model_id"],
                        penguin_tokens(&r)?,
                        epoch(&r["ts"]).unwrap_or(0),
                    )?;
                }
            } else if client == "raccoon" {
                let session_cols = db
                    .prepare("PRAGMA table_info(sessions)")
                    .map_err(|_| "无法读取商汤小浣熊会话表结构。")?
                    .query_map([], |r| r.get::<_, String>(1))
                    .map_err(|_| "无法读取商汤小浣熊会话表结构。")?
                    .collect::<Result<BTreeSet<_>, _>>()
                    .map_err(|_| "无法读取商汤小浣熊会话表结构。")?;
                for key in ["id", "payload_json"] {
                    if !session_cols.contains(key) {
                        return Err("商汤小浣熊会话表结构不兼容。".into());
                    }
                }
                let msg_cols = db
                    .prepare("PRAGMA table_info(messages)")
                    .map_err(|_| "无法读取商汤小浣熊消息表结构。")?
                    .query_map([], |r| r.get::<_, String>(1))
                    .map_err(|_| "无法读取商汤小浣熊消息表结构。")?
                    .collect::<Result<BTreeSet<_>, _>>()
                    .map_err(|_| "无法读取商汤小浣熊消息表结构。")?;
                for key in [
                    "id",
                    "session_id",
                    "role",
                    "type",
                    "turn_id",
                    "active",
                    "created_at_ms",
                    "updated_at_ms",
                    "payload_json",
                ] {
                    if !msg_cols.contains(key) {
                        return Err("商汤小浣熊消息表结构不兼容。".into());
                    }
                }
                let mut session_models: BTreeMap<String, String> = BTreeMap::new();
                let session_query = "SELECT id, COALESCE(
                    json_extract(payload_json, '$.workspace_binding.modelBinding.model'),
                    json_extract(payload_json, '$.clientBinding.modelBinding.model'),
                    json_extract(payload_json, '$.modelBinding.model'),
                    json_extract(payload_json, '$.pendingModelBinding.model'),
                    json_extract(payload_json, '$.model')
                ) AS model FROM sessions WHERE ?1 IS NOT NULL AND json_valid(payload_json)";
                for s in sql_rows(&db, session_query, first)? {
                    if let (Some(id), Some(model)) = (s["id"].as_str(), s["model"].as_str()) {
                        let trimmed = model.trim();
                        if !trimmed.is_empty() {
                            session_models.insert(id.to_string(), trimmed.to_string());
                        }
                    }
                }
                let msg_query = "SELECT
                    CAST(id AS TEXT) AS id,
                    session_id,
                    type,
                    turn_id,
                    created_at_ms,
                    updated_at_ms,
                    json_extract(payload_json, '$.usage_metadata.token_usage') AS usage_meta,
                    json_extract(payload_json, '$.usage_metadata.completed_at') AS meta_completed_at,
                    json_extract(payload_json, '$.usage_metadata.updated_at') AS meta_updated_at,
                    json_extract(payload_json, '$.usage_metadata.model') AS meta_model,
                    json_extract(payload_json, '$.model') AS msg_model,
                    json_extract(payload_json, '$.model_id') AS msg_model_id,
                    json_extract(payload_json, '$.updated_at') AS msg_updated_at,
                    json_extract(payload_json, '$.startedAt') AS started_at,
                    json_extract(payload_json, '$.durationMs') AS duration_ms,
                    CASE WHEN type = 'local_agent_progress' THEN json_extract(payload_json, '$.content') END AS progress_content,
                    CASE WHEN json_extract(payload_json, '$.stages') IS NOT NULL THEN
                        (SELECT json_group_array(json_object(
                            'usage', json_extract(value, '$.content.usage.tokenUsage'),
                            'updatedAt', json_extract(value, '$.content.updatedAt')
                        )) FROM json_each(payload_json, '$.stages')
                        WHERE json_extract(value, '$.type') = 'local_agent_progress')
                    END AS stage_progress
                FROM messages
                WHERE ?1 IS NOT NULL
                    AND COALESCE(active, 1) = 1
                    AND role = 'assistant'
                    AND json_valid(payload_json)
                    AND (
                        json_extract(payload_json, '$.usage_metadata.token_usage') IS NOT NULL
                        OR type = 'local_agent_progress'
                        OR json_extract(payload_json, '$.stages') IS NOT NULL
                    )";
                for r in sql_rows(&db, msg_query, first)? {
                    let mut tu: Option<Value> = r["usage_meta"]
                        .as_str()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok())
                        .filter(|v| v.is_object());
                    let mut stamp = if !r["meta_completed_at"].is_null() {
                        r["meta_completed_at"].clone()
                    } else if !r["meta_updated_at"].is_null() {
                        r["meta_updated_at"].clone()
                    } else if !r["msg_updated_at"].is_null() {
                        r["msg_updated_at"].clone()
                    } else if !r["updated_at_ms"].is_null() {
                        r["updated_at_ms"].clone()
                    } else {
                        r["created_at_ms"].clone()
                    };
                    if tu.is_none() {
                        if let Some(sp_str) = r["stage_progress"].as_str() {
                            if let Ok(Value::Array(stages)) = serde_json::from_str::<Value>(sp_str) {
                                for stage in stages.iter().rev() {
                                    let u = match &stage["usage"] {
                                        Value::String(s) => serde_json::from_str::<Value>(s).ok(),
                                        v if v.is_object() => Some(v.clone()),
                                        _ => None,
                                    };
                                    if let Some(u) = u.filter(|v| v.is_object()) {
                                        tu = Some(u);
                                        if !stage["updatedAt"].is_null() {
                                            stamp = stage["updatedAt"].clone();
                                        } else if let (Some(sa), Some(dm)) =
                                            (r["started_at"].as_i64(), r["duration_ms"].as_i64())
                                        {
                                            stamp = json!(sa + dm);
                                        } else if !r["started_at"].is_null() {
                                            stamp = r["started_at"].clone();
                                        } else if !r["updated_at_ms"].is_null() {
                                            stamp = r["updated_at_ms"].clone();
                                        } else {
                                            stamp = r["created_at_ms"].clone();
                                        }
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    if tu.is_none() && r["type"].as_str() == Some("local_agent_progress") {
                        if let Some(pc_str) = r["progress_content"].as_str() {
                            if let Ok(prog) = serde_json::from_str::<Value>(pc_str) {
                                let u = if prog["usage"]["tokenUsage"].is_object() {
                                    Some(prog["usage"]["tokenUsage"].clone())
                                } else if prog["usage"]["token_usage"].is_object() {
                                    Some(prog["usage"]["token_usage"].clone())
                                } else {
                                    None
                                };
                                if let Some(u) = u {
                                    tu = Some(u);
                                    if !prog["updatedAt"].is_null() {
                                        stamp = prog["updatedAt"].clone();
                                    } else if !r["updated_at_ms"].is_null() {
                                        stamp = r["updated_at_ms"].clone();
                                    } else {
                                        stamp = r["created_at_ms"].clone();
                                    }
                                }
                            }
                        }
                    }
                    let Some(tu_val) = tu else {
                        continue;
                    };
                    let session_id = r["session_id"].as_str().unwrap_or("");
                    let model_val = if let Some(m) = r["meta_model"].as_str().filter(|s| !s.trim().is_empty()) {
                        json!(m)
                    } else if let Some(m) = r["msg_model"].as_str().filter(|s| !s.trim().is_empty()) {
                        json!(m)
                    } else if let Some(m) = r["msg_model_id"].as_str().filter(|s| !s.trim().is_empty()) {
                        json!(m)
                    } else if let Some(m) = session_models.get(session_id) {
                        json!(m)
                    } else {
                        Value::Null
                    };
                    let call_id = r["turn_id"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .or_else(|| r["id"].as_str())
                        .ok_or("调用缺少标识。")?;
                    let updated = epoch(&stamp).unwrap_or(0);
                    calls.add(
                        client,
                        namespace,
                        call_id,
                        session_id,
                        &stamp,
                        &model_val,
                        raccoon_tokens(&tu_val)?,
                        updated,
                    )?;
                }
            } else if client == "minimax" {
                let columns = db
                    .prepare("PRAGMA table_info(token_usage)")
                    .map_err(|_| "无法读取MiniMax Code表结构。")?
                    .query_map([], |r| r.get::<_, String>(1))
                    .map_err(|_| "无法读取MiniMax Code表结构。")?
                    .collect::<Result<BTreeSet<_>, _>>()
                    .map_err(|_| "无法读取MiniMax Code表结构。")?;
                for key in ["id", "ts", "input_tokens", "output_tokens"] {
                    if !columns.contains(key) {
                        return Err("MiniMax Code 用量表结构不兼容。".into());
                    }
                }
                let names = [
                    "id",
                    "session_id",
                    "turn_id",
                    "model",
                    "ts",
                    "input_tokens",
                    "output_tokens",
                    "reasoning_tokens",
                    "cache_read_tokens",
                    "cache_write_tokens",
                ];
                let select_list = names
                    .iter()
                    .map(|n| {
                        if *n == "id" {
                            "CAST(id AS TEXT) AS id".to_string()
                        } else if columns.contains(*n) {
                            (*n).to_string()
                        } else {
                            format!("NULL AS {n}")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                let query = format!("SELECT {select_list} FROM token_usage WHERE ts>=?1");
                for r in sql_rows(&db, &query, first)? {
                    let call_id = r["turn_id"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .or_else(|| r["id"].as_str())
                        .ok_or("调用缺少标识。")?;
                    let usage = json!({
                        "input": r["input_tokens"],
                        "output": r["output_tokens"],
                        "cache_read": r["cache_read_tokens"],
                        "cache_write": r["cache_write_tokens"],
                        "reasoning": r["reasoning_tokens"],
                    });
                    calls.add(
                        client,
                        "minimax",
                        call_id,
                        r["session_id"].as_str().unwrap_or(""),
                        &r["ts"],
                        &r["model"],
                        minimax_tokens(&usage)?,
                        epoch(&r["ts"]).unwrap_or(0),
                    )?;
                }
            } else {
                let columns = db
                    .prepare("PRAGMA table_info(model_usage)")
                    .map_err(|_| "无法读取ZCode表结构。")?
                    .query_map([], |r| r.get::<_, String>(1))
                    .map_err(|_| "无法读取ZCode表结构。")?
                    .collect::<Result<BTreeSet<_>, _>>()
                    .map_err(|_| "无法读取ZCode表结构。")?;
                for key in ["id", "input_tokens", "output_tokens", "started_at"] {
                    if !columns.contains(key) {
                        return Err("ZCode 用量表结构不兼容。".into());
                    }
                }
                let names = [
                    "id",
                    "session_id",
                    "model_id",
                    "started_at",
                    "completed_at",
                    "duration_ms",
                    "input_tokens",
                    "output_tokens",
                    "reasoning_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                    "computed_total_tokens",
                ];
                let query = format!(
                    "SELECT {} FROM model_usage WHERE {}>=?{}",
                    names
                        .iter()
                        .map(|n| if columns.contains(*n) {
                            n.to_string()
                        } else {
                            format!("NULL AS {n}")
                        })
                        .collect::<Vec<_>>()
                        .join(","),
                    if columns.contains("completed_at") {
                        "COALESCE(NULLIF(started_at,0),completed_at)"
                    } else {
                        "started_at"
                    },
                    if columns.contains("status") {
                        " AND status='completed'"
                    } else {
                        ""
                    }
                );
                for r in sql_rows(&db, &query, first)? {
                    if !columns.contains("status")
                        && columns.contains("completed_at")
                        && epoch(&r["completed_at"]).is_none()
                    {
                        continue;
                    }
                    let u = json!({"input":r["input_tokens"],"output":r["output_tokens"],"reasoning":r["reasoning_tokens"],"cache_read":r["cache_read_input_tokens"],"cache_write":r["cache_creation_input_tokens"],"total":r["computed_total_tokens"]});
                    let stamp = if epoch(&r["started_at"]).is_some() {
                        &r["started_at"]
                    } else {
                        &r["completed_at"]
                    };
                    calls.add(
                        client,
                        namespace,
                        r["id"].as_str().ok_or("调用缺少标识。")?,
                        r["session_id"].as_str().unwrap_or(""),
                        stamp,
                        &r["model_id"],
                        tokens(&u, "zcode", !columns.contains("computed_total_tokens"))?,
                        epoch(stamp).unwrap_or(0),
                    )?;
                }
            }
        }
        if client == "kiro" {
            if !has_db {
                for root in logs {
                    kiro_files(root, &mut calls)?;
                }
            }
            continue;
        }
        if client == "zcode" && has_db {
            continue;
        }
        for root in logs {
            walk(root, client, &mut calls, &mut seen)?;
        }
    }
    let mut merged: BTreeMap<(String, String, String), Row> = BTreeMap::new();
    for (r, _) in calls.rows.into_values() {
        let key = (r.date.clone(), r.client.clone(), r.model.clone());
        if let Some(old) = merged.get_mut(&key) {
            old.input += r.input;
            old.output += r.output;
            old.cache_read += r.cache_read;
            old.cache_write += r.cache_write;
            old.reasoning += r.reasoning;
            old.unavailable.extend(r.unavailable);
            old.unavailable.sort();
            old.unavailable.dedup();
        } else {
            merged.insert(key, r);
        }
    }
    Ok(merged.into_values().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (tempfile::TempDir, Value) {
        let home = tempfile::tempdir().unwrap();
        let day = model::today().to_string();
        let iso = format!("{day}T02:00:01Z");
        let epoch = DateTime::parse_from_rfc3339(&iso)
            .unwrap()
            .timestamp_millis()
            .to_string();
        let raw = include_str!("../../../token-usage/tests/fixtures/local-adapters.json")
            .replace("$DAY", &day)
            .replace("$ISO", &iso)
            .replace("\"$MS\"", &epoch)
            .replace("$MS", &epoch);
        let f: Value = serde_json::from_str(&raw).unwrap();
        for db in f["databases"].as_array().unwrap() {
            let path = home.path().join(db["path"].as_str().unwrap());
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let conn = Connection::open(path).unwrap();
            conn.execute_batch(db["schema"].as_str().unwrap()).unwrap();
            for row in db["rows"].as_array().unwrap() {
                let row = row.as_object().unwrap();
                let names = row.keys().cloned().collect::<Vec<_>>();
                let values = row
                    .values()
                    .map(|v| match v {
                        Value::Null => rusqlite::types::Value::Null,
                        Value::Number(n) => rusqlite::types::Value::Integer(n.as_i64().unwrap()),
                        Value::String(s) => rusqlite::types::Value::Text(s.clone()),
                        _ => panic!("invalid fixture"),
                    })
                    .collect::<Vec<_>>();
                conn.execute(
                    &format!(
                        "INSERT INTO {}({}) VALUES({})",
                        db["table"].as_str().unwrap(),
                        names.join(","),
                        vec!["?"; names.len()].join(",")
                    ),
                    rusqlite::params_from_iter(values),
                )
                .unwrap();
            }
        }
        for log in f["logs"].as_array().unwrap() {
            let p = home.path().join(log["path"].as_str().unwrap());
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(
                p,
                log["rows"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|r| r.to_string() + "\n")
                    .collect::<String>()
                    + "{incomplete-tail",
            )
            .unwrap();
        }
        (home, f)
    }
    #[test]
    fn same_corpus_as_javascript_and_private_metadata_only() {
        let (home, f) = fixture();
        let clients = vec![
            "zcode".into(),
            "teleagent".into(),
            "qoder".into(),
            "kiro".into(),
            "penguin".into(),
            "stepcode".into(),
            "raccoon".into(),
        ];
        let mirrored = home.path().join(".kiro/sessions/cli/mirror.json");
        fs::create_dir_all(mirrored.parent().unwrap()).unwrap();
        fs::write(
            mirrored,
            "{incomplete mirror must not be read when DB exists",
        )
        .unwrap();
        let actual = collect(home.path(), &clients).unwrap();
        let mut expected = serde_json::from_value::<Vec<Row>>(f["expected"].clone()).unwrap();
        expected.sort_by_key(|r| (r.client.clone(), r.model.clone()));
        let mut actual = actual;
        actual.sort_by_key(|r| (r.client.clone(), r.model.clone()));
        assert_eq!(actual, expected);
        assert!(!serde_json::to_string(&actual).unwrap().contains("PRIVATE"));
        let snapshot = model::Snapshot {
            version: 1,
            collector: "club-usage@1".into(),
            captured_at: model::now(),
            rows: actual,
            hours: Vec::new(),
        };
        snapshot.validate().unwrap();
        assert_eq!(detect(home.path())["qoder"], "found");
        assert_eq!(detect(home.path())["penguin"], "found");
        assert_eq!(detect(home.path())["stepcode"], "found");
    }
    #[test]
    fn penguin_usage_records_filters_purpose_status_and_handles_wal() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join(".penguin/data/web.db");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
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
            );",
        )
        .unwrap();
        let ts = format!("{}T02:00:01.000Z", model::today());
        let old_ts = "2020-01-01T00:00:00.000Z";
        db.execute(
            "INSERT INTO usage_records(ts,date,project_id,agent_id,session_id,provider,model_id,cache_read,cache_write,output,total,status,purpose) VALUES(?1,?2,'default_project','default_agent','PRIVATE_SESSION','penguin-go','gemini-4-hydrogen',100,40,10,150,'completed',NULL)",
            rusqlite::params![ts, model::today().to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO usage_records(ts,date,project_id,agent_id,session_id,provider,model_id,cache_read,cache_write,output,total,status,purpose) VALUES(?1,?2,'default_project','default_agent','PRIVATE_SESSION','penguin-go','gemini-4-hydrogen',0,0,0,0,'aborted',NULL)",
            rusqlite::params![ts, model::today().to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO usage_records(ts,date,project_id,agent_id,session_id,provider,model_id,cache_read,cache_write,output,total,status,purpose) VALUES(?1,?2,'default_project','default_agent','PRIVATE_SESSION','penguin-go','gemini-4-hydrogen',0,1000,0,1000,'completed','builtin:web_search')",
            rusqlite::params![ts, model::today().to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO usage_records(ts,date,project_id,agent_id,session_id,provider,model_id,cache_read,cache_write,output,total,status,purpose) VALUES(?1,'2020-01-01','default_project','default_agent','PRIVATE_SESSION','penguin-go','gemini-4-hydrogen',500,500,50,1050,'completed',NULL)",
            rusqlite::params![old_ts],
        )
        .unwrap();
        // Keep connection open so WAL stays active while reading read-only.
        let rows = collect(home.path(), &["penguin".into()]).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].client, "penguin");
        assert_eq!(rows[0].model, "gemini-4-hydrogen");
        assert_eq!(
            (
                rows[0].input,
                rows[0].output,
                rows[0].cache_read,
                rows[0].cache_write,
                rows[0].reasoning
            ),
            (0, 10, 100, 40, 0)
        );
        assert_eq!(rows[0].unavailable, vec!["input", "reasoning"]);
        assert!(!serde_json::to_string(&rows).unwrap().contains("PRIVATE"));
        // Negative counter rejects safely without silent corruption.
        db.execute(
            "INSERT INTO usage_records(ts,date,project_id,agent_id,session_id,provider,model_id,cache_read,cache_write,output,total,status,purpose) VALUES(?1,?2,'default_project','default_agent','s','penguin-go','gemini-4-hydrogen',-1,10,5,14,'completed',NULL)",
            rusqlite::params![ts, model::today().to_string()],
        )
        .unwrap();
        assert!(collect(home.path(), &["penguin".into()]).is_err());
        drop(db);
        let bad_home = tempfile::tempdir().unwrap();
        let bad_db = bad_home.path().join(".penguin/data/web.db");
        fs::create_dir_all(bad_db.parent().unwrap()).unwrap();
        Connection::open(bad_db)
            .unwrap()
            .execute_batch("CREATE TABLE unrelated(id)")
            .unwrap();
        assert!(collect(bad_home.path(), &["penguin".into()]).is_err());
    }
    #[test]
    fn stepcode_session_logs_dedup_deducts_reasoning_and_rejects_inconsistent_total() {
        let home = tempfile::tempdir().unwrap();
        let log_dir = home.path().join(".stepcode/agent/sessions/--test--");
        fs::create_dir_all(&log_dir).unwrap();
        let file_path = log_dir.join("test.jsonl");
        let ts = format!("{}T02:00:01.000Z", model::today());
        let rows = [
            json!({"type": "session", "id": "sc-session", "timestamp": ts}),
            json!({"type": "model_change", "id": "m1", "timestamp": ts, "provider": "step", "modelId": "step-5"}),
            json!({"type": "message", "id": "msg1", "timestamp": ts, "message": {
                "role": "assistant",
                "model": "step-5",
                "usage": {"input": 100, "output": 50, "cacheRead": 30, "cacheWrite": 10, "reasoning": 15, "totalTokens": 190}
            }}),
            // Duplicate msg1 must be deduplicated
            json!({"type": "message", "id": "msg1", "timestamp": ts, "message": {
                "role": "assistant",
                "model": "step-5",
                "usage": {"input": 100, "output": 50, "cacheRead": 30, "cacheWrite": 10, "reasoning": 15, "totalTokens": 190}
            }}),
            // Zero-token call must be excluded
            json!({"type": "message", "id": "msg-zero", "timestamp": ts, "message": {
                "role": "assistant",
                "model": "step-5",
                "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "totalTokens": 0}
            }}),
            // Historical record outside date window
            json!({"type": "message", "id": "old-msg", "timestamp": "2020-01-01T00:00:00.000Z", "message": {
                "role": "assistant",
                "model": "step-5",
                "usage": {"input": 50, "output": 20, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "totalTokens": 70}
            }}),
        ];
        let content = rows.iter().map(|r| r.to_string() + "\n").collect::<String>();
        fs::write(&file_path, &content).unwrap();

        let actual = collect(home.path(), &["stepcode".into()]).unwrap();

        assert_eq!(actual.len(), 1);
        let r = &actual[0];
        assert_eq!(r.client, "stepcode");
        assert_eq!(r.model, "step-5");
        assert_eq!(r.input, 100);
        assert_eq!(r.output, 35); // 50 - 15
        assert_eq!(r.cache_read, 30);
        assert_eq!(r.cache_write, 10);
        assert_eq!(r.reasoning, 15);

        // Inconsistent totalTokens must error
        let bad_file = log_dir.join("bad.jsonl");
        let bad_row = json!({"type": "message", "id": "bad-total", "timestamp": ts, "message": {
            "role": "assistant",
            "model": "step-5",
            "usage": {"input": 10, "output": 10, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "totalTokens": 999}
        }});
        fs::write(&bad_file, bad_row.to_string() + "\n").unwrap();
        assert!(collect(home.path(), &["stepcode".into()]).is_err());
    }
    #[test]
    fn zcode_text_is_not_token_usage_and_cache_total_is_authoritative() {
        let home = tempfile::tempdir().unwrap();
        let p = home.path().join(".zcode/projects/p/session.jsonl");
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p,format!("{}\n{}\n{}\n",json!({"role":"user","content":"PRIVATE".repeat(100)}),json!({"role":"assistant","content":"PRIVATE".repeat(100)}),json!({"role":"assistant","timestamp":format!("{}T02:00:01Z",model::today()),"model":"glm-fixture","usage":{"input":100,"output":30,"cache_read":20,"cache_write":5,"reasoning":5,"total":130}}))).unwrap();
        let rows = collect(home.path(), &["zcode".into()]).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (rows[0].input, rows[0].output, rows[0].total()),
            (75, 25, 130)
        );
    }
    #[test]
    fn zcode_completed_status_keeps_ninety_days_without_end_timestamps() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join(".zcode/cli/db/db.sqlite");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE model_usage(id TEXT PRIMARY KEY,session_id TEXT,model_id TEXT,status TEXT,started_at INTEGER,completed_at INTEGER,input_tokens INTEGER,output_tokens INTEGER,computed_total_tokens INTEGER)").unwrap();
        let now = epoch(&json!(format!("{}T02:00:01Z", model::today()))).unwrap();
        for i in 0..91 {
            let time = now - i * 86400000;
            db.execute("INSERT INTO model_usage VALUES(?1,'PRIVATE','zcode-history','completed',?2,?3,100,30,130)",
                rusqlite::params![format!("call-{i}"), time, if i<7 {Some(time)} else {None}]).unwrap();
        }
        for status in [Some("running"), Some("failed"), Some("cancelled"), None] {
            db.execute("INSERT INTO model_usage VALUES(?1,'PRIVATE','zcode-history',?2,?3,?3,1000,300,1300)",
                rusqlite::params![format!("skip-{status:?}"),status,now]).unwrap();
        }
        drop(db);
        let rows = collect(home.path(), &["zcode".into()]).unwrap();
        assert_eq!(rows.len(), 90);
        assert_eq!(rows.iter().map(Row::total).sum::<u64>(), 90 * 130);
        assert_eq!(rows[0].date, model::first());
        assert_eq!(rows.last().unwrap().date, model::today().to_string());
        assert!(!serde_json::to_string(&rows).unwrap().contains("PRIVATE"));
    }
    #[test]
    fn kiro_cli_real_metadata_dedup_and_no_estimation() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join(".kiro/sessions/cli");
        fs::create_dir_all(&root).unwrap();
        let stamp = format!("{}T02:00:01Z", model::today());
        let session = json!({"session_id":"PRIVATE_SESSION","session_state":{
            "rts_model_state":{"model_info":{"model_id":"kiro-cli"}},
            "conversation_metadata":{"user_turn_metadatas":[
                {"end_timestamp":stamp,"input_token_count":80,"output_token_count":30,"cache_read_input_token_count":20,"cache_write_input_token_count":5},
                {"end_timestamp":stamp,"input_token_count":0,"output_token_count":0,"context_usage_percentage":60,"assistant_response_length":9999,"metering_usage":[{"unit":"credit","value":10}]},
                {"end_timestamp":stamp,"input_token_count":7},
                {"input_token_count":900,"output_token_count":900}
            ]}
        }});
        for name in ["s.json", "copy.json"] {
            fs::write(root.join(name), session.to_string()).unwrap();
        }
        fs::write(root.join("s.jsonl"), "PRIVATE_BODY").unwrap();
        let rows = collect(home.path(), &["kiro".into()]).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (
                rows[0].input,
                rows[0].output,
                rows[0].cache_read,
                rows[0].cache_write,
                rows[0].reasoning
            ),
            (87, 30, 20, 5, 0)
        );
        assert_eq!(
            rows[0].unavailable,
            vec!["cache_read", "cache_write", "output", "reasoning"]
        );
        assert!(!serde_json::to_string(&rows).unwrap().contains("PRIVATE"));
        assert!(kiro_tokens(&json!({"input_tokens":-1})).is_err());
        assert!(kiro_tokens(&json!({"output_tokens":1,"reasoning_tokens":2})).is_err());
        // An incomplete write fails the collection; disabled Kiro is not opened.
        fs::write(root.join("s.json"), "{incomplete").unwrap();
        assert!(collect(home.path(), &["kiro".into()]).is_err());
        assert!(collect(home.path(), &["qoder".into()]).unwrap().is_empty());
    }
    #[test]
    fn qoder_cli_native_totals_and_credits_are_independent() {
        let usage = json!({"input_tokens":100,"output_tokens":30,"cache_read_input_tokens":20,"cache_creation_input_tokens":5});
        let (v, missing) = tokens(&usage, "qoder-cli", false).unwrap().unwrap();
        assert_eq!(v, vec![100, 30, 20, 5, 0]);
        assert_eq!(missing, vec!["reasoning"]);
        let mut credited = usage.clone();
        credited["credits"] = json!(999);
        assert_eq!(
            tokens(&credited, "qoder-cli", false).unwrap(),
            tokens(&usage, "qoder-cli", false).unwrap()
        );
        for (u, expected) in [
            (
                json!({"input_tokens":100,"output_tokens":30,"cache_read_input_tokens":20,"cache_creation_input_tokens":5,"total_tokens":130}),
                vec![75, 30, 20, 5, 0],
            ),
            (
                json!({"input_tokens":100,"output_tokens":30,"cache_read_input_tokens":20,"cache_creation_input_tokens":5,"total_tokens":155}),
                vec![100, 30, 20, 5, 0],
            ),
            (
                json!({"prompt_tokens":100,"completion_tokens":30,"cache_read_input_tokens":20,"cache_creation_input_tokens":5}),
                vec![75, 30, 20, 5, 0],
            ),
            (
                json!({"input_tokens":100,"output_tokens":30,"cache_read_input_tokens":20,"reasoning_tokens":5}),
                vec![100, 25, 20, 0, 5],
            ),
            (
                json!({"input_tokens":0,"output_tokens":0,"cache_creation_input_tokens":123}),
                vec![0, 0, 0, 123, 0],
            ),
        ] {
            assert_eq!(tokens(&u, "qoder-cli", false).unwrap().unwrap().0, expected);
        }
        for u in [
            json!({"input":100,"output":30,"cache_read":20}),
            json!({"input":100,"output":30,"cache_read":20,"credits":99}),
        ] {
            assert!(tokens(&u, "qoder-cli", false).is_err());
        }
    }
    #[test]
    fn credits_only_and_unsupported_schema_do_not_fabricate_usage() {
        assert!(tokens(
            &json!({"input_tokens":0,"output_tokens":0,"credits":9}),
            "qoder-cli",
            false
        )
        .unwrap()
        .is_none());
        assert!(tokens(
            &json!({"prompt_tokens":5,"completion_tokens":2,"cache_read_input_tokens":10}),
            "qoder-cli",
            false
        )
        .is_err());
        let home = tempfile::tempdir().unwrap();
        let p = home.path().join(".zcode/cli/db/db.sqlite");
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        Connection::open(p)
            .unwrap()
            .execute_batch("CREATE TABLE unrelated(id)")
            .unwrap();
        assert!(collect(home.path(), &["zcode".into()]).is_err());
    }
    #[test]
    fn raccoon_local_chat_extracts_usage_metadata_and_stages() {
        let home = tempfile::tempdir().unwrap();
        let db_path = home
            .path()
            .join("Library/Application Support/office-raccoon/local-chat.sqlite3");
        fs::create_dir_all(db_path.parent().unwrap()).unwrap();
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);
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
             );",
        )
        .unwrap();
        let day = model::today().to_string();
        let iso = format!("{day}T02:00:01Z");
        let ms = DateTime::parse_from_rfc3339(&iso)
            .unwrap()
            .timestamp_millis();
        conn.execute(
            "INSERT INTO sessions(id, payload_json) VALUES (?1, ?2)",
            rusqlite::params![
                "s1",
                r#"{"workspace_binding":{"modelBinding":{"model":"sn-glm-5-3-flash"}}}"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions(id, payload_json) VALUES (?1, ?2)",
            rusqlite::params![
                "s2",
                r#"{"clientBinding":{"modelBinding":{"model":"sn-sensenova-6-8-flash"}}}"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages(session_id, role, type, turn_id, active, created_at_ms, updated_at_ms, payload_json) VALUES (?1,'assistant','think','t1',1,?2,?2,?3)",
            rusqlite::params![
                "s1",
                ms,
                format!(r#"{{"usage_metadata":{{"token_usage":{{"promptTokens":1000,"completionTokens":200,"totalTokens":1200}},"completed_at":{ms}}}}}"#)
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages(session_id, role, type, turn_id, active, created_at_ms, updated_at_ms, payload_json) VALUES (?1,'assistant','local_agent_progress','t1',1,?2,?2,?3)",
            rusqlite::params![
                "s1",
                ms,
                serde_json::json!({"content": serde_json::json!({"usage":{"tokenUsage":{"promptTokens":1000,"completionTokens":200,"totalTokens":1200}},"updatedAt": ms - 10}).to_string()}).to_string()
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages(session_id, role, type, turn_id, active, created_at_ms, updated_at_ms, payload_json) VALUES (?1,'assistant','text','t2',1,?2,?2,?3)",
            rusqlite::params![
                "s2",
                ms,
                format!(r#"{{"stages":[{{"type":"local_agent_progress","content":{{"usage":{{"tokenUsage":{{"promptTokens":500,"completionTokens":50,"totalTokens":550}}}},"updatedAt":{ms}}}}}]}}"#)
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages(session_id, role, type, turn_id, active, created_at_ms, updated_at_ms, payload_json) VALUES (?1,'assistant','think','t3',0,?2,?2,?3)",
            rusqlite::params![
                "s1",
                ms,
                format!(r#"{{"usage_metadata":{{"token_usage":{{"promptTokens":9999,"completionTokens":9999,"totalTokens":19998}},"completed_at":{ms}}}}}"#)
            ],
        )
        .unwrap();
        assert_eq!(detect(home.path())["raccoon"], "found");
        let rows = collect(home.path(), &["raccoon".into()]).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].client, "raccoon");
        assert_eq!(rows[0].model, "sn-glm-5-3-flash");
        assert_eq!(rows[0].input, 1000);
        assert_eq!(rows[0].output, 200);
        assert_eq!(rows[1].model, "sn-sensenova-6-8-flash");
        assert_eq!(rows[1].input, 500);
        assert_eq!(rows[1].output, 50);

        conn.execute(
            "INSERT INTO messages(session_id, role, type, turn_id, active, created_at_ms, updated_at_ms, payload_json) VALUES (?1,'assistant','think','bad1',1,?2,?2,?3)",
            rusqlite::params![
                "s1",
                ms,
                format!(r#"{{"usage_metadata":{{"token_usage":{{"promptTokens":100,"completionTokens":50,"totalTokens":999}},"completed_at":{ms}}}}}"#)
            ],
        )
        .unwrap();
        assert!(collect(home.path(), &["raccoon".into()]).is_err());
    }
    #[test]
    fn minimax_combines_v1_sqlite_and_v2_messages_dedupes_and_rejects_bad_total() {
        let home = tempfile::tempdir().unwrap();
        let mm_dir = home.path().join(".minimax");
        fs::create_dir_all(&mm_dir).unwrap();
        let ms = DateTime::parse_from_rfc3339(&format!("{}T02:00:00.000Z", model::today()))
            .unwrap()
            .timestamp_millis();

        let db_path = mm_dir.join("sqlite.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE token_usage (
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
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO token_usage(session_id, agent_name, framework_type, turn_id, model, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens) VALUES ('mvs_1', 'coder', 'opencode', 'msg_1', 'minimax/MiniMax-M2.7', ?1, 2000, 150, 0, 500, 0)",
            rusqlite::params![ms],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO token_usage(session_id, agent_name, framework_type, turn_id, model, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens) VALUES ('mvs_old', 'coder', 'opencode', 'msg_old', 'minimax/MiniMax-M2.7', 1577836800000, 999, 99, 0, 0, 0)",
            [],
        )
        .unwrap();

        let session_dir = mm_dir.join("v2/sessions/2026/10/19/15-35-20-session_abc");
        fs::create_dir_all(&session_dir).unwrap();
        let v2_msg = json!({
            "message_id": "msg-v2-1",
            "turn_id": "t1",
            "message": {
                "role": "assistant",
                "model": "MiniMax-M3.1-Flash",
                "timestamp": ms,
                "usage": {"input": 3000, "output": 200, "cacheRead": 1000, "cacheWrite": 50, "totalTokens": 4250}
            }
        });
        // A second billed call in the same turn (tool loop) must count on its own.
        let v2_same_turn = json!({
            "message_id": "msg-v2-2",
            "turn_id": "t1",
            "message": {
                "role": "assistant",
                "model": "MiniMax-M3.1-Flash",
                "timestamp": ms,
                "usage": {"input": 500, "output": 50, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 550}
            }
        });
        let v2_zero = json!({
            "message_id": "msg-v2-zero",
            "turn_id": "t2",
            "message": {
                "role": "assistant",
                "model": "MiniMax-M3.1-Flash",
                "timestamp": ms,
                "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0}
            }
        });
        fs::write(
            session_dir.join("messages.jsonl"),
            format!("{}\n{}\n{}\n{}\n", v2_msg, v2_msg, v2_same_turn, v2_zero),
        )
        .unwrap();
        fs::write(
            session_dir.join("ledger.jsonl"),
            format!(
                "{}\n",
                json!({
                    "message_id": "msg-ledger",
                    "message": {
                        "role": "assistant",
                        "model": "MiniMax-M3.1-Flash",
                        "timestamp": ms,
                        "usage": {"input": 9999, "output": 999, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 10998}
                    }
                })
            ),
        )
        .unwrap();

        assert_eq!(detect(home.path())["minimax"], "found");
        let rows = collect(home.path(), &["minimax".into()]).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].client, "minimax");
        assert_eq!(rows[0].model, "MiniMax-M3.1-Flash");
        assert_eq!(rows[0].input, 3500);
        assert_eq!(rows[0].output, 250);
        assert_eq!(rows[0].cache_read, 1000);
        assert_eq!(rows[0].cache_write, 50);
        assert_eq!(rows[0].unavailable, vec!["reasoning"]);
        assert_eq!(rows[1].model, "minimax/MiniMax-M2.7");
        assert_eq!(rows[1].input, 2000);
        assert_eq!(rows[1].output, 150);
        assert_eq!(rows[1].cache_read, 500);

        fs::write(
            session_dir.join("messages.jsonl"),
            format!(
                "{}\n",
                json!({
                    "message_id": "msg-bad",
                    "message": {
                        "role": "assistant",
                        "model": "MiniMax-M3.1-Flash",
                        "timestamp": ms,
                        "usage": {"input": 10, "output": 10, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 999}
                    }
                })
            ),
        )
        .unwrap();
        assert!(collect(home.path(), &["minimax".into()]).is_err());
    }
}
