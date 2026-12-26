use crate::source_catalog::DEFAULT_CLIENTS;
use crate::{
    collector, credentials,
    model::{self, Settings, CLIENTS},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::PathBuf, sync::Mutex, time::Duration};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_opener::OpenerExt;

#[derive(Clone)]
pub struct Pending {
    id: String,
    code: String,
    expires_at: String,
    token: String,
    secret: String,
}
pub struct Data {
    pub settings: Settings,
    pub token: Option<String>,
    credential_pending: bool,
    pending: Option<Pending>,
    pub busy: bool,
    pub stage: String,
    pub message: String,
    pub upload_error: Option<Value>,
    pub detected: Value,
    last_attempt: Option<chrono::DateTime<chrono::Utc>>,
    last_profile_attempt: Option<chrono::DateTime<chrono::Utc>>,
    capabilities: Option<CapabilityCache>,
}
/// 服务端支持的上传来源，按站点缓存；`clients` 为 None 表示上次拉取失败，正在使用内置清单。
struct CapabilityCache {
    site: String,
    clients: Option<Vec<String>>,
    fetched_at: chrono::DateTime<chrono::Utc>,
}
pub struct Store {
    pub inner: Mutex<Data>,
    pub operation: tokio::sync::Mutex<()>,
    settings_write: Mutex<()>,
    path: PathBuf,
    home: PathBuf,
    pub executable: PathBuf,
    fixture_home: Option<PathBuf>,
    service: String,
    client: reqwest::Client,
    direct: reqwest::Client,
}
#[derive(Debug, Default)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
    pub code: Option<String>,
    pub request_id: Option<String>,
    pub client: Option<String>,
    pub clients: Vec<String>,
    pub date: Option<String>,
    pub field: Option<String>,
    pub reason: Option<String>,
    pub suggestion: Option<String>,
}
fn digest(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}
/// 上传提示里列出留在本机的来源：最多点名 3 个，其余折叠为数量。
fn secret() -> String {
    let mut data = [0u8; 32];
    OsRng.fill_bytes(&mut data);
    URL_SAFE_NO_PAD.encode(data)
}

fn pick_str<'a>(sources: &[&'a Value], keys: &[&str]) -> Option<String> {
    for src in sources {
        for key in keys {
            if let Some(s) = src.get(*key).and_then(|v| v.as_str()) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.chars().take(300).collect());
                }
            }
        }
    }
    None
}

