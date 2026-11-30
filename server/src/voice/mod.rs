//! Voice and video: who is in which voice channel, plus the HTTP endpoints that
//! hand a browser's WebRTC offer to the SFU.

pub mod sfu;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::hub::{event, Hub};
use crate::models::s;
use crate::perms::{self, require};
use crate::routes::spaces::pid;
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    Json,
};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use str0m::change::SdpOffer;
use str0m::{Candidate, Rtc};

#[derive(Debug, Clone)]
pub struct VoiceState {
    pub user_id: i64,
    pub space_id: i64,
    pub channel_id: i64,
    pub session: u64,
    pub self_mute: bool,
    pub self_deaf: bool,
    pub server_mute: bool,
    pub camera: bool,
    pub screen: bool,
    pub connected: bool,
}

impl VoiceState {
    pub fn json(&self) -> Value {
        json!({
            "user_id": s(self.user_id),
            "space_id": s(self.space_id),
            "channel_id": s(self.channel_id),
            "self_mute": self.self_mute,
            "self_deaf": self.self_deaf,
            "server_mute": self.server_mute,
            "camera": self.camera,
            "screen": self.screen,
            "connected": self.connected,
        })
    }
}

/// In-memory voice presence, keyed by user (one voice connection per user).
#[derive(Default)]
pub struct VoiceRegistry {
    states: Mutex<HashMap<i64, VoiceState>>,
}

impl VoiceRegistry {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<i64, VoiceState>> {
        self.states.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn in_space(&self, space_id: i64) -> Vec<Value> {
        self.lock().values().filter(|v| v.space_id == space_id).map(VoiceState::json).collect()
    }
    pub fn of(&self, user_id: i64) -> Option<VoiceState> {
        self.lock().get(&user_id).cloned()
    }
    pub fn count_in_channel(&self, channel_id: i64) -> usize {
        self.lock().values().filter(|v| v.channel_id == channel_id).count()
    }
    fn insert(&self, st: VoiceState) {
        self.lock().insert(st.user_id, st);
    }
    fn remove(&self, user_id: i64) -> Option<VoiceState> {
        self.lock().remove(&user_id)
    }
    fn remove_session(&self, session: u64) -> Option<VoiceState> {
        let mut map = self.lock();
        let uid = map.values().find(|v| v.session == session)?.user_id;
        map.remove(&uid)
    }
    fn update<F: FnOnce(&mut VoiceState)>(&self, user_id: i64, f: F) -> Option<VoiceState> {
        let mut map = self.lock();
        let st = map.get_mut(&user_id)?;
        f(st);
        Some(st.clone())
    }
    fn update_session<F: FnOnce(&mut VoiceState)>(&self, session: u64, f: F) -> Option<VoiceState> {
        let mut map = self.lock();
        let st = map.values_mut().find(|v| v.session == session)?;
        f(st);
        Some(st.clone())
    }
    pub fn users_in(&self, pred: impl Fn(&VoiceState) -> bool) -> Vec<VoiceState> {
        self.lock().values().filter(|v| pred(v)).cloned().collect()
    }
}

/// The address advertised to clients; shared with the SFU thread and refreshed
/// when `public_ip` is a hostname or "auto".
pub type SharedAddr = std::sync::Arc<std::sync::RwLock<SocketAddr>>;

/// Handle to the media thread.
pub struct Media {
    tx: Mutex<mpsc::Sender<sfu::Command>>,
    public_addr: SharedAddr,
    next_session: AtomicU64,
}

impl Media {
    pub fn send(&self, cmd: sfu::Command) {
        let _ = self.tx.lock().unwrap_or_else(|e| e.into_inner()).send(cmd);
    }
    pub fn public_addr(&self) -> SocketAddr {
        *self.public_addr.read().unwrap_or_else(|e| e.into_inner())
    }
}

enum PublicSource {
    Fixed(IpAddr),
    Host(String),
    Auto,
}

async fn resolve_public(source: &PublicSource, http: &reqwest::Client) -> Option<IpAddr> {
    match source {
        PublicSource::Fixed(ip) => Some(*ip),
        PublicSource::Host(host) => {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0)).await.ok()?.collect();
            addrs.iter().find(|a| a.is_ipv4()).or(addrs.first()).map(|a| a.ip())
        }
        PublicSource::Auto => {
            for url in ["https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com"] {
                if let Ok(resp) = http.get(url).send().await {
                    if let Ok(text) = resp.text().await {
                        if let Ok(ip) = text.trim().parse() {
                            return Some(ip);
                        }
                    }
                }
            }
            None
        }
    }
}

