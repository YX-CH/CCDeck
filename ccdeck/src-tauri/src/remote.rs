//! Remote connection between two CCDeck instances over iroh.
//!
//! One instance is the host: it runs the `claude` processes. The other is the
//! client: its window drives them. The client sends the same commands its own
//! window would invoke locally, and receives the same events, so the protocol
//! code in TypeScript is identical in both cases.
//!
//! Devices are addressed by public key. iroh finds a path between them (direct
//! when hole punching succeeds, through a relay otherwise) and encrypts it end
//! to end; the relay sees neither the commands nor the output.
//!
//! A host serves only devices it has been paired with. Pairing is opened on
//! the host, for a few minutes at a time, and every new device is confirmed
//! there by the user. Knowing a host's id is not enough to reach it.
//!
//! This module knows nothing about `claude`: what a command does is up to the
//! [`Backend`], which keeps it testable without the app.

use std::{
    collections::{HashMap, VecDeque},
    fs,
    net::SocketAddr,
    path::PathBuf,
    str::FromStr,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
    time::{SystemTime, UNIX_EPOCH},
};

use iroh::{
    endpoint::{presets, Connection, RecvStream, SendStream},
    Endpoint, EndpointAddr, EndpointId, SecretKey,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{
    sync::{mpsc, oneshot, OnceCell},
    time::timeout,
};

use crate::github::{self, Entry, LoginCode, Poll};

const ALPN: &[u8] = b"ccdeck/remote/2";
const CONFIG_FILE: &str = "remote.json";

/// A frame is a 4-byte big-endian length followed by that much JSON.
const MAX_FRAME: usize = 64 * 1024 * 1024;
/// How long pairing stays open on the host once switched on.
const PAIRING_WINDOW: Duration = Duration::from_secs(5 * 60);
/// How long a new device waits for the user at the host to answer.
const PAIR_ANSWER_WAIT: Duration = Duration::from_secs(120);
const HELLO_WAIT: Duration = Duration::from_secs(10);
const CONNECT_WAIT: Duration = Duration::from_secs(30);
const CALL_WAIT: Duration = Duration::from_secs(120);
/// How long a host keeps a device's terminals after its connection drops, so
/// a phone that changes network or is briefly in the background loses nothing.
/// Its sessions are not bound to this: they run on until their turn ends.
const RECONNECT_GRACE: Duration = Duration::from_secs(120);
/// How long a device that is in front again waits for a sign of life from the
/// host before it gives the connection up and makes a new one.
const WAKE_WAIT: Duration = Duration::from_secs(4);
/// How often a connection is looked at for a change between direct and relay.
const PATH_POLL: Duration = Duration::from_secs(2);
/// The record of connections kept for finding out why one is not direct.
const LOG_FILE: &str = "remote.log";
/// The record starts over once it is this long.
const MAX_LOG_BYTES: u64 = 256 * 1024;
/// Events kept for a device while it is away; beyond this the oldest go.
const MAX_BACKLOG: usize = 20_000;
/// How long a refusal is given to reach the other side before the connection closes.
const CLOSE_LINGER: Duration = Duration::from_secs(2);
/// Sent by a device that is disconnecting on purpose: nothing is kept for it.
const BYE: &str = "bye";
/// Sent by a device to find out whether the connection still works.
const PING: &str = "ping";

/// What the host does on behalf of a connected device.
pub trait Backend: Send + Sync + 'static {
    /// Runs one command for `peer`, sent over its connection `conn`. May block.
    fn call(&self, peer: &str, conn: u64, cmd: &str, args: Value) -> Result<Value, String>;
    /// The connection `conn` of `peer` is gone: nothing more can be sent over
    /// it. What the device was watching keeps running.
    fn away(&self, peer: &str, conn: u64);
    /// `peer` is gone for good: closes what was open only for it.
    fn release(&self, peer: &str);
    /// Sends an event to this instance's own window.
    fn emit(&self, event: &str, payload: Value);
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Device {
    pub id: String,
    pub name: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Config {
    /// This device's identity. Its public half is the device id.
    secret_key: String,
    name: String,
    /// Paired devices may connect to this one.
    enabled: bool,
    /// Devices allowed to connect to this one.
    devices: Vec<Device>,
    /// Hosts this device has connected to, most recent first.
    hosts: Vec<Device>,
    /// The UDP port this device listens on while it accepts connections. Kept
    /// the same across restarts, so the addresses other devices remember for
    /// it stay good.
    port: u16,
    /// The GitHub account this device is signed in to.
    account: Option<Account>,
}

#[derive(Serialize, Deserialize, Clone)]
struct Account {
    login: String,
    token: String,
    /// Id of the gist holding the account's device list, once known.
    gist: Option<String>,
}

/// A device paired with this host, connected or within its reconnect grace.
#[derive(Default)]
struct Peer {
    conn: Option<Connection>,
    tx: Option<mpsc::UnboundedSender<String>>,
    /// Frames produced while the device was away, sent when it returns.
    backlog: VecDeque<String>,
    /// Increases with every connection, so a stale task can tell it is stale.
    epoch: u64,
}

struct PairRequest {
    name: String,
    answer: oneshot::Sender<bool>,
}

type Calls = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

/// The host this device is connected to.
struct Link {
    host: Device,
    /// The system the host reported when this device connected.
    os: Option<String>,
    conn: Connection,
    tx: mpsc::UnboundedSender<String>,
    calls: Calls,
    epoch: u64,
}

struct Inner {
    backend: Arc<dyn Backend>,
    dir: PathBuf,
    secret: SecretKey,
    config: Mutex<Config>,
    endpoint: OnceCell<Endpoint>,
    pairing_until: Mutex<Option<Instant>>,
    requests: Mutex<HashMap<String, PairRequest>>,
    peers: Mutex<HashMap<String, Peer>>,
    link: Mutex<Option<Link>>,
    /// Id of the host a connection attempt is in progress to.
    connecting: Mutex<Option<String>>,
    counter: AtomicU64,
    github: OnceLock<Option<github::Client>>,
    /// The other devices of the signed-in account, as last read.
    account_devices: Mutex<Vec<Entry>>,
    /// A sign-in waiting for the user to approve it at GitHub, with its epoch.
    login: Mutex<Option<(LoginCode, u64)>>,
    /// Why the last sign-in or sync failed.
    account_error: Mutex<Option<String>>,
    /// Whether the system firewall lets other devices reach this one
    /// directly. Unknown until checked, and where there is nothing to check.
    firewall_open: Mutex<Option<bool>>,
}

#[derive(Clone)]
pub struct Remote(Arc<Inner>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerStatus {
    id: String,
    name: String,
    connected: bool,
    /// The system the other end runs, as it reported it ("windows", "macos",
    /// "linux", "android", "ios"); None until it has said.
    os: Option<String>,
    /// "direct" or "relay" while connected.
    path: Option<&'static str>,
    /// Round trip over the path in use, in milliseconds.
    #[serde(rename = "rttMs")]
    rtt_ms: Option<u64>,
}

/// Round trip over the path a connection is using.
fn selected_rtt(conn: &Connection) -> Option<u64> {
    conn.paths()
        .iter()
        .find(|path| path.is_selected())
        .map(|path| path.rtt().as_millis() as u64)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// This device's id: what another device enters to connect to it.
    id: String,
    name: String,
    enabled: bool,
    pairing: bool,
    /// New devices waiting for an answer.
    requests: Vec<Device>,
    devices: Vec<PeerStatus>,
    hosts: Vec<Device>,
    /// The host this device is connected to.
    host: Option<PeerStatus>,
    connecting: Option<String>,
    /// Name of the GitHub account this device is signed in to.
    account: Option<String>,
    /// A sign-in in progress: the code to enter at GitHub.
    login: Option<LoginCode>,
    account_error: Option<String>,
    /// The account's other devices that accept connections.
    account_devices: Vec<Device>,
    /// This device can run sessions for others. A phone cannot: it has no `claude`.
    can_host: bool,
    /// The system firewall keeps devices on the same network from reaching
    /// this one directly, so they connect through a relay.
    firewall_blocked: bool,
}

/// What a host tells a device that has just connected.
#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Welcome {
    /// The host's name.
    pub name: String,
    /// The system the host runs.
    #[serde(default)]
    pub os: String,
}

/// The system this build runs on, as the two ends name systems to each other.
pub fn os_name() -> &'static str {
    std::env::consts::OS
}

/// Why a connection to a host could not be made.
#[derive(Serialize, Debug)]
pub struct ConnectError {
    /// The host was reached and said no: trying again will not help.
    pub denied: bool,
    pub message: String,
}

impl<T: Into<String>> From<T> for ConnectError {
    fn from(message: T) -> Self {
        Self {
            denied: false,
            message: message.into(),
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 || !text.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

fn device_name() -> String {
    ["COMPUTERNAME", "HOSTNAME"]
        .iter()
        .find_map(|key| std::env::var(key).ok().filter(|name| !name.is_empty()))
        .unwrap_or_else(|| "CCDeck".to_string())
}

fn path_kind(conn: &Connection) -> &'static str {
    let direct = conn.paths().iter().any(|p| p.is_selected() && p.is_ip());
    if direct {
        "direct"
    } else {
        "relay"
    }
}

/// Every path of a connection: where it goes, and which one is in use.
fn describe_paths(conn: &Connection) -> String {
    let paths: Vec<String> = conn
        .paths()
        .iter()
        .map(|path| {
            let mark = if path.is_selected() { "*" } else { "" };
            format!("{mark}{} {}ms", path.remote_addr(), path.rtt().as_millis())
        })
        .collect();
    format!("[{}]", paths.join(", "))
}

async fn write_frame(send: &mut SendStream, frame: &str) -> Result<(), String> {
    let len = u32::try_from(frame.len()).map_err(|_| "frame too large")?;
    send.write_all(&len.to_be_bytes())
        .await
        .map_err(|e| e.to_string())?;
    send.write_all(frame.as_bytes())
        .await
        .map_err(|e| e.to_string())
}

/// The next frame, or `None` once the stream has ended or broken.
async fn read_frame(recv: &mut RecvStream) -> Option<Value> {
    let mut len = [0u8; 4];
    recv.read_exact(&mut len).await.ok()?;
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_FRAME {
        return None;
    }
    let mut body = vec![0u8; len];
    recv.read_exact(&mut body).await.ok()?;
    serde_json::from_slice(&body).ok()
}

/// Drains `rx` into the stream until either ends.
async fn pump(mut send: SendStream, mut rx: mpsc::UnboundedReceiver<String>) {
    while let Some(frame) = rx.recv().await {
        if write_frame(&mut send, &frame).await.is_err() {
            break;
        }
    }
}

impl Remote {
    /// Loads this device's identity and settings from `dir`, creating them on first use.
    pub fn new(backend: Arc<dyn Backend>, dir: PathBuf) -> Self {
        let path = dir.join(CONFIG_FILE);
        let mut config: Config = fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        let secret = match unhex(&config.secret_key) {
            Some(bytes) => SecretKey::from_bytes(&bytes),
            None => SecretKey::generate(),
        };
        config.secret_key = hex(&secret.to_bytes());
        if config.name.is_empty() {
            config.name = device_name();
        }
        let remote = Self(Arc::new(Inner {
            backend,
            dir,
            secret,
            config: Mutex::new(config),
            endpoint: OnceCell::new(),
            pairing_until: Mutex::new(None),
            requests: Mutex::default(),
            peers: Mutex::default(),
            link: Mutex::new(None),
            connecting: Mutex::new(None),
            counter: AtomicU64::new(1),
            github: OnceLock::new(),
            account_devices: Mutex::default(),
            login: Mutex::new(None),
            account_error: Mutex::new(None),
            firewall_open: Mutex::new(None),
        }));
        remote.save();
        remote
    }

    fn save(&self) {
        let text = serde_json::to_string_pretty(&*self.0.config.lock().unwrap());
        if let Ok(text) = text {
            let _ = fs::create_dir_all(&self.0.dir);
            let _ = fs::write(self.0.dir.join(CONFIG_FILE), text);
        }
    }

    fn changed(&self) {
        self.0.backend.emit("remote:changed", Value::Null);
    }

    fn next(&self) -> u64 {
        self.0.counter.fetch_add(1, Ordering::Relaxed)
    }

    pub fn id(&self) -> String {
        self.0.secret.public().to_string()
    }

    fn enabled(&self) -> bool {
        self.0.config.lock().unwrap().enabled
    }

    fn pairing(&self) -> bool {
        self.0
            .pairing_until
            .lock()
            .unwrap()
            .is_some_and(|until| Instant::now() < until)
    }

    fn is_paired(&self, id: &str) -> bool {
        let config = self.0.config.lock().unwrap();
        config.devices.iter().any(|d| d.id == id)
    }

    pub fn status(&self) -> Status {
        let config = self.0.config.lock().unwrap();
        let peers = self.0.peers.lock().unwrap();
        let devices = config
            .devices
            .iter()
            .map(|device| {
                let conn = peers.get(&device.id).and_then(|p| p.conn.as_ref());
                PeerStatus {
                    id: device.id.clone(),
                    name: device.name.clone(),
                    connected: conn.is_some(),
                    os: None,
                    path: conn.map(path_kind),
                    rtt_ms: conn.and_then(selected_rtt),
                }
            })
            .collect();
        let requests = self
            .0
            .requests
            .lock()
            .unwrap()
            .iter()
            .map(|(id, request)| Device {
                id: id.clone(),
                name: request.name.clone(),
            })
            .collect();
        let host = self.0.link.lock().unwrap().as_ref().map(|link| PeerStatus {
            id: link.host.id.clone(),
            name: link.host.name.clone(),
            connected: true,
            os: link.os.clone(),
            path: Some(path_kind(&link.conn)),
            rtt_ms: selected_rtt(&link.conn),
        });
        Status {
            id: self.id(),
            name: config.name.clone(),
            enabled: config.enabled,
            pairing: config.enabled && self.pairing(),
            requests,
            devices,
            hosts: config.hosts.clone(),
            host,
            connecting: self.0.connecting.lock().unwrap().clone(),
            account: config.account.as_ref().map(|a| a.login.clone()),
            login: self.0.login.lock().unwrap().as_ref().map(|l| l.0.clone()),
            account_error: self.0.account_error.lock().unwrap().clone(),
            account_devices: self
                .0
                .account_devices
                .lock()
                .unwrap()
                .iter()
                .filter(|d| d.host)
                .map(|d| Device {
                    id: d.id.clone(),
                    name: d.name.clone(),
                })
                .collect(),
            can_host: cfg!(desktop),
            firewall_blocked: config.enabled
                && *self.0.firewall_open.lock().unwrap() == Some(false),
        }
    }

    /// The endpoint, bound on first use. It accepts connections only while hosting is on.
    async fn endpoint(&self) -> Result<Endpoint, String> {
        self.0
            .endpoint
            .get_or_try_init(|| async {
                let alpns = if self.enabled() {
                    vec![ALPN.to_vec()]
                } else {
                    Vec::new()
                };
                let port = self.0.config.lock().unwrap().port;
                let endpoint = match self.bind(alpns.clone(), port).await {
                    Ok(endpoint) => endpoint,
                    // The port is taken, by a second instance say: any other will do.
                    Err(_) if port != 0 => self.bind(alpns, 0).await?,
                    Err(error) => return Err(error),
                };
                if self.enabled() {
                    let bound = endpoint.bound_sockets().into_iter().find(SocketAddr::is_ipv4);
                    if let Some(bound) = bound.filter(|_| port == 0) {
                        self.0.config.lock().unwrap().port = bound.port();
                        self.save();
                    }
                }
                let remote = self.clone();
                let accepting = endpoint.clone();
                tokio::spawn(async move {
                    while let Some(incoming) = accepting.accept().await {
                        let remote = remote.clone();
                        tokio::spawn(async move {
                            if let Ok(conn) = incoming.await {
                                remote.serve(conn).await;
                            }
                        });
                    }
                });
                Ok(endpoint)
            })
            .await
            .cloned()
    }

    /// Binds an endpoint on the given UDP port, or on any free one for 0.
    async fn bind(&self, alpns: Vec<Vec<u8>>, port: u16) -> Result<Endpoint, String> {
        let failed = |e: &dyn std::fmt::Display| format!("无法启动远程连接：{e}");
        let mut builder = Endpoint::builder(presets::N0)
            .secret_key(self.0.secret.clone())
            .alpns(alpns);
        if port != 0 {
            builder = builder
                .bind_addr(format!("0.0.0.0:{port}").as_str())
                .map_err(|e| failed(&e))?;
        }
        builder.bind().await.map_err(|e| failed(&e))
    }

    /// Brings the endpoint up if this device is set to accept connections,
    /// and its account's device list up to date.
    pub async fn start(&self) {
        if self.enabled() {
            let _ = self.endpoint().await;
            self.check_firewall().await;
        }
        self.sync_account().await;
    }

    /// Reads whether the system firewall lets other devices reach this one.
    async fn check_firewall(&self) {
        let open = tokio::task::spawn_blocking(firewall::is_open)
            .await
            .unwrap_or(None);
        *self.0.firewall_open.lock().unwrap() = open;
        self.changed();
    }

    /// Adds the firewall rule that lets other devices reach this one directly.
    /// The system asks the user to allow the change.
    pub async fn open_firewall(&self) -> Result<(), String> {
        let result = tokio::task::spawn_blocking(firewall::open)
            .await
            .map_err(|e| e.to_string())?;
        self.check_firewall().await;
        result
    }

    /// Tells the window whenever the connection changes between direct and
    /// relay, and records every change of its paths.
    fn watch_path(&self, conn: Connection) {
        let remote = self.clone();
        tokio::spawn(async move {
            let mut kind = path_kind(&conn);
            let mut paths = String::new();
            loop {
                let now = describe_paths(&conn);
                if now != paths {
                    remote.log(&format!("paths {} {now}", conn.remote_id().fmt_short()));
                    paths = now;
                }
                if timeout(PATH_POLL, conn.closed()).await.is_ok() {
                    break;
                }
                let now = path_kind(&conn);
                if now != kind {
                    kind = now;
                    remote.changed();
                }
            }
        });
    }

    /// Adds a line to the record of connections.
    fn log(&self, line: &str) {
        use std::io::Write;
        let path = self.0.dir.join(LOG_FILE);
        let long = fs::metadata(&path).is_ok_and(|meta| meta.len() > MAX_LOG_BYTES);
        let file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .append(!long)
            .truncate(long)
            .open(path);
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        if let Ok(mut file) = file {
            let _ = writeln!(file, "{secs} {line}");
        }
    }

    // -------------------------------------------------------------- account

    fn github(&self) -> Result<&github::Client, String> {
        self.0
            .github
            .get_or_init(|| github::Client::new().ok())
            .as_ref()
            .ok_or_else(|| "无法访问GitHub".to_string())
    }

    fn account(&self) -> Option<Account> {
        self.0.config.lock().unwrap().account.clone()
    }

    fn set_account_error(&self, error: Option<String>) {
        *self.0.account_error.lock().unwrap() = error;
        self.changed();
    }

    /// Starts signing in to GitHub. The user approves it there with the
    /// returned code; this device notices by itself when they have.
    pub async fn login_start(&self) -> Result<(), String> {
        let code = self.github()?.start_login().await?;
        let epoch = self.next();
        *self.0.login.lock().unwrap() = Some((code.clone(), epoch));
        self.set_account_error(None);

        let remote = self.clone();
        tokio::spawn(async move {
            let outcome = remote.await_login(&code, epoch).await;
            let current = {
                let mut login = remote.0.login.lock().unwrap();
                let current = login.as_ref().is_some_and(|l| l.1 == epoch);
                if current {
                    *login = None;
                }
                current
            };
            // A sign-in the user cancelled has nothing more to say.
            if !current {
                return;
            }
            match outcome {
                Ok(account) => {
                    remote.0.config.lock().unwrap().account = Some(account);
                    remote.save();
                    remote.changed();
                    remote.sync_account().await;
                }
                Err(error) => remote.set_account_error(Some(error)),
            }
        });
        Ok(())
    }

    async fn await_login(&self, code: &LoginCode, epoch: u64) -> Result<Account, String> {
        let client = self.github()?;
        let deadline = Instant::now() + Duration::from_secs(code.expires_in);
        let mut interval = Duration::from_secs(code.interval.max(1));
        loop {
            tokio::time::sleep(interval).await;
            let current = self.0.login.lock().unwrap().as_ref().map(|l| l.1) == Some(epoch);
            if !current {
                return Err(String::new());
            }
            if Instant::now() > deadline {
                return Err("登录代码已过期。重新登录".to_string());
            }
            match client.poll_login(code).await? {
                Poll::Pending => {}
                Poll::SlowDown => interval += Duration::from_secs(5),
                Poll::Token(token) => {
                    let login = client.login_name(&token).await?;
                    return Ok(Account {
                        login,
                        token,
                        gist: None,
                    });
                }
            }
        }
    }

    pub fn login_cancel(&self) {
        *self.0.login.lock().unwrap() = None;
        self.changed();
    }

    /// Signs out, taking this device off the account's list first.
    pub async fn logout(&self) {
        if let (Some(account), Ok(client)) = (self.account(), self.github()) {
            let _ = client
                .sync(&account.token, account.gist, &self.id(), None)
                .await;
        }
        self.0.config.lock().unwrap().account = None;
        self.0.account_devices.lock().unwrap().clear();
        self.save();
        self.set_account_error(None);
    }

    /// Writes this device into the account's list and reads the others from it.
    pub async fn sync_account(&self) {
        let Some(account) = self.account() else {
            return;
        };
        let me = {
            let config = self.0.config.lock().unwrap();
            Entry {
                id: self.id(),
                name: config.name.clone(),
                host: config.enabled,
                seen_ms: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |d| d.as_millis() as u64),
            }
        };
        let result = match self.github() {
            Ok(client) => {
                client
                    .sync(
                        &account.token,
                        account.gist.clone(),
                        &me.id,
                        Some(me.clone()),
                    )
                    .await
            }
            Err(error) => Err(error),
        };
        match result {
            Ok((gist, others)) => {
                *self.0.account_devices.lock().unwrap() = others;
                if gist != account.gist {
                    if let Some(account) = &mut self.0.config.lock().unwrap().account {
                        account.gist = gist;
                    }
                    self.save();
                }
                self.set_account_error(None);
            }
            Err(error) => {
                // A token GitHub no longer accepts is of no further use.
                if error.contains("已失效") {
                    self.0.config.lock().unwrap().account = None;
                    self.0.account_devices.lock().unwrap().clear();
                    self.save();
                }
                self.set_account_error(Some(error));
            }
        }
    }

    /// Whether `id` is one of the signed-in account's devices. The list is
    /// read again if it is not there: a device that has just signed in adds
    /// itself moments before it first connects.
    async fn in_account(&self, id: &str) -> bool {
        let listed = |remote: &Self| {
            let devices = remote.0.account_devices.lock().unwrap();
            devices.iter().any(|d| d.id == id)
        };
        if self.account().is_none() {
            return false;
        }
        if listed(self) {
            return true;
        }
        self.sync_account().await;
        listed(self)
    }

    /// This device's full address, for connecting without address lookup.
    #[cfg(test)]
    async fn addr(&self) -> EndpointAddr {
        self.endpoint().await.unwrap().addr()
    }

    // ------------------------------------------------------------ host side

    pub async fn set_enabled(&self, enabled: bool) -> Result<(), String> {
        self.0.config.lock().unwrap().enabled = enabled;
        self.save();
        // The account's list says which devices accept connections.
        let remote = self.clone();
        tokio::spawn(async move { remote.sync_account().await });
        if enabled {
            let endpoint = self.endpoint().await?;
            endpoint.set_alpns(vec![ALPN.to_vec()]);
            let remote = self.clone();
            tokio::spawn(async move { remote.check_firewall().await });
        } else {
            if let Some(endpoint) = self.0.endpoint.get() {
                endpoint.set_alpns(Vec::new());
            }
            *self.0.pairing_until.lock().unwrap() = None;
            self.0.requests.lock().unwrap().clear();
            let ids: Vec<String> = self.0.peers.lock().unwrap().keys().cloned().collect();
            for id in ids {
                self.drop_peer(&id);
            }
        }
        self.changed();
        Ok(())
    }

    /// Opens or closes the window in which new devices may ask to pair.
    pub fn set_pairing(&self, open: bool) {
        *self.0.pairing_until.lock().unwrap() = open.then(|| Instant::now() + PAIRING_WINDOW);
        if !open {
            // Dropping the requests refuses them.
            self.0.requests.lock().unwrap().clear();
        }
        self.changed();
    }

    /// Answers a device that asked to pair.
    pub fn answer(&self, id: &str, allow: bool) {
        if let Some(request) = self.0.requests.lock().unwrap().remove(id) {
            let _ = request.answer.send(allow);
        }
        self.changed();
    }

    /// Removes a paired device; it is disconnected and can no longer connect.
    pub fn forget(&self, id: &str) {
        self.0.config.lock().unwrap().devices.retain(|d| d.id != id);
        self.save();
        self.drop_peer(id);
        self.changed();
    }

    /// Disconnects a device and closes what was open only for it.
    fn drop_peer(&self, id: &str) {
        if let Some(peer) = self.0.peers.lock().unwrap().remove(id) {
            if let Some(conn) = peer.conn {
                conn.close(0u32.into(), b"closed");
            }
        }
        self.0.backend.release(id);
    }

    /// Queues an event for a device: sent now if it is connected, kept for its
    /// return if it is within its reconnect grace, dropped otherwise.
    pub fn push_event(&self, peer: &str, name: &str, payload_json: &str) {
        let frame = format!(r#"{{"t":"event","name":"{name}","payload":{payload_json}}}"#);
        self.push(peer, frame);
    }

    fn push(&self, id: &str, frame: String) {
        let mut peers = self.0.peers.lock().unwrap();
        let Some(peer) = peers.get_mut(id) else {
            return;
        };
        let frame = match &peer.tx {
            Some(tx) => match tx.send(frame) {
                Ok(()) => return,
                Err(unsent) => unsent.0,
            },
            None => frame,
        };
        if peer.backlog.len() >= MAX_BACKLOG {
            peer.backlog.pop_front();
        }
        peer.backlog.push_back(frame);
    }

    async fn refuse(conn: &Connection, send: &mut SendStream, reason: &str) {
        let frame = json!({ "t": "denied", "reason": reason }).to_string();
        let _ = write_frame(send, &frame).await;
        let _ = send.finish();
        let _ = timeout(CLOSE_LINGER, conn.closed()).await;
        conn.close(0u32.into(), b"denied");
    }

    /// Asks the user at this host whether `id` may pair, and waits for the answer.
    async fn ask_to_pair(&self, id: &str, name: &str) -> bool {
        let (answer, answered) = oneshot::channel();
        self.0.requests.lock().unwrap().insert(
            id.to_string(),
            PairRequest {
                name: name.to_string(),
                answer,
            },
        );
        self.changed();
        self.0.backend.emit("remote:pair-request", Value::Null);
        let allowed = matches!(timeout(PAIR_ANSWER_WAIT, answered).await, Ok(Ok(true)));
        self.0.requests.lock().unwrap().remove(id);
        allowed
    }

    /// Serves one incoming connection for as long as it lasts.
    async fn serve(&self, conn: Connection) {
        let id = conn.remote_id().to_string();
        if !self.enabled() {
            conn.close(0u32.into(), b"disabled");
            return;
        }
        let Ok((mut send, mut recv)) = conn.accept_bi().await else {
            return;
        };
        let hello = timeout(HELLO_WAIT, read_frame(&mut recv)).await;
        let Ok(Some(hello)) = hello else {
            return;
        };
        if hello["t"] != "hello" {
            return;
        }
        let name: String = hello["name"]
            .as_str()
            .unwrap_or("未命名设备")
            .chars()
            .take(40)
            .collect();

        if !self.is_paired(&id) {
            // A new device may ask while pairing is open, or at any time if it
            // is on this account's list. Either way the user here decides.
            if !self.pairing() && !self.in_account(&id).await {
                Self::refuse(&conn, &mut send, "未配对。在主机上开启配对后重试").await;
                return;
            }
            if !self.ask_to_pair(&id, &name).await {
                self.changed();
                Self::refuse(&conn, &mut send, "主机未允许配对").await;
                return;
            }
            // One device per opening: pairing does not stay open behind the user's back.
            *self.0.pairing_until.lock().unwrap() = None;
        }
        {
            // A known device may have been renamed; keep the latest name.
            let mut config = self.0.config.lock().unwrap();
            config.devices.retain(|d| d.id != id);
            config.devices.push(Device {
                id: id.clone(),
                name: name.clone(),
            });
        }
        self.save();

        let own: Vec<SocketAddr> = match self.0.endpoint.get() {
            Some(endpoint) => endpoint.addr().ip_addrs().copied().collect(),
            None => Vec::new(),
        };
        self.log(&format!(
            "connected {name} {} its addresses {} ours {own:?}",
            &id[..8],
            hello["addrs"]
        ));
        let welcome = json!({
            "t": "welcome",
            "name": self.0.config.lock().unwrap().name,
            "os": os_name(),
        });
        if write_frame(&mut send, &welcome.to_string()).await.is_err() {
            return;
        }

        // From here the device is attached: what was kept for it goes out first.
        let (tx, rx) = mpsc::unbounded_channel();
        let epoch = self.next();
        {
            let mut peers = self.0.peers.lock().unwrap();
            let peer = peers.entry(id.clone()).or_default();
            if let Some(old) = peer.conn.replace(conn.clone()) {
                old.close(0u32.into(), b"replaced");
            }
            for frame in peer.backlog.drain(..) {
                let _ = tx.send(frame);
            }
            peer.tx = Some(tx);
            peer.epoch = epoch;
        }
        self.changed();
        self.watch_path(conn.clone());
        tokio::spawn(pump(send, rx));

        // Calls run one at a time, in the order sent: lines written to a
        // process must arrive in order.
        let mut leaving = false;
        while let Some(frame) = read_frame(&mut recv).await {
            if frame["t"] != "call" {
                continue;
            }
            let call_id = frame["id"].clone();
            let cmd = frame["cmd"].as_str().unwrap_or_default().to_string();
            let args = frame["args"].clone();
            let result = if cmd == BYE {
                leaving = true;
                Ok(Value::Null)
            } else if cmd == PING {
                Ok(Value::Null)
            } else {
                let backend = self.0.backend.clone();
                let peer = id.clone();
                tokio::task::spawn_blocking(move || backend.call(&peer, epoch, &cmd, args))
                    .await
                    .unwrap_or_else(|e| Err(e.to_string()))
            };
            let reply = match result {
                Ok(value) => json!({ "t": "result", "id": call_id, "ok": true, "value": value }),
                Err(error) => json!({ "t": "result", "id": call_id, "ok": false, "error": error }),
            };
            self.push(&id, reply.to_string());
        }

        self.log(&format!("closed {} {:?}", &id[..8], conn.close_reason()));
        // The connection is gone, and with it the way to send the device what
        // it was watching. Its sessions run on; its terminals are kept for a
        // while in case it comes back, unless it left on purpose.
        self.0.backend.away(&id, epoch);
        if leaving {
            let current = {
                let peers = self.0.peers.lock().unwrap();
                peers.get(&id).is_some_and(|peer| peer.epoch == epoch)
            };
            if current {
                self.drop_peer(&id);
                self.changed();
            }
            return;
        }
        {
            let mut peers = self.0.peers.lock().unwrap();
            match peers.get_mut(&id) {
                Some(peer) if peer.epoch == epoch => {
                    peer.conn = None;
                    peer.tx = None;
                }
                _ => return,
            }
        }
        conn.close(0u32.into(), b"closed");
        self.changed();
        tokio::time::sleep(RECONNECT_GRACE).await;
        let expired = {
            let mut peers = self.0.peers.lock().unwrap();
            let stale = peers.get(&id).is_some_and(|peer| peer.epoch == epoch);
            if stale {
                peers.remove(&id);
            }
            stale
        };
        if expired {
            self.0.backend.release(&id);
        }
    }

    // ---------------------------------------------------------- client side

    /// Connects this device to the host with the given id.
    pub async fn connect(&self, id: &str) -> Result<Welcome, ConnectError> {
        let id = id.trim();
        let host = EndpointId::from_str(id).map_err(|_| "设备代码无效。从主机复制后重试")?;
        if host == self.0.secret.public() {
            return Err("这是本机的设备代码".into());
        }
        self.connect_to(host.into()).await
    }

    async fn connect_to(&self, addr: EndpointAddr) -> Result<Welcome, ConnectError> {
        let id = addr.id.to_string();
        self.disconnect();
        *self.0.connecting.lock().unwrap() = Some(id.clone());
        self.changed();
        let result = self.open_link(addr).await;
        *self.0.connecting.lock().unwrap() = None;
        self.changed();
        result
    }

    async fn open_link(&self, addr: EndpointAddr) -> Result<Welcome, ConnectError> {
        let id = addr.id.to_string();
        let endpoint = self.endpoint().await?;
        let conn = timeout(CONNECT_WAIT, endpoint.connect(addr, ALPN))
            .await
            .map_err(|_| "连接超时。确认主机已开启远程连接")?
            .map_err(|_| "无法连接。确认主机在线并已开启远程连接")?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        let hello = json!({
            "t": "hello",
            "name": self.0.config.lock().unwrap().name,
            // For the host's record of why a connection is or is not direct.
            "addrs": endpoint.addr().ip_addrs().collect::<Vec<_>>(),
        });
        write_frame(&mut send, &hello.to_string()).await?;

        // A first connection waits for the user at the host to allow it.
        let reply = timeout(PAIR_ANSWER_WAIT + HELLO_WAIT, read_frame(&mut recv))
            .await
            .ok()
            .flatten()
            .ok_or("主机未应答。重新连接")?;
        if reply["t"] != "welcome" {
            let reason = reply["reason"].as_str().unwrap_or("主机拒绝了连接");
            conn.close(0u32.into(), b"denied");
            return Err(ConnectError {
                denied: true,
                message: reason.to_string(),
            });
        }
        let welcome: Welcome = serde_json::from_value(reply).map_err(|e| e.to_string())?;

        let host = Device {
            id,
            name: welcome.name.clone(),
        };
        {
            let mut config = self.0.config.lock().unwrap();
            config.hosts.retain(|h| h.id != host.id);
            config.hosts.insert(0, host.clone());
        }
        self.save();

        let (tx, rx) = mpsc::unbounded_channel();
        let calls = Calls::default();
        let epoch = self.next();
        *self.0.link.lock().unwrap() = Some(Link {
            host,
            os: Some(welcome.os.clone()).filter(|os| !os.is_empty()),
            conn: conn.clone(),
            tx,
            calls: calls.clone(),
            epoch,
        });
        self.watch_path(conn.clone());
        tokio::spawn(pump(send, rx));

        let remote = self.clone();
        tokio::spawn(async move {
            while let Some(frame) = read_frame(&mut recv).await {
                match frame["t"].as_str() {
                    Some("result") => {
                        let call = frame["id"]
                            .as_u64()
                            .and_then(|id| calls.lock().unwrap().remove(&id));
                        if let Some(call) = call {
                            let _ = call.send(if frame["ok"] == true {
                                Ok(frame["value"].clone())
                            } else {
                                Err(frame["error"].as_str().unwrap_or("请求失败").to_string())
                            });
                        }
                    }
                    Some("event") => remote.0.backend.emit("remote:event", frame),
                    _ => {}
                }
            }
            // Dropping the waiting calls fails them.
            calls.lock().unwrap().clear();
            let lost = {
                let mut link = remote.0.link.lock().unwrap();
                let current = link.as_ref().is_some_and(|l| l.epoch == epoch);
                if current {
                    *link = None;
                }
                current
            };
            // Not when this device disconnected on purpose: the link is gone by then.
            if lost {
                remote.0.backend.emit("remote:lost", Value::Null);
                remote.changed();
            }
        });
        Ok(welcome)
    }

    /// Disconnects on purpose: the host stops what it was running for this device.
    pub async fn leave(&self) {
        let _ = timeout(CLOSE_LINGER, self.call(BYE, Value::Null)).await;
        self.disconnect();
    }

    /// This device is in front again after being in the background, where
    /// the system may have cut its connections without a word. Finds out
    /// whether the host still answers; if not, the connection is given up at
    /// once, which starts restoring it, instead of waiting for it to time out.
    pub async fn wake(&self) {
        if let Some(endpoint) = self.0.endpoint.get() {
            // A phone is not told about network changes while it sleeps.
            endpoint.network_change().await;
        }
        if self.0.link.lock().unwrap().is_none() {
            return;
        }
        let alive = timeout(WAKE_WAIT, self.call(PING, Value::Null)).await;
        if matches!(alive, Ok(Ok(_))) {
            return;
        }
        let dead = self.0.link.lock().unwrap().take();
        if let Some(link) = dead {
            link.conn.close(0u32.into(), b"closed");
            self.0.backend.emit("remote:lost", Value::Null);
            self.changed();
        }
    }

    /// Drops the connection. The host keeps what this device had open for a while.
    pub fn disconnect(&self) {
        if let Some(link) = self.0.link.lock().unwrap().take() {
            link.conn.close(0u32.into(), b"closed");
        }
        self.changed();
    }

    /// Removes a host from the list of those this device has connected to.
    pub fn forget_host(&self, id: &str) {
        self.0.config.lock().unwrap().hosts.retain(|h| h.id != id);
        self.save();
        self.changed();
    }

    /// Runs a command on the connected host.
    pub async fn call(&self, cmd: &str, args: Value) -> Result<Value, String> {
        const OFFLINE: &str = "远程设备已断开。恢复连接后重试";
        let id = self.next();
        let (answer, answered) = oneshot::channel();
        let calls = {
            let link = self.0.link.lock().unwrap();
            let link = link.as_ref().ok_or(OFFLINE)?;
            link.calls.lock().unwrap().insert(id, answer);
            let frame = json!({ "t": "call", "id": id, "cmd": cmd, "args": args });
            link.tx.send(frame.to_string()).map_err(|_| OFFLINE)?;
            link.calls.clone()
        };
        match timeout(CALL_WAIT, answered).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(OFFLINE.to_string()),
            Err(_) => {
                calls.lock().unwrap().remove(&id);
                Err("远程设备无响应".to_string())
            }
        }
    }
}

/// The Windows firewall drops what other devices send to an app it has no
/// rule for, which leaves a device on the same network nothing but the relay.
#[cfg(windows)]
mod firewall {
    use std::{os::windows::process::CommandExt, process::Command};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const RULE: &str = "CCDeck";
    /// The app's path reaches the scripts through the environment, so no
    /// character in it needs escaping.
    const EXE_VAR: &str = "CCDECK_EXE";

    const CHECK: &str = "$rules = Get-NetFirewallApplicationFilter -Program $env:CCDECK_EXE \
        -ErrorAction SilentlyContinue | Get-NetFirewallRule | Where-Object { \
        $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' }; \
        if ($rules) { 'open' } else { 'closed' }";

    const OPEN: &str = "Start-Process netsh -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList \
        @('advfirewall', 'firewall', 'add', 'rule', ('name=' + $env:CCDECK_RULE), 'dir=in', \
        'action=allow', 'protocol=udp', 'profile=any', \
        ('program=\"' + $env:CCDECK_EXE + '\"'))";

    fn powershell(script: &str) -> Option<std::process::Output> {
        let exe = std::env::current_exe().ok()?;
        Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env(EXE_VAR, exe)
            .env("CCDECK_RULE", RULE)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()
    }

    /// Whether an inbound rule allows this app. `None` if that cannot be read.
    pub fn is_open() -> Option<bool> {
        let output = powershell(CHECK)?;
        match String::from_utf8_lossy(&output.stdout).trim() {
            "open" => Some(true),
            "closed" => Some(false),
            _ => None,
        }
    }

    /// Adds the rule. Windows asks the user for administrator rights first.
    pub fn open() -> Result<(), String> {
        match powershell(OPEN) {
            Some(output) if output.status.success() => Ok(()),
            _ => Err("防火墙规则未添加。重试并在系统提示中选择“是”".to_string()),
        }
    }
}

#[cfg(not(windows))]
mod firewall {
    pub fn is_open() -> Option<bool> {
        None
    }

    pub fn open() -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A host that echoes calls and records what reaches it.
    #[derive(Default)]
    struct Fake {
        events: Mutex<Vec<(String, Value)>>,
        released: Mutex<Vec<String>>,
        away: Mutex<Vec<String>>,
    }

    impl Fake {
        fn saw(&self, event: &str) -> bool {
            self.events
                .lock()
                .unwrap()
                .iter()
                .any(|(name, _)| name == event)
        }
    }

    impl Backend for Fake {
        fn call(&self, peer: &str, _conn: u64, cmd: &str, args: Value) -> Result<Value, String> {
            match cmd {
                "echo" => Ok(json!({ "peer": peer, "args": args })),
                _ => Err(format!("unsupported: {cmd}")),
            }
        }
        fn away(&self, peer: &str, _conn: u64) {
            self.away.lock().unwrap().push(peer.to_string());
        }
        fn release(&self, peer: &str) {
            self.released.lock().unwrap().push(peer.to_string());
        }
        fn emit(&self, event: &str, payload: Value) {
            self.events
                .lock()
                .unwrap()
                .push((event.to_string(), payload));
        }
    }

    fn instance(tag: &str) -> (Remote, Arc<Fake>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("ccdeck-remote-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let fake = Arc::new(Fake::default());
        (Remote::new(fake.clone(), dir.clone()), fake, dir)
    }

    async fn until(what: &str, mut done: impl FnMut() -> bool) {
        for _ in 0..200 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("timed out waiting for {what}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn pairing_calls_events_and_reconnect() {
        let (host, host_fake, host_dir) = instance("host");
        let (client, client_fake, client_dir) = instance("client");
        host.set_enabled(true).await.unwrap();
        let addr = host.addr().await;
        let client_id = client.id();

        // Unknown device, pairing closed: refused, with the reason passed on.
        let refused = client.connect_to(addr.clone()).await.unwrap_err();
        assert!(
            refused.denied && refused.message.contains("未配对"),
            "{refused:?}"
        );
        assert!(host.status().devices.is_empty());

        // Pairing open, the user refuses.
        host.set_pairing(true);
        let attempt = tokio::spawn({
            let (client, addr) = (client.clone(), addr.clone());
            async move { client.connect_to(addr).await }
        });
        until("pair request", || !host.status().requests.is_empty()).await;
        assert_eq!(host.status().requests[0].id, client_id);
        assert!(host_fake.saw("remote:pair-request"));
        host.answer(&client_id, false);
        assert!(attempt.await.unwrap().is_err());
        assert!(host.status().devices.is_empty());

        // Pairing open, the user allows.
        let attempt = tokio::spawn({
            let (client, addr) = (client.clone(), addr.clone());
            async move { client.connect_to(addr).await }
        });
        until("pair request", || !host.status().requests.is_empty()).await;
        host.answer(&client_id, true);
        let welcome = attempt.await.unwrap().unwrap();
        assert_eq!(welcome.name, host.status().name);
        assert_eq!(host.status().devices[0].id, client_id);
        assert!(!host.status().pairing);
        assert!(host.status().devices[0].connected);
        assert_eq!(client.status().host.unwrap().id, host.id());
        assert_eq!(client.status().hosts[0].id, host.id());

        // Calls reach the backend with the caller's identity; errors come back.
        let reply = client.call("echo", json!({ "n": 1 })).await.unwrap();
        assert_eq!(reply, json!({ "peer": client_id, "args": { "n": 1 } }));
        let error = client.call("nope", Value::Null).await.unwrap_err();
        assert_eq!(error, "unsupported: nope");

        // Events reach the client's window.
        host.push_event(
            &client_id,
            "claude:line",
            r#"{"procId":"proc-1","line":"a"}"#,
        );
        until("event", || client_fake.saw("remote:event")).await;

        // The connection drops; what happens meanwhile is kept and delivered on return.
        client.disconnect();
        until("host notices", || !host.status().devices[0].connected).await;
        // The device's sessions are only told that it is away, not stopped.
        until("away", || host_fake.away.lock().unwrap().len() == 1).await;
        assert!(client.call("echo", Value::Null).await.is_err());
        host.push_event(
            &client_id,
            "claude:line",
            r#"{"procId":"proc-1","line":"b"}"#,
        );
        host.set_pairing(false);
        client.connect_to(addr.clone()).await.unwrap();
        until("kept event", || {
            let events = client_fake.events.lock().unwrap();
            events
                .iter()
                .any(|(_, payload)| payload["payload"]["line"] == "b")
        })
        .await;
        assert!(host_fake.released.lock().unwrap().is_empty());

        // A connection that still answers survives a wake-up; one whose other
        // end is gone is given up at once and reported lost.
        client.wake().await;
        assert!(client.status().host.is_some());
        assert!(!client_fake.saw("remote:lost"));

        // Leaving on purpose releases at once; a dropped connection did not.
        client.leave().await;
        until("release", || host_fake.released.lock().unwrap().len() == 1).await;
        host_fake.released.lock().unwrap().clear();
        client.connect_to(addr.clone()).await.unwrap();

        // A forgotten device is cut off, its processes stopped, and it cannot return.
        host.forget(&client_id);
        until("link lost", || client_fake.saw("remote:lost")).await;
        assert_eq!(*host_fake.released.lock().unwrap(), [client_id.clone()]);
        assert!(client.connect_to(addr.clone()).await.is_err());

        // Identity and settings survive a restart.
        // The host kept a record of the connection and of its paths.
        let record = fs::read_to_string(host_dir.join(LOG_FILE)).unwrap();
        assert!(record.contains("connected") && record.contains("paths"), "{record}");

        let reopened = Remote::new(Arc::new(Fake::default()), host_dir.clone());
        assert_eq!(reopened.id(), host.id());
        assert!(reopened.status().enabled);

        // With hosting off, nothing gets in.
        host.set_enabled(false).await.unwrap();
        assert!(client.connect_to(addr).await.is_err());

        let _ = fs::remove_dir_all(host_dir);
        let _ = fs::remove_dir_all(client_dir);
    }

    /// Connects by device id alone, the way two real devices do: the address
    /// comes from the public lookup service and the first path is a public
    /// relay. Needs the internet, so it only runs when asked for:
    /// `cargo test public -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn connects_by_id_through_public_infrastructure() {
        let (host, _, host_dir) = instance("pub-host");
        let (client, _, client_dir) = instance("pub-client");
        host.set_enabled(true).await.unwrap();
        let started = Instant::now();
        host.endpoint().await.unwrap().online().await;
        println!("host online after {:?}", started.elapsed());
        host.set_pairing(true);

        let attempt = tokio::spawn({
            let (client, id) = (client.clone(), host.id());
            async move { client.connect(&id).await }
        });
        until("pair request", || !host.status().requests.is_empty()).await;
        host.answer(&client.id(), true);
        attempt.await.unwrap().unwrap();
        println!("connected after {:?}", started.elapsed());

        let asked = Instant::now();
        client.call("echo", Value::Null).await.unwrap();
        println!(
            "round trip {:?} via {:?}",
            asked.elapsed(),
            client.status().host.unwrap().path
        );
        tokio::time::sleep(Duration::from_secs(5)).await;
        let asked = Instant::now();
        client.call("echo", Value::Null).await.unwrap();
        println!(
            "round trip {:?} via {:?}",
            asked.elapsed(),
            client.status().host.unwrap().path
        );

        let _ = fs::remove_dir_all(host_dir);
        let _ = fs::remove_dir_all(client_dir);
    }
}
