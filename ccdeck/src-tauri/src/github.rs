//! GitHub as the directory of one person's devices.
//!
//! Signing in (OAuth device flow, so no secret ships with the app) lets every
//! device of the account write its id into one private gist and read the
//! others'. That replaces copying device codes around; it does not replace
//! trust. Anything that can write the gist can add a device to it, so a host
//! still asks its user before a device from the list connects for the first
//! time.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The CCDeck OAuth App. A client id is public by design.
const CLIENT_ID: &str = "Ov23liSwuEqJq5MrG4Qi";
/// The one permission asked for: the device list lives in a gist.
const SCOPE: &str = "gist";
const GIST_FILE: &str = "ccdeck-devices.json";
const GIST_DESCRIPTION: &str = "CCDeck devices";
const API: &str = "https://api.github.com";

/// Gists looked through for the device list before one is created.
const GIST_PAGES: u32 = 3;
/// A device that has not been seen for this long is dropped from the list.
const STALE_MS: u64 = 90 * 24 * 60 * 60 * 1000;

/// What the user enters at GitHub to approve the sign-in.
#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct LoginCode {
    #[serde(skip_serializing)]
    pub device_code: String,
    #[serde(rename(serialize = "userCode"))]
    pub user_code: String,
    #[serde(rename(serialize = "verificationUri"))]
    pub verification_uri: String,
    /// Seconds to wait between polls.
    #[serde(skip_serializing)]
    pub interval: u64,
    /// Seconds until the code stops working.
    #[serde(skip_serializing)]
    pub expires_in: u64,
}

pub enum Poll {
    /// The user has not approved yet.
    Pending,
    /// As `Pending`, and the polls must come further apart.
    SlowDown,
    Token(String),
}

/// One device in the account's list.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub name: String,
    /// It accepts connections, so it is worth offering to connect to.
    #[serde(default)]
    pub host: bool,
    #[serde(default)]
    pub seen_ms: u64,
}

#[derive(Serialize, Deserialize, Default)]
struct List {
    devices: Vec<Entry>,
}

#[derive(Clone)]
pub struct Client(reqwest::Client);

impl Client {
    pub fn new() -> Result<Self, String> {
        crate::net::client().map(Self)
    }

