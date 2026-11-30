# Mosaic

Self-hosted chat, voice and video for friends and communities: spaces, channels, roles, custom emoji, GIFs, high-quality Opus voice, video and screen sharing. You get one small server you run on Linux (bare metal or Docker), and clients for **the browser, Windows, macOS and Linux**.

> **Status: v0.2.** Text chat (Phase 1) and voice, video and screen share (Phase 2) work and are tested end-to-end. The Discord importer is next.

## Features

**Chat**
- Spaces (like Discord servers) with categories, text, announcement and voice channels
- Real-time messages, replies, edits, pins, reactions, typing indicators, unread markers, search
- Markdown: bold, italics, underline, strikethrough, spoilers, quotes, headings and code blocks
- Custom static and animated emoji per space, usable across spaces; a full Unicode picker; `:shortcode:`, `@mention` and `#channel` autocomplete
- GIF uploads, plus Tenor GIF search if you add an API key
- File uploads with inline image, video and audio players
- Roles and permissions modelled on Discord's, invite links, kick and ban, an audit log, and instance admin

**Voice and video**
- **Opus audio at 96 kbps by default** (Discord's default is 64 kbps), adjustable per channel from 8 to 510 kbps. Stereo music mode turns off all audio processing.
- The server forwards each person's audio to everyone else without re-encoding, so what listeners hear is exactly what the speaker's client sent.
- Voice activity or push-to-talk. The desktop app's push-to-talk works even when another app is focused.
- Noise suppression, echo cancellation and auto gain, each switchable, plus per-user volume from 0 to 200%
- Camera, and screen share at 1080p 30 fps (clarity) or 60 fps (smoothness), with system audio on Windows
- Speaking indicators, mute and deafen, and moderator server-mute and disconnect
- All media goes over **one UDP port**, so it's simple to firewall and simple to run in Docker

## Run a server

You need a Linux machine that clients can reach (a VPS, or a home server with port forwarding) and ideally a domain name. Browsers only allow microphone and camera access on **HTTPS** sites, so plan to put Mosaic behind Caddy or nginx.

**Ports to open:** TCP 80 and 443 for the web, and **UDP 50000 for voice and video**.

### Option A: Docker (recommended)

> **Running it on a NAS** (Synology, QNAP, TrueNAS, Unraid)? Use the ready-made bundle in [`nas/`](nas/README.md).

```sh
git clone https://github.com/kraztypain117/mosaic.git && cd mosaic
# edit docker-compose.yml: set MOSAIC_PUBLIC_IP to your server's public IP
docker compose up -d
```

The image is about 60 MB (a distroless base that runs as a non-root user). Data lives in the `mosaic-data` volume. Then point Caddy at `localhost:8080` (see `deploy/Caddyfile`), open your domain and create the first account; it becomes the instance owner.

On Linux you can use `network_mode: host` instead of port mappings. The public IP is then detected automatically.

### Option B: Linux with systemd

```sh
# build (needs Rust 1.82+ and Node 20+), or download a release tarball
(cd client && npm ci && npm run build)
(cd server && cargo build --release)

sudo ./deploy/install.sh         # installs to /opt/mosaic, config in /etc/mosaic, data in /var/lib/mosaic
sudo ufw allow 80,443/tcp && sudo ufw allow 50000/udp
# HTTPS: apt install caddy, copy deploy/Caddyfile to /etc/caddy/Caddyfile with your domain, then systemctl reload caddy
```

`install.sh` creates a locked-down `mosaic` system user and a hardened systemd unit (`deploy/mosaic.service`). It writes a starter config with your public IP detected. Re-run it to upgrade; your config and data are kept. Logs: `journalctl -u mosaic -f`.

### Configuration (`mosaic.toml`)

| Key | Default | Notes |
| --- | --- | --- |
| `bind` | `0.0.0.0:8080` | Use `127.0.0.1:8080` behind a reverse proxy |
| `instance_name` | `Mosaic` | Shown on the sign-in page |
| `data_dir` | `./data` | SQLite database and uploads |
| `client_dir` | `./client/dist` | Built web client |
| `registration` | `invite` | `open`, `invite` or `closed`. A space invite link also lets people sign up. |
| `allow_space_creation` | `true` | If false, only instance admins create spaces |
| `max_upload_mb` | `25` | |
| `max_emoji_kb` / `max_emoji_per_space` | `512` / `200` | |
| `tenor_api_key` | unset | Enables GIF search |
| `media_port` | `50000` | UDP port for all voice and video |
| `media_bind_ip` | `0.0.0.0` | |
| `public_ip` | interface IP | Where clients send voice/video: an IP, a dynamic-DNS hostname (re-resolved every 5 min), or `auto` (looks up your public IP every 5 min). **Set this behind a home router or in Docker.** |

Environment variables override the file: `MOSAIC_BIND`, `MOSAIC_DATA_DIR`, `MOSAIC_CLIENT_DIR`, `MOSAIC_INSTANCE_NAME`, `MOSAIC_REGISTRATION`, `MOSAIC_TENOR_API_KEY`, `MOSAIC_PUBLIC_IP` and `MOSAIC_MEDIA_PORT`.

**Voice troubleshooting:** if people can chat but voice never connects, the UDP port isn't reachable. Check the firewall or port forward for UDP `media_port`, and check that `public_ip` is the address clients can reach. The server logs the address it advertises at startup.

## Clients

| Platform | How |
| --- | --- |
| Browser | Open your server's address. Tested in Chrome and Firefox (voice, video and screen share). Safari uses the same standard APIs but isn't tested yet. Can be installed as a PWA. |
| Windows | `Mosaic-Setup-x.y.z.exe` from Releases |
| macOS | `Mosaic-x.y.z.dmg` (Apple Silicon and Intel) from Releases |
| Linux | `Mosaic-x.y.z.AppImage` or `.deb` from Releases |

The desktop apps are the same client in Electron (Chromium), so voice and video behave the same on every OS. They add a few native features: **global push-to-talk**, a screen and window picker, system-audio sharing on Windows, and a tray icon that keeps you in voice when the window is closed. On first launch they ask for your server's address.

Release builds are **unsigned** for now. On Windows, click *More info → Run anyway* in SmartScreen. On macOS, right-click the app and choose *Open* the first time. Global push-to-talk on macOS needs Mosaic allowed under *System Settings → Privacy & Security → Accessibility*. Wayland sessions don't allow global key hooks, so push-to-talk there works only while Mosaic is focused.

### Building installers

```sh
(cd client && npm ci && npm run build)
cd desktop && npm ci
npm run dist:linux     # AppImage + deb
npm run dist:win       # NSIS installer (on Windows)
npm run dist:mac       # dmg (on macOS)
```

Pushing a `v*` tag runs `.github/workflows/release.yml`. It builds the Windows, macOS and Linux installers, the Linux server tarballs (x86_64 and arm64) and a multi-arch Docker image on `ghcr.io`, then publishes a GitHub release.

## Development

```sh
cd server && cargo run -- --init          # API on :8080, voice on UDP :50000
cd client && npm run dev                  # UI on :5173, proxies /api and /media to :8080
cd desktop && npm start                   # desktop shell around client/dist
node tests/smoke.mjs http://localhost:8080   # end-to-end API test (fresh, empty instance)
```

### Layout

```
server/              Rust: axum + SQLite + str0m (WebRTC), one binary
  src/routes/        REST: users, spaces, messages, gifs
  src/gateway.rs     WebSocket event stream
  src/voice/         voice registry and HTTP endpoints; sfu.rs is the media forwarder
client/              React + TypeScript + Vite (the web app, also bundled into desktop)
  src/voice.ts       WebRTC engine: mic, camera, screen, push-to-talk, per-user volume
desktop/             Electron shell: global push-to-talk, screen picker, tray
deploy/              systemd unit, install script, Caddy and nginx configs
tests/smoke.mjs      end-to-end API test
```

### How voice works

1. The client opens one `RTCPeerConnection` with four send slots (mic, camera, screen, screen audio) and a data channel, then `POST`s its SDP offer to `/api/channels/{id}/voice`.
2. The server answers and hands the connection to the SFU thread, which owns one UDP socket for every session.
3. The SFU forwards each RTP packet, untouched, to everyone else in the same voice channel, after checking the sender has the Speak or Video permission. When people join or leave, the server renegotiates over the data channel.
4. Turning the camera or screen on just swaps a track into an existing slot, so no renegotiation is needed.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
