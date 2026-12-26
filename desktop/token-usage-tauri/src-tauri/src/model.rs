use chrono::{Duration, FixedOffset, NaiveDate, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

pub use crate::source_catalog::CLIENTS;
use crate::source_catalog::{CLIENT_LABELS, DEFAULT_CLIENTS, UPLOAD_CLIENTS};
pub const SITE: &str = "https://changzhouai.club";
pub const DEFAULT_THEME: &str = "system";
pub fn normalize_theme(value: &str) -> String {
    match value {
        "system" | "light" | "dark" => value.to_string(),
        _ => DEFAULT_THEME.to_string(),
    }
}
fn deserialize_theme<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(normalize_theme(value.as_str().unwrap_or(DEFAULT_THEME)))
}

pub fn validate_theme(value: &str) -> Result<String, String> {
    match value {
        "system" | "light" | "dark" => Ok(value.to_string()),
        _ => Err("无效的外观主题设置。".into()),
    }
}
pub fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub fn today() -> NaiveDate {
    Utc::now()
        .with_timezone(&FixedOffset::east_opt(8 * 3600).unwrap())
        .date_naive()
}
pub fn first() -> String {
    (today() - Duration::days(89)).to_string()
}
pub fn defaults() -> BTreeMap<String, bool> {
    CLIENTS
        .iter()
        .map(|c| (c.to_string(), DEFAULT_CLIENTS.contains(c)))
        .collect()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Row {
    pub date: String,
    pub client: String,
    pub model: String,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub reasoning: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unavailable: Vec<String>,
}
impl Row {
    pub fn total(&self) -> u64 {
        self.input + self.output + self.cache_read + self.cache_write + self.reasoning
    }
    fn valid(&self) -> bool {
        let date = NaiveDate::parse_from_str(&self.date, "%Y-%m-%d");
        date.is_ok_and(|d| d.to_string() == self.date)
            && self.date >= first()
            && self.date <= today().to_string()
            && CLIENTS.contains(&self.client.as_str())
            && self.unavailable.len() <= 5
            && self.unavailable.iter().all(|f| {
                ["input", "output", "cache_read", "cache_write", "reasoning"].contains(&f.as_str())
            })
            && self.unavailable.iter().collect::<BTreeSet<_>>().len() == self.unavailable.len()
            && !self.model.trim().is_empty()
            && self.model.encode_utf16().count() <= 120
            && [
                self.input,
                self.output,
                self.cache_read,
                self.cache_write,
                self.reasoning,
            ]
            .iter()
            .all(|n| *n <= 1_000_000_000_000)
    }
}
/// 小时粒度用量（仅最近 48 小时，供报表页「近 24 小时」趋势）。
/// tokscale `hourly --json` 不含推理分项，这里保持原样、不杜撰。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct HourRow {
    pub hour: String,
    pub clients: Vec<String>,
    pub models: Vec<String>,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}
impl HourRow {
    fn valid(&self) -> bool {
        let date = self.hour.get(..10).unwrap_or("");
        let time = self.hour.get(11..).unwrap_or("");
        let window_start = (today() - Duration::days(1)).to_string();
        let window_end = today().to_string();
        NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok_and(|d| d.to_string() == date)
            && date >= window_start.as_str()
            && date <= window_end.as_str()
            && time.len() == 5
            && time.ends_with(":00")
            && time[..2].parse::<u8>().map(|h| h < 24).unwrap_or(false)
            && self.clients.len() <= 24
            && self.models.len() <= 24
            && self
                .clients
                .iter()
                .chain(&self.models)
                .all(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 60)
            && [self.input, self.output, self.cache_read, self.cache_write]
                .iter()
                .all(|n| *n <= 1_000_000_000_000)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub version: u32,
    pub collector: String,
    pub captured_at: String,
    pub rows: Vec<Row>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hours: Vec<HourRow>,
}
impl Snapshot {
    pub fn prune_stale_hours(&mut self) {
        let window_start = (today() - Duration::days(1)).to_string();
        let window_end = today().to_string();
        self.hours.retain(|h| {
            h.hour
                .get(..10)
                .is_some_and(|d| d >= window_start.as_str() && d <= window_end.as_str())
        });
    }
    /// 上传快照只带 `allowed`（见 [`upload_clients`]）中的来源：
    /// 小时数据与不可上传的来源仍完整保留在本机，不影响总览与报表。
    pub fn for_upload(&self, allowed: &[&str]) -> Self {
        let mut upload = self.clone();
        upload.hours.clear();
        upload
            .rows
            .retain(|row| allowed.contains(&row.client.as_str()));
        upload
    }

