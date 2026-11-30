# Mosaic on your NAS

This folder is everything you need to run a Mosaic server on a home NAS with Docker:
Synology (Container Manager), QNAP (Container Station), TrueNAS SCALE, Unraid, or any
Linux box. It uses the prebuilt image `ghcr.io/kraztypain117/mosaic`, which works on
both Intel/AMD and ARM NASes.

Setup takes about 20 minutes and has four parts.

## 1. Before you start

You need:
- **Docker on the NAS.** Synology: install *Container Manager* from Package Center.
  QNAP: *Container Station*. TrueNAS SCALE and Unraid have Docker built in.
- **A domain name that points at your home.** Most NASes give you one for free.
  On Synology, open *Control Panel → External Access → DDNS* and create
  `yourname.synology.me`. On QNAP it's *myQNAPcloud*. Or use DuckDNS.
- **Access to your router**, to forward two ports.

## 2. Start Mosaic

1. Create a folder on the NAS, e.g. `/docker/mosaic` (Synology: a `docker` shared folder,
   then `mosaic` inside it).
2. Copy `docker-compose.yml` and `.env` from this folder into it, and create an empty
   `data` folder next to them.
3. Edit `.env`:
   - `PUBLIC_ADDRESS`: your DDNS name (e.g. `yourname.synology.me`), or leave `auto`.
   - `PUID` / `PGID`: the IDs of the NAS user that owns the folder. On Synology, enable SSH
     (*Control Panel → Terminal*), run `id yourusername`, and copy the `uid` and `gid` numbers.
   - `INSTANCE_NAME`: whatever you want people to see.
4. Start it:
   - **Synology**: *Container Manager → Project → Create*. Name it `mosaic`, set the path to
     `/docker/mosaic`, choose *Use existing docker-compose.yml*, then *Next → Done*.
   - **QNAP**: *Container Station → Applications → Create*, paste the compose file, and
     add the `.env` values.
   - **TrueNAS SCALE / Unraid / SSH**: `cd /path/to/mosaic && docker compose up -d`.

Check it's running: open `http://<nas-ip>:8080` on your home network. You should see the
Mosaic sign-in page.

## 3. HTTPS and router setup

Browsers only allow microphone and camera access over HTTPS, so friends connect through
your NAS's reverse proxy.

**Router port forwarding** (to the NAS's local IP):

| Port | Protocol | Why |
| --- | --- | --- |
| 443 | TCP | HTTPS (web app, sign-in, chat) |
| 80 | TCP | Only for getting the Let's Encrypt certificate |
| 50000 | **UDP** | Voice and video (or the `MEDIA_PORT` you chose) |

Don't forward 8080. Only the reverse proxy should talk to it.

**Synology reverse proxy:**
1. *Control Panel → Security → Certificate → Add → Get a certificate from Let's Encrypt*
   for `yourname.synology.me`.
2. *Control Panel → Login Portal → Advanced → Reverse Proxy → Create*:
   - Source: protocol **HTTPS**, hostname `yourname.synology.me`, port **443**
   - Destination: protocol **HTTP**, hostname `localhost`, port **8080**
   - *Custom Header* tab → *Create → WebSocket* (this adds the two headers Mosaic's live
     updates need)
3. In the certificate settings, assign the Let's Encrypt certificate to this reverse proxy entry.

**QNAP**: *Control Panel → Network & File Services → Network Access → Reverse Proxy*, with the
same source and destination. Enable WebSocket support. **TrueNAS / Unraid**: use Nginx
Proxy Manager or Caddy (`reverse_proxy localhost:8080`).

## 4. First sign-in

1. Go to `https://yourname.synology.me`.
2. Create an account. **The first account becomes the server owner**, so do this right away.
3. Create a space, then use *Invite people* to send friends a link. They can sign up
   from the link in a browser, or paste your address into the desktop app.

## Everyday tasks

**Update**: Synology *Project → mosaic → Action → Build* (pulls the latest image). Or from SSH:
`docker compose pull && docker compose up -d`. Your data is kept.

**Back up**: everything lives in the `data` folder: the database, uploads and emoji. Include
it in your NAS's normal backup (Hyper Backup, snapshots…). For a perfectly consistent copy,
stop the container first.

**Logs**: Synology *Container Manager → Container → mosaic → Log*, or `docker logs mosaic`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Container exits with "permission denied" | `PUID`/`PGID` don't own the `data` folder. Fix the numbers, or give that user write access to `data`. |
| Chat works but voice says "Connecting…" then fails | UDP 50000 isn't forwarded to the NAS, or `PUBLIC_ADDRESS` is wrong. The log shows `voice: advertising <address>`, which must be your public IP. |
| Voice works for friends outside but not for people at home | Your router doesn't support "NAT loopback/hairpin". Enable it in the router, or have home users connect via the NAS's local address. |
| "Can't reach the server" in the app | The reverse proxy is missing the WebSocket headers (step 3.2). |
| Microphone/camera blocked | You're on `http://`. Use the `https://` address. |
