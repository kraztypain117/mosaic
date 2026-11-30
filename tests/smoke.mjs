// End-to-end smoke test against a running Mosaic server.
// Usage: node tests/smoke.mjs [http://localhost:8080]
// Expects a fresh instance (no accounts yet).

const BASE = process.argv[2] || "http://localhost:8080";
let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
};

async function api(token, method, path, body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + "/api" + path, { method, headers, body: payload });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

function gateway(token) {
  const ws = new WebSocket(BASE.replace(/^http/, "ws") + "/api/gateway");
  ws.onopen = () => ws.send(JSON.stringify({ op: "identify", token }));
  const events = [];
  const waiters = [];
  ws.onmessage = (m) => {
    const ev = JSON.parse(m.data);
    events.push(ev);
    for (const w of [...waiters]) if (w.pred(ev)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(ev); }
  };
  const wait = (pred, ms = 3000) =>
    new Promise((resolve, reject) => {
      const hit = events.find(pred);
      if (hit) return resolve(hit);
      waiters.push({ pred, resolve });
      setTimeout(() => reject(new Error("timeout waiting for event")), ms);
    });
  return { ws, events, wait };
}

// 1x1 transparent PNG
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

const info = await api(null, "GET", "/instance");
ok(info.status === 200 && info.data.needs_setup, "instance reports first-run setup");

const owner = await api(null, "POST", "/auth/register", { username: "alice", password: "correct horse", display_name: "Alice" });
ok(owner.status === 200 && owner.data.user.instance_role === "owner", "first account becomes instance owner");
const A = owner.data.token;

const blocked = await api(null, "POST", "/auth/register", { username: "mallory", password: "password123" });
ok(blocked.status === 403, "invite-only registration blocks uninvited signup");

const space = await api(A, "POST", "/spaces", { name: "Friends" });
ok(space.status === 200 && space.data.channels.length === 2, "create space with #general and a voice channel");
const sid = space.data.id;
const general = space.data.channels.find((c) => c.kind === "text").id;

const inv = await api(A, "POST", `/spaces/${sid}/invites`, { max_uses: 5 });
ok(inv.status === 200 && inv.data.code, "create invite");
const preview = await api(null, "GET", `/invites/${inv.data.code}`);
ok(preview.data?.space?.name === "Friends", "public invite preview");

const bob = await api(null, "POST", "/auth/register", { username: "bob", password: "hunter2hunter2", invite: inv.data.code });
ok(bob.status === 200, "register with space invite code");
const B = bob.data.token;

const ga = gateway(A);
await ga.wait((e) => e.t === "READY");
const gb = gateway(B);
const readyB = await gb.wait((e) => e.t === "READY");
ok(readyB.d.spaces.length === 1 && readyB.d.spaces[0].members.length === 2, "bob's READY includes the space with 2 members");
await ga.wait((e) => e.t === "READY");
await ga.wait((e) => e.t === "PRESENCE_UPDATE" && e.d.user_id === bob.data.user.id && e.d.status === "online");
ok(true, "alice sees bob come online");

const sent = await api(B, "POST", `/channels/${general}/messages`, { content: "hello **world** :wave:", nonce: "n1" });
ok(sent.status === 200, "bob sends a message");
const created = await ga.wait((e) => e.t === "MESSAGE_CREATE" && e.d.id === sent.data.id);
ok(created.d.content.startsWith("hello"), "alice receives MESSAGE_CREATE in real time");

const reply = await api(A, "POST", `/channels/${general}/messages`, { content: "hi bob", reply_to: sent.data.id });
ok(reply.data?.reply_to?.id === sent.data.id, "reply references parent");

const react = await api(A, "PUT", `/messages/${sent.data.id}/reactions/${encodeURIComponent("👍")}`);
ok(react.status === 200, "add unicode reaction");
await gb.wait((e) => e.t === "REACTION_ADD" && e.d.emoji === "👍");
ok(true, "bob receives REACTION_ADD");
const badReact = await api(A, "PUT", `/messages/${sent.data.id}/reactions/hello`);
ok(badReact.status === 400, "reject non-emoji reaction");

const fd = new FormData();
fd.append("name", "party_blob");
fd.append("file", new Blob([PNG], { type: "image/png" }), "party.png");
const emoji = await api(A, "POST", `/spaces/${sid}/emojis`, fd);
ok(emoji.status === 200 && emoji.data.name === "party_blob", "upload custom emoji");
const emojiFile = await fetch(BASE + emoji.data.url);
ok(emojiFile.status === 200, "custom emoji is served");
await gb.wait((e) => e.t === "SPACE_UPSERT" && e.d.emojis?.length === 1);
ok(true, "bob receives the new emoji via SPACE_UPSERT");
const customReact = await api(B, "PUT", `/messages/${sent.data.id}/reactions/c:${emoji.data.id}`);
ok(customReact.status === 200, "react with custom emoji");

