use crate::model::{self, Row, Snapshot, CLIENTS};
use crate::source_catalog::LOCAL_CLIENTS;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

pub const EXECUTABLE: &str = if cfg!(windows) {
    "tokscale.exe"
} else {
    "tokscale"
};

const TOKSCALE_CONFIG_IN_HOME: &str = if cfg!(windows) {
    "AppData/Roaming/tokscale"
} else {
    ".config/tokscale"
};

const CODEX_MAX_DECODED_BYTES: u64 = 16 * 1024 * 1024 * 1024;
const GROUP_TIMEOUT_SECS: u64 = 180;
const TOTAL_TIMEOUT_SECS: u64 = 300;
const TIMEOUT_MESSAGE: &str = "采集超时，请稍后重试。";

pub fn detect(home: &Path) -> Value {
    let tokscale_config = if tokscale_core::paths::home_dir().as_deref() == Some(home) {
        tokscale_core::paths::get_config_dir()
    } else {
        home.join(TOKSCALE_CONFIG_IN_HOME)
    };
    let custom =
        |key: &str, fallback: PathBuf| std::env::var_os(key).map(PathBuf::from).unwrap_or(fallback);
    let editor_roots = [
        home.join("Library/Application Support/Code/User/globalStorage"),
        home.join(".config/Code/User/globalStorage"),
        home.join("AppData/Roaming/Code/User/globalStorage"),
        home.join(".vscode-server/data/User/globalStorage"),
    ];
    let extension = |name: &str| {
        editor_roots
            .iter()
            .map(|p| p.join(name).join("tasks"))
            .collect::<Vec<_>>()
    };
    let paths = [
        ("cline", extension("saoudrizwan.claude-dev")),
        ("roocode", extension("rooveterinaryinc.roo-cline")),
        ("kilocode", extension("kilocode.kilo-code")),
        ("copilot", vec![home.join(".copilot")]),
        (
            "workbuddy",
            vec![
                home.join(".workbuddy/projects"),
                home.join(".workbuddy-ai/projects"),
            ],
        ),
        ("hermes", vec![custom("HERMES_HOME", home.join(".hermes"))]),
        (
            "pi",
            vec![custom("PI_CODING_AGENT_DIR", home.join(".pi/agent"))],
        ),
        (
            "goose",
            vec![
                custom("GOOSE_PATH_ROOT", home.join(".local/share/goose")),
                home.join("Library/Application Support/goose"),
                home.join(".local/share/Block/goose"),
                home.join("Library/Application Support/Block/goose"),
                home.join("AppData/Roaming/Block/goose/data"),
            ],
        ),
        (
            "droid",
            vec![custom("DROID_SESSIONS_DIR", home.join(".factory/sessions"))],
        ),
        (
            "codex",
            ["sessions", "archived_sessions"]
                .iter()
                .map(|p| custom("CODEX_HOME", home.join(".codex")).join(p))
                .collect(),
        ),
        (
            "claude",
            ["projects", "transcripts"]
                .iter()
                .map(|p| custom("CLAUDE_CONFIG_DIR", home.join(".claude")).join(p))
                .collect(),
        ),
        (
            "opencode",
            vec![custom("XDG_DATA_HOME", home.join(".local/share")).join("opencode")],
        ),
        (
            "gemini",
            vec![custom("GEMINI_CLI_HOME", home.join(".gemini")).join("tmp")],
        ),
        (
            "kimi",
            vec![
                home.join(".kimi/sessions"),
                home.join(".kimi-code/sessions"),
            ],
        ),
        ("qwen", vec![home.join(".qwen/projects")]),
        (
            "antigravity",
            vec![
                home.join(".gemini/antigravity/conversations"),
                custom("GEMINI_CLI_HOME", home.join(".gemini"))
                    .join("antigravity-cli/conversations"),
                tokscale_config.join("antigravity-cache/sessions"),
            ],
        ),
        ("dsh", vec![custom("DSH_HOME", home.join(".dsh"))]),
        ("muse", vec![home.join(".local/share/muse/sessions")]),
        ("commandcode", vec![home.join(".commandcode/projects")]),
        (
            "mimocode",
            vec![custom("XDG_DATA_HOME", home.join(".local/share")).join("mimocode")],
        ),
        (
            "openclaw",
            [".openclaw", ".clawdbot", ".moltbot", ".moldbot"]
                .iter()
                .map(|p| home.join(p).join("agents"))
                .collect(),
        ),
    ];
    let mut result = json!({});
    for (id, roots) in paths {
        let mut state = "absent";
        for root in roots {
            match std::fs::metadata(root) {
                Ok(m) if m.is_dir() => {
                    state = "found";
                    break;
                }
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => state = "unavailable",
                _ => {}
            }
        }
        result[id] = json!(state);
    }
    if let Some(extra) = crate::local_adapters::detect(home).as_object() {
        result.as_object_mut().unwrap().extend(extra.clone());
    }
    result
}

struct Batch {
    clients: Vec<String>,
    home: Option<PathBuf>,
    codex_home: Option<PathBuf>,
}

fn mirror_regular_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(src) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    for entry in entries {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let target = dst.join(entry.file_name());
        if ft.is_dir() {
            mirror_regular_tree(&entry.path(), &target)?;
        } else if ft.is_file() {
            std::fs::create_dir_all(dst)?;
            if std::fs::hard_link(entry.path(), &target).is_err() {
                std::fs::copy(entry.path(), &target)?;
            }
        }
    }
    Ok(())
}