    /// 被剥离出上传快照的来源，按来源清单顺序去重：
    /// `local` 为本机目录尚未开放上传的来源，`unsupported` 为本机已开放但服务端暂不支持的来源。
    pub fn upload_omitted_clients(&self, allowed: &[&str]) -> UploadOmitted {
        let present = |id: &str| self.rows.iter().any(|row| row.client == id);
        UploadOmitted {
            local: CLIENTS
                .iter()
                .copied()
                .filter(|id| !UPLOAD_CLIENTS.contains(id) && present(*id))
                .collect(),
            unsupported: UPLOAD_CLIENTS
                .iter()
                .copied()
                .filter(|id| !allowed.contains(id) && present(*id))
                .collect(),
        }
    }
    pub fn upload_batch_summary(&self) -> Value {
        let mut clients = BTreeSet::new();
        let mut min_date: Option<&str> = None;
        let mut max_date: Option<&str> = None;
        for r in &self.rows {
            clients.insert(r.client.as_str());
            if min_date.is_none_or(|d| r.date.as_str() < d) {
                min_date = Some(r.date.as_str());
            }
            if max_date.is_none_or(|d| r.date.as_str() > d) {
                max_date = Some(r.date.as_str());
            }
        }
        json!({
            "rows": self.rows.len(),
            "clients": clients.into_iter().collect::<Vec<_>>(),
            "minDate": min_date,
            "maxDate": max_date,
            "collector": self.collector,
        })
    }

    pub fn validate(&self) -> Result<(), String> {
        self.validate_detailed().map_err(|issue| issue.summary())
    }