const htmlForm = new FormData();
htmlForm.append("file", new Blob(["<script>alert(1)</script>"], { type: "text/html" }), "evil.html");
const att = await api(B, "POST", "/attachments", htmlForm);
ok(att.status === 200, "upload attachment");
const withFile = await api(B, "POST", `/channels/${general}/messages`, { content: "", attachment_ids: [att.data.id] });
ok(withFile.data?.attachments?.length === 1, "message with attachment");
const served = await fetch(BASE + att.data.url);
ok(served.headers.get("content-type") === "application/octet-stream" && served.headers.get("content-disposition")?.startsWith("attachment"),
  "HTML uploads are served as downloads, never rendered");
const reuse = await api(A, "POST", `/channels/${general}/messages`, { content: "steal", attachment_ids: [att.data.id] });
ok(reuse.status === 400, "can't reuse someone else's attachment");

const denied = await api(B, "POST", `/spaces/${sid}/channels`, { name: "bobs-channel" });
ok(denied.status === 403, "member without Manage Channels can't create channels");
const chan = await api(A, "POST", `/spaces/${sid}/channels`, { name: "Memes And Stuff" });
ok(chan.data?.name === "memes-and-stuff", "owner creates channel with normalized name");

const role = await api(A, "POST", `/spaces/${sid}/roles`, { name: "Mods", permissions: (1 << 6) | (1 << 2), color: 0x5865f2 });
ok(role.status === 200, "create role");
const give = await api(A, "PUT", `/spaces/${sid}/members/${bob.data.user.id}/roles/${role.data.id}`);
ok(give.status === 200, "assign role");
const nowAllowed = await api(B, "POST", `/spaces/${sid}/channels`, { name: "bobs-channel" });
ok(nowAllowed.status === 200, "role grants Manage Channels");
const escalate = await api(B, "POST", `/spaces/${sid}/roles`, { name: "x" });
ok(escalate.status === 403, "can't create roles without Manage Roles");
const kickOwner = await api(B, "DELETE", `/spaces/${sid}/members/${owner.data.user.id}`);
ok(kickOwner.status === 403, "can't kick the owner");

const edit = await api(B, "PATCH", `/messages/${sent.data.id}`, { content: "edited" });
ok(edit.data?.edited_at, "edit own message");
const editOther = await api(B, "PATCH", `/messages/${reply.data.id}`, { content: "nope" });
ok(editOther.status === 403, "can't edit others' messages");
const modDelete = await api(B, "DELETE", `/messages/${reply.data.id}`);
ok(modDelete.status === 200, "moderator (Manage Messages) can delete others' messages");

const page = await api(A, "GET", `/channels/${general}/messages?limit=50`);
ok(Array.isArray(page.data) && page.data.length === 2 && page.data[0].id < page.data[1].id, "history returns oldest-first page");
const search = await api(A, "GET", `/spaces/${sid}/search?q=edited`);
ok(search.data?.length === 1, "search finds the edited message");

const outsider = await api(A, "POST", "/admin/invites");
const carol = await api(null, "POST", "/auth/register", { username: "carol", password: "password123", invite: outsider.data.code });
ok(carol.status === 200, "register with instance invite");
const peek = await api(carol.data.token, "GET", `/channels/${general}/messages`);
ok(peek.status === 404, "non-members can't read a space's messages");

const ban = await api(A, "PUT", `/spaces/${sid}/bans/${bob.data.user.id}`, { reason: "test", purge_hours: 1 });
ok(ban.status === 200, "ban member with message purge");
await gb.wait((e) => e.t === "SPACE_DELETE" && e.d.id === sid);
ok(true, "banned member's client removes the space");
const rejoin = await api(B, "POST", `/invites/${inv.data.code}`);
ok(rejoin.status === 403, "banned user can't rejoin via invite");