enum BatchError {
    Timeout,
    Other(String),
}

impl BatchError {
    fn into_message(self) -> String {
        match self {
            Self::Timeout => TIMEOUT_MESSAGE.into(),
            Self::Other(msg) => msg,
        }
    }
}

fn remaining_budget(deadline: tokio::time::Instant) -> Result<Duration, String> {
    let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
    if rem.is_zero() {
        Err(TIMEOUT_MESSAGE.into())
    } else {
        Ok(rem)
    }
}

async fn run_tokscale_batch(
    executable: &Path,
    output: &Path,
    batch: &Batch,
    deadline: tokio::time::Instant,
) -> Result<Vec<Row>, BatchError> {
    let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
    if rem.is_zero() {
        return Err(BatchError::Timeout);
    }
    let wait = rem.min(Duration::from_secs(GROUP_TIMEOUT_SECS));
    let native_clients = batch
        .clients
        .iter()
        .map(|client| match client.as_str() {
            "antigravity" => "antigravity,antigravity-cli,antigravity-extension",
            "mimocode" => "micode,micode-desktop,mcode",
            id => id,
        })
        .collect::<Vec<_>>()
        .join(",");
    let mut command = tokio::process::Command::new(executable);
    command
        .args([
            "graph",
            "--client",
            &native_clients,
            "--since",
            &model::first(),
            "--until",
            &model::today().to_string(),
            "--no-spinner",
            "--offline",
            "--output",
        ])
        .arg(output)
        .env("TZ", "Asia/Shanghai")
        .env(
            "TOKSCALE_CODEX_MAX_DECODED_BYTES",
            CODEX_MAX_DECODED_BYTES.to_string(),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW for background scans.
    if let Some(codex_home) = &batch.codex_home {
        command.env("CODEX_HOME", codex_home);
    }
    if let Some(home) = &batch.home {
        command.arg("--home").arg(home);
    }
    let status = tokio::time::timeout(wait, command.status())
        .await
        .map_err(|_| BatchError::Timeout)?
        .map_err(|_| BatchError::Other("无法运行内置采集器。".into()))?;
    if !status.success() {
        return Err(BatchError::Other(
            "采集器未能完成读取，已保留原统计。".into(),
        ));
    }
    let data = std::fs::read(output).map_err(|_| BatchError::Other("无法读取采集结果。".into()))?;
    let snapshot = model::normalize_graph(
        serde_json::from_slice(&data)
            .map_err(|_| BatchError::Other("采集结果格式无效。".into()))?,
    )
    .map_err(BatchError::Other)?;
    if snapshot
        .rows
        .iter()
        .any(|r| !batch.clients.contains(&r.client))
    {
        return Err(BatchError::Other("采集器返回了未开启来源的数据。".into()));
    }
    Ok(snapshot.rows)
}

pub async fn collect(
    executable: &Path,
    clients: &[String],
    home: Option<&Path>,
) -> Result<Snapshot, String> {
    collect_with_options(
        executable,
        clients,
        home,
        crate::codex::StageOptions::default(),
        Duration::from_secs(TOTAL_TIMEOUT_SECS),
    )
    .await
}

pub(crate) async fn collect_with_options(
    executable: &Path,
    clients: &[String],
    home: Option<&Path>,
    codex_options: crate::codex::StageOptions,
    total_timeout: Duration,
) -> Result<Snapshot, String> {
    if clients.is_empty() || clients.iter().any(|c| !CLIENTS.contains(&c.as_str())) {
        return Err("请至少开启一个受支持的来源。".into());
    }
    let deadline = tokio::time::Instant::now() + total_timeout;
    let dir = tempfile::Builder::new()
        .prefix("aiclub-tauri-")
        .tempdir()
        .map_err(|_| "无法创建采集临时目录。")?;
    let output = dir.path().join("graph.json");
    let regular: Vec<String> = clients
        .iter()
        .filter(|c| {
            c.as_str() != "cursor"
                && c.as_str() != "workbuddy"
                && !LOCAL_CLIENTS.contains(&c.as_str())
        })
        .cloned()
        .collect();

    let user_home = || {
        home.map(Path::to_path_buf).or_else(|| {
            std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
        })
    };

    // Split independent heavy sources so each tokscale run flushes its own
    // source-message-cache-v2 shards instead of rolling back all progress on timeout,
    // while keeping cross-client dedup pairs (codex+openclaw, claude+opencode) together.
    let mut batches: Vec<Batch> = Vec::new();
    let mut persistent_codex_stage: Option<PathBuf> = None;
    let codex_enabled = regular.iter().any(|c| c == "codex");
    if home.is_none() && !codex_enabled {
        let stage_home = tokscale_core::paths::get_config_dir().join("aiclub-codex-stage-tauri");
        if stage_home.exists() {
            let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&stage_home)).await;
        }
    }

    let codex_pair: Vec<String> = regular
        .iter()
        .filter(|c| matches!(c.as_str(), "codex" | "openclaw"))
        .cloned()
        .collect();
    if !codex_pair.is_empty() {
        if codex_enabled {
            let cutoff = model::today() - chrono::Duration::days(89);
            if let Some(fixture_home) = home {
                let fixture_buf = fixture_home.to_path_buf();
                let staged_home = dir.path().join("codex-home");
                let staged_clone = staged_home.clone();
                let include_openclaw = codex_pair.iter().any(|c| c == "openclaw");
                tokio::time::timeout(
                    remaining_budget(deadline)?,
                    tokio::task::spawn_blocking(move || -> Result<(), String> {
                        crate::codex::stage_with_options(
                            &fixture_buf.join(".codex"),
                            &staged_clone,
                            cutoff,
                            codex_options,
                        )?;
                        if include_openclaw {
                            for name in [".openclaw", ".clawdbot", ".moltbot", ".moldbot"] {
                                mirror_regular_tree(
                                    &fixture_buf.join(name),
                                    &staged_clone.join(name),
                                )
                                .map_err(|_| "无法读取 OpenClaw 会话目录。")?;
                            }
                        }
                        Ok(())
                    }),
                )
                .await
                .map_err(|_| String::from(TIMEOUT_MESSAGE))?
                .map_err(|_| String::from("无法读取 Codex 会话目录。"))??;
                batches.push(Batch {
                    clients: codex_pair,
                    home: Some(staged_home),
                    codex_home: None,
                });
            } else {
                let source_home = user_home().ok_or("无法定位 Codex 调用记录。")?;
                let codex_root = std::env::var_os("CODEX_HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| source_home.join(".codex"));
                let stage_home =
                    tokscale_core::paths::get_config_dir().join("aiclub-codex-stage-tauri");
                let stage_clone = stage_home.clone();
                tokio::time::timeout(
                    remaining_budget(deadline)?,
                    tokio::task::spawn_blocking(move || {
                        crate::codex::stage_with_options(
                            &codex_root,
                            &stage_clone,
                            cutoff,
                            codex_options,
                        )
                    }),
                )
                .await
                .map_err(|_| String::from(TIMEOUT_MESSAGE))?
                .map_err(|_| String::from("无法读取 Codex 会话目录。"))??;
                persistent_codex_stage = Some(stage_home.clone());
                batches.push(Batch {
                    clients: codex_pair,
                    home: None,
                    codex_home: Some(stage_home.join(".codex")),
                });
            }
        } else {
            batches.push(Batch {
                clients: codex_pair,
                home: home.map(Path::to_path_buf),
                codex_home: None,
            });
        }
    }

    let claude_pair: Vec<String> = regular
        .iter()
        .filter(|c| matches!(c.as_str(), "claude" | "opencode"))
        .cloned()
        .collect();
    if !claude_pair.is_empty() {
        batches.push(Batch {
            clients: claude_pair,
            home: home.map(Path::to_path_buf),
            codex_home: None,
        });
    }

    let others: Vec<String> = regular
        .iter()
        .filter(|c| !matches!(c.as_str(), "codex" | "openclaw" | "claude" | "opencode"))
        .cloned()
        .collect();
    if !others.is_empty() {
        batches.push(Batch {
            clients: others,
            home: home.map(Path::to_path_buf),
            codex_home: None,
        });
    }

    if clients.iter().any(|c| c == "workbuddy") {
        let source = user_home().ok_or("无法定位 WorkBuddy 调用记录。")?;
        let staged = dir.path().join("workbuddy-home");
        if crate::workbuddy::stage(&source, &staged)? > 0 {
            batches.push(Batch {
                clients: vec!["workbuddy".to_string()],
                home: Some(staged),
                codex_home: None,
            });
        }
    }

    let local = clients
        .iter()
        .filter(|c| LOCAL_CLIENTS.contains(&c.as_str()))
        .cloned()
        .collect::<Vec<_>>();
    let mut rows = if local.is_empty() {
        vec![]
    } else {
        let source = user_home().ok_or("无法定位本地调用记录。")?;
        crate::local_adapters::collect(&source, &local)?
    };
    let mut collected_hours = Vec::new();
    let mut hourly_batches = Vec::new();
    let batch_result = async {
        for batch in batches {
            let _ = std::fs::remove_file(&output);
            let paired = batch
                .clients
                .iter()
                .all(|c| matches!(c.as_str(), "claude" | "opencode"))
                || batch
                    .clients
                    .iter()
                    .all(|c| matches!(c.as_str(), "codex" | "openclaw"));
            match run_tokscale_batch(executable, &output, &batch, deadline).await {
                Ok(batch_rows) => {
                    rows.extend(batch_rows);
                    hourly_batches.push(batch);
                }
                // Only fall back to individual runs when a non-paired multi-source
                // cold scan times out, bounded by the overall collect deadline.
                Err(BatchError::Timeout) if batch.clients.len() > 1 && !paired => {
                    for client in &batch.clients {
                        let _ = std::fs::remove_file(&output);
                        let single = Batch {
                            clients: vec![client.clone()],
                            home: batch.home.clone(),
                            codex_home: None,
                        };
                        rows.extend(
                            run_tokscale_batch(executable, &output, &single, deadline)
                                .await
                                .map_err(BatchError::into_message)?,
                        );
                        hourly_batches.push(single);
                    }
                }
                Err(err) => return Err(err.into_message()),
            }
        }
        // 小时数据与日粒度同源同口径（同一批次、同一 --home / CODEX_HOME）；
        // 在所有日维度批次完成后仅用剩余预算采集，避免挤占日维度采集时间，失败静默降级。
        for batch in hourly_batches {
            if tokio::time::Instant::now() + Duration::from_secs(5) >= deadline {
                break;
            }
            if let Ok(hours) = run_hourly(executable, &batch, dir.path(), deadline).await {
                collected_hours.push(hours);
            }
        }
        Ok::<(), String>(())
    }
    .await;

    if let Some(stage_home) = persistent_codex_stage {
        let _ = tokio::task::spawn_blocking(move || crate::codex::cleanup_links(&stage_home)).await;
    }
    batch_result?;

    if clients.iter().any(|c| c == "antigravity") {
        if let Some(source_home) = user_home() {
            let cli_home = if home.is_none() {
                std::env::var_os("GEMINI_CLI_HOME").map(PathBuf::from)
            } else {
                None
            };
            let (ag_rows, ag_hours) = tokio::task::spawn_blocking(move || {
                crate::antigravity::collect_fallback(&source_home, cli_home.as_deref())
            })
            .await
            .map_err(|_| String::from("无法读取 Antigravity 会话记录。"))?;
            crate::antigravity::merge_rows(&mut rows, ag_rows);
            if !ag_hours.is_empty() {
                collected_hours.push(ag_hours);
            }
        }
    }

    rows.sort_by(|a, b| (&a.date, &a.client, &a.model).cmp(&(&b.date, &b.client, &b.model)));
    let snapshot = Snapshot {
        version: 1,
        collector: if local.is_empty() {
            "tokscale@4.23.1"
        } else {
            "club-usage@1"
        }
        .into(),
        captured_at: model::now(),
        hours: model::merge_hours(collected_hours),
        rows,
    };
    // 校验由调用方（Store::sync）完成，以便保留结构化的出错位置。
    Ok(snapshot)
}