    pub fn validate_detailed(&self) -> Result<(), ValidationIssue> {
        if self.version != 1 {
            return Err(ValidationIssue {
                client: None,
                date: None,
                field: Some("version".into()),
                model: None,
                reason: format!("期望版本号为 1，实际值为 {}。", self.version),
                suggestion: "请更新客户端或重新读取本机记录。".into(),
            });
        }
        if ![
            "tokscale@4.17.0",
            "tokscale@4.20.1",
            "tokscale@4.23.1",
            "club-usage@1",
        ]
        .contains(&self.collector.as_str())
        {
            return Err(ValidationIssue {
                client: None,
                date: None,
                field: Some("collector".into()),
                model: None,
                reason: format!("不支持的采集器版本：{}。", self.collector),
                suggestion: "请更新工具并重新采集。".into(),
            });
        }
        if self.rows.len() > 5000 {
            return Err(ValidationIssue {
                client: None,
                date: None,
                field: Some("rows".into()),
                model: None,
                reason: format!("每日模型统计共 {} 条，超过单次上限 5000 条。", self.rows.len()),
                suggestion: "请减少启用的统计来源后重试。".into(),
            });
        }
        if self.hours.len() > 48 {
            return Err(ValidationIssue {
                client: None,
                date: None,
                field: Some("hours".into()),
                model: None,
                reason: format!("小时统计共 {} 条，超过上限 48 条。", self.hours.len()),
                suggestion: "请重新读取本机记录。".into(),
            });
        }
        if chrono::DateTime::parse_from_rfc3339(&self.captured_at).is_err() {
            return Err(ValidationIssue {
                client: None,
                date: None,
                field: Some("captured_at".into()),
                model: None,
                reason: format!("采集时间格式无效：{}。", self.captured_at),
                suggestion: "请检查本机系统时间并重新读取。".into(),
            });
        }
        let first_date = first();
        let today_date = today().to_string();
        let mut keys = BTreeSet::new();
        let mut total = 0u64;
        for row in &self.rows {
            if !CLIENTS.contains(&row.client.as_str()) {
                return Err(ValidationIssue {
                    client: Some(row.client.clone()),
                    date: Some(row.date.clone()),
                    field: Some("client".into()),
                    model: None,
                    reason: format!("未识别的统计来源：{}。", row.client),
                    suggestion: "请更新工具并重新采集。".into(),
                });
            }
            let parsed_date = NaiveDate::parse_from_str(&row.date, "%Y-%m-%d");
            if !parsed_date.is_ok_and(|d| d.to_string() == row.date) {
                return Err(ValidationIssue {
                    client: Some(row.client.clone()),
                    date: Some(row.date.clone()),
                    field: Some("date".into()),
                    model: None,
                    reason: format!("日期格式无效：{}（期望 YYYY-MM-DD）。", row.date),
                    suggestion: "检查原始统计记录中的日期字段。".into(),
                });
            }
            if row.date > today_date {
                return Err(ValidationIssue {
                    client: Some(row.client.clone()),
                    date: Some(row.date.clone()),
                    field: Some("date".into()),
                    model: None,
                    reason: format!("统计日期 {} 超过当前日期 {}。", row.date, today_date),
                    suggestion: "检查本机系统时间及原始统计记录。".into(),
                });
            }
            if row.date < first_date {
                return Err(ValidationIssue {
                    client: Some(row.client.clone()),
                    date: Some(row.date.clone()),
                    field: Some("date".into()),
                    model: None,
                    reason: format!("统计日期 {} 早于近 90 天窗口起始日期 {}。", row.date, first_date),
                    suggestion: "请重新读取本机记录以裁剪过期数据。".into(),
                });
            }
            if row.model.trim().is_empty() || row.model.encode_utf16().count() > 120 {
                return Err(ValidationIssue {
                    client: Some(row.client.clone()),
                    date: Some(row.date.clone()),
                    field: Some("model".into()),
                    model: None,
                    reason: if row.model.trim().is_empty() {
                        "模型名称为空。".into()
                    } else {
                        format!("模型名称长度超过 120 字符限制（当前 {}）。", row.model.encode_utf16().count())
                    },
                    suggestion: "检查对应工具的模型名称记录。".into(),
                });
            }
            for (field_name, value) in [
                ("input", row.input),
                ("output", row.output),
                ("cache_read", row.cache_read),
                ("cache_write", row.cache_write),
                ("reasoning", row.reasoning),
            ] {
                if value > 1_000_000_000_000 {
                    return Err(ValidationIssue {
                        client: Some(row.client.clone()),
                        date: Some(row.date.clone()),
                        field: Some(field_name.into()),
                        model: Some(row.model.clone()),
                        reason: format!("期望不超过 1000000000000 的非负整数，实际值为 {}。", value),
                        suggestion: "检查对应工具的原始日志用量数值。".into(),
                    });
                }
            }
            if row.unavailable.len() > 5
                || row.unavailable.iter().any(|f| {
                    !["input", "output", "cache_read", "cache_write", "reasoning"]
                        .contains(&f.as_str())
                })
                || row.unavailable.iter().collect::<BTreeSet<_>>().len() != row.unavailable.len()
            {
                return Err(ValidationIssue {
                    client: Some(row.client.clone()),
                    date: Some(row.date.clone()),
                    field: Some("unavailable".into()),
                    model: Some(row.model.clone()),
                    reason: "缺失分项标记无效或存在重复项。".into(),
                    suggestion: "请重新读取本机记录。".into(),
                });
            }
            if !keys.insert((&row.date, &row.client, &row.model)) {
                return Err(ValidationIssue {
                    client: Some(row.client.clone()),
                    date: Some(row.date.clone()),
                    field: Some("date, client, model".into()),
                    model: Some(row.model.clone()),
                    reason: format!("存在重复统计记录（{} · {}）。", row.date, row.model),
                    suggestion: "请重新读取本机记录以重新聚合。".into(),
                });
            }
            total = total
                .checked_add(row.total())
                .ok_or_else(|| ValidationIssue {
                    client: Some(row.client.clone()),
                    date: Some(row.date.clone()),
                    field: Some("total".into()),
                    model: Some(row.model.clone()),
                    reason: "Token 累计总量发生溢出。".into(),
                    suggestion: "检查对应工具的原始日志用量数值。".into(),
                })?;
        }
        if total > 1_000_000_000_000 {
            return Err(ValidationIssue {
                client: None,
                date: None,
                field: Some("total".into()),
                model: None,
                reason: format!("近 90 天 Token 总量 {} 超出内测上限 1000000000000。", total),
                suggestion: "请检查是否存在异常大额记录或减少统计来源。".into(),
            });
        }
        let mut hour_keys = BTreeSet::new();
        for hour in &self.hours {
            if !hour.valid() || !hour_keys.insert(hour.hour.clone()) {
                return Err(ValidationIssue {
                    client: hour.clients.first().cloned(),
                    date: hour.hour.get(..10).map(str::to_string),
                    field: Some("hours".into()),
                    model: None,
                    reason: format!("小时统计记录无效或重复：{}。", hour.hour),
                    suggestion: "请重新读取本机记录。".into(),
                });
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ValidationIssue {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub reason: String,
    pub suggestion: String,
}

impl ValidationIssue {
    pub fn summary(&self) -> String {
        let mut parts = Vec::new();
        if let Some(c) = &self.client {
            parts.push(format!("统计来源：{}", client_label(c)));
        }
        if let Some(d) = &self.date {
            parts.push(format!("异常日期：{}", d));
        }
        if let Some(f) = &self.field {
            parts.push(format!("异常字段：{}", f));
        }
        parts.push(self.reason.clone());
        parts.join(" · ")
    }
}

/// 解析 tokscale `hourly --json` 输出（camelCase），仅保留最近 48 小时窗口、
/// 同一小时合并 clients/models 并累加数值。
pub fn hours_from_json(value: &Value) -> Vec<HourRow> {
    let start = (today() - Duration::days(1)).to_string();
    let end = today().to_string();
    let mut merged: BTreeMap<String, HourRow> = BTreeMap::new();
    for entry in value["entries"].as_array().unwrap_or(&Vec::new()) {
        let hour = entry["hour"].as_str().unwrap_or("").to_string();
        let date = hour.get(..10).unwrap_or("");
        if !(date >= start.as_str() && date <= end.as_str()) {
            continue;
        }
        let item = merged.entry(hour.clone()).or_insert_with(|| HourRow {
            hour: hour.clone(),
            clients: Vec::new(),
            models: Vec::new(),
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
        });
        for key in ["clients", "models"] {
            let target = if key == "clients" {
                &mut item.clients
            } else {
                &mut item.models
            };
            for name in entry[key].as_array().unwrap_or(&Vec::new()) {
                let raw = name.as_str().unwrap_or("").trim();
                let name = if key == "clients" {
                    match raw {
                        "antigravity-cli" | "antigravity-extension" => "antigravity",
                        "micode" | "micode-desktop" | "mcode" => "mimocode",
                        other => other,
                    }
                } else {
                    raw
                }
                .to_string();
                if !name.is_empty() && !target.contains(&name) {
                    target.push(name);
                }
            }
        }
        item.input = item.input.saturating_add(entry["input"].as_u64().unwrap_or(0));
        item.output = item.output.saturating_add(entry["output"].as_u64().unwrap_or(0));
        item.cache_read = item
            .cache_read
            .saturating_add(entry["cacheRead"].as_u64().unwrap_or(0));
        item.cache_write = item
            .cache_write
            .saturating_add(entry["cacheWrite"].as_u64().unwrap_or(0));
    }
    let hours: Vec<HourRow> = merged.into_values().collect();
    if hours.iter().any(|h| !h.valid()) {
        return Vec::new();
    }
    hours
}

/// 跨采集组合并小时条目（regular 与 workbuddy 组可能在同一小时都有用量）。
pub fn merge_hours(groups: Vec<Vec<HourRow>>) -> Vec<HourRow> {
    let mut merged: BTreeMap<String, HourRow> = BTreeMap::new();
    for group in groups {
        for hour in group {
            let item = merged.entry(hour.hour.clone()).or_insert_with(|| HourRow {
                hour: hour.hour.clone(),
                clients: Vec::new(),
                models: Vec::new(),
                input: 0,
                output: 0,
                cache_read: 0,
                cache_write: 0,
            });
            for (target, source) in [
                (&mut item.clients, &hour.clients),
                (&mut item.models, &hour.models),
            ] {
                for name in source {
                    if !target.contains(name) {
                        target.push(name.clone());
                    }
                }
            }
            item.input = item.input.saturating_add(hour.input);
            item.output = item.output.saturating_add(hour.output);
            item.cache_read = item.cache_read.saturating_add(hour.cache_read);
            item.cache_write = item.cache_write.saturating_add(hour.cache_write);
        }
    }
    let hours: Vec<HourRow> = merged.into_values().collect();
    if hours.iter().any(|h| !h.valid()) {
        return Vec::new();
    }
    hours
}

pub fn normalize_graph(graph: Value) -> Result<Snapshot, String> {
    if graph["meta"]["version"] != "4.23.1" {
        return Err("采集器版本不匹配。".into());
    }
    let mut merged: BTreeMap<(String, String, String), Row> = BTreeMap::new();
    let days = graph["contributions"]
        .as_array()
        .ok_or("采集结果格式无效。")?;
    for day in days {
        let date = day["date"].as_str().ok_or("缺少统计日期。")?;
        for source in day["clients"].as_array().ok_or("缺少来源统计。")? {
            let client = match source["client"].as_str().ok_or("缺少来源。")? {
                "antigravity-cli" | "antigravity-extension" => "antigravity",
                "micode" | "micode-desktop" | "mcode" => "mimocode",
                id => id,
            };
            let model = source["modelId"].as_str().ok_or("缺少模型。")?.trim();
            let count = |key: &str| {
                source["tokens"][key]
                    .as_u64()
                    .filter(|n| *n <= 1_000_000_000_000)
                    .ok_or_else(|| "异常 Token 数量。".to_string())
            };
            let row = Row {
                date: date.into(),
                client: client.into(),
                model: model.into(),
                input: count("input")?,
                output: count("output")?,
                cache_read: count("cacheRead")?,
                cache_write: count("cacheWrite")?,
                reasoning: count("reasoning")?,
                unavailable: vec![],
            };
            if !row.valid() {
                return Err("采集结果包含异常统计。".into());
            }
            let key = (row.date.clone(), row.client.clone(), row.model.clone());
            if let Some(old) = merged.get_mut(&key) {
                old.input += row.input;
                old.output += row.output;
                old.cache_read += row.cache_read;
                old.cache_write += row.cache_write;
                old.reasoning += row.reasoning;
                if !old.valid() {
                    return Err("单日统计超出限制。".into());
                }
            } else {
                merged.insert(key, row);
            }
            if merged.len() > 5000 {
                return Err("统计条目超出限制。".into());
            }
        }
    }
    let snapshot = Snapshot {
        version: 1,
        collector: "tokscale@4.23.1".into(),
        captured_at: now(),
        rows: merged.into_values().collect(),
        hours: Vec::new(),
    };
    snapshot.validate()?;
    Ok(snapshot)
}

/// 来源的中文展示名，供上传提示使用；未知来源原样返回 id。
/// 服务端支持来源列表的缓存：成功结果 6 小时内复用；失败（旧服务端 404、超时、格式不对）10 分钟后再试。
pub const CAPABILITIES_TTL_SECS: i64 = 6 * 3600;
pub const CAPABILITIES_RETRY_SECS: i64 = 10 * 60;
pub fn capabilities_fresh(has_clients: bool, age_secs: i64) -> bool {
    (0..if has_clients {
        CAPABILITIES_TTL_SECS
    } else {
        CAPABILITIES_RETRY_SECS
    })
        .contains(&age_secs)
}
/// 解析 `GET /api/token-usage/capabilities` 的 `clients`；格式不对（缺失、空数组、含非字符串）返回 None。
pub fn parse_capabilities(value: &Value) -> Option<Vec<String>> {
    let list = value.get("clients")?.as_array()?;
    if list.is_empty() {
        return None;
    }
    let mut clients: Vec<String> = Vec::new();
    for item in list {
        let id = item.as_str()?.trim();
        if id.is_empty() {
            return None;
        }
        if !clients.iter().any(|c| c == id) {
            clients.push(id.to_string());
        }
    }
    Some(clients)
}
/// 可上传来源 = 本机目录标为 upload 的来源 ∩ 服务端支持列表；拿不到服务端列表时退回内置 UPLOAD_CLIENTS。
pub fn upload_clients(server: Option<&[String]>) -> Vec<&'static str> {
    UPLOAD_CLIENTS
        .iter()
        .copied()
        .filter(|id| server.is_none_or(|list| list.iter().any(|s| s.as_str() == *id)))
        .collect()
}
#[derive(Debug, Default, PartialEq, Eq)]
pub struct UploadOmitted {
    pub local: Vec<&'static str>,
    pub unsupported: Vec<&'static str>,
}
/// 同步完成后的提示：区分「服务端暂不支持」（逐个点名）与「暂无社区榜单」（最多点名 3 个）。
pub fn upload_note(omitted: &UploadOmitted) -> String {
    let mut note = String::new();
    if !omitted.unsupported.is_empty() {
        let names: Vec<&str> = omitted.unsupported.iter().map(|id| client_label(id)).collect();
        note.push_str(&format!(
            "社区服务端暂不支持 {}，这些来源仅在本机统计。",
            names.join("、")
        ));
    }
    if !omitted.local.is_empty() {
        let names: Vec<&str> = omitted.local.iter().take(3).map(|id| client_label(id)).collect();
        let list = if omitted.local.len() > 3 {
            format!("{} 等 {} 个来源", names.join("、"), omitted.local.len())
        } else {
            names.join("、")
        };
        note.push_str(&format!("{list} 暂无社区榜单，仅在本机统计。"));
    }
    note
}
pub fn client_label(id: &str) -> &str {
    CLIENT_LABELS
        .iter()
        .find(|(key, _)| *key == id)
        .map(|(_, label)| *label)
        .unwrap_or(id)
}

pub fn validate_site(value: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(value).map_err(|_| "社区地址无效。")?;
    let local = ["127.0.0.1", "localhost", "[::1]"].contains(&url.host_str().unwrap_or(""));
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || !(url.scheme() == "https" || url.scheme() == "http" && local)
        || url.host_str().is_none()
    {
        return Err("请输入 HTTPS 社区根地址（本机测试可使用 HTTP）。".into());
    }
    Ok(url.origin().ascii_serialization())
}

pub fn safe_avatar_url(value: &str) -> String {
    if value.len() > 2048 {
        return String::new();
    }
    match tauri::Url::parse(value) {
        Ok(u) if u.scheme() == "https" && u.username().is_empty() && u.password().is_none() => {
            u.to_string()
        }
        _ => String::new(),
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub site: String,
    #[serde(deserialize_with = "deserialize_theme")]
    pub theme: String,
    pub nickname: String,
    pub avatar_url: String,
    pub enabled: bool,
    pub sources: BTreeMap<String, bool>,
    pub snapshot: Option<Snapshot>,
    pub last_collected_at: Option<String>,
    pub last_synced_at: Option<String>,
    pub pending_upload: bool,
    pub sources_changed: bool,
    pub source_status: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hours: Vec<HourRow>,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            site: SITE.into(),
            theme: DEFAULT_THEME.into(),
            nickname: String::new(),
            avatar_url: String::new(),
            enabled: true,
            sources: defaults(),
            snapshot: None,
            last_collected_at: None,
            last_synced_at: None,
            pending_upload: false,
            sources_changed: false,
            source_status: json!({}),
            hours: Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hourly_entry(hour: &str, input: u64, cache_read: u64) -> Value {
        json!({
            "hour": hour,
            "clients": ["codex", "claude"],
            "models": ["gpt-test", "opus-test"],
            "input": input,
            "output": 30,
            "cacheRead": cache_read,
            "cacheWrite": 5,
            "messageCount": 10,
            "turnCount": 2,
            "cost": 0.5
        })
    }
    #[test]
    fn hours_from_json_parses_camelcase_and_merges_slots() {
        let today_hour = format!("{} 09:00", today());
        let yesterday_hour = format!("{} 08:00", (today() - Duration::days(1)));
        let old = format!("{} 07:00", (today() - Duration::days(2)));
        let value = json!({"entries": [
            hourly_entry(&today_hour, 100, 20),
            hourly_entry(&yesterday_hour, 50, 10),
            hourly_entry(&today_hour, 40, 5),
            hourly_entry(&old, 999, 999),
        ]});
        let hours = hours_from_json(&value);
        assert_eq!(hours.len(), 2);
        assert_eq!(hours[0].hour, yesterday_hour);
        assert_eq!(hours[1].hour, today_hour);
        assert_eq!(hours[1].input, 140);
        assert_eq!(hours[1].cache_read, 25);
        assert_eq!(hours[1].clients.len(), 2);
        // camelCase 之外的字段（cost 等）被忽略；序列化时 snake_case 往返
        let snapshot = Snapshot {
            version: 1,
            collector: "tokscale@4.23.1".into(),
            captured_at: now(),
            rows: vec![],
            hours,
        };
        snapshot.validate().unwrap();
        let text = serde_json::to_string(&snapshot).unwrap();
        assert!(text.contains("cache_read"));
        assert!(!text.contains("cacheRead"));
        let back: Snapshot = serde_json::from_str(&text).unwrap();
        assert_eq!(back.hours[1].cache_read, 25);
    }
    #[test]
    fn merge_hours_merges_slots_across_collector_groups() {
        let hour = format!("{} 09:00", today());
        let regular = hours_from_json(&json!({"entries": [hourly_entry(&hour, 100, 20)]}));
        let mut workbuddy_entry = hourly_entry(&hour, 200, 5);
        workbuddy_entry["clients"] = json!(["workbuddy"]);
        let staged = hours_from_json(&json!({"entries": [workbuddy_entry]}));
        let merged = merge_hours(vec![regular, staged]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].input, 300);
        assert_eq!(
            merged[0].clients,
            vec!["codex".to_string(), "claude".to_string(), "workbuddy".to_string()]
        );
        // 数值溢出整组降级为空
        let big = hours_from_json(&json!({"entries": [hourly_entry(&hour, 1_000_000_000_000u64, 0)]}));
        assert!(merge_hours(vec![big.clone(), big]).is_empty());
    }
    #[test]
    fn hours_from_json_rejects_invalid_rows() {
        let bad = json!({"entries": [{"hour": "not-a-hour", "clients": [], "models": [], "input": 1, "output": 0, "cacheRead": 0, "cacheWrite": 0}]});
        assert!(hours_from_json(&bad).is_empty());
        let overflow = json!({"entries": [{"hour": format!("{} 10:00", today()), "clients": [], "models": [], "input": 1_000_000_000_001u64, "output": 0, "cacheRead": 0, "cacheWrite": 0}]});
        assert!(hours_from_json(&overflow).is_empty());
    }
    #[test]
    fn snapshot_hours_are_optional_but_validated() {
        let make = |hours: Vec<Value>| Snapshot {
            version: 1,
            collector: "tokscale@4.23.1".into(),
            captured_at: now(),
            rows: vec![],
            hours: hours
                .into_iter()
                .map(|v| serde_json::from_value::<HourRow>(serde_json::json!({
                    "hour": v["hour"], "clients": v["clients"], "models": v["models"],
                    "input": v["input"], "output": v["output"],
                    "cache_read": v["cacheRead"], "cache_write": v["cacheWrite"],
                })).unwrap())
                .collect(),
        };
        // 旧快照无 hours 字段照常通过
        serde_json::from_value::<Snapshot>(json!({
            "version":1,"collector":"tokscale@4.23.1","captured_at":now(),"rows":[]
        })).unwrap().validate().unwrap();
        make(vec![hourly_entry(&format!("{} 09:00", today()), 1, 1)])
            .validate()
            .unwrap();
        // 重复 hour 拒绝
        let dup = make(vec![
            hourly_entry(&format!("{} 09:00", today()), 1, 1),
            hourly_entry(&format!("{} 09:00", today()), 2, 2),
        ]);
        assert!(dup.validate().is_err());
        // 上一窗口之外（三天前）拒绝
        let stale = make(vec![hourly_entry(
            &format!("{} 09:00", (today() - Duration::days(3))),
            1,
            1,
        )]);
        assert!(stale.validate().is_err());
    }
    fn with_client(mut s: Snapshot, client: &str) -> Snapshot {
        let mut row = s.rows[0].clone();
        row.client = client.into();
        row.model = format!("{client}-model");
        s.rows.push(row);
        s
    }
    fn server(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }
    #[test]
    fn issue_25_sources_are_open_for_upload() {
        for id in ["penguin", "stepcode", "minimax", "raccoon", "muse", "commandcode", "mimocode"] {
            assert!(UPLOAD_CLIENTS.contains(&id), "{id}");
        }
    }
    #[test]
    fn upload_clients_intersect_catalog_with_server_list() {
        let list = server(&["penguin", "codex", "future-tool"]);
        assert_eq!(upload_clients(Some(list.as_slice())), vec!["codex", "penguin"]);
        // 服务端列表拿不到（旧服务端 404、超时、格式不对）时退回内置清单。
        assert_eq!(upload_clients(None), UPLOAD_CLIENTS.to_vec());
    }
    #[test]
    fn parse_capabilities_rejects_malformed_responses() {
        assert_eq!(
            parse_capabilities(&json!({"clients":["codex"," penguin ","codex"],"collectors":[],"limits":{"rows":1,"days":90}})),
            Some(server(&["codex", "penguin"]))
        );
        assert_eq!(parse_capabilities(&json!({"ok":true})), None);
        assert_eq!(parse_capabilities(&json!({"clients":[]})), None);
        assert_eq!(parse_capabilities(&json!({"clients":["codex",1]})), None);
        assert_eq!(parse_capabilities(&json!({"clients":"codex"})), None);
        assert_eq!(parse_capabilities(&json!({"error":"not_found"})), None);
    }
    #[test]
    fn capabilities_cache_reuses_success_longer_than_failure() {
        assert!(capabilities_fresh(true, 0));
        assert!(capabilities_fresh(true, CAPABILITIES_TTL_SECS - 1));
        assert!(!capabilities_fresh(true, CAPABILITIES_TTL_SECS));
        assert!(capabilities_fresh(false, CAPABILITIES_RETRY_SECS - 1));
        assert!(!capabilities_fresh(false, CAPABILITIES_RETRY_SECS));
        // 系统时间回拨时不信任缓存。
        assert!(!capabilities_fresh(true, -1));
    }
    #[test]
    fn for_upload_keeps_only_sources_supported_by_server() {
        let s = with_client(normalize_graph(graph("codex")).unwrap(), "penguin");
        assert!(s.validate().is_ok());
        let list = server(&["codex", "claude"]);
        let allowed = upload_clients(Some(list.as_slice()));
        let upload = s.for_upload(&allowed);
        assert_eq!(upload.rows.len(), 1);
        assert_eq!(upload.rows[0].client, "codex");
        // 本机快照完整保留服务端暂不支持的来源，供总览与报表使用。
        assert_eq!(s.rows.len(), 2);
        let omitted = s.upload_omitted_clients(&allowed);
        assert_eq!(omitted, UploadOmitted { local: vec![], unsupported: vec!["penguin"] });
        assert_eq!(
            upload_note(&omitted),
            "社区服务端暂不支持 PenguinHarness，这些来源仅在本机统计。"
        );
    }
    #[test]
    fn upload_falls_back_to_catalog_when_capabilities_are_unavailable() {
        // 旧服务端没有 capabilities 接口（404）：按内置清单上传，新来源照常带上。
        let s = with_client(normalize_graph(graph("codex")).unwrap(), "penguin");
        let allowed = upload_clients(None);
        assert_eq!(s.for_upload(&allowed).rows.len(), 2);
        let omitted = s.upload_omitted_clients(&allowed);
        assert_eq!(omitted, UploadOmitted::default());
        assert_eq!(upload_note(&omitted), "");
    }
    #[test]
    fn upload_note_names_every_unsupported_source() {
        let s = ["stepcode", "minimax", "muse", "mimocode"]
            .into_iter()
            .fold(normalize_graph(graph("penguin")).unwrap(), with_client);
        let list = server(&["codex"]);
        let allowed = upload_clients(Some(list.as_slice()));
        assert!(s.for_upload(&allowed).rows.is_empty());
        let omitted = s.upload_omitted_clients(&allowed);
        assert_eq!(omitted.unsupported, vec!["penguin", "stepcode", "minimax", "muse", "mimocode"]);
        assert_eq!(
            upload_note(&omitted),
            "社区服务端暂不支持 PenguinHarness、StepCode、MiniMax Code、Muse Code、MiMo Code，这些来源仅在本机统计。"
        );
        assert_eq!(
            upload_note(&UploadOmitted { local: vec!["penguin", "stepcode", "minimax", "raccoon"], unsupported: vec![] }),
            "PenguinHarness、StepCode、MiniMax Code 等 4 个来源 暂无社区榜单，仅在本机统计。"
        );
        assert_eq!(client_label("penguin"), "PenguinHarness");
        assert_eq!(client_label("codex"), "Codex");
        assert_eq!(client_label("unknown"), "unknown");
    }
    fn graph(client: &str) -> Value {
        json!({"meta":{"version":"4.23.1"},"contributions":[{"date":today().to_string(),"clients":[{"client":client,"modelId":"model","tokens":{"input":100,"output":30,"cacheRead":20,"cacheWrite":0,"reasoning":5},"prompt":"PRIVATE"}]}]})
    }
    #[test]
    fn buckets_and_privacy() {
        let s = normalize_graph(graph("qwen")).unwrap();
        assert_eq!(s.rows[0].total(), 155);
        assert_eq!(s.rows[0].input, 100);
        assert_eq!(s.rows[0].output, 30);
        assert!(!serde_json::to_string(&s).unwrap().contains("PRIVATE"));
    }
    #[test]
    fn catalog_sources() {
        for c in CLIENTS {
            normalize_graph(graph(c)).unwrap();
        }
        for client in ["antigravity-cli", "antigravity-extension"] {
            assert_eq!(
                normalize_graph(graph(client)).unwrap().rows[0].client,
                "antigravity"
            );
        }
        for client in ["micode", "micode-desktop", "mcode"] {
            assert_eq!(
                normalize_graph(graph(client)).unwrap().rows[0].client,
                "mimocode"
            );
        }
        assert!(normalize_graph(graph("unknown")).is_err());
    }
    #[test]
    fn invalid_counts() {
        let mut g = graph("qwen");
        g["contributions"][0]["clients"][0]["tokens"]["input"] = json!(1);
        assert_eq!(normalize_graph(g).unwrap().rows[0].input, 1);
        let mut g = graph("codex");
        g["contributions"][0]["clients"][0]["tokens"]["input"] = json!(-1);
        assert!(normalize_graph(g).is_err());
    }
    #[test]
    fn duplicate_provider_rows_merge() {
        let mut g = graph("codex");
        let second = g["contributions"][0]["clients"][0].clone();
        g["contributions"][0]["clients"]
            .as_array_mut()
            .unwrap()
            .push(second);
        let s = normalize_graph(g).unwrap();
        assert_eq!(s.rows.len(), 1);
        assert_eq!(s.rows[0].input, 200);
    }
    #[test]
    fn urls_are_roots_and_safe() {
        for u in [
            "http://evil.com",
            "https://user:pass@a.com",
            "https://a.com/path",
            "https://a.com?x=1",
            "file:///tmp",
        ] {
            assert!(validate_site(u).is_err(), "{u}");
        }
        assert!(validate_site("http://127.0.0.1:3107").is_ok());
        assert_eq!(validate_site(SITE).unwrap(), SITE);
    }
    #[test]
    fn avatar_urls_are_https_and_old_settings_still_load() {
        for value in [
            "file:///private/a.png",
            "http://example.com/a.png",
            "javascript:alert(1)",
            "https://user:secret@example.com/a.png",
        ] {
            assert!(safe_avatar_url(value).is_empty());
        }
        assert_eq!(
            safe_avatar_url("https://example.com/a.png"),
            "https://example.com/a.png"
        );
        let s: Settings = serde_json::from_value(json!({"nickname":"old"})).unwrap();
        assert!(s.avatar_url.is_empty());
    }
    #[test]
    fn settings_never_persist_legacy_credential() {
        let s: Settings =
            serde_json::from_value(json!({"credential":"SECRET","token":"PLAINTEXT"})).unwrap();
        let result = serde_json::to_string(&s).unwrap();
        assert!(!result.contains("SECRET"));
        assert!(!result.contains("PLAINTEXT"));
    }
    #[test]
    fn for_upload_omits_hours_without_mutating_local_snapshot() {
        let mut s = normalize_graph(graph("codex")).unwrap();
        s.hours = vec![HourRow {
            hour: format!("{} 10:00", today()),
            clients: vec!["codex".into()],
            models: vec!["model".into()],
            input: 100,
            output: 30,
            cache_read: 20,
            cache_write: 0,
        }];
        let upload = s.for_upload(&upload_clients(None));
        let serialized = serde_json::to_value(&upload).unwrap();
        assert!(serialized.get("hours").is_none());
        assert_eq!(serialized["rows"].as_array().unwrap().len(), 1);
        assert_eq!(s.hours.len(), 1);
    }
    #[test]
    fn prune_stale_hours_drops_expired_hours_and_keeps_recent() {
        let mut s = normalize_graph(graph("codex")).unwrap();
        let stale_day = (today() - Duration::days(3)).to_string();
        let yesterday = (today() - Duration::days(1)).to_string();
        let today_str = today().to_string();
        s.hours = vec![
            HourRow {
                hour: format!("{stale_day} 23:00"),
                clients: vec!["codex".into()],
                models: vec!["model".into()],
                input: 50,
                output: 10,
                cache_read: 0,
                cache_write: 0,
            },
            HourRow {
                hour: format!("{yesterday} 23:00"),
                clients: vec!["codex".into()],
                models: vec!["model".into()],
                input: 100,
                output: 20,
                cache_read: 0,
                cache_write: 0,
            },
            HourRow {
                hour: format!("{today_str} 10:00"),
                clients: vec!["codex".into()],
                models: vec!["model".into()],
                input: 200,
                output: 30,
                cache_read: 0,
                cache_write: 0,
            },
        ];
        assert!(s.validate().is_err());
        s.prune_stale_hours();
        assert_eq!(s.hours.len(), 2);
        assert_eq!(s.hours[0].hour, format!("{yesterday} 23:00"));
        assert_eq!(s.hours[1].hour, format!("{today_str} 10:00"));
        assert!(s.validate().is_ok());
    }

    #[test]
    fn validate_detailed_pinpoints_client_date_and_field() {
        let future = (today() + Duration::days(1)).to_string();
        let future_snap = Snapshot {
            version: 1,
            collector: "club-usage@1".into(),
            captured_at: now(),
            rows: vec![Row {
                date: future.clone(),
                client: "zcode".into(),
                model: "gpt-5".into(),
                input: 10,
                output: 5,
                cache_read: 0,
                cache_write: 0,
                reasoning: 0,
                unavailable: vec![],
            }],
            hours: vec![],
        };
        let err = future_snap.validate_detailed().unwrap_err();
        assert_eq!(err.client.as_deref(), Some("zcode"));
        assert_eq!(err.date.as_deref(), Some(future.as_str()));
        assert_eq!(err.field.as_deref(), Some("date"));
        assert!(err.reason.contains(&future));

        let big_snap = Snapshot {
            version: 1,
            collector: "club-usage@1".into(),
            captured_at: now(),
            rows: vec![Row {
                date: today().to_string(),
                client: "claude".into(),
                model: "claude-sonnet".into(),
                input: 1_000_000_000_001,
                output: 0,
                cache_read: 0,
                cache_write: 0,
                reasoning: 0,
                unavailable: vec![],
            }],
            hours: vec![],
        };
        let err = big_snap.validate_detailed().unwrap_err();
        assert_eq!(err.client.as_deref(), Some("claude"));
        assert_eq!(err.field.as_deref(), Some("input"));
    }

    #[test]
    fn theme_defaults_to_system_and_validates_values() {
        let old: Settings = serde_json::from_value(json!({"nickname": "legacy"})).unwrap();
        assert_eq!(old.theme, "system");
        for theme in [
            json!(null),
            json!(false),
            json!(1),
            json!({}),
            json!([]),
            json!("neon"),
        ] {
            let settings: Settings = serde_json::from_value(json!({
                "theme": theme, "nickname": "legacy", "enabled": false
            }))
            .unwrap();
            assert_eq!(settings.theme, "system");
            assert_eq!(settings.nickname, "legacy");
            assert!(!settings.enabled);
        }
        for theme in ["system", "light", "dark"] {
            let settings: Settings = serde_json::from_value(json!({"theme": theme})).unwrap();
            assert_eq!(settings.theme, theme);
        }
        assert_eq!(normalize_theme("dark"), "dark");
        assert_eq!(normalize_theme("light"), "light");
        assert_eq!(normalize_theme("system"), "system");
        assert_eq!(normalize_theme("unknown"), "system");
        assert_eq!(validate_theme("dark").unwrap(), "dark");
        assert_eq!(validate_theme("light").unwrap(), "light");
        assert_eq!(validate_theme("system").unwrap(), "system");
        assert!(validate_theme("neon").is_err());
    }
}