/// Bind the UDP media socket and start the SFU thread.
pub fn start(
    bind_ip: IpAddr,
    port: u16,
    public_ip: Option<String>,
) -> anyhow::Result<(Media, tokio::sync::mpsc::UnboundedReceiver<sfu::MediaEvent>)> {
    str0m::crypto::from_feature_flags().install_process_default();
    let socket = UdpSocket::bind(SocketAddr::new(bind_ip, port))
        .map_err(|e| anyhow::anyhow!("can't bind UDP media port {bind_ip}:{port}: {e}"))?;
    let port = socket.local_addr()?.port();
    let source = match public_ip.as_deref().map(str::trim) {
        None | Some("") => PublicSource::Fixed(detect_local_ip()),
        Some(v) if v.eq_ignore_ascii_case("auto") => PublicSource::Auto,
        Some(v) => match v.parse::<IpAddr>() {
            Ok(ip) => PublicSource::Fixed(ip),
            Err(_) => PublicSource::Host(v.to_string()),
        },
    };
    let initial = match &source {
        PublicSource::Fixed(ip) => *ip,
        _ => detect_local_ip(), // replaced as soon as the first lookup finishes
    };
    let public_addr: SharedAddr = std::sync::Arc::new(std::sync::RwLock::new(SocketAddr::new(initial, port)));
    if let PublicSource::Fixed(ip) = &source {
        if ip.is_loopback() {
            tracing::warn!("voice: advertising {ip}:{port}; only this machine can connect. Set public_ip in mosaic.toml.");
        }
    } else {
        // Keep the advertised address current (dynamic home IPs change).
        let shared = public_addr.clone();
        tokio::spawn(async move {
            let http = reqwest::Client::builder().timeout(Duration::from_secs(5)).build().expect("http client");
            loop {
                match resolve_public(&source, &http).await {
                    Some(ip) => {
                        let next = SocketAddr::new(ip, port);
                        let mut cur = shared.write().unwrap_or_else(|e| e.into_inner());
                        if *cur != next {
                            tracing::info!("voice: advertising {next}");
                            *cur = next;
                        }
                    }
                    None => tracing::warn!("voice: couldn't determine the public address; keeping the previous one"),
                }
                tokio::time::sleep(Duration::from_secs(300)).await;
            }
        });
    }
    let (tx, rx) = mpsc::channel();
    let (ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    let sfu_addr = public_addr.clone();
    std::thread::Builder::new()
        .name("mosaic-sfu".into())
        .spawn(move || sfu::run(socket, sfu_addr, rx, ev_tx))?;
    tracing::info!("voice: UDP media on {bind_ip}:{port}");
    Ok((
        Media { tx: Mutex::new(tx), public_addr, next_session: AtomicU64::new(1) },
        ev_rx,
    ))
}

/// The address of the interface used for the default route (no packets are sent).
fn detect_local_ip() -> IpAddr {
    UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| {
            s.connect("8.8.8.8:80")?;
            s.local_addr()
        })
        .map(|a| a.ip())
        .unwrap_or(IpAddr::from([127, 0, 0, 1]))
}

fn broadcast(st: &AppState, conn: &Connection, space_id: i64, d: Value) {
    st.hub.send_space(conn, space_id, &event("VOICE_STATE_UPDATE", d));
}

fn left_json(old: &VoiceState) -> Value {
    json!({ "user_id": s(old.user_id), "space_id": s(old.space_id), "channel_id": null, "left_channel_id": s(old.channel_id) })
}

/// Disconnect a user from voice (if connected) and tell their space.
pub fn disconnect_user(st: &AppState, conn: &Connection, user_id: i64) {
    if let Some(old) = st.hub.voice.remove(user_id) {
        st.media.send(sfu::Command::Leave { session: old.session });
        broadcast(st, conn, old.space_id, left_json(&old));
    }
}

/// Disconnect everyone matching `pred` (e.g. everyone in a deleted channel).
pub fn disconnect_where(st: &AppState, conn: &Connection, pred: impl Fn(&VoiceState) -> bool) {
    for v in st.hub.voice.users_in(pred) {
        disconnect_user(st, conn, v.user_id);
    }
}