/// 小时粒度采集：tokscale `hourly --json`，仅最近 48 小时窗口。
/// 与 graph 同一批次、同一 --home / CODEX_HOME、同一时区，保证口径一致；
/// 使用 --offline 避免无网/无代理环境拉取在线定价表卡死，失败时静默降级不阻断采集。
async fn run_hourly(
    executable: &Path,
    batch: &Batch,
    dir: &Path,
    deadline: tokio::time::Instant,
) -> Result<Vec<model::HourRow>, String> {
    let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
    if rem.is_zero() {
        return Err("小时数据采集超时。".into());
    }
    let wait = rem.min(Duration::from_secs(GROUP_TIMEOUT_SECS));
    let native_clients = batch
        .clients
        .iter()
        .map(|client| match client.as_str() {
            "antigravity" => "antigravity,antigravity-cli,antigravity-extension",
            "mimocode" => "micode,micode-desktop,mcode",
            id => id,
        })
        .collect::<Vec<_>>()
        .join(",");
    let output = dir.join("hours.json");
    let since = (model::today() - chrono::Duration::days(1)).to_string();
    let until = model::today().to_string();
    let mut command = tokio::process::Command::new(executable);
    command
        .args([
            "hourly",
            "--client",
            &native_clients,
            "--since",
            &since,
            "--until",
            &until,
            "--hide-zero",
            "--no-spinner",
            "--offline",
            "--json",
        ])
        .env("TZ", "Asia/Shanghai")
        .env(
            "TOKSCALE_CODEX_MAX_DECODED_BYTES",
            CODEX_MAX_DECODED_BYTES.to_string(),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    if let Some(codex_home) = &batch.codex_home {
        command.env("CODEX_HOME", codex_home);
    }
    if let Some(home) = &batch.home {
        command.arg("--home").arg(home);
    }
    // hourly 的 JSON 只写 stdout，重定向到临时文件避免大输出占用内存管道。
    let file = std::fs::File::create(&output).map_err(|_| "无法写入小时数据。")?;
    command.stdout(file);
    let status = tokio::time::timeout(wait, command.status())
        .await
        .map_err(|_| "小时数据采集超时。")?
        .map_err(|_| "无法运行内置采集器。")?;
    if !status.success() {
        return Err("小时数据采集未完成。".into());
    }
    let data = std::fs::read(&output).map_err(|_| "无法读取小时数据。")?;
    let value: serde_json::Value =
        serde_json::from_slice(&data).map_err(|_| "小时数据格式无效。".to_string())?;
    let hours = model::hours_from_json(&value);
    if hours.is_empty() {
        return Err("小时数据为空。".into());
    }
    Ok(hours)
}

pub fn guard_snapshot(
    old: Option<&Snapshot>,
    new: &Snapshot,
    clients: &[String],
) -> Result<(), String> {
    if new.rows.is_empty() {
        return Err("未发现可用记录，已保留上次统计。".into());
    }
    if let Some(old) = old {
        for client in clients {
            if old
                .rows
                .iter()
                .any(|r| &r.client == client && r.date >= model::first())
                && !new.rows.iter().any(|r| &r.client == client)
            {
                return Err(format!(
                    "{client} 的既有记录未读到，已保留原统计。请检查日志或关闭该来源后重试。"
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Row;
    fn snapshot(clients: &[&str]) -> Snapshot {
        Snapshot {
            version: 1,
            collector: "tokscale@4.23.1".into(),
            captured_at: model::now(),
            hours: Vec::new(),
            rows: clients
                .iter()
                .map(|c| Row {
                    date: model::today().to_string(),
                    client: c.to_string(),
                    model: "x".into(),
                    input: 1,
                    output: 0,
                    cache_read: 0,
                    cache_write: 0,
                    reasoning: 0,
                    unavailable: vec![],
                })
                .collect(),
        }
    }
    #[test]
    fn missing_source_and_empty_scan_preserve_previous() {
        let old = snapshot(&["codex", "kimi"]);
        let new = snapshot(&["codex"]);
        assert!(guard_snapshot(Some(&old), &new, &["codex".into(), "kimi".into()]).is_err());
        assert!(guard_snapshot(Some(&old), &new, &["codex".into()]).is_ok());
        assert!(guard_snapshot(None, &snapshot(&[]), &["codex".into()]).is_err());
    }
}

#[cfg(test)]
mod native_tests {
    use super::*;
    fn write(home: &Path, path: &str, lines: &[Value]) {
        let p = home.join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(
            p,
            lines
                .iter()
                .map(|v| v.to_string() + "\n")
                .collect::<String>(),
        )
        .unwrap();
    }
    #[test]
    fn workbuddy_detailed_usage_deduplicates_and_excludes_context_database() {
        let home = tempfile::tempdir().unwrap();
        let staged = tempfile::tempdir().unwrap();
        let executable = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources/collector")
            .join(EXECUTABLE);
        let day = model::today().to_string();
        let epoch = chrono::DateTime::parse_from_rfc3339(&format!("{day}T02:00:01Z"))
            .unwrap()
            .timestamp_millis();
        std::fs::create_dir_all(home.path().join(".workbuddy-ai")).unwrap();
        std::fs::write(
            home.path().join(".workbuddy-ai/workbuddy.db"),
            b"CONTEXT DATABASE MUST NOT BE READ",
        )
        .unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let clients = vec!["workbuddy".to_string()];
        assert!(runtime
            .block_on(collect(&executable, &clients, Some(home.path())))
            .unwrap()
            .rows
            .is_empty());
        let call = json!({"id":"call","type":"function_call","sessionId":"session-1","timestamp":epoch,"cwd":"PRIVATE","arguments":"PRIVATE","providerData":{"requestModelId":"workbuddy-test","messageId":"request-1","rawUsage":{"input_tokens":100,"output_tokens":30,"cache_read_input_tokens":20,"total_tokens":130}}});
        let mut message = call.clone();
        message["type"] = json!("message");
        message["role"] = json!("assistant");
        message["id"] = json!("reply");
        message["message"] = json!({"content":"PRIVATE"});
        for root in [".workbuddy", ".workbuddy-ai"] {
            write(
                home.path(),
                &format!("{root}/projects/p/session-1.jsonl"),
                &[call.clone(), message.clone()],
            );
        }
        assert_eq!(
            crate::workbuddy::stage(home.path(), staged.path()).unwrap(),
            4
        );
        let clean =
            std::fs::read_to_string(staged.path().join(".workbuddy/projects/p/session-1.jsonl"))
                .unwrap();
        assert!(!clean.contains("PRIVATE"));
        assert!(!staged.path().join(".workbuddy-ai/workbuddy.db").exists());
        assert_eq!(detect(home.path())["workbuddy"], "found");
        assert!(!model::defaults()["workbuddy"]);
        let result = runtime
            .block_on(collect(&executable, &clients, Some(home.path())))
            .unwrap();
        assert_eq!(result.rows.len(), 1);
        let row = &result.rows[0];
        assert_eq!(
            (
                row.client.as_str(),
                row.input,
                row.output,
                row.cache_read,
                row.total()
            ),
            ("workbuddy", 80, 30, 20, 130)
        );
        let mixed = runtime
            .block_on(collect(
                &executable,
                &["codex".into(), "workbuddy".into()],
                Some(home.path()),
            ))
            .unwrap();
        assert_eq!(mixed.rows, result.rows);
    }
    #[test]
    fn codex_stage_prunes_expired_months_compacts_large_zstd_and_evicts_deleted_files() {
        let home = tempfile::tempdir().unwrap();
        let stage = tempfile::tempdir().unwrap();
        let today = model::today();
        let expired = today - chrono::Duration::days(120);
        let cutoff = today - chrono::Duration::days(92);
        let stamp = format!("{today}T02:00:01Z");
        let old_stamp = format!("{expired}T02:00:01Z");
        let old_mtime = std::time::UNIX_EPOCH
            + Duration::from_secs(
                chrono::DateTime::parse_from_rfc3339(&old_stamp)
                    .unwrap()
                    .timestamp() as u64,
            );
        let settled_mtime = std::time::SystemTime::now() - Duration::from_secs(3600);

        let set_mtime = |p: &Path, t: std::time::SystemTime| {
            std::fs::File::options()
                .write(true)
                .open(p)
                .unwrap()
                .set_modified(t)
                .unwrap();
        };

        // 1. Pre-window YYYY/MM/DD rollout with pre-cutoff mtime must be pruned without reading.
        let expired_dir = home.path().join(format!(
            ".codex/sessions/{}/{:02}/{:02}",
            expired.format("%Y"),
            expired.format("%m"),
            expired.format("%d"),
        ));
        std::fs::create_dir_all(&expired_dir).unwrap();
        let expired_path = expired_dir.join(format!(
            "rollout-{expired}T02-00-01-01900000-0000-7000-8000-000000000001.jsonl.zst"
        ));
        std::fs::write(&expired_path, b"NOT_VALID_ZSTD_MUST_BE_PRUNED_BY_DATE").unwrap();
        set_mtime(&expired_path, old_mtime);

        // 2. Old directory date + recent mtime (resumed session) MUST be staged and counted.
        let resumed_path = expired_dir.join(format!(
            "rollout-{expired}T03-00-01-01900000-0000-7000-8000-000000000009.jsonl"
        ));
        write(
            home.path(),
            resumed_path
                .strip_prefix(home.path())
                .unwrap()
                .to_str()
                .unwrap(),
            &[
                json!({"timestamp":old_stamp,"type":"session_meta","payload":{"id":"01900000-0000-7000-8000-000000000009","timestamp":old_stamp,"cwd":"/SECRET_PATH","model_provider":"openai"}}),
                json!({"timestamp":stamp,"type":"turn_context","payload":{"turn_id":"resume-1","model":"gpt-5-mini","cwd":"/SECRET_PATH"}}),
                json!({"timestamp":stamp,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":60,"cached_input_tokens":10,"output_tokens":20,"reasoning_output_tokens":5},"last_token_usage":{"input_tokens":60,"cached_input_tokens":10,"output_tokens":20,"reasoning_output_tokens":5}}}}),
            ],
        );
        set_mtime(&resumed_path, settled_mtime);

        // 3. Active .jsonl.zst rollout + broken/unreadable .jsonl.zst rollout (must be skipped, not abort sync).
        let active_dir = home.path().join(format!(
            ".codex/sessions/{}/{:02}/{:02}",
            today.format("%Y"),
            today.format("%m"),
            today.format("%d"),
        ));
        std::fs::create_dir_all(&active_dir).unwrap();
        let broken_zst = active_dir.join(format!(
            "rollout-{today}T01-00-01-01900000-0000-7000-8000-000000000099.jsonl.zst"
        ));
        std::fs::write(&broken_zst, b"\x28\xb5\x2f\xfdCORRUPT_ZSTD_HEADER").unwrap();
        set_mtime(&broken_zst, settled_mtime);

        #[cfg(windows)]
        let _locked_guard = {
            use std::os::windows::fs::OpenOptionsExt;
            let locked_path = active_dir.join(format!(
                "rollout-{today}T01-30-01-01900000-0000-7000-8000-000000000098.jsonl.zst"
            ));
            std::fs::write(&locked_path, b"\x28\xb5\x2f\xfdLOCKED").unwrap();
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&locked_path)
                .unwrap()
        };

        let zst_path = active_dir.join(format!(
            "rollout-{today}T02-00-01-01900000-0000-7000-8000-000000000002.jsonl.zst"
        ));
        let raw_lines = [
            json!({"timestamp":stamp,"type":"session_meta","payload":{"id":"01900000-0000-7000-8000-000000000002","timestamp":stamp,"cwd":"/SECRET_PATH","model_provider":"openai"}}),
            json!({"timestamp":stamp,"type":"event_msg","payload":{"type":"user_message","message":"SECRET_USER_PROMPT"}}),
            json!({"timestamp":stamp,"type":"response_item","payload":{"type":"function_call_output","output":"HUGE_TOOL_DUMP"}}),
            json!({"timestamp":stamp,"type":"turn_context","payload":{"turn_id":"t1","model":"gpt-5-codex","cwd":"/SECRET_PATH"}}),
            json!({"timestamp":stamp,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":150,"cached_input_tokens":50,"output_tokens":40,"reasoning_output_tokens":10},"last_token_usage":{"input_tokens":150,"cached_input_tokens":50,"output_tokens":40,"reasoning_output_tokens":10}}}}),
            json!({"timestamp":old_stamp,"type":"event_msg","payload":{"type":"agent_message","message":"SECRET_REPLY"}}),
        ]
        .iter()
        .map(|v| v.to_string() + "\n")
        .collect::<String>();
        let compressed = zstd::encode_all(raw_lines.as_bytes(), 1).unwrap();
        std::fs::write(&zst_path, &compressed).unwrap();
        set_mtime(&zst_path, settled_mtime);

        // Verify direct compact_file streaming on zstd with >16 MiB oversized line.
        let compact_out = stage.path().join("direct-compact.jsonl");
        let mut huge_stream = raw_lines.clone();
        huge_stream.push_str(&format!(
            "{{\"type\":\"response_item\",\"payload\":{{\"data\":\"{}\"}}}}\n",
            "X".repeat(17 * 1024 * 1024)
        ));
        let huge_zst = stage.path().join("huge-input.jsonl.zst");
        std::fs::write(
            &huge_zst,
            zstd::encode_all(huge_stream.as_bytes(), 1).unwrap(),
        )
        .unwrap();
        assert_eq!(
            crate::codex::compact_file(&huge_zst, &compact_out).unwrap(),
            crate::codex::CompactOutcome {
                kept: 4,
                complete: true
            }
        );
        let compacted_text = std::fs::read_to_string(&compact_out).unwrap();
        assert!(!compacted_text.contains("SECRET"));
        assert!(!compacted_text.contains("HUGE_TOOL_DUMP"));
        assert!(!compacted_text.contains("XXXX"));
        let _ = std::fs::remove_file(&huge_zst);
        let _ = std::fs::remove_file(&compact_out);

        // 4. Truncated zstd archive preserves decoded lines and MUST NOT enter manifest.json.
        let truncated_stage = tempfile::tempdir().unwrap();
        let trunc_codex = tempfile::tempdir().unwrap();
        let trunc_dir = trunc_codex.path().join(format!(
            "sessions/{}/{:02}/{:02}",
            today.format("%Y"),
            today.format("%m"),
            today.format("%d"),
        ));
        std::fs::create_dir_all(&trunc_dir).unwrap();
        let trunc_src = trunc_dir.join(format!(
            "rollout-{today}T04-00-01-01900000-0000-7000-8000-000000000077.jsonl.zst"
        ));
        let mut trunc_bytes = compressed.clone();
        let tail_frame = zstd::encode_all(raw_lines.as_bytes(), 1).unwrap();
        trunc_bytes.extend_from_slice(&tail_frame[..10]);
        std::fs::write(&trunc_src, &trunc_bytes).unwrap();
        set_mtime(&trunc_src, settled_mtime);
        let force_opts = crate::codex::StageOptions {
            compact_zst_bytes: 1,
            compact_jsonl_bytes: 1,
        };
        assert_eq!(
            crate::codex::stage_with_options(
                trunc_codex.path(),
                truncated_stage.path(),
                cutoff,
                force_opts,
            )
            .unwrap(),
            1
        );
        let trunc_manifest: serde_json::Value = serde_json::from_slice(
            &std::fs::read(truncated_stage.path().join("manifest.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(trunc_manifest.as_object().unwrap().len(), 0);
        let trunc_staged = truncated_stage.path().join(format!(
            ".codex/sessions/{}/{:02}/{:02}/{}{}",
            today.format("%Y"),
            today.format("%m"),
            today.format("%d"),
            trunc_src.file_name().unwrap().to_str().unwrap(),
            crate::codex::COMPACT_SUFFIX
        ));
        assert_eq!(
            std::fs::read_to_string(&trunc_staged)
                .unwrap()
                .lines()
                .count(),
            4
        );

        // 5. Force compaction via StageOptions (compact_zst_bytes: 1) and verify cleanup_links + tokscale e2e!
        let mixed_opts = crate::codex::StageOptions {
            compact_zst_bytes: 1,
            compact_jsonl_bytes: 128 * 1024 * 1024,
        };
        assert_eq!(
            crate::codex::stage_with_options(
                &home.path().join(".codex"),
                stage.path(),
                cutoff,
                mixed_opts,
            )
            .unwrap(),
            2
        );
        let manifest_val: serde_json::Value =
            serde_json::from_slice(&std::fs::read(stage.path().join("manifest.json")).unwrap())
                .unwrap();
        assert_eq!(manifest_val.as_object().unwrap().len(), 1);
        let staged_resumed = stage.path().join(format!(
            ".codex/sessions/{}/{:02}/{:02}/{}",
            expired.format("%Y"),
            expired.format("%m"),
            expired.format("%d"),
            resumed_path.file_name().unwrap().to_str().unwrap()
        ));
        let staged_compact = stage.path().join(format!(
            ".codex/sessions/{}/{:02}/{:02}/{}{}",
            today.format("%Y"),
            today.format("%m"),
            today.format("%d"),
            zst_path.file_name().unwrap().to_str().unwrap(),
            crate::codex::COMPACT_SUFFIX
        ));
        assert!(staged_resumed.exists());
        assert!(staged_compact.exists());
        crate::codex::cleanup_links(stage.path());
        assert!(!staged_resumed.exists());
        assert!(staged_compact.exists());
        assert!(stage.path().join("manifest.json").exists());

        let executable = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources/collector")
            .join(EXECUTABLE);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let snap = runtime
            .block_on(collect_with_options(
                &executable,
                &["codex".into()],
                Some(home.path()),
                force_opts,
                Duration::from_secs(TOTAL_TIMEOUT_SECS),
            ))
            .unwrap();
        assert_eq!(snap.rows.len(), 2);
        assert_eq!(
            (
                snap.rows[0].client.as_str(),
                snap.rows[0].model.as_str(),
                snap.rows[0].input,
                snap.rows[0].output,
                snap.rows[0].cache_read,
                snap.rows[0].reasoning,
            ),
            ("codex", "gpt-5-codex", 100, 30, 50, 10)
        );
        assert_eq!(
            (
                snap.rows[1].client.as_str(),
                snap.rows[1].model.as_str(),
                snap.rows[1].input,
                snap.rows[1].output,
                snap.rows[1].cache_read,
                snap.rows[1].reasoning,
            ),
            ("codex", "gpt-5-mini", 50, 15, 10, 5)
        );

        // 6. Non-timeout failure on multi-client others batch must NOT retry individually.
        let fail_dir = tempfile::tempdir().unwrap();
        let count_file = fail_dir.path().join("invocations.txt");
        #[cfg(windows)]
        let fail_exec = {
            let script = fail_dir.path().join("fail.cmd");
            std::fs::write(
                &script,
                format!("@echo x>>\"{}\"\r\n@exit /b 1\r\n", count_file.display()),
            )
            .unwrap();
            script
        };
        #[cfg(not(windows))]
        let fail_exec = {
            use std::os::unix::fs::PermissionsExt;
            let script = fail_dir.path().join("fail.sh");
            std::fs::write(
                &script,
                format!(
                    "#!/bin/sh\necho x >> \"{}\"\nexit 1\n",
                    count_file.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            script
        };
        assert!(runtime
            .block_on(collect(
                &fail_exec,
                &["gemini".into(), "kimi".into(), "qwen".into()],
                Some(home.path()),
            ))
            .is_err());
        let runs = std::fs::read_to_string(&count_file)
            .unwrap()
            .lines()
            .count();
        assert_eq!(runs, 1);

        // Removing active source files must immediately evict staged copies on rescan.
        #[cfg(windows)]
        drop(_locked_guard);
        let _ = std::fs::remove_dir_all(home.path().join(".codex"));
        assert_eq!(
            crate::codex::stage(&home.path().join(".codex"), stage.path(), cutoff).unwrap(),
            0
        );
    }
    #[test]
    fn pinned_native_collector_and_filters() {
        let home = tempfile::tempdir().unwrap();
        let day = model::today().to_string();
        let stamp = format!("{day}T02:00:01Z");
        let epoch = chrono::DateTime::parse_from_rfc3339(&stamp)
            .unwrap()
            .timestamp_millis();
        write(
            home.path(),
            ".codex/sessions/rollout-fixture.jsonl",
            &[
                json!({"timestamp":stamp,"type":"session_meta","payload":{"id":"fixture","timestamp":stamp,"cwd":"/PRIVATE"}}),
                json!({"timestamp":stamp,"type":"turn_context","payload":{"model":"test-model","cwd":"/PRIVATE"}}),
                json!({"timestamp":stamp,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":30,"reasoning_output_tokens":5},"last_token_usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":30,"reasoning_output_tokens":5}}}}),
            ],
        );
        write(
            home.path(),
            ".gemini/tmp/project/chats/session-fixture.json",
            &[
                json!({"sessionId":"gemini-fixture","projectHash":"fixture","startTime":stamp,"lastUpdated":stamp,"messages":[{"id":"1","type":"gemini","timestamp":stamp,"model":"gemini-test","tokens":{"input":100,"output":30,"cached":20,"thoughts":5,"total":135}}]}),
            ],
        );
        write(
            home.path(),
            ".kimi/sessions/project/session/wire.jsonl",
            &[
                json!({"timestamp":epoch/1000,"message":{"type":"StatusUpdate","payload":{"message_id":"kimi-1","token_usage":{"input_other":80,"output":30,"input_cache_read":20,"input_cache_creation":5}}}}),
            ],
        );
        write(
            home.path(),
            ".qwen/projects/project/chats/session.jsonl",
            &[
                json!({"type":"assistant","timestamp":stamp,"sessionId":"qwen-fixture","model":"qwen-test","usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":30,"cachedContentTokenCount":20,"thoughtsTokenCount":5,"totalTokenCount":130}}),
            ],
        );
        let claw = json!({"type":"message","id":"claw-fixture","message":{"role":"assistant","model":"claw-test","provider":"anthropic","timestamp":epoch,"usage":{"input":80,"output":30,"cacheRead":20,"cacheWrite":5}}});
        write(
            home.path(),
            ".openclaw/agents/main/sessions/session.jsonl",
            &[claw.clone()],
        );
        write(
            home.path(),
            ".openclaw/agents/main/sessions/fork.jsonl",
            &[claw],
        );
        write(
            home.path(),
            ".dsh/sessions/project/session/session.jsonl",
            &[
                json!({"type":"session","id":"dsh-test","cwd":"/PRIVATE"}),
                json!({"type":"assistant/message","seq":1,"time":epoch,"data":{"message":{"id":"dsh-msg","source":{"provider":"deepseek","model":"deepseek-test"}},"usage":{"inputTokens":80,"outputTokens":30,"cacheReadTokens":20,"cacheWriteTokens":5,"reasoningTokens":5}}}),
            ],
        );
        assert_eq!(detect(home.path())["dsh"], "found");
        write(
            home.path(),
            &format!("{TOKSCALE_CONFIG_IN_HOME}/antigravity-cache/sessions/legacy.jsonl"),
            &[json!({
                "type": "usage", "sessionId": "legacy", "responseId": "reply",
                "timestamp": epoch, "modelId": "gemini-2.5-pro",
                "input": 80, "output": 30, "cacheRead": 20, "reasoning": 5
            })],
        );
        assert_eq!(detect(home.path())["antigravity"], "found");
        assert!(!model::defaults()["antigravity"]);
        write(
            home.path(),
            ".local/share/muse/sessions/2026/08/06/00000000-0000-4000-8000-000000000099/session.jsonl",
            &[json!({
                "recorded_at": epoch * 1000,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "model_completed",
                        "usage": {
                            "input_tokens": 100,
                            "output_tokens": 35,
                            "cached_tokens": 20,
                            "cache_write_tokens": 5,
                            "cache_read_tokens": 20,
                            "reasoning_tokens": 5
                        },
                        "duration_ms": 1200,
                        "model": "muse-spark-1.2"
                    }
                }
            })],
        );
        assert_eq!(detect(home.path())["muse"], "found");
        assert!(!model::defaults()["muse"]);
        std::fs::create_dir_all(home.path().join(".commandcode/projects")).unwrap();
        std::fs::create_dir_all(home.path().join(".local/share/mimocode")).unwrap();
        assert_eq!(detect(home.path())["commandcode"], "found");
        assert_eq!(detect(home.path())["mimocode"], "found");
        assert!(!model::defaults()["commandcode"]);
        assert!(!model::defaults()["mimocode"]);
        let executable = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources/collector")
            .join(EXECUTABLE);
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let clients = [
                "codex",
                "gemini",
                "kimi",
                "qwen",
                "openclaw",
                "dsh",
                "antigravity",
                "muse",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>();
            let snapshot = collect(&executable, &clients, Some(home.path()))
                .await
                .unwrap();
            assert_eq!(snapshot.rows.len(), 8);
            for row in &snapshot.rows {
                assert_eq!(
                    row.total(),
                    if ["codex", "qwen", "antigravity"].contains(&row.client.as_str()) {
                        130
                    } else if row.client == "muse" {
                        140
                    } else {
                        135
                    },
                    "{}",
                    row.client
                );
            }
            assert!(!serde_json::to_string(&snapshot)
                .unwrap()
                .contains("PRIVATE"));
            let subset = collect(&executable, &["qwen".into()], Some(home.path()))
                .await
                .unwrap();
            assert_eq!(subset.rows.len(), 1);
            assert_eq!(subset.rows[0].client, "qwen");
        });
    }
}
