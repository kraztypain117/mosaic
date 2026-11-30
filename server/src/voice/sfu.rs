//! Selective Forwarding Unit (SFU): one UDP socket carries every voice/video
//! session. Packets from a speaker are forwarded, untouched, to everyone else in
//! the same voice channel ("room"). Opus audio is never decoded or re-encoded.
//!
//! Adapted from str0m's `chat` example (MIT). Runs on its own OS thread because
//! str0m is sans-IO and wants a tight poll loop.
//!
//! Each browser opens one RTCPeerConnection with fixed transceivers in this order:
//!   mid 0 = microphone (audio), mid 1 = camera (video),
//!   mid 2 = screen (video),     mid 3 = screen audio (audio),
//! plus a data channel used for renegotiation. Turning the camera or screen on is
//! a `replaceTrack` on the client, so only the server ever renegotiates (when
//! people join or leave), which avoids offer glare.

use std::collections::VecDeque;
use std::io::ErrorKind;
use std::net::{SocketAddr, UdpSocket};
use std::sync::mpsc::{Receiver, TryRecvError};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::channel::{ChannelData, ChannelId};
use str0m::media::{Direction, KeyframeRequest, KeyframeRequestKind, MediaData, MediaKind, Mid, Rid};
use str0m::net::{Protocol, Receive};
use str0m::{Event, IceConnectionState, Input, Output, Rtc};
use tokio::sync::mpsc::UnboundedSender;

pub enum Command {
    Join(Box<Joiner>),
    Leave { session: u64 },
    SetPermissions { session: u64, can_speak: bool, can_video: bool },
    /// Server-side mute: drop this session's microphone packets.
    SetServerMute { session: u64, muted: bool },
}

pub struct Joiner {
    pub rtc: Rtc,
    pub session: u64,
    pub user_id: i64,
    pub room: i64,
    pub can_speak: bool,
    pub can_video: bool,
}

/// Events the media thread reports back to the async side.
#[derive(Debug)]
pub enum MediaEvent {
    /// The session's connection died (left, closed tab, network loss).
    Ended { session: u64 },
    /// ICE + DTLS finished: media can flow.
    Connected { session: u64 },
}

/// Which source a track carries, decided by its position in the client's offer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Mic,
    Camera,
    Screen,
    ScreenAudio,
}

impl Source {
    fn from_mid(mid: Mid, kind: MediaKind) -> Source {
        match mid.to_string().as_str() {
            "0" => Source::Mic,
            "1" => Source::Camera,
            "2" => Source::Screen,
            "3" => Source::ScreenAudio,
            _ if kind == MediaKind::Audio => Source::Mic,
            _ => Source::Camera,
        }
    }
    fn label(self) -> &'static str {
        match self {
            Source::Mic => "mic",
            Source::Camera => "cam",
            Source::Screen => "screen",
            Source::ScreenAudio => "screenaudio",
        }
    }
    fn is_audio(self) -> bool {
        matches!(self, Source::Mic | Source::ScreenAudio)
    }
}