pub(crate) fn parse_api_error(
    status: u16,
    value: &Value,
    header_request_id: Option<String>,
) -> ApiError {
    let first_err = value
        .get("errors")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .unwrap_or(&Value::Null);
    let details = value
        .get("details")
        .or_else(|| value.get("detail"))
        .unwrap_or(&Value::Null);
    let sources = [value, details, first_err];
    let message = pick_str(
        &sources,
        &["message", "error_description", "errorMessage"],
    )
    .unwrap_or_else(|| "社区操作未完成。".into());
    let code = pick_str(&sources, &["code", "errorCode", "error"]);
    let request_id = pick_str(&sources, &["requestId", "request_id", "traceId", "trace_id"])
        .or(header_request_id);
    let client = pick_str(&sources, &["client", "source", "tool"]);
    let mut clients: Vec<String> = value
        .get("clients")
        .or_else(|| details.get("clients"))
        .or_else(|| value.get("sources"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    if let Some(c) = &client {
        if !clients.contains(c) {
            clients.insert(0, c.clone());
        }
    }
    let date = pick_str(&sources, &["date", "day"]);
    let field = pick_str(&sources, &["field", "column"]);
    let reason = pick_str(&sources, &["reason"]);
    let suggestion = pick_str(&sources, &["suggestion", "hint"]);
    ApiError {
        status,
        message,
        code,
        request_id,
        client,
        clients,
        date,
        field,
        reason,
        suggestion,
    }
}

fn build_upload_error(e: &ApiError, upload: &model::Snapshot) -> Value {
    let local_issue = upload.validate_detailed().err();
    let client = e
        .client
        .clone()
        .or_else(|| local_issue.as_ref().and_then(|i| i.client.clone()));
    let mut clients = e.clients.clone();
    if let Some(c) = &client {
        if !clients.contains(c) {
            clients.insert(0, c.clone());
        }
    }
    let date = e
        .date
        .clone()
        .or_else(|| local_issue.as_ref().and_then(|i| i.date.clone()));
    let field = e
        .field
        .clone()
        .or_else(|| local_issue.as_ref().and_then(|i| i.field.clone()));
    let reason = e
        .reason
        .clone()
        .or_else(|| local_issue.as_ref().map(|i| i.reason.clone()))
        .unwrap_or_else(|| e.message.clone());
    let suggestion = e
        .suggestion
        .clone()
        .or_else(|| local_issue.as_ref().map(|i| i.suggestion.clone()))
        .unwrap_or_else(|| {
            if e.status == 0 {
                "请检查网络连接或代理设置后点击「重新同步」。".into()
            } else if e.code.as_deref() == Some("unsupported_source") {
                "社区服务端暂不支持部分来源，已刷新支持列表；点击「重新同步」后不支持的来源将仅在本机统计。".into()
            } else if client.is_some() || date.is_some() || field.is_some() {
                "请检查对应统计来源的本机记录与系统时间，修复后点击「重新同步」。".into()
            } else {
                "服务端未返回具体出错字段。可展开「查看详情」核对失败批次，或「复制诊断信息」反馈排查。".into()
            }
        });
    json!({
        "title": "本机统计已保存，上传失败",
        "client": client,
        "clientLabel": client.as_deref().map(model::client_label),
        "clients": clients,
        "date": date,
        "field": field,
        "reason": reason,
        "suggestion": suggestion,
        "httpStatus": e.status,
        "serverCode": e.code,
        "requestId": e.request_id,
        "batch": upload.upload_batch_summary(),
        "stage": "uploading",
        "occurredAt": model::now(),
        "rawMessage": e.message,
    })
}

fn build_read_error(issue: &model::ValidationIssue) -> Value {
    json!({
        "title": "本机读取校验失败",
        "client": issue.client,
        "clientLabel": issue.client.as_deref().map(model::client_label),
        "clients": issue.client.iter().collect::<Vec<_>>(),
        "date": issue.date,
        "field": issue.field,
        "reason": issue.reason,
        "suggestion": issue.suggestion,
        "httpStatus": Value::Null,
        "serverCode": "CLIENT_VALIDATION",
        "requestId": Value::Null,
        "batch": Value::Null,
        "stage": "reading",
        "occurredAt": model::now(),
        "rawMessage": issue.summary(),
    })
}

impl Store {
    pub fn new(app: &AppHandle) -> Result<Self, String> {
        let home = app.path().home_dir().map_err(|_| "无法定位用户目录。")?;
        let isolated = std::env::var_os("CLUB_USAGE_TAURI_DATA");
        let directory = isolated.clone().map(PathBuf::from).unwrap_or(
            app.path()
                .app_data_dir()
                .map_err(|_| "无法定位配置目录。")?,
        );
        std::fs::create_dir_all(&directory).map_err(|_| "无法创建配置目录。")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| "无法保护配置目录。")?;
        }
        crate::applog::init(&directory);
        crate::applog::info(format!("客户端启动 v{}", env!("CARGO_PKG_VERSION")));
        let path = directory.join("settings.json");
        let mut message = String::new();
        let mut settings = if path.exists() {
            match std::fs::read(&path)
                .ok()
                .and_then(|b| serde_json::from_slice::<Settings>(&b).ok())
            {
                Some(s) => s,
                None => return Err("配置文件损坏。为保留原数据，未覆盖配置。".into()),
            }
        } else if isolated.is_none() {
            let old = if cfg!(windows) {
                Some(
                    app.path()
                        .config_dir()
                        .map_err(|_| "无法定位旧配置目录。")?
                        .join("AI Club 用量助手/settings.json"),
                )
            } else if cfg!(target_os = "macos") {
                Some(home.join("Library/Application Support/AI Club 用量助手/settings.json"))
            } else {
                None
            };
            match old
                .and_then(|path| std::fs::read(path).ok())
                .and_then(|b| serde_json::from_slice::<Settings>(&b).ok())
            {
                Some(mut s) => {
                    s.nickname.clear();
                    s.avatar_url.clear();
                    s.last_synced_at = None;
                    s.pending_upload = s.snapshot.is_some();
                    message="已复制旧版本机统计和来源设置。试用版独立保存，首次连接需重新登录；同一台电脑请在授权页选择原设备。".into();
                    s
                }
                None => Settings::default(),
            }
        } else {
            Settings::default()
        };
        if let Ok(site) = std::env::var("CLUB_USAGE_TAURI_SITE") {
            settings.site = site;
        }
        settings.site = model::validate_site(&settings.site)?;
        settings.sources = CLIENTS
            .iter()
            .map(|id| {
                (
                    id.to_string(),
                    settings
                        .sources
                        .get(*id)
                        .copied()
                        .unwrap_or(DEFAULT_CLIENTS.contains(id)),
                )
            })
            .collect();
        if !settings.sources.values().any(|v| *v) {
            settings.sources = model::defaults();
        }
        let stale_hours = std::mem::take(&mut settings.hours);
        if let Some(s) = settings.snapshot.as_mut() {
            if s.hours.is_empty() && !stale_hours.is_empty() {
                s.hours = stale_hours;
            }
            s.rows
                .retain(|r| r.date >= model::first() && r.date <= model::today().to_string());
            s.prune_stale_hours();
            if s.validate().is_err() {
                settings.snapshot = None;
                message = "旧版统计格式无法直接迁移，请重新读取本机记录。".into();
            }
        }
        if !settings.source_status.is_object() {
            settings.source_status = json!({});
        }
        let service = if isolated.is_some() {
            format!(
                "club.changzhouai.usage.tauri.test.{}",
                digest(&directory.to_string_lossy())
            )
        } else {
            "club.changzhouai.usage.tauri".into()
        };
        let mut credential_pending = false;
        let token = match credentials::read(&service, false) {
            Ok(t) => {
                let token = credentials::decode(&t, &settings.site);
                if token.is_none() {
                    message = "系统保存的凭证无效，请重新连接社区。".into();
                }
                token
            }
            Err(keyring::Error::NoEntry) => None,
            Err(_) => {
                credential_pending = true;
                None
            }
        };
        let executable = app
            .path()
            .resource_dir()
            .map_err(|_| "无法定位采集器。")?
            .join("collector")
            .join(collector::EXECUTABLE);
        let detected = collector::detect(&home);
        let store = Self {
            inner: Mutex::new(Data {
                settings,
                token,
                credential_pending,
                pending: None,
                busy: false,
                stage: "idle".into(),
                message,
                upload_error: None,
                detected,
                last_attempt: None,
                last_profile_attempt: None,
                capabilities: None,
            }),
            operation: tokio::sync::Mutex::new(()),
            settings_write: Mutex::new(()),
            path,
            home,
            executable,
            fixture_home: if isolated.is_some() {
                std::env::var_os("CLUB_USAGE_TAURI_COLLECTOR_HOME").map(PathBuf::from)
            } else {
                None
            },
            service,
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(30))
                .build()
                .map_err(|_| "无法初始化网络。")?,
            // A stale HTTP_PROXY/HTTPS_PROXY in the launch environment (for example
            // a VPN app that is not running) would otherwise fail every request.
            direct: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(30))
                .no_proxy()
                .build()
                .map_err(|_| "无法初始化网络。")?,
        };
        store.save()?;
        Ok(store)
    }
    pub fn save(&self) -> Result<(), String> {
        // Take the snapshot while holding the same lock through the atomic replacement.
        let _write = self.settings_write.lock().unwrap();
        let settings = self.inner.lock().unwrap().settings.clone();
        self.write_settings(settings)
    }

    fn write_settings(&self, mut settings: Settings) -> Result<(), String> {
        // Store hours at top-level settings.hours instead of inside snapshot so
        // older app versions (where Snapshot has deny_unknown_fields) can still
        // load settings.json without discarding the user's snapshot.
        settings.hours = settings
            .snapshot
            .as_mut()
            .map(|s| std::mem::take(&mut s.hours))
            .unwrap_or_default();
        let bytes = serde_json::to_vec(&settings).map_err(|_| "无法保存本机统计。")?;
        let mut tmp = tempfile::NamedTempFile::new_in(self.path.parent().unwrap())
            .map_err(|_| "无法创建配置临时文件。")?;
        use std::io::Write;
        tmp.write_all(&bytes)
            .and_then(|_| tmp.as_file().sync_all())
            .map_err(|_| "无法保存本机统计。")?;
        tmp.persist(&self.path).map_err(|_| "无法替换本机配置。")?;
        Ok(())
    }
    fn save_token(&self, token: &str) -> Result<(), String> {
        keyring::Entry::new(&self.service, "upload")
            .map_err(|_| "无法访问系统凭证存储。")?
            .set_password(
                &json!({"site":self.inner.lock().unwrap().settings.site,"token":token}).to_string(),
            )
            .map_err(|_| "凭证未保存：请允许访问系统凭证存储后重试。".into())
    }
    pub fn restore_connection(&self) -> Result<(), String> {
        let site = {
            let d = self.inner.lock().unwrap();
            if d.token.is_some() || d.pending.is_some() {
                return Err("请先完成当前连接操作。".into());
            }
            d.settings.site.clone()
        };
        // Interactive access is only reachable from the user's restore button.
        let raw = match credentials::read(&self.service, true) {
            Ok(raw) => raw,
            Err(keyring::Error::NoEntry) => {
                self.inner.lock().unwrap().credential_pending = false;
                return Err("未找到已保存的连接，请重新登录社区。".into());
            }
            Err(_) => return Err("未恢复连接。允许系统凭证访问后可重试，本机统计不受影响。".into()),
        };
        let token = credentials::decode(&raw, &site).ok_or("已保存的连接无效，请重新连接社区。")?;
        {
            let mut d = self.inner.lock().unwrap();
            d.token = Some(token);
            d.credential_pending = false;
            d.last_profile_attempt = None;
        }
        self.message("社区连接已恢复。");
        Ok(())
    }
    fn delete_token(&self) -> Result<(), String> {
        match keyring::Entry::new(&self.service, "upload")
            .map_err(|_| "无法访问系统凭证存储。")?
            .delete_credential()
        {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("社区已撤销连接，但本机系统凭证未删除，请重试退出。".into()),
        }
    }
    pub fn state(&self, app: &AppHandle) -> Value {
        let d = self.inner.lock().unwrap();
        let s = &d.settings;
        json!({"site":s.site,"theme":s.theme,"linked":d.token.is_some(),"credentialPending":d.credential_pending,"nickname":s.nickname,"avatarUrl":model::safe_avatar_url(&s.avatar_url),"enabled":s.enabled,"busy":d.busy,"message":d.message,"uploadError":d.upload_error,"lastSyncedAt":s.last_synced_at,"summary":null,"snapshot":s.snapshot,"lastCollectedAt":s.last_collected_at,"pendingUpload":s.pending_upload,"sources":s.sources,"sourceStatus":s.source_status,"sourcesChanged":s.sources_changed,"detectedSources":d.detected,"stage":d.stage,"connection":d.pending.as_ref().map(|p|json!({"code":p.code,"expiresAt":p.expires_at})),"version":env!("CARGO_PKG_VERSION"),"packaged":true,"launchAtLogin":app.autolaunch().is_enabled().unwrap_or(false)})
    }
    pub fn emit(&self, app: &AppHandle) {
        let _ = app.emit("usage-changed", self.state(app));
    }
    pub fn message(&self, value: impl Into<String>) {
        self.inner.lock().unwrap().message = value.into();
    }
    pub fn busy(&self, busy: bool, stage: &str) {
        let mut d = self.inner.lock().unwrap();
        d.busy = busy;
        d.stage = stage.into();
    }
    async fn request(
        &self,
        path: &str,
        body: Option<Value>,
        token: Option<&str>,
        method: reqwest::Method,
    ) -> Result<Value, ApiError> {
        let site = self.inner.lock().unwrap().settings.site.clone();
        let url = format!("{site}{path}");
        let send = |client: &reqwest::Client| {
            let mut request = client.request(method.clone(), &url);
            if let Some(body) = &body {
                request = request.json(body);
            }
            if let Some(token) = token {
                request = request.bearer_auth(token);
            }
            request.send()
        };
        let response = match send(&self.client).await {
            Ok(response) => response,
            // The configured proxy may be unreachable (e.g. a proxy app that is not
            // running). Only retry direct on connection failure so post-send timeouts
            // cannot duplicate non-idempotent POST requests.
            Err(err) if err.is_connect() => send(&self.direct).await.map_err(|_| ApiError {
                status: 0,
                message: "暂时无法连接社区，请检查网络后重试。".into(),
                code: Some("NETWORK_ERROR".into()),
                ..Default::default()
            })?,
            Err(_) => {
                return Err(ApiError {
                    status: 0,
                    message: "暂时无法连接社区，请检查网络后重试。".into(),
                    code: Some("NETWORK_ERROR".into()),
                    ..Default::default()
                });
            }
        };
        let status = response.status();
        let header_request_id = ["x-request-id", "x-vercel-id", "cf-ray", "x-trace-id", "x-amzn-requestid"]
            .iter()
            .find_map(|name| {
                response
                    .headers()
                    .get(*name)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            });
        let value: Value = response.json().await.map_err(|_| ApiError {
            status: status.as_u16(),
            message: "社区返回了无效响应。".into(),
            code: Some("INVALID_RESPONSE".into()),
            request_id: header_request_id.clone(),
            ..Default::default()
        })?;
        if !status.is_success() {
            return Err(parse_api_error(status.as_u16(), &value, header_request_id));
        }
        Ok(value)
    }
    /// 服务端支持的上传来源（`GET /api/token-usage/capabilities`）。拿不到（旧服务端 404、超时、格式不对）时
    /// 返回 None，由调用方退回内置 UPLOAD_CLIENTS；成功结果缓存 6 小时，失败 10 分钟后再试。
    async fn upload_capabilities(&self) -> Option<Vec<String>> {
        let site = {
            let d = self.inner.lock().unwrap();
            let site = d.settings.site.clone();
            if let Some(cache) = d.capabilities.as_ref().filter(|c| c.site == site) {
                let age = (chrono::Utc::now() - cache.fetched_at).num_seconds();
                if model::capabilities_fresh(cache.clients.is_some(), age) {
                    return cache.clients.clone();
                }
            }
            site
        };
        // Public data: never attach the device credential.
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            self.request(
                "/api/token-usage/capabilities",
                None,
                None,
                reqwest::Method::GET,
            ),
        )
        .await;
        let clients = match result {
            Ok(Ok(value)) => {
                let clients = model::parse_capabilities(&value);
                if clients.is_none() {
                    crate::applog::warn("服务端支持来源列表格式无效，使用内置清单");
                }
                clients
            }
            Ok(Err(e)) => {
                crate::applog::warn(format!(
                    "未取得服务端支持来源列表 状态={}，使用内置清单",
                    e.status
                ));
                None
            }
            Err(_) => {
                crate::applog::warn("获取服务端支持来源列表超时，使用内置清单");
                None
            }
        };
        let mut d = self.inner.lock().unwrap();
        if d.settings.site == site {
            d.capabilities = Some(CapabilityCache {
                site,
                clients: clients.clone(),
                fetched_at: chrono::Utc::now(),
            });
        }
        clients
    }
    pub async fn leaderboard(&self, period: Value) -> Result<Value, String> {
        let period = period
            .as_str()
            .filter(|v| ["today", "7d", "30d", "all"].contains(v))
            .ok_or("无效的榜单周期。")?;
        let site = self.inner.lock().unwrap().settings.site.clone();
        // Public data: never attach the device credential or hold the sync lock.
        let data = self
            .request(
                &format!("/api/token-usage/leaderboard?period={period}"),
                None,
                None,
                reqwest::Method::GET,
            )
            .await
            .map_err(|e| e.message)?;
        Ok(json!({"ok":true,"site":site,"data":data}))
    }
    pub fn open(&self, app: &AppHandle, path: &str) -> Result<(), String> {
        if !path.starts_with("/token-usage") {
            return Err("无效社区页面。".into());
        }
        let site = self.inner.lock().unwrap().settings.site.clone();
        app.opener()
            .open_url(format!("{site}{path}"), None::<&str>)
            .map_err(|_| "无法打开系统浏览器。".into())
    }
    pub async fn login(&self, app: &AppHandle) -> Result<(), String> {
        let previous = {
            let d = self.inner.lock().unwrap();
            if d.token.is_some() {
                return Err("请先退出当前账号。".into());
            }
            d.pending.clone()
        };
        if let Some(p) = previous {
            return self.open(app, &format!("/token-usage/connect?id={}", p.id));
        }
        let token = format!("club_usage_{}", secret());
        let secret = secret();
        let result=self.request("/api/token-usage/connect",Some(json!({"action":"start","name":"Token 用量助手","token_hash":digest(&token),"poll_hash":digest(&secret)})),None,reqwest::Method::POST).await.map_err(|e|e.message)?;
        let id = result["id"]
            .as_str()
            .filter(|s| s.len() == 36 && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
            .ok_or("连接编号无效。")?
            .to_string();
        let code = result["code"]
            .as_str()
            .filter(|s| s.len() <= 32)
            .ok_or("连接码无效。")?
            .to_string();
        let expires_at = result["expires_at"]
            .as_str()
            .filter(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
            .ok_or("连接有效期无效。")?
            .to_string();
        self.inner.lock().unwrap().pending = Some(Pending {
            id: id.clone(),
            code,
            expires_at,
            token,
            secret,
        });
        self.message("在系统浏览器中核对连接码并确认。同一台电脑重新连接时请选择原设备。");
        self.open(app, &format!("/token-usage/connect?id={id}"))
    }
    pub async fn cancel(&self) -> Result<(), String> {
        let pending = self.inner.lock().unwrap().pending.take();
        if let Some(p) = pending {
            self.request(
                "/api/token-usage/connect",
                Some(json!({"action":"cancel","id":p.id,"secret":p.secret})),
                None,
                reqwest::Method::POST,
            )
            .await
            .map_err(|_| "未能通知服务器取消；连接将在十分钟内过期。")?;
        }
        self.message("已取消连接。");
        Ok(())
    }
    pub fn profile_due(&self) -> bool {
        let d = self.inner.lock().unwrap();
        d.token.is_some()
            && d.last_profile_attempt
                .map_or(true, |t| (chrono::Utc::now() - t).num_seconds() >= 3600)
    }
    pub async fn refresh_profile(&self, app: &AppHandle, force: bool) {
        let (token, site) = {
            let mut d = self.inner.lock().unwrap();
            let Some(token) = d.token.clone() else { return };
            if d.last_profile_attempt.is_some_and(|t| {
                (chrono::Utc::now() - t).num_seconds() < if force { 60 } else { 3600 }
            }) {
                return;
            }
            d.last_profile_attempt = Some(chrono::Utc::now());
            (token, d.settings.site.clone())
        };
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            self.request(
                "/api/token-usage/device",
                None,
                Some(&token),
                reqwest::Method::GET,
            ),
        )
        .await;
        let Ok(Ok(profile)) = result else { return };
        if !profile["nickname"].is_string() || profile.get("avatar_url").is_none() {
            return;
        }
        {
            let mut d = self.inner.lock().unwrap();
            if d.token.as_deref() != Some(token.as_str()) || d.settings.site != site {
                return;
            }
            d.settings.nickname = profile["nickname"]
                .as_str()
                .unwrap_or("社区成员")
                .to_string();
            d.settings.avatar_url =
                model::safe_avatar_url(profile["avatar_url"].as_str().unwrap_or(""));
        }
        let _ = self.save();
        self.emit(app);
    }
    pub async fn poll(&self, app: &AppHandle) -> Result<(), String> {
        let pending = self.inner.lock().unwrap().pending.clone();
        let Some(p) = pending else { return Ok(()) };
        if chrono::DateTime::parse_from_rfc3339(&p.expires_at).map_err(|_| "连接有效期无效。")?
            <= chrono::Utc::now()
        {
            self.inner.lock().unwrap().pending = None;
            self.message("连接已过期，请重新登录。");
            return Ok(());
        }
        let result = self
            .request(
                "/api/token-usage/connect",
                Some(json!({"action":"poll","id":p.id,"secret":p.secret})),
                None,
                reqwest::Method::POST,
            )
            .await
            .map_err(|e| e.message)?;
        match result["state"].as_str() {
            Some("approved") => {
                if let Err(error) = self.save_token(&p.token) {
                    // A denied OS dialog must not be retried by the 3-second poll loop.
                    self.inner.lock().unwrap().pending = None;
                    return Err(error);
                }
                {
                    let mut d = self.inner.lock().unwrap();
                    d.token = Some(p.token);
                    d.credential_pending = false;
                    d.last_profile_attempt = None;
                    d.settings.avatar_url.clear();
                    d.pending = None;
                    d.settings.nickname = result["nickname"].as_str().unwrap_or("社区成员").into();
                    d.settings.enabled = true;
                }
                self.save()?;
                self.message("已连接，正在同步。");
                self.emit(app);
                self.sync(app, true).await?;
            }
            Some("denied" | "expired" | "superseded") => {
                self.inner.lock().unwrap().pending = None;
                self.message("连接已取消或失效，请重新登录。");
            }
            _ => {}
        }
        Ok(())
    }
    pub async fn sync(&self, app: &AppHandle, upload: bool) -> Result<(), String> {
        let (clients, old, token) = {
            let mut d = self.inner.lock().unwrap();
            d.last_attempt = Some(chrono::Utc::now());
            d.detected = collector::detect(&self.home);
            d.upload_error = None;
            (
                d.settings
                    .sources
                    .iter()
                    .filter(|(_, v)| **v)
                    .map(|(k, _)| k.clone())
                    .collect::<Vec<_>>(),
                d.settings.snapshot.clone(),
                d.token.clone(),
            )
        };
        self.busy(true, "reading");
        self.message("正在读取本机记录…");
        self.emit(app);
        let started = std::time::Instant::now();
        crate::applog::info(format!(
            "开始采集 来源=[{}] 上传={} 已登录={}",
            clients.join(","),
            upload,
            token.is_some()
        ));
        let mut snapshot = match collector::collect(
            &self.executable,
            &clients,
            self.fixture_home.as_deref(),
        )
        .await
        {
            Ok(s) => s,
            Err(e) => {
                crate::applog::error(format!(
                    "采集失败 耗时={}ms 来源=[{}] 原因={e}",
                    started.elapsed().as_millis(),
                    clients.join(",")
                ));
                let mut d = self.inner.lock().unwrap();
                for c in clients {
                    d.settings.source_status[&c] =
                        json!({"state":"error","checkedAt":model::now()});
                }
                drop(d);
                let _ = self.save();
                return Err(e);
            }
        };
        // 在这里校验而不是在 collector 内部，才能把出错的来源、日期和字段交给诊断卡片。
        if let Err(issue) = snapshot.validate_detailed() {
            crate::applog::error(format!(
                "采集结果校验失败 来源={:?} 日期={:?} 字段={:?} 原因={}",
                issue.client,
                issue.date,
                issue.field,
                issue.summary()
            ));
            self.inner.lock().unwrap().upload_error = Some(build_read_error(&issue));
            let _ = self.save();
            return Err(issue.summary());
        }
        if clients.iter().any(|c| c == "cursor") {
            crate::cursor_csv::restore(&self.path.with_file_name("cursor.sqlite3"), &mut snapshot)?;
        }
        {
            let mut d = self.inner.lock().unwrap();
            for c in &clients {
                let rows = snapshot.rows.iter().filter(|r| &r.client == c).count();
                d.settings.source_status[c] = json!({"state":if rows>0{"found"}else{"empty"},"rows":rows,"checkedAt":model::now()});
            }
        }
        {
            let d = self.inner.lock().unwrap();
            let per_source = clients
                .iter()
                .map(|c| {
                    let rows = d.settings.source_status[c]["rows"].as_u64().unwrap_or(0);
                    format!("{c}={rows}")
                })
                .collect::<Vec<_>>()
                .join(" ");
            crate::applog::info(format!(
                "采集完成 耗时={}ms 总行数={} 各来源行数: {per_source}",
                started.elapsed().as_millis(),
                snapshot.rows.len()
            ));
        }
        if let Err(e) = collector::guard_snapshot(old.as_ref(), &snapshot, &clients) {
            crate::applog::warn(format!("快照保护拦截，未覆盖旧数据：{e}"));
            let _ = self.save();
            return Err(e);
        }
        {
            let mut d = self.inner.lock().unwrap();
            d.settings.snapshot = Some(snapshot.clone());
            d.settings.last_collected_at = Some(model::now());
            d.settings.pending_upload = true;
            d.settings.sources_changed = false;
        }
        self.save()?;
        self.emit(app);
        if !upload || token.is_none() {
            crate::applog::info("本机统计已保存，跳过上传");
            self.message("本机统计已更新；尚未上传社区。");
            return Ok(());
        }
        self.busy(true, "uploading");
        self.message("本机统计已保存，正在上传社区…");
        self.emit(app);
        // 只上传本机目录与服务端都支持的来源；其余留在本机，避免整包被服务端拒绝。
        let server_clients = self.upload_capabilities().await;
        let allowed = model::upload_clients(server_clients.as_deref());
        let upload = snapshot.for_upload(&allowed);
        let omitted = snapshot.upload_omitted_clients(&allowed);
        if !omitted.unsupported.is_empty() {
            crate::applog::info(format!(
                "服务端暂不支持的来源仅在本机统计: {}",
                omitted.unsupported.join(",")
            ));
        }
        // 即使过滤后没有可上传的记录也照常提交：服务端按设备整份替换，空快照才能清掉此前上传的数据。
        match self
            .request(
                "/api/token-usage/sync",
                Some(serde_json::to_value(&upload).map_err(|_| "统计格式无效。")?),
                token.as_deref(),
                reqwest::Method::POST,
            )
            .await
        {
            Ok(result) if result["ok"] == true => {
                crate::applog::info("上传成功");
                let mut d = self.inner.lock().unwrap();
                d.settings.last_synced_at = Some(model::now());
                d.settings.pending_upload = false;
                d.upload_error = None;
                drop(d);
                self.save()
                    .map_err(|_| "社区已接收统计，但本机上传状态未保存。")?;
                self.message(format!(
                    "读取与上传均已完成。{}",
                    model::upload_note(&omitted)
                ));
                Ok(())
            }
            Ok(_) => {
                crate::applog::warn("上传未获服务端确认(ok!=true)");
                let err = ApiError {
                    status: 200,
                    message: "社区尚未确认接收，请稍后重试。".into(),
                    code: Some("UNCONFIRMED_SYNC".into()),
                    ..Default::default()
                };
                self.inner.lock().unwrap().upload_error = Some(build_upload_error(&err, &upload));
                Err("本机统计已保存，社区尚未确认接收，请稍后重试。".into())
            }
            Err(e) => {
                crate::applog::error(format!(
                    "上传失败 状态={} 代码={:?} 请求ID={:?} 来源={:?} 日期={:?} 字段={:?} 原因={}",
                    e.status, e.code, e.request_id, e.client, e.date, e.field, e.message
                ));
                if e.status == 401 {
                    let mut d = self.inner.lock().unwrap();
                    d.settings.enabled = false;
                    d.upload_error = None;
                    drop(d);
                    self.save()?;
                    Err("社区连接已失效，已暂停上传。请退出账号后重新登录；本机统计已保留。".into())
                } else {
                    if e.code.as_deref() == Some("unsupported_source") {
                        // 支持列表可能已过期：下次同步重新拉取，再按最新列表过滤。
                        self.inner.lock().unwrap().capabilities = None;
                    }
                    let detail = build_upload_error(&e, &upload);
                    self.inner.lock().unwrap().upload_error = Some(detail);
                    Err(format!("本机统计已保存，上传未完成：{}", e.message))
                }
            }
        }
    }
    pub fn import_cursor(&self, value: &Value) -> Result<(), String> {
        let content = value.as_str().ok_or("请选择 Cursor 用量 CSV。")?;
        let mut snapshot = self
            .inner
            .lock()
            .unwrap()
            .settings
            .snapshot
            .clone()
            .unwrap_or_else(|| model::Snapshot {
                version: 1,
                collector: "club-usage@1".into(),
                captured_at: model::now(),
                rows: Vec::new(),
                hours: Vec::new(),
            });
        let first = model::first();
        snapshot.rows.retain(|r| r.date >= first);
        snapshot.prune_stale_hours();
        snapshot.captured_at = model::now();
        let message = crate::cursor_csv::import(
            &self.path.with_file_name("cursor.sqlite3"),
            content,
            &mut snapshot,
        )?;
        let rows = snapshot
            .rows
            .iter()
            .filter(|r| r.client == "cursor")
            .count();
        {
            let mut d = self.inner.lock().unwrap();
            d.settings.sources.insert("cursor".into(), true);
            d.settings.source_status["cursor"] =
                json!({"state":"found","rows":rows,"checkedAt":snapshot.captured_at});
            d.settings.last_collected_at = Some(snapshot.captured_at.clone());
            d.settings.snapshot = Some(snapshot);
            d.settings.pending_upload = true;
        }
        self.save()?;
        self.message(message);
        Ok(())
    }
    pub fn source(&self, value: Value) -> Result<(), String> {
        let client = value["client"]
            .as_str()
            .filter(|s| CLIENTS.contains(s))
            .ok_or("无效统计来源。")?;
        let enabled = value["enabled"].as_bool().ok_or("无效来源开关。")?;
        {
            let mut d = self.inner.lock().unwrap();
            let mut next = d.settings.sources.clone();
            next.insert(client.into(), enabled);
            if !next.values().any(|v| *v) {
                return Err("请至少保留一个来源；停止上传请暂停自动同步。".into());
            }
            d.settings.sources = next;
            d.settings.sources_changed = true;
        }
        self.save()?;
        self.message("来源设置已保存，下次成功读取和同步后生效。");
        Ok(())
    }
    pub fn set_theme(&self, value: Value) -> Result<(), String> {
        let theme = model::validate_theme(value.as_str().ok_or("无效的外观主题设置。")?)?;
        let _write = self.settings_write.lock().unwrap();
        let mut settings = self.inner.lock().unwrap().settings.clone();
        settings.theme = theme.clone();
        self.write_settings(settings)?;
        self.inner.lock().unwrap().settings.theme = theme;
        Ok(())
    }
    pub fn current_theme(&self) -> String {
        self.inner.lock().unwrap().settings.theme.clone()
    }
    pub fn site(&self, value: Value) -> Result<(), String> {
        let site = model::validate_site(value.as_str().ok_or("无效社区地址。")?)?;
        {
            let mut d = self.inner.lock().unwrap();
            if d.token.is_some() || d.pending.is_some() || d.credential_pending {
                return Err("请先退出或取消连接，再修改社区地址。".into());
            }
            d.settings.site = site;
            d.settings.last_synced_at = None;
            d.settings.pending_upload = d.settings.snapshot.is_some();
        }
        self.save()
    }
    pub async fn disconnect(&self) -> Result<(), String> {
        let token = {
            let mut d = self.inner.lock().unwrap();
            d.settings.enabled = false;
            d.token.clone()
        };
        self.save()?;
        if let Some(token) = token {
            match self
                .request(
                    "/api/token-usage/device",
                    None,
                    Some(&token),
                    reqwest::Method::DELETE,
                )
                .await
            {
                Ok(_) => {}
                Err(e) if e.status == 401 => {}
                Err(_) => return Err("已暂停同步，暂时无法撤销社区连接，请联网后重试退出。".into()),
            }
            self.delete_token()?;
            {
                let mut d = self.inner.lock().unwrap();
                d.token = None;
                d.settings.nickname.clear();
                d.settings.avatar_url.clear();
                d.settings.last_synced_at = None;
                d.settings.pending_upload = d.settings.snapshot.is_some();
                d.upload_error = None;
            }
            self.save()?;
        }
        self.message("已退出账号，本机统计保留。");
        Ok(())
    }
    pub fn pause(&self) -> Result<bool, String> {
        let enabled = {
            let mut d = self.inner.lock().unwrap();
            d.settings.enabled = !d.settings.enabled;
            d.settings.enabled
        };
        self.save()?;
        self.message(if enabled {
            "已恢复自动同步。"
        } else {
            "自动同步已暂停。"
        });
        Ok(enabled)
    }
    pub fn has_pending(&self) -> bool {
        self.inner.lock().unwrap().pending.is_some()
    }
    pub fn due(&self) -> bool {
        let d = self.inner.lock().unwrap();
        let elapsed = d
            .last_attempt
            .map(|t| (chrono::Utc::now() - t).num_seconds() >= 3600)
            .unwrap_or(true);
        let since = d
            .settings
            .last_synced_at
            .as_deref()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| (chrono::Utc::now() - t.with_timezone(&chrono::Utc)).num_seconds() >= 3600)
            .unwrap_or(true);
        d.token.is_some() && d.settings.enabled && elapsed && since
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    #[test]
    fn credential_manager_roundtrip() {
        let service = format!("aiclub-ci-test-{}", std::process::id());
        let entry = keyring::Entry::new(&service, "fixture").unwrap();
        entry.set_password("test-only-not-a-real-token").unwrap();
        let read = entry.get_password();
        entry.delete_credential().unwrap();
        assert_eq!(read.unwrap(), "test-only-not-a-real-token");
        assert!(matches!(entry.get_password(), Err(keyring::Error::NoEntry)));
    }
}