/// Re-check Speak/Video permissions for everyone in voice in a space (after role changes).
pub fn refresh_permissions(st: &AppState, conn: &Connection, space_id: i64) {
    for v in st.hub.voice.users_in(|v| v.space_id == space_id) {
        match perms::space_perms(conn, space_id, v.user_id) {
            Ok(p) if p & perms::CONNECT != 0 => st.media.send(sfu::Command::SetPermissions {
                session: v.session,
                can_speak: p & perms::SPEAK != 0,
                can_video: p & perms::VIDEO != 0,
            }),
            _ => disconnect_user(st, conn, v.user_id),
        }
    }
}

/// Consume events from the media thread (connections ending, connecting).
pub async fn run_events(st: AppState, mut rx: tokio::sync::mpsc::UnboundedReceiver<sfu::MediaEvent>) {
    while let Some(ev) = rx.recv().await {
        match ev {
            sfu::MediaEvent::Ended { session } => {
                if let Some(old) = st.hub.voice.remove_session(session) {
                    let conn = st.conn();
                    broadcast(&st, &conn, old.space_id, left_json(&old));
                }
            }
            sfu::MediaEvent::Connected { session } => {
                if let Some(v) = st.hub.voice.update_session(session, |v| v.connected = true) {
                    let conn = st.conn();
                    broadcast(&st, &conn, v.space_id, v.json());
                }
            }
        }
    }
}

/// If a session never finishes connecting (blocked UDP), drop it after a while
/// so the user doesn't show as "in voice" forever.
fn expire_if_unconnected(st: AppState, session: u64) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        let stuck = st.hub.voice.users_in(|v| v.session == session && !v.connected);
        if let Some(v) = stuck.first() {
            tracing::info!("voice: session for user {} never connected (UDP blocked?)", v.user_id);
            let conn = st.conn();
            disconnect_user(&st, &conn, v.user_id);
        }
    });
}

// ---- HTTP ------------------------------------------------------------------

#[derive(Deserialize)]
pub struct JoinBody {
    offer: Value,
    #[serde(default)]
    self_mute: bool,
    #[serde(default)]
    self_deaf: bool,
}