pub fn run(socket: UdpSocket, public_addr: super::SharedAddr, rx: Receiver<Command>, events: UnboundedSender<MediaEvent>) {
    let mut clients: Vec<Client> = vec![];
    let mut to_propagate: VecDeque<Propagated> = VecDeque::new();
    let mut buf = vec![0; 2000];

    loop {
        // Report and drop dead clients.
        for c in clients.iter().filter(|c| !c.rtc.is_alive()) {
            let _ = events.send(MediaEvent::Ended { session: c.session });
        }
        clients.retain(|c| c.rtc.is_alive());

        // Commands from the API (joins, leaves, permission changes).
        loop {
            match rx.try_recv() {
                Ok(Command::Join(j)) => {
                    let mut client = Client::new(*j);
                    let room = client.room;
                    for track in clients
                        .iter()
                        .filter(|c| c.room == room)
                        .flat_map(|c| c.tracks_in.iter())
                    {
                        client.handle_track_open(Arc::downgrade(&track.id));
                    }
                    clients.push(client);
                }
                Ok(Command::Leave { session }) => {
                    for c in clients.iter_mut().filter(|c| c.session == session) {
                        c.rtc.disconnect();
                    }
                }
                Ok(Command::SetPermissions { session, can_speak, can_video }) => {
                    for c in clients.iter_mut().filter(|c| c.session == session) {
                        c.can_speak = can_speak;
                        c.can_video = can_video;
                    }
                }
                Ok(Command::SetServerMute { session, muted }) => {
                    for c in clients.iter_mut().filter(|c| c.session == session) {
                        c.server_muted = muted;
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => return,
            }
        }

        let mut timeout = Instant::now() + Duration::from_millis(100);
        for client in clients.iter_mut() {
            let t = poll_until_timeout(client, &mut to_propagate, &socket, &events);
            timeout = timeout.min(t);
        }

        if let Some(p) = to_propagate.pop_front() {
            propagate(&p, &mut clients);
            continue;
        }

        let duration = (timeout - Instant::now()).max(Duration::from_millis(1));
        let _ = socket.set_read_timeout(Some(duration));

        let advertised = *public_addr.read().unwrap_or_else(|e| e.into_inner());
        if let Some(input) = read_socket_input(&socket, advertised, &mut buf) {
            if let Some(client) = clients.iter_mut().find(|c| c.rtc.accepts(&input)) {
                client.handle_input(input);
            }
        }

        let now = Instant::now();
        for client in &mut clients {
            client.handle_input(Input::Timeout(now));
        }
    }
}

fn poll_until_timeout(
    client: &mut Client,
    queue: &mut VecDeque<Propagated>,
    socket: &UdpSocket,
    events: &UnboundedSender<MediaEvent>,
) -> Instant {
    loop {
        if !client.rtc.is_alive() {
            return Instant::now();
        }
        let propagated = client.poll_output(socket, events);
        if let Propagated::Timeout(t) = propagated {
            return t;
        }
        queue.push_back(propagated)
    }
}

fn propagate(propagated: &Propagated, clients: &mut [Client]) {
    let Some(origin) = propagated.client_id() else { return };
    let Some(room) = clients.iter().find(|c| c.session == origin).map(|c| c.room) else {
        return;
    };
    for client in clients.iter_mut().filter(|c| c.room == room && c.session != origin) {
        match propagated {
            Propagated::TrackOpen(_, track_in) => client.handle_track_open(track_in.clone()),
            Propagated::MediaData(_, data) => client.handle_media_data_out(origin, data),
            Propagated::KeyframeRequest(_, req, source, mid_in) => {
                if *source == client.session {
                    client.handle_keyframe_request(*req, *mid_in)
                }
            }
            Propagated::Noop | Propagated::Timeout(_) => {}
        }
    }
}

fn read_socket_input<'a>(socket: &UdpSocket, public_addr: SocketAddr, buf: &'a mut Vec<u8>) -> Option<Input<'a>> {
    buf.resize(2000, 0);
    match socket.recv_from(buf) {
        Ok((n, source)) => {
            buf.truncate(n);
            let contents = buf.as_slice().try_into().ok()?;
            Some(Input::Receive(
                Instant::now(),
                Receive {
                    proto: Protocol::Udp,
                    source,
                    // The socket may be bound to 0.0.0.0 (e.g. in Docker); packets are
                    // addressed to the advertised candidate, so report that.
                    destination: public_addr,
                    contents,
                },
            ))
        }
        Err(e) => match e.kind() {
            ErrorKind::WouldBlock | ErrorKind::TimedOut => None,
            _ => {
                tracing::warn!("media socket read failed: {e}");
                std::thread::sleep(Duration::from_millis(10));
                None
            }
        },
    }
}

struct Client {
    session: u64,
    user_id: i64,
    room: i64,
    can_speak: bool,
    can_video: bool,
    server_muted: bool,
    connected: bool,
    rtc: Rtc,
    pending: Option<SdpPendingOffer>,
    cid: Option<ChannelId>,
    tracks_in: Vec<TrackInEntry>,
    tracks_out: Vec<TrackOut>,
    chosen_rid: Option<Rid>,
}

#[derive(Debug)]
struct TrackIn {
    origin: u64,
    user_id: i64,
    mid: Mid,
    kind: MediaKind,
    source: Source,
}

struct TrackInEntry {
    id: Arc<TrackIn>,
    last_keyframe_request: Option<Instant>,
}

struct TrackOut {
    track_in: Weak<TrackIn>,
    state: TrackOutState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrackOutState {
    ToOpen,
    Negotiating(Mid),
    Open(Mid),
    ToStop(Mid),
    NegotiatingStop(Mid),
}

impl TrackOut {
    fn mid(&self) -> Option<Mid> {
        match self.state {
            TrackOutState::ToOpen => None,
            TrackOutState::Negotiating(m)
            | TrackOutState::Open(m)
            | TrackOutState::ToStop(m)
            | TrackOutState::NegotiatingStop(m) => Some(m),
        }
    }
}

impl Client {
    fn new(j: Joiner) -> Client {
        Client {
            session: j.session,
            user_id: j.user_id,
            room: j.room,
            can_speak: j.can_speak,
            can_video: j.can_video,
            server_muted: false,
            connected: false,
            rtc: j.rtc,
            pending: None,
            cid: None,
            tracks_in: vec![],
            tracks_out: vec![],
            chosen_rid: None,
        }
    }