#[cfg(test)]
mod theme_tests {
    use super::*;

    fn test_store(path: PathBuf) -> Store {
        let client = reqwest::Client::new();
        Store {
            inner: Mutex::new(Data {
                settings: Settings::default(),
                token: None,
                credential_pending: false,
                pending: None,
                busy: false,
                stage: "idle".into(),
                message: String::new(),
                upload_error: None,
                detected: Value::Null,
                last_attempt: None,
                last_profile_attempt: None,
                capabilities: None,
            }),
            operation: tokio::sync::Mutex::new(()),
            settings_write: Mutex::new(()),
            path,
            home: PathBuf::new(),
            executable: PathBuf::new(),
            fixture_home: None,
            service: String::new(),
            direct: client.clone(),
            client,
        }
    }

    #[test]
    fn theme_save_failure_keeps_the_previous_theme() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let store = test_store(path.clone());
        store.set_theme(json!("light")).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();

        assert!(store.set_theme(json!("dark")).is_err());
        assert_eq!(store.current_theme(), "light");

        std::fs::remove_dir(&path).unwrap();
        store.save().unwrap();
        let saved: Settings = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(saved.theme, "light");
    }

    #[test]
    fn theme_and_usage_saves_preserve_both_updates() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let store = test_store(path.clone());
        let start = std::sync::Barrier::new(2);

        std::thread::scope(|scope| {
            scope.spawn(|| {
                start.wait();
                store.set_theme(json!("dark")).unwrap();
            });
            start.wait();
            store.inner.lock().unwrap().settings.pending_upload = true;
            store.save().unwrap();
        });
        let saved: Settings = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(saved.theme, "dark");
        assert!(saved.pending_upload);
    }
}