    async fn json(request: reqwest::RequestBuilder) -> Result<Value, String> {
        let response = request
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|_| "无法访问GitHub。检查网络后重试")?;
        let status = response.status();
        let body: Value = response.json().await.unwrap_or(Value::Null);
        if status.as_u16() == 401 {
            return Err("GitHub登录已失效。重新登录".to_string());
        }
        if !status.is_success() {
            let detail = body["message"].as_str().unwrap_or_default();
            return Err(format!("GitHub请求失败（{}）{detail}", status.as_u16()));
        }
        Ok(body)
    }

    /// Starts a sign-in: GitHub hands out a code for the user to enter.
    pub async fn start_login(&self) -> Result<LoginCode, String> {
        let request = self
            .0
            .post("https://github.com/login/device/code")
            .form(&[("client_id", CLIENT_ID), ("scope", SCOPE)]);
        serde_json::from_value(Self::json(request).await?).map_err(|e| e.to_string())
    }

    /// Asks whether the user has approved the sign-in yet.
    pub async fn poll_login(&self, code: &LoginCode) -> Result<Poll, String> {
        let request = self
            .0
            .post("https://github.com/login/oauth/access_token")
            .form(&[
                ("client_id", CLIENT_ID),
                ("device_code", code.device_code.as_str()),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ]);
        let body = Self::json(request).await?;
        if let Some(token) = body["access_token"].as_str() {
            return Ok(Poll::Token(token.to_string()));
        }
        match body["error"].as_str() {
            Some("authorization_pending") => Ok(Poll::Pending),
            Some("slow_down") => Ok(Poll::SlowDown),
            Some("access_denied") => Err("已在GitHub上取消登录".to_string()),
            Some("expired_token") => Err("登录代码已过期。重新登录".to_string()),
            other => Err(format!("GitHub登录失败：{}", other.unwrap_or("未知错误"))),
        }
    }

    /// The account name the token belongs to.
    pub async fn login_name(&self, token: &str) -> Result<String, String> {
        let user = Self::json(self.0.get(format!("{API}/user")).bearer_auth(token)).await?;
        user["login"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| "GitHub未返回账号名".to_string())
    }

    /// Id of the gist that holds the device list, if the account has one.
    async fn find_gist(&self, token: &str) -> Result<Option<String>, String> {
        for page in 1..=GIST_PAGES {
            let url = format!("{API}/gists?per_page=100&page={page}");
            let gists = Self::json(self.0.get(url).bearer_auth(token)).await?;
            let gists = gists.as_array().cloned().unwrap_or_default();
            let found = gists
                .iter()
                .find(|gist| gist["files"].get(GIST_FILE).is_some())
                .and_then(|gist| gist["id"].as_str());
            if let Some(id) = found {
                return Ok(Some(id.to_string()));
            }
            if gists.len() < 100 {
                break;
            }
        }
        Ok(None)
    }

    async fn read_list(&self, token: &str, gist: &str) -> Result<List, String> {
        let url = format!("{API}/gists/{gist}");
        let body = Self::json(self.0.get(url).bearer_auth(token)).await?;
        let content = body["files"][GIST_FILE]["content"].as_str().unwrap_or("{}");
        // A list someone edited into nonsense is started over rather than fatal.
        Ok(serde_json::from_str(content).unwrap_or_default())
    }

    async fn write_list(
        &self,
        token: &str,
        gist: Option<&str>,
        list: &List,
    ) -> Result<String, String> {
        let content = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
        let files = json!({ GIST_FILE: { "content": content } });
        let request = match gist {
            Some(id) => self
                .0
                .patch(format!("{API}/gists/{id}"))
                .json(&json!({ "files": files })),
            None => self.0.post(format!("{API}/gists")).json(&json!({
                "description": GIST_DESCRIPTION,
                "public": false,
                "files": files,
            })),
        };
        let body = Self::json(request.bearer_auth(token)).await?;
        body["id"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| "GitHub未返回设备列表".to_string())
    }

    /// Brings the account's device list up to date with this device and
    /// returns the gist's id and the other devices in it. With `me` absent
    /// this device is taken off the list instead (`id` names it).
    pub async fn sync(
        &self,
        token: &str,
        gist: Option<String>,
        id: &str,
        me: Option<Entry>,
    ) -> Result<(Option<String>, Vec<Entry>), String> {
        let gist = match gist {
            Some(gist) => Some(gist),
            None => self.find_gist(token).await?,
        };
        let mut list = match &gist {
            Some(gist) => self.read_list(token, gist).await?,
            None => List::default(),
        };
        let mut before = list.devices.clone();
        before.sort_by(|a, b| a.id.cmp(&b.id));
        let now = me.as_ref().map_or(0, |me| me.seen_ms);
        list.devices
            .retain(|d| d.id != id && (now == 0 || now.saturating_sub(d.seen_ms) < STALE_MS));
        let others = list.devices.clone();
        if let Some(mut me) = me {
            // Rewriting the gist on every start just to move a timestamp is
            // noise; a day's precision is plenty for dropping stale devices.
            const DAY_MS: u64 = 24 * 60 * 60 * 1000;
            me.seen_ms -= me.seen_ms % DAY_MS;
            list.devices.push(me);
        }
        list.devices.sort_by(|a, b| a.id.cmp(&b.id));
        if before == list.devices || (gist.is_none() && list.devices.is_empty()) {
            return Ok((gist, others));
        }
        let gist = self.write_list(token, gist.as_deref(), &list).await?;
        Ok((Some(gist), others))
    }
}