    fn handle_input(&mut self, input: Input) {
        if !self.rtc.is_alive() {
            return;
        }
        if let Err(e) = self.rtc.handle_input(input) {
            tracing::debug!("voice session {} disconnected: {e:?}", self.session);
            self.rtc.disconnect();
        }
    }

    fn poll_output(&mut self, socket: &UdpSocket, events: &UnboundedSender<MediaEvent>) -> Propagated {
        if !self.rtc.is_alive() {
            return Propagated::Noop;
        }
        if self.negotiate_if_needed() {
            return Propagated::Noop;
        }
        match self.rtc.poll_output() {
            Ok(output) => self.handle_output(output, socket, events),
            Err(e) => {
                tracing::debug!("voice session {} poll failed: {e:?}", self.session);
                self.rtc.disconnect();
                Propagated::Noop
            }
        }
    }

    fn handle_output(&mut self, output: Output, socket: &UdpSocket, events: &UnboundedSender<MediaEvent>) -> Propagated {
        match output {
            Output::Transmit(t) => {
                let _ = socket.send_to(&t.contents, t.destination);
                Propagated::Noop
            }
            Output::Timeout(t) => Propagated::Timeout(t),
            Output::Event(e) => match e {
                Event::Connected => {
                    if !self.connected {
                        self.connected = true;
                        let _ = events.send(MediaEvent::Connected { session: self.session });
                    }
                    Propagated::Noop
                }
                Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                    self.rtc.disconnect();
                    Propagated::Noop
                }
                Event::MediaAdded(e) => self.handle_media_added(e.mid, e.kind),
                Event::MediaData(data) => self.handle_media_data_in(data),
                Event::KeyframeRequest(req) => self.handle_incoming_keyframe_req(req),
                Event::ChannelOpen(cid, _) => {
                    self.cid = Some(cid);
                    Propagated::Noop
                }
                Event::ChannelData(data) => self.handle_channel_data(data),
                _ => Propagated::Noop,
            },
        }
    }

    fn handle_media_added(&mut self, mid: Mid, kind: MediaKind) -> Propagated {
        let entry = TrackInEntry {
            id: Arc::new(TrackIn {
                origin: self.session,
                user_id: self.user_id,
                mid,
                kind,
                source: Source::from_mid(mid, kind),
            }),
            last_keyframe_request: None,
        };
        let weak = Arc::downgrade(&entry.id);
        self.tracks_in.push(entry);
        Propagated::TrackOpen(self.session, weak)
    }

    fn handle_media_data_in(&mut self, data: MediaData) -> Propagated {
        let source = self
            .tracks_in
            .iter()
            .find(|t| t.id.mid == data.mid)
            .map(|t| t.id.source)
            .unwrap_or(Source::Mic);
        // Enforce permissions server-side, whatever the client sends.
        let allowed = if source.is_audio() {
            self.can_speak && !(source == Source::Mic && self.server_muted)
        } else {
            self.can_video
        };
        if !allowed {
            return Propagated::Noop;
        }
        if !data.contiguous {
            self.request_keyframe_throttled(data.mid, data.rid, KeyframeRequestKind::Fir);
        }
        Propagated::MediaData(self.session, data)
    }

    fn request_keyframe_throttled(&mut self, mid: Mid, rid: Option<Rid>, kind: KeyframeRequestKind) {
        let Some(mut writer) = self.rtc.writer(mid) else { return };
        let Some(entry) = self.tracks_in.iter_mut().find(|t| t.id.mid == mid) else { return };
        if entry.last_keyframe_request.is_some_and(|t| t.elapsed() < Duration::from_secs(1)) {
            return;
        }
        let _ = writer.request_keyframe(rid, kind);
        entry.last_keyframe_request = Some(Instant::now());
    }

    fn handle_incoming_keyframe_req(&self, mut req: KeyframeRequest) -> Propagated {
        let Some(track_out) = self.tracks_out.iter().find(|t| t.mid() == Some(req.mid)) else {
            return Propagated::Noop;
        };
        let Some(track_in) = track_out.track_in.upgrade() else {
            return Propagated::Noop;
        };
        req.rid = self.chosen_rid;
        Propagated::KeyframeRequest(self.session, req, track_in.origin, track_in.mid)
    }

