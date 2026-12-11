//! The micuapi relay (micuapi.ai, a new-api site): signing in and watching the
//! account's balance.
//!
//! The site signs people in with GitHub OAuth, then hands out an httpOnly
//! `session` cookie; every request also needs the account's numeric id in
//! `New-Api-User`. Signing in here opens the site's own GitHub authorization
//! page in a browser window; the redirect back to the site is caught before
//! the page loads, and the code is exchanged here so the cookie is ours.
//!
//! A phone cannot catch that redirect, so there signing in by an access token
//! made on the site is offered as well; the site accepts it as a bearer token.

use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(desktop)]
use tauri::Manager;
use tauri::{AppHandle, Emitter};

use crate::net;

const CONFIG_FILE: &str = "micu.json";
const DEFAULT_BASE: &str = "https://www.micuapi.ai";
/// The site counts quota in units of 1/500000 CNY.
const DEFAULT_UNIT: f64 = 500_000.0;
/// How often the balance is read again while signed in.
#[cfg(desktop)]
const POLL: Duration = Duration::from_secs(300);
#[cfg(desktop)]
const LOGIN_WINDOW: &str = "micu-login";

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
struct Snapshot {
    /// Remaining balance in the site's currency.
    quota: f64,
    used: f64,
    requests: u64,
    at_ms: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Config {
    base: String,
    /// Value of the site's httpOnly `session` cookie.
    session: String,
    /// The account's numeric id, sent as `New-Api-User`.
    uid: String,
    /// An access token made on the site; used instead of the cookie where the
    /// cookie cannot be captured.
    token: String,
    name: String,
    /// Quota units per currency unit, as the site reports it.
    unit: f64,
    currency: String,
    /// Tell the user when the balance falls below this; zero means never.
    alert_below: f64,
    last: Option<Snapshot>,
    error: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            base: DEFAULT_BASE.to_string(),
            session: String::new(),
            uid: String::new(),
            token: String::new(),
            name: String::new(),
            unit: DEFAULT_UNIT,
            currency: "CNY".to_string(),
            alert_below: 0.0,
            last: None,
            error: None,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    base: String,
    logged_in: bool,
    name: String,
    currency: String,
    /// Remaining balance in `currency`; zero until the first reading.
    quota: f64,
    used: f64,
    requests: u64,
    /// When the last reading was taken, in ms since the epoch.
    fetched_ms: u64,
    alert_below: f64,
    error: Option<String>,
    /// Signing in is by access token here, because the browser's cookie cannot
    /// be picked up on this platform.
    token_login: bool,
}

/// What signing in needs from the window: a page to open in the browser, and
/// whether an access token has to be pasted afterwards.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginStart {
    url: Option<String>,
    token: bool,
}

struct Inner {
    app: AppHandle,
    dir: PathBuf,
    config: Mutex<Config>,
    http: OnceLock<Option<reqwest::Client>>,
    /// The state of a sign-in in progress and the cookie that carries it: the
    /// site checks the state against its own session, not against a value we
    /// keep, so the cookie from `/api/oauth/state` must go with the exchange.
    login_state: Mutex<Option<(String, String)>>,
    /// The low-balance notice was shown and the balance has not recovered yet.
    alerted: AtomicBool,
}