/// `POST /api/channels/{id}/voice` with the browser's SDP offer → SDP answer.
pub async fn join(
    State(st): State<AppState>,
    u: AuthUser,
    Path(cid): Path<String>,
    Json(b): Json<JoinBody>,
) -> AppResult<Json<Value>> {
    let channel_id = pid(&cid, "Channel")?;
    if !st.limiter.check(&format!("voice:{}", u.id), 10, Duration::from_secs(30)) {
        return Err(AppError::too_many());
    }
    let offer: SdpOffer = serde_json::from_value(b.offer).map_err(|e| AppError::bad(format!("Bad SDP offer: {e}")))?;

    let conn = st.conn();
    let space_id = perms::channel_space(&conn, channel_id)?;
    let p = require(&conn, space_id, u.id, perms::CONNECT)?;
    let (kind, bitrate, user_limit): (String, i64, i64) = conn.query_row(
        "SELECT kind, bitrate, user_limit FROM channels WHERE id = ?1",
        [channel_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if kind != "voice" {
        return Err(AppError::bad("That isn't a voice channel"));
    }
    let already_here = st.hub.voice.of(u.id).is_some_and(|v| v.channel_id == channel_id);
    if user_limit > 0
        && !already_here
        && st.hub.voice.count_in_channel(channel_id) as i64 >= user_limit
        && p & perms::MANAGE_CHANNELS == 0
    {
        return Err(AppError::forbidden("That voice channel is full"));
    }

    // One voice connection per user: joining elsewhere leaves the old channel.
    disconnect_user(&st, &conn, u.id);

    let mut rtc = Rtc::builder().build(Instant::now());
    let candidate = Candidate::host(st.media.public_addr(), "udp").map_err(AppError::internal)?;
    rtc.add_local_candidate(candidate);
    let answer = rtc
        .sdp_api()
        .accept_offer(offer)
        .map_err(|e| AppError::bad(format!("Couldn't accept the offer: {e}")))?;

    let session = st.media.next_session.fetch_add(1, Ordering::Relaxed);
    st.media.send(sfu::Command::Join(Box::new(sfu::Joiner {
        rtc,
        session,
        user_id: u.id,
        room: channel_id,
        can_speak: p & perms::SPEAK != 0,
        can_video: p & perms::VIDEO != 0,
    })));
    let state = VoiceState {
        user_id: u.id,
        space_id,
        channel_id,
        session,
        self_mute: b.self_mute,
        self_deaf: b.self_deaf,
        server_mute: false,
        camera: false,
        screen: false,
        connected: false,
    };
    st.hub.voice.insert(state.clone());
    broadcast(&st, &conn, space_id, state.json());
    drop(conn);
    expire_if_unconnected(st.clone(), session);

    Ok(Json(json!({
        "answer": answer,
        "bitrate": bitrate,
        "can_speak": p & perms::SPEAK != 0,
        "can_video": p & perms::VIDEO != 0,
    })))
}

#[derive(Deserialize)]
pub struct StateBody {
    self_mute: Option<bool>,
    self_deaf: Option<bool>,
    camera: Option<bool>,
    screen: Option<bool>,
}

/// `PATCH /api/voice/@me`: mute, deafen, camera and screen-share flags.
pub async fn update_me(State(st): State<AppState>, u: AuthUser, Json(b): Json<StateBody>) -> AppResult<Json<Value>> {
    let current = st.hub.voice.of(u.id).ok_or_else(|| AppError::bad("You're not in a voice channel"))?;
    let conn = st.conn();
    if b.camera == Some(true) || b.screen == Some(true) {
        require(&conn, current.space_id, u.id, perms::VIDEO)?;
    }
    let v = st
        .hub
        .voice
        .update(u.id, |v| {
            if let Some(x) = b.self_mute {
                v.self_mute = x;
            }
            if let Some(x) = b.self_deaf {
                v.self_deaf = x;
            }
            if let Some(x) = b.camera {
                v.camera = x;
            }
            if let Some(x) = b.screen {
                v.screen = x;
            }
        })
        .ok_or_else(|| AppError::bad("You're not in a voice channel"))?;
    broadcast(&st, &conn, v.space_id, v.json());
    Ok(Json(v.json()))
}

/// `DELETE /api/voice/@me`: leave voice.
pub async fn leave(State(st): State<AppState>, u: AuthUser) -> AppResult<Json<Value>> {
    let conn = st.conn();
    disconnect_user(&st, &conn, u.id);
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct ModBody {
    server_mute: Option<bool>,
}

/// `PATCH /api/spaces/{id}/voice/{uid}`: server-mute a member (Mute Members).
pub async fn moderate(
    State(st): State<AppState>,
    u: AuthUser,
    Path((id, uid)): Path<(String, String)>,
    Json(b): Json<ModBody>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let target = pid(&uid, "Member")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::MUTE_MEMBERS)?;
    let cur = st.hub.voice.of(target).filter(|v| v.space_id == space_id).ok_or_else(|| AppError::not_found("Voice member"))?;
    if let Some(m) = b.server_mute {
        if target != u.id {
            perms::require_outranks(&conn, space_id, u.id, target)?;
        }
        st.media.send(sfu::Command::SetServerMute { session: cur.session, muted: m });
        if let Some(v) = st.hub.voice.update(target, |v| v.server_mute = m) {
            broadcast(&st, &conn, space_id, v.json());
        }
        crate::models::audit(&conn, space_id, u.id, if m { "voice_mute" } else { "voice_unmute" }, Some(target), "");
    }
    Ok(Json(json!({ "ok": true })))
}

/// `DELETE /api/spaces/{id}/voice/{uid}`: disconnect a member from voice (Mute Members).
pub async fn kick_from_voice(
    State(st): State<AppState>,
    u: AuthUser,
    Path((id, uid)): Path<(String, String)>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let target = pid(&uid, "Member")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::MUTE_MEMBERS)?;
    if target != u.id {
        perms::require_outranks(&conn, space_id, u.id, target)?;
    }
    if st.hub.voice.of(target).is_some_and(|v| v.space_id == space_id) {
        disconnect_user(&st, &conn, target);
        crate::models::audit(&conn, space_id, u.id, "voice_disconnect", Some(target), "");
    }
    Ok(Json(json!({ "ok": true })))
}

/// Used by `Hub` to include voice states when serializing a space.
pub fn space_voice_states(hub: &Hub, space_id: i64) -> Vec<Value> {
    hub.voice.in_space(space_id)
}