    fn negotiate_if_needed(&mut self) -> bool {
        if self.cid.is_none() || self.pending.is_some() {
            return false;
        }
        for track in &mut self.tracks_out {
            if let TrackOutState::Open(m) = track.state {
                if track.track_in.upgrade().is_none() {
                    track.state = TrackOutState::ToStop(m);
                }
            }
        }
        let mut change = self.rtc.sdp_api();
        for track in &mut self.tracks_out {
            match track.state {
                TrackOutState::ToOpen => {
                    if let Some(t) = track.track_in.upgrade() {
                        // msid "<source>-<user id>" for both stream and track: the client
                        // reads the stream id (spec-guaranteed in every browser; only
                        // Chromium also copies the track id) to know whose mic/cam this is.
                        let label = format!("{}-{}", t.source.label(), t.user_id);
                        let mid = change.add_media(t.kind, Direction::SendOnly, Some(label.clone()), Some(label), None);
                        track.state = TrackOutState::Negotiating(mid);
                    }
                }
                TrackOutState::ToStop(mid) => {
                    change.stop_media(mid);
                    track.state = TrackOutState::NegotiatingStop(mid);
                }
                _ => {}
            }
        }
        if !change.has_changes() {
            return false;
        }
        let Some((offer, pending)) = change.apply() else {
            return false;
        };
        let Some(mut channel) = self.cid.and_then(|id| self.rtc.channel(id)) else {
            return false;
        };
        let Ok(json) = serde_json::to_string(&offer) else { return false };
        if channel.write(false, json.as_bytes()).is_err() {
            return false;
        }
        self.pending = Some(pending);
        true
    }

    fn handle_channel_data(&mut self, d: ChannelData) -> Propagated {
        if let Ok(offer) = serde_json::from_slice::<SdpOffer>(&d.data) {
            self.handle_offer(offer);
        } else if let Ok(answer) = serde_json::from_slice::<SdpAnswer>(&d.data) {
            self.handle_answer(answer);
        }
        Propagated::Noop
    }

    fn handle_offer(&mut self, offer: SdpOffer) {
        // We don't expect client-initiated renegotiation, but handle it gracefully.
        self.pending = None;
        let Ok(answer) = self.rtc.sdp_api().accept_offer(offer) else {
            self.rtc.disconnect();
            return;
        };
        for track in &mut self.tracks_out {
            match track.state {
                TrackOutState::Negotiating(_) => track.state = TrackOutState::ToOpen,
                TrackOutState::NegotiatingStop(m) => track.state = TrackOutState::ToStop(m),
                _ => {}
            }
        }
        if let (Some(mut channel), Ok(json)) = (self.cid.and_then(|id| self.rtc.channel(id)), serde_json::to_string(&answer)) {
            let _ = channel.write(false, json.as_bytes());
        }
    }

    fn handle_answer(&mut self, answer: SdpAnswer) {
        if let Some(pending) = self.pending.take() {
            if self.rtc.sdp_api().accept_answer(pending, answer).is_err() {
                self.rtc.disconnect();
                return;
            }
            for track in &mut self.tracks_out {
                if let TrackOutState::Negotiating(m) = track.state {
                    track.state = TrackOutState::Open(m);
                }
            }
            self.tracks_out.retain(|t| !matches!(t.state, TrackOutState::NegotiatingStop(_)));
        }
    }

    fn handle_track_open(&mut self, track_in: Weak<TrackIn>) {
        self.tracks_out.push(TrackOut { track_in, state: TrackOutState::ToOpen });
    }

    fn handle_media_data_out(&mut self, origin: u64, data: &MediaData) {
        let Some(mid) = self
            .tracks_out
            .iter()
            .find(|o| o.track_in.upgrade().filter(|i| i.origin == origin && i.mid == data.mid).is_some())
            .and_then(|o| match o.state {
                TrackOutState::Open(m) => Some(m),
                _ => None,
            })
        else {
            return;
        };
        if data.rid.is_some() && data.rid != Some("h".into()) {
            return; // simulcast layer selection comes later; forward the top layer only
        }
        if self.chosen_rid != data.rid {
            self.chosen_rid = data.rid;
        }
        let Some(writer) = self.rtc.writer(mid) else { return };
        let Some(pt) = writer.match_params(data.params) else { return };
        if let Err(e) = writer.write(pt, data.network_time, data.time, data.data.clone()) {
            tracing::debug!("voice session {} write failed: {e:?}", self.session);
            self.rtc.disconnect();
        }
    }

    fn handle_keyframe_request(&mut self, req: KeyframeRequest, mid_in: Mid) {
        if !self.tracks_in.iter().any(|i| i.id.mid == mid_in) {
            return;
        }
        if let Some(mut writer) = self.rtc.writer(mid_in) {
            let _ = writer.request_keyframe(req.rid, req.kind);
        }
    }
}

#[allow(clippy::large_enum_variant)]
enum Propagated {
    Noop,
    Timeout(Instant),
    TrackOpen(u64, Weak<TrackIn>),
    MediaData(u64, MediaData),
    KeyframeRequest(u64, KeyframeRequest, u64, Mid),
}

impl Propagated {
    fn client_id(&self) -> Option<u64> {
        match self {
            Propagated::TrackOpen(c, _) | Propagated::MediaData(c, _) | Propagated::KeyframeRequest(c, _, _, _) => Some(*c),
            _ => None,
        }
    }
}