// ---------------------------------------------------------------- security checks
console.log("\n-- security --");
const home = await fetch(BASE + "/");
const csp = home.headers.get("content-security-policy") || "";
ok(csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'"), "app pages send a strict Content-Security-Policy");
ok(home.headers.get("x-content-type-options") === "nosniff" && home.headers.get("referrer-policy") === "no-referrer", "nosniff + no-referrer headers");

// Attachment URLs carry a secret; a guessed URL without it is 404.
const okUp = new FormData();
okUp.append("file", new Blob([PNG], { type: "image/png" }), "cat.png");
const pic = await api(A, "POST", "/attachments", okUp);
const parts = pic.data.url.split("/"); // /media/attachments/{id}/{secret}/{name}
ok(parts.length === 6 && parts[4].length === 32, "attachment URL includes a 128-bit secret");
const guessed = await fetch(`${BASE}/media/attachments/${parts[3]}/${"0".repeat(32)}/${parts[5]}`);
ok(guessed.status === 404, "attachment with a wrong secret is not served");
const legacy = await fetch(`${BASE}/media/attachments/${parts[3]}/${parts[5]}`);
ok(legacy.status !== 200 || !(legacy.headers.get("content-type") || "").startsWith("image/"), "old guessable URL form doesn't serve the file");

// SVG with a parameterised content type must still download, never render.
const svgUp = new FormData();
svgUp.append("file", new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: "image/svg+xml;charset=utf-8" }), "x.svg");
const svg = await api(A, "POST", "/attachments", svgUp);
const svgRes = await fetch(BASE + svg.data.url);
ok(svgRes.headers.get("content-type") === "application/octet-stream" && (svgRes.headers.get("content-security-policy") || "").includes("sandbox"),
  "SVG upload served as a sandboxed download (no stored XSS)");

// Gateway: no token in URL; bad tokens are rejected.
const bad = await new Promise((resolve) => {
  const ws = new WebSocket(BASE.replace(/^http/, "ws") + "/api/gateway");
  ws.onopen = () => ws.send(JSON.stringify({ op: "identify", token: "not-a-real-token" }));
  ws.onmessage = (m) => resolve(JSON.parse(m.data));
  setTimeout(() => resolve(null), 3000);
});
ok(bad?.t === "INVALID_SESSION" && bad.d.status === 401, "gateway rejects an invalid token");

// Oversized JSON bodies are refused.
const big = await fetch(BASE + "/api/spaces", { method: "POST", headers: { Authorization: `Bearer ${A}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "x".repeat(2_000_000) }) });
ok(big.status === 413, "request bodies over 1 MB are rejected");

// A category from another space can't be attached to a channel.
const other = await api(A, "POST", "/spaces", { name: "Other" });
const foreignCat = other.data.categories[0].id;
const crossCat = await api(A, "PATCH", `/channels/${general}`, { category_id: foreignCat });
ok(crossCat.status === 404, "can't move a channel into another space's category");

// Members without View Channels don't receive messages over the gateway.
const carolTok = carol.data.token;
await api(carolTok, "POST", `/invites/${(await api(A, "POST", `/spaces/${sid}/invites`, {})).data.code}`);
const everyone = (await api(A, "GET", `/spaces/${sid}`)).data.roles.find((r) => r.is_default);
await api(A, "PATCH", `/roles/${everyone.id}`, { permissions: everyone.permissions & ~1 });
const gc = gateway(carolTok);
await gc.wait((e) => e.t === "READY");
const hidden = await api(A, "POST", `/channels/${general}/messages`, { content: "secret plans" });
await new Promise((r) => setTimeout(r, 800));
ok(!gc.events.some((e) => e.t === "MESSAGE_CREATE" && e.d.id === hidden.data.id), "members without View Channels don't receive messages");
const readHidden = await api(carolTok, "GET", `/channels/${general}/messages`);
ok(readHidden.status === 403, "members without View Channels can't fetch history");
await api(A, "PATCH", `/roles/${everyone.id}`, { permissions: everyone.permissions });
gc.ws.close();

// Changing the password signs out other devices.
const second = await api(null, "POST", "/auth/login", { username: "carol", password: "password123" });
await api(carolTok, "PATCH", "/users/@me", { current_password: "password123", new_password: "password456" });
const stale = await api(second.data.token, "GET", "/users/@me");
const still = await api(carolTok, "GET", "/users/@me");
ok(stale.status === 401 && still.status === 200, "password change revokes other sessions, keeps this one");

const wrong = await api(null, "POST", "/auth/login", { username: "alice", password: "nope-nope" });
ok(wrong.status === 401, "wrong password rejected");
const login = await api(null, "POST", "/auth/login", { username: "ALICE", password: "correct horse" });
ok(login.status === 200, "login is case-insensitive on username");

ga.ws.close();
gb.ws.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