#[derive(Clone)]
pub struct Micu(Arc<Inner>);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn number(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

impl Micu {
    /// Loads the saved account from `dir`.
    pub fn new(app: &AppHandle, dir: PathBuf) -> Self {
        let mut config: Config = fs::read_to_string(dir.join(CONFIG_FILE))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        if config.base.trim().is_empty() {
            config.base = DEFAULT_BASE.to_string();
        }
        if config.unit <= 0.0 {
            config.unit = DEFAULT_UNIT;
        }
        if config.currency.is_empty() {
            config.currency = "CNY".to_string();
        }
        // A test run points the app at a local stand-in for the site.
        if let Some(base) = std::env::var_os("CCDECK_MICU_BASE").filter(|b| !b.is_empty()) {
            config.base = base.to_string_lossy().trim_end_matches('/').to_string();
        }
        Self(Arc::new(Inner {
            app: app.clone(),
            dir,
            config: Mutex::new(config),
            http: OnceLock::new(),
            login_state: Mutex::new(None),
            alerted: AtomicBool::new(false),
        }))
    }

    fn save(&self) {
        let text = serde_json::to_string_pretty(&*self.0.config.lock().unwrap());
        if let Ok(text) = text {
            let _ = fs::create_dir_all(&self.0.dir);
            let _ = fs::write(self.0.dir.join(CONFIG_FILE), text);
        }
    }

    fn changed(&self) {
        let _ = self.0.app.emit("micu:changed", Value::Null);
    }

    fn http(&self) -> Result<reqwest::Client, String> {
        self.0
            .http
            .get_or_init(|| net::client().ok())
            .clone()
            .ok_or_else(|| "无法建立网络连接".to_string())
    }

    fn base(&self) -> String {
        self.0
            .config
            .lock()
            .unwrap()
            .base
            .trim_end_matches('/')
            .to_string()
    }

    pub fn status(&self) -> Status {
        let config = self.0.config.lock().unwrap();
        let last = config.last.clone().unwrap_or_default();
        Status {
            base: config.base.clone(),
            logged_in: !config.session.is_empty() || !config.token.is_empty(),
            name: config.name.clone(),
            currency: config.currency.clone(),
            quota: last.quota,
            used: last.used,
            requests: last.requests,
            fetched_ms: last.at_ms,
            alert_below: config.alert_below,
            error: config.error.clone(),
            token_login: cfg!(mobile),
        }
    }

    fn set_error(&self, error: Option<String>) {
        self.0.config.lock().unwrap().error = error;
        self.save();
        self.changed();
    }

    /// Adds whichever credential the site accepts to a request.
    fn authorized(&self, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let config = self.0.config.lock().unwrap();
        if !config.token.is_empty() {
            request.bearer_auth(config.token.clone())
        } else {
            request
                .header("Cookie", format!("session={}", config.session))
                .header("New-Api-User", config.uid.clone())
        }
    }

    async fn get_json(&self, path: &str) -> Result<Value, String> {
        let response = self
            .http()?
            .get(format!("{}{path}", self.base()))
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|_| "无法访问micuapi。检查网络后重试".to_string())?;
        Self::body(response).await
    }

    async fn body(response: reqwest::Response) -> Result<Value, String> {
        let status = response.status();
        let body: Value = response.json().await.unwrap_or(Value::Null);
        if status.as_u16() == 401 {
            return Err("登录已失效。重新登录".to_string());
        }
        if !status.is_success() {
            let detail = body["message"].as_str().unwrap_or_default();
            return Err(format!("micuapi请求失败（{}）{detail}", status.as_u16()));
        }
        if body["success"] == false {
            let detail = body["message"].as_str().unwrap_or("请求失败");
            // The site answers a rejected access token with 200 and this message.
            if detail.contains("invalid access token") {
                return Err("访问令牌无效。在个人设置中创建系统访问令牌后重试".to_string());
            }
            return Err(detail.to_string());
        }
        Ok(body)
    }

    /// Reads the site's settings: quota unit, currency, GitHub client id.
    async fn site(&self) -> Result<Value, String> {
        let body = self.get_json("/api/status").await?;
        Ok(body["data"].clone())
    }

    /// Reads the balance now. Returns the fresh status.
    pub async fn refresh(&self) -> Result<Status, String> {
        if !self.status().logged_in {
            return Err("未登录".to_string());
        }
        let result = self.fetch().await;
        match &result {
            Ok(_) => self.set_error(None),
            Err(error) => {
                // A credential the site no longer accepts is of no further use.
                if error.contains("登录已失效") {
                    let mut config = self.0.config.lock().unwrap();
                    config.session.clear();
                    config.token.clear();
                }
                self.set_error(Some(error.clone()));
            }
        }
        result.map(|_| self.status())
    }

    async fn fetch(&self) -> Result<Snapshot, String> {
        let body = self
            .authorized(self.http()?.get(format!("{}/api/user/self", self.base())))
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|_| "无法访问micuapi。检查网络后重试".to_string())?;
        let body = Self::body(body).await?;
        let data = &body["data"];
        let user = if data["quota"].is_number() {
            data.clone()
        } else {
            data["data"].clone()
        };

        // The unit and currency come from the site rather than from memory.
        let site = self.site().await.unwrap_or(Value::Null);
        let unit = site["quota_per_unit"].as_f64().filter(|u| *u > 0.0);
        let currency = site["quota_display_type"]
            .as_str()
            .filter(|c| !c.is_empty())
            .map(str::to_string);

        let snapshot = {
            let mut config = self.0.config.lock().unwrap();
            if let Some(unit) = unit {
                config.unit = unit;
            }
            if let Some(currency) = currency {
                config.currency = currency;
            }
            let unit = config.unit;
            let quota = number(&user, "quota") / unit;
            let used = number(&user, "used_quota") / unit;
            let requests = user["request_count"].as_u64().unwrap_or(0);
            if let Some(name) = user["display_name"].as_str().filter(|n| !n.is_empty()) {
                config.name = name.to_string();
            }
            let snapshot = Snapshot {
                quota,
                used,
                requests,
                at_ms: now_ms(),
            };
            config.last = Some(snapshot.clone());
            snapshot
        };
        self.save();
        self.changed();
        self.check_alert(snapshot.quota);
        Ok(snapshot)
    }

    /// Tells the user once when the balance falls below the threshold, and
    /// arms again once it is back above it.
    fn check_alert(&self, quota: f64) {
        let below = self.0.config.lock().unwrap().alert_below;
        if below <= 0.0 || quota >= below {
            self.0.alerted.store(false, Ordering::SeqCst);
            return;
        }
        if self.0.alerted.swap(true, Ordering::SeqCst) {
            return;
        }
        let currency = self.0.config.lock().unwrap().currency.clone();
        let body = format!("余额{currency} {quota:.2}，低于提醒值{currency} {below:.2}");
        {
            use tauri_plugin_notification::NotificationExt;
            let _ = self
                .0
                .app
                .notification()
                .builder()
                .title("micuapi 余额不足")
                .body(body)
                .show();
        }
        let _ = self.0.app.emit(
            "micu:alert",
            serde_json::json!({ "quota": quota, "below": below }),
        );
    }

    /// Starts signing in: the site's GitHub authorization page, in a window.
    pub async fn login_start(&self) -> Result<LoginStart, String> {
        let site = self.site().await?;
        let client_id = site["github_client_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "该站点未开启GitHub登录".to_string())?;
        // The site's own quota unit is saved now, so the first reading is exact.
        {
            let mut config = self.0.config.lock().unwrap();
            if let Some(unit) = site["quota_per_unit"].as_f64().filter(|u| *u > 0.0) {
                config.unit = unit;
            }
            if let Some(currency) = site["quota_display_type"]
                .as_str()
                .filter(|c| !c.is_empty())
            {
                config.currency = currency.to_string();
            }
        }
        self.save();

        let response = self
            .http()?
            .get(format!("{}/api/oauth/state", self.base()))
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|_| "无法访问micuapi。检查网络后重试".to_string())?;
        // The state lives in this cookie on the site's side; without it the
        // exchange is refused with 403 "state parameter is empty or mismatched".
        let cookie = Self::session_cookie(&response);
        let body = Self::body(response).await?;
        let state = body["data"].as_str().unwrap_or_default().to_string();
        let Some(cookie) = cookie.filter(|_| !state.is_empty()) else {
            return Err("无法取得登录状态。重试".to_string());
        };
        *self.0.login_state.lock().unwrap() = Some((state.clone(), cookie));

        let url = self.authorize_url(client_id, &state);
        self.set_error(None);

        #[cfg(desktop)]
        {
            self.open_login_window(url)?;
            Ok(LoginStart {
                url: None,
                token: false,
            })
        }
        #[cfg(mobile)]
        {
            Ok(LoginStart {
                url: Some(url),
                token: true,
            })
        }
    }

    fn authorize_url(&self, client_id: &str, state: &str) -> String {
        // A test run replaces GitHub with a stand-in that redirects straight back.
        #[cfg(debug_assertions)]
        if let Some(url) = std::env::var_os("CCDECK_MICU_AUTHORIZE").filter(|u| !u.is_empty()) {
            return url.to_string_lossy().replace("{state}", state);
        }
        format!(
            "https://github.com/login/oauth/authorize?client_id={client_id}&state={state}&scope=user:email"
        )
    }

    #[cfg(desktop)]
    fn open_login_window(&self, url: String) -> Result<(), String> {
        let url = tauri::Url::parse(&url).map_err(|_| "登录地址无效".to_string())?;
        if let Some(window) = self.0.app.get_webview_window(LOGIN_WINDOW) {
            let _ = window.close();
        }
        let micu = self.clone();
        let base = self.base();
        tauri::WebviewWindowBuilder::new(
            &self.0.app,
            LOGIN_WINDOW,
            tauri::WebviewUrl::External(url),
        )
        .title("登录 micuapi")
        .inner_size(520.0, 760.0)
        .center()
        .on_navigation(move |url| {
            // The site's callback is caught before its page runs: the code is
            // exchanged here, so the session cookie ends up with this app.
            let callback = format!("{base}/oauth/github");
            if url.as_str().starts_with(&callback) {
                let code = url
                    .query_pairs()
                    .find(|(key, _)| key == "code")
                    .map(|(_, value)| value.to_string());
                let state = url
                    .query_pairs()
                    .find(|(key, _)| key == "state")
                    .map(|(_, value)| value.to_string());
                let micu = micu.clone();
                tauri::async_runtime::spawn(async move {
                    micu.finish_login(code, state).await;
                    if let Some(window) = micu.0.app.get_webview_window(LOGIN_WINDOW) {
                        let _ = window.close();
                    }
                });
                return false;
            }
            true
        })
        .build()
        .map(|_| ())
        .map_err(|e| format!("无法打开登录窗口：{e}"))
    }

    /// Exchanges the authorization code for a session and reads the balance.
    async fn finish_login(&self, code: Option<String>, state: Option<String>) {
        let expected = self.0.login_state.lock().unwrap().take();
        let Some((expected_state, cookie)) = expected else {
            self.set_error(Some("登录状态不符。重新登录".to_string()));
            return;
        };
        let Some(state) = state.filter(|s| *s == expected_state) else {
            self.set_error(Some("登录状态不符。重新登录".to_string()));
            return;
        };
        let Some(code) = code.filter(|c| !c.is_empty()) else {
            self.set_error(Some("登录已取消".to_string()));
            return;
        };
        match self.exchange(&code, &state, &cookie).await {
            Ok(()) => {
                let _ = self.refresh().await;
            }
            Err(error) => self.set_error(Some(error)),
        }
    }

    async fn exchange(&self, code: &str, state: &str, cookie: &str) -> Result<(), String> {
        let mut url = reqwest::Url::parse(&format!("{}/api/oauth/github", self.base()))
            .map_err(|e| e.to_string())?;
        url.query_pairs_mut()
            .append_pair("code", code)
            .append_pair("state", state);
        let response = self
            .http()?
            .get(url)
            .header("Accept", "application/json")
            .header("Cookie", format!("session={cookie}"))
            .send()
            .await
            .map_err(|_| "无法访问micuapi。检查网络后重试".to_string())?;
        let session = Self::session_cookie(&response);
        let body = Self::body(response).await?;
        let user = if body["data"]["id"].is_number() {
            body["data"].clone()
        } else {
            body["data"]["data"].clone()
        };
        let uid = user["id"]
            .as_u64()
            .map(|id| id.to_string())
            .ok_or_else(|| body["message"].as_str().unwrap_or("登录失败").to_string())?;
        let session = session.ok_or_else(|| "登录未返回会话".to_string())?;
        {
            let mut config = self.0.config.lock().unwrap();
            config.session = session;
            config.uid = uid;
            config.token.clear();
            if let Some(name) = user["display_name"].as_str().filter(|n| !n.is_empty()) {
                config.name = name.to_string();
            }
        }
        self.save();
        Ok(())
    }

    fn session_cookie(response: &reqwest::Response) -> Option<String> {
        response
            .headers()
            .get_all("set-cookie")
            .iter()
            .filter_map(|value| value.to_str().ok())
            .find_map(|cookie| {
                let (pair, _) = cookie.split_once(';')?;
                let (name, value) = pair.split_once('=')?;
                (name.trim() == "session" && !value.is_empty()).then(|| value.to_string())
            })
    }

    /// Signs in with an access token made on the site, and checks it at once.
    pub async fn set_token(&self, token: String) -> Result<Status, String> {
        let token = token.trim().to_string();
        if token.is_empty() {
            return Err("访问令牌为空".to_string());
        }
        {
            let mut config = self.0.config.lock().unwrap();
            config.token = token;
            config.session.clear();
            config.uid.clear();
        }
        let result = self.refresh().await;
        if result.is_err() {
            let mut config = self.0.config.lock().unwrap();
            config.token.clear();
            drop(config);
            self.save();
        }
        self.changed();
        result.map(|_| self.status())
    }

    pub fn logout(&self) {
        {
            let mut config = self.0.config.lock().unwrap();
            config.session.clear();
            config.token.clear();
            config.uid.clear();
            config.name.clear();
            config.last = None;
            config.error = None;
        }
        self.0.alerted.store(false, Ordering::SeqCst);
        self.save();
        self.changed();
    }

    pub fn set_alert(&self, below: f64) {
        let below = if below.is_finite() && below > 0.0 {
            below
        } else {
            0.0
        };
        self.0.config.lock().unwrap().alert_below = below;
        self.0.alerted.store(false, Ordering::SeqCst);
        self.save();
        self.changed();
    }

    /// Reads the balance again every few minutes, for good.
    #[cfg(desktop)]
    pub fn start_monitor(&self) {
        let micu = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(POLL).await;
                if micu.status().logged_in {
                    let _ = micu.refresh().await;
                }
            }
        });
    }
}

#[tauri::command]
pub fn micu_status(micu: tauri::State<'_, Micu>) -> Status {
    micu.status()
}

#[tauri::command]
pub async fn micu_login(micu: tauri::State<'_, Micu>) -> Result<LoginStart, String> {
    micu.login_start().await
}

#[tauri::command]
pub async fn micu_set_token(micu: tauri::State<'_, Micu>, token: String) -> Result<Status, String> {
    micu.set_token(token).await
}

#[tauri::command]
pub async fn micu_refresh(micu: tauri::State<'_, Micu>) -> Result<Status, String> {
    micu.refresh().await
}

#[tauri::command]
pub fn micu_logout(micu: tauri::State<'_, Micu>) {
    micu.logout();
}

#[tauri::command]
pub fn micu_set_alert(micu: tauri::State<'_, Micu>, below: f64) {
    micu.set_alert(below);
}
