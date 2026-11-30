# Security

## Reporting a vulnerability

Please **don't open a public issue**. Use GitHub's private vulnerability reporting
(*Security → Report a vulnerability* on this repository). You'll get a reply within a
week, and credit in the release notes if you'd like it.

## How Mosaic protects you

**Accounts**
- Passwords hashed with Argon2id; login timing doesn't reveal whether a username exists.
- Session tokens are 256-bit random values; only their SHA-256 hash is stored.
- Sessions expire after 30 days unused; changing your password signs out all other devices.
- Login, registration, invites and other actions are rate-limited per user and per IP.
  Behind a reverse proxy the real client IP is taken from `X-Forwarded-For`, but only
  when the request comes from a local/private address, so it can't be spoofed from
  the internet.

**Access control**
- Every API call checks space membership and Discord-style role permissions server-side;
  role changes can't grant permissions the editor doesn't have.
- Live events (messages, reactions, typing) are only sent to members allowed to view them.
- The voice server enforces Speak/Video permissions on the media itself, so a modified
  client can't talk or stream without permission.

**Content**
- Messages are rendered as React elements, never as HTML.
- Attachment URLs contain a random 128-bit secret.
- Uploads display inline only for an allow-list of image/video/audio types; everything
  else (HTML, SVG, scripts, unknown) downloads. All media responses carry a
  `sandbox` Content-Security-Policy and `nosniff`.
- The web app ships a strict Content-Security-Policy (no inline or third-party scripts),
  `frame-ancestors 'none'`, and `Referrer-Policy: no-referrer`.
- Request bodies are capped at 1 MB except upload endpoints.

**Transport**
- Voice and video are always encrypted (DTLS-SRTP).
- The WebSocket token is sent as the first message, never in the URL, so it can't
  leak into proxy logs.
- Run Mosaic behind HTTPS (Caddy/nginx). The clients warn before sending a password
  to a non-HTTPS server.

**Desktop app**
- Electron with context isolation and sandboxing; no Node.js in the page.
- Camera/microphone/screen permissions are granted only to Mosaic's own pages;
  links open in your browser; navigation and webviews are blocked.
- Electron fuses disable `RunAsNode`, `NODE_OPTIONS` and inspector flags, and the app
  only loads from its integrity-checked bundle.

**Server deployment**
- Docker image is distroless (no shell or package manager) and runs as a non-root user.
- The systemd unit runs as a dedicated user with a hardened sandbox
  (`ProtectSystem=strict`, `NoNewPrivileges`, …).

## Known limitations

- Messages are not end-to-end encrypted yet; the server operator can read them
  (planned for release 2).
- Release builds of the desktop apps are not code-signed yet.
- A determined attacker can lock a specific account out of logging in for 15 minutes
  by repeatedly failing its password (a trade-off against password guessing).
