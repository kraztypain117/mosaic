//! Messages, reactions, pins, typing, read state, search and attachments.

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::hub::event;
use crate::ids::{new_id, now_ms};
use crate::models::{self, s};
use crate::perms::{self, require};
use crate::routes::spaces::{pid, remove_attachment_files};
use crate::state::AppState;
use crate::uploads;
use axum::{
    body::Body,
    extract::{Multipart, Path, Query, Request, State},
    http::{header, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use tower::ServiceExt;
use tower_http::services::ServeFile;

const MAX_CONTENT: usize = 4000;
const MAX_ATTACHMENTS: usize = 10;

/// Look up a message's channel, space and author.
fn message_meta(conn: &Connection, id: i64) -> AppResult<(i64, i64, i64)> {
    conn.query_row(
        "SELECT m.channel_id, c.space_id, m.author_id FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .optional()?
    .ok_or_else(|| AppError::not_found("Message"))
}

#[derive(Deserialize)]
pub struct ListQuery {
    before: Option<String>,
    after: Option<String>,
    limit: Option<i64>,
}

pub async fn list_messages(
    State(st): State<AppState>,
    u: AuthUser,
    Path(cid): Path<String>,
    Query(q): Query<ListQuery>,
) -> AppResult<Json<Value>> {
    let channel_id = pid(&cid, "Channel")?;
    let conn = st.conn();
    let space_id = perms::channel_space(&conn, channel_id)?;
    require(&conn, space_id, u.id, perms::VIEW_CHANNELS)?;
    let limit = q.limit.unwrap_or(50).clamp(1, 100);
    let before = q.before.as_deref().and_then(crate::ids::parse);
    let after = q.after.as_deref().and_then(crate::ids::parse);
    let ids: Vec<i64> = if let Some(after) = after {
        let mut stmt = conn.prepare_cached(
            "SELECT id FROM messages WHERE channel_id = ?1 AND id > ?2 ORDER BY id ASC LIMIT ?3",
        )?;
        let r = stmt.query_map(params![channel_id, after, limit], |r| r.get(0))?.collect::<Result<_, _>>()?;
        r
    } else {
        let mut stmt = conn.prepare_cached(
            "SELECT id FROM messages WHERE channel_id = ?1 AND id < ?2 ORDER BY id DESC LIMIT ?3",
        )?;
        let mut r: Vec<i64> = stmt
            .query_map(params![channel_id, before.unwrap_or(i64::MAX), limit], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        r.reverse();
        r
    };
    let msgs: Vec<Value> = ids
        .into_iter()
        .map(|id| models::message_json(&conn, id))
        .collect::<AppResult<_>>()?;
    Ok(Json(Value::Array(msgs)))
}

#[derive(Deserialize)]
pub struct NewMessage {
    #[serde(default)]
    content: String,
    reply_to: Option<String>,
    #[serde(default)]
    attachment_ids: Vec<String>,
    nonce: Option<String>,
}

pub async fn send_message(
    State(st): State<AppState>,
    u: AuthUser,
    Path(cid): Path<String>,
    Json(b): Json<NewMessage>,
) -> AppResult<Json<Value>> {
    let channel_id = pid(&cid, "Channel")?;
    if !st.limiter.check(&format!("msg:{}", u.id), 10, Duration::from_secs(5)) {
        return Err(AppError::too_many());
    }
    let content = b.content.trim_end().to_string();
    if content.chars().count() > MAX_CONTENT {
        return Err(AppError::bad(format!("Messages can be at most {MAX_CONTENT} characters")));
    }
    if content.trim().is_empty() && b.attachment_ids.is_empty() {
        return Err(AppError::bad("Message is empty"));
    }
    if b.attachment_ids.len() > MAX_ATTACHMENTS {
        return Err(AppError::bad(format!("At most {MAX_ATTACHMENTS} attachments per message")));
    }
    let conn = st.conn();
    let space_id = perms::channel_space(&conn, channel_id)?;
    let p = require(&conn, space_id, u.id, perms::SEND_MESSAGES | perms::VIEW_CHANNELS)?;
    if p & (perms::SEND_MESSAGES | perms::VIEW_CHANNELS) != (perms::SEND_MESSAGES | perms::VIEW_CHANNELS) {
        return Err(AppError::forbidden("You can't send messages here"));
    }
    let kind: String = conn.query_row("SELECT kind FROM channels WHERE id = ?1", [channel_id], |r| r.get(0))?;
    if kind == "announcement" && p & perms::MANAGE_MESSAGES == 0 {
        return Err(AppError::forbidden("Only moderators can post in announcement channels"));
    }
    let mut attachment_ids = Vec::new();
    if !b.attachment_ids.is_empty() {
        if p & perms::ATTACH_FILES == 0 {
            return Err(AppError::forbidden("You can't attach files here"));
        }
        for raw in &b.attachment_ids {
            let aid = pid(raw, "Attachment")?;
            let ok = conn
                .query_row(
                    "SELECT 1 FROM attachments WHERE id = ?1 AND uploader_id = ?2 AND message_id IS NULL",
                    params![aid, u.id],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            if !ok {
                return Err(AppError::bad("Attachment not found or already used"));
            }
            attachment_ids.push(aid);
        }
    }
    let reply_to = match b.reply_to.as_deref().filter(|r| !r.is_empty()) {
        Some(r) => {
            let rid = pid(r, "Message")?;
            let (rc, _, _) = message_meta(&conn, rid)?;
            if rc != channel_id {
                return Err(AppError::bad("You can only reply to messages in the same channel"));
            }
            Some(rid)
        }
        None => None,
    };

    let id = new_id();
    conn.execute(
        "INSERT INTO messages (id, channel_id, author_id, content, reply_to, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, channel_id, u.id, content, reply_to, now_ms()],
    )?;
    for aid in &attachment_ids {
        conn.execute("UPDATE attachments SET message_id = ?1 WHERE id = ?2", params![id, aid])?;
    }
    conn.execute(
        "INSERT INTO read_states (user_id, channel_id, last_read_id) VALUES (?1, ?2, ?3)
         ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read_id = excluded.last_read_id",
        params![u.id, channel_id, id],
    )?;
    let mut msg = models::message_json(&conn, id)?;
    if let Some(nonce) = b.nonce {
        msg["nonce"] = Value::String(nonce.chars().take(64).collect());
    }
    st.hub.send_space_viewers(&conn, space_id, &event("MESSAGE_CREATE", msg.clone()));
    Ok(Json(msg))
}

#[derive(Deserialize)]
pub struct EditMessage {
    content: String,
}

pub async fn edit_message(
    State(st): State<AppState>,
    u: AuthUser,
    Path(mid): Path<String>,
    Json(b): Json<EditMessage>,
) -> AppResult<Json<Value>> {
    let id = pid(&mid, "Message")?;
    let conn = st.conn();
    let (_, space_id, author) = message_meta(&conn, id)?;
    if author != u.id {
        return Err(AppError::forbidden("You can only edit your own messages"));
    }
    perms::space_perms(&conn, space_id, u.id)?;
    let content = b.content.trim_end().to_string();
    if content.chars().count() > MAX_CONTENT {
        return Err(AppError::bad(format!("Messages can be at most {MAX_CONTENT} characters")));
    }
    let has_files: bool = conn
        .query_row("SELECT 1 FROM attachments WHERE message_id = ?1 LIMIT 1", [id], |_| Ok(()))
        .optional()?
        .is_some();
    if content.trim().is_empty() && !has_files {
        return Err(AppError::bad("Message is empty; delete it instead"));
    }
    conn.execute(
        "UPDATE messages SET content = ?1, edited_at = ?2 WHERE id = ?3",
        params![content, now_ms(), id],
    )?;
    let msg = models::message_json(&conn, id)?;
    st.hub.send_space_viewers(&conn, space_id, &event("MESSAGE_UPDATE", msg.clone()));
    Ok(Json(msg))
}

pub async fn delete_message(State(st): State<AppState>, u: AuthUser, Path(mid): Path<String>) -> AppResult<Json<Value>> {
    let id = pid(&mid, "Message")?;
    let conn = st.conn();
    let (channel_id, space_id, author) = message_meta(&conn, id)?;
    let p = perms::space_perms(&conn, space_id, u.id)?;
    if author != u.id && p & perms::MANAGE_MESSAGES == 0 {
        return Err(AppError::forbidden("You can't delete that message"));
    }
    let mut stmt = conn.prepare("SELECT id FROM attachments WHERE message_id = ?1")?;
    let files: Vec<i64> = stmt.query_map([id], |r| r.get(0))?.collect::<Result<_, _>>()?;
    drop(stmt);
    conn.execute("DELETE FROM messages WHERE id = ?1", [id])?;
    remove_attachment_files(&st, &files);
    if author != u.id {
        models::audit(&conn, space_id, u.id, "message_delete", Some(author), &mid);
    }
    st.hub.send_space_viewers(
        &conn,
        space_id,
        &event("MESSAGE_DELETE", json!({ "id": s(id), "channel_id": s(channel_id), "space_id": s(space_id) })),
    );
    Ok(Json(json!({ "ok": true })))
}

// ---- Reactions -------------------------------------------------------------

/// Reactions are either a Unicode emoji or `c:<custom emoji id>`.
fn validate_reaction(conn: &Connection, emoji: &str) -> AppResult<()> {
    if let Some(id) = emoji.strip_prefix("c:") {
        let id = pid(id, "Emoji")?;
        let exists = conn
            .query_row("SELECT 1 FROM emojis WHERE id = ?1", [id], |_| Ok(()))
            .optional()?
            .is_some();
        if !exists {
            return Err(AppError::not_found("Emoji"));
        }
        return Ok(());
    }
    let ok = !emoji.is_empty()
        && emoji.len() <= 64
        && !emoji.chars().any(|c| c.is_whitespace() || c.is_control() || c.is_ascii_punctuation() && c != '#' && c != '*')
        && !emoji.chars().all(|c| c.is_ascii_alphanumeric());
    if !ok {
        return Err(AppError::bad("That isn't an emoji"));
    }
    Ok(())
}

pub async fn add_reaction(
    State(st): State<AppState>,
    u: AuthUser,
    Path((mid, emoji)): Path<(String, String)>,
) -> AppResult<Json<Value>> {
    let id = pid(&mid, "Message")?;
    if !st.limiter.check(&format!("react:{}", u.id), 30, Duration::from_secs(10)) {
        return Err(AppError::too_many());
    }
    let conn = st.conn();
    let (channel_id, space_id, _) = message_meta(&conn, id)?;
    require(&conn, space_id, u.id, perms::ADD_REACTIONS)?;
    validate_reaction(&conn, &emoji)?;
    let distinct: i64 = conn.query_row(
        "SELECT COUNT(DISTINCT emoji) FROM reactions WHERE message_id = ?1 AND emoji != ?2",
        params![id, emoji],
        |r| r.get(0),
    )?;
    if distinct >= 20 {
        return Err(AppError::bad("That message has too many different reactions"));
    }
    let added = conn.execute(
        "INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![id, u.id, emoji, now_ms()],
    )?;
    if added > 0 {
        st.hub.send_space_viewers(
            &conn,
            space_id,
            &event(
                "REACTION_ADD",
                json!({ "message_id": s(id), "channel_id": s(channel_id), "space_id": s(space_id), "emoji": emoji, "user_id": s(u.id) }),
            ),
        );
    }
    Ok(Json(json!({ "ok": true })))
}

pub async fn remove_reaction(
    State(st): State<AppState>,
    u: AuthUser,
    Path((mid, emoji)): Path<(String, String)>,
) -> AppResult<Json<Value>> {
    let id = pid(&mid, "Message")?;
    let conn = st.conn();
    let (channel_id, space_id, _) = message_meta(&conn, id)?;
    perms::space_perms(&conn, space_id, u.id)?;
    let removed = conn.execute(
        "DELETE FROM reactions WHERE message_id = ?1 AND user_id = ?2 AND emoji = ?3",
        params![id, u.id, emoji],
    )?;
    if removed > 0 {
        st.hub.send_space_viewers(
            &conn,
            space_id,
            &event(
                "REACTION_REMOVE",
                json!({ "message_id": s(id), "channel_id": s(channel_id), "space_id": s(space_id), "emoji": emoji, "user_id": s(u.id) }),
            ),
        );
    }
    Ok(Json(json!({ "ok": true })))
}

// ---- Pins, typing, read state, search -------------------------------------

async fn set_pin(st: AppState, u: AuthUser, cid: String, mid: String, pinned: bool) -> AppResult<Json<Value>> {
    let channel_id = pid(&cid, "Channel")?;
    let id = pid(&mid, "Message")?;
    let conn = st.conn();
    let (msg_channel, space_id, _) = message_meta(&conn, id)?;
    if msg_channel != channel_id {
        return Err(AppError::not_found("Message"));
    }
    require(&conn, space_id, u.id, perms::MANAGE_MESSAGES)?;
    conn.execute("UPDATE messages SET pinned = ?1 WHERE id = ?2", params![pinned, id])?;
    let msg = models::message_json(&conn, id)?;
    st.hub.send_space_viewers(&conn, space_id, &event("MESSAGE_UPDATE", msg));
    Ok(Json(json!({ "ok": true })))
}

pub async fn pin(State(st): State<AppState>, u: AuthUser, Path((cid, mid)): Path<(String, String)>) -> AppResult<Json<Value>> {
    set_pin(st, u, cid, mid, true).await
}

pub async fn unpin(State(st): State<AppState>, u: AuthUser, Path((cid, mid)): Path<(String, String)>) -> AppResult<Json<Value>> {
    set_pin(st, u, cid, mid, false).await
}

pub async fn list_pins(State(st): State<AppState>, u: AuthUser, Path(cid): Path<String>) -> AppResult<Json<Value>> {
    let channel_id = pid(&cid, "Channel")?;
    let conn = st.conn();
    let space_id = perms::channel_space(&conn, channel_id)?;
    require(&conn, space_id, u.id, perms::VIEW_CHANNELS)?;
    let mut stmt = conn.prepare("SELECT id FROM messages WHERE channel_id = ?1 AND pinned = 1 ORDER BY id DESC LIMIT 50")?;
    let ids: Vec<i64> = stmt.query_map([channel_id], |r| r.get(0))?.collect::<Result<_, _>>()?;
    let msgs: Vec<Value> = ids.into_iter().map(|id| models::message_json(&conn, id)).collect::<AppResult<_>>()?;
    Ok(Json(Value::Array(msgs)))
}

pub async fn typing(State(st): State<AppState>, u: AuthUser, Path(cid): Path<String>) -> AppResult<Json<Value>> {
    let channel_id = pid(&cid, "Channel")?;
    if !st.limiter.check(&format!("typing:{}", u.id), 3, Duration::from_secs(5)) {
        return Ok(Json(json!({ "ok": true })));
    }
    let conn = st.conn();
    let space_id = perms::channel_space(&conn, channel_id)?;
    require(&conn, space_id, u.id, perms::SEND_MESSAGES)?;
    st.hub.send_space_viewers(
        &conn,
        space_id,
        &event("TYPING_START", json!({ "channel_id": s(channel_id), "space_id": s(space_id), "user_id": s(u.id) })),
    );
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct AckBody {
    message_id: String,
}

pub async fn ack(
    State(st): State<AppState>,
    u: AuthUser,
    Path(cid): Path<String>,
    Json(b): Json<AckBody>,
) -> AppResult<Json<Value>> {
    let channel_id = pid(&cid, "Channel")?;
    let mid = pid(&b.message_id, "Message")?;
    let conn = st.conn();
    let space_id = perms::channel_space(&conn, channel_id)?;
    perms::space_perms(&conn, space_id, u.id)?;
    conn.execute(
        "INSERT INTO read_states (user_id, channel_id, last_read_id) VALUES (?1, ?2, ?3)
         ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)",
        params![u.id, channel_id, mid],
    )?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct SearchQuery {
    q: String,
    channel_id: Option<String>,
    author_id: Option<String>,
}

pub async fn search(
    State(st): State<AppState>,
    u: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<SearchQuery>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let term = q.q.trim();
    if term.is_empty() {
        return Ok(Json(json!([])));
    }
    let like = format!(
        "%{}%",
        term.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
    );
    let channel = q.channel_id.as_deref().and_then(crate::ids::parse);
    let author = q.author_id.as_deref().and_then(crate::ids::parse);
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::VIEW_CHANNELS)?;
    let mut stmt = conn.prepare(
        "SELECT m.id FROM messages m JOIN channels c ON c.id = m.channel_id
         WHERE c.space_id = ?1 AND m.content LIKE ?2 ESCAPE '\\'
           AND (?3 IS NULL OR m.channel_id = ?3) AND (?4 IS NULL OR m.author_id = ?4)
         ORDER BY m.id DESC LIMIT 50",
    )?;
    let ids: Vec<i64> = stmt
        .query_map(params![space_id, like, channel, author], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    let msgs: Vec<Value> = ids.into_iter().map(|id| models::message_json(&conn, id)).collect::<AppResult<_>>()?;
    Ok(Json(Value::Array(msgs)))
}

// ---- Attachments ----------------------------------------------------------

/// Upload a file to attach to a message you're about to send.
pub async fn upload_attachment(State(st): State<AppState>, u: AuthUser, mp: Multipart) -> AppResult<Json<Value>> {
    if !st.limiter.check(&format!("upload:{}", u.id), 30, Duration::from_secs(60)) {
        return Err(AppError::too_many());
    }
    let pending: i64 = st.conn().query_row(
        "SELECT COUNT(*) FROM attachments WHERE uploader_id = ?1 AND message_id IS NULL",
        [u.id],
        |r| r.get(0),
    )?;
    if pending >= 20 {
        return Err(AppError::bad("Too many unsent uploads; send or wait for them to expire"));
    }
    let form = uploads::read_form(mp, st.cfg.max_upload_bytes()).await?;
    let file = form.file.ok_or_else(|| AppError::bad("No file uploaded"))?;
    let id = new_id();
    let secret = {
        use rand::RngCore;
        let mut b = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut b);
        hex::encode(b)
    };
    let dir = st.dir("attachments").join(id.to_string());
    tokio::fs::create_dir_all(&dir).await?;
    tokio::fs::write(dir.join(&file.filename), &file.bytes).await?;
    let content_type = match uploads::sniff_image(&file.bytes) {
        Some(("png", _)) => "image/png".to_string(),
        Some(("gif", _)) => "image/gif".to_string(),
        Some(("webp", _)) => "image/webp".to_string(),
        Some(("jpg", _)) => "image/jpeg".to_string(),
        _ => file.content_type.chars().take(100).collect(),
    };
    let (w, h) = uploads::image_size(&file.bytes).map(|(w, h)| (Some(w), Some(h))).unwrap_or((None, None));
    st.conn().execute(
        "INSERT INTO attachments (id, secret, uploader_id, filename, content_type, size, width, height, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![id, secret, u.id, file.filename, content_type, file.bytes.len() as i64, w, h, now_ms()],
    )?;
    Ok(Json(models::attachment_json(id, &secret, &file.filename, &content_type, file.bytes.len() as i64, w, h)))
}

/// Serve an attachment. The URL contains a random 128-bit secret, so files in
/// private spaces can't be found by guessing IDs. Only an allow-list of media
/// types displays inline; everything else (HTML, SVG, scripts…) downloads, and a
/// sandbox CSP is set on all media, so uploads can never run script.
pub async fn serve_attachment(
    State(st): State<AppState>,
    Path((id, secret, filename)): Path<(String, String, String)>,
    req: Request,
) -> Response {
    let Some(id) = crate::ids::parse(&id) else {
        return AppError::not_found("File").into_response();
    };
    let row = st
        .conn()
        .query_row(
            "SELECT filename, content_type, secret FROM attachments WHERE id = ?1",
            [id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
        )
        .optional()
        .ok()
        .flatten();
    let Some((stored, content_type, stored_secret)) = row else {
        return AppError::not_found("File").into_response();
    };
    if stored != filename || stored_secret.is_empty() || !constant_time_eq(stored_secret.as_bytes(), secret.as_bytes()) {
        return AppError::not_found("File").into_response();
    }
    let path = st.dir("attachments").join(id.to_string()).join(&stored);
    let mut res = match ServeFile::new(path).oneshot(req).await {
        Ok(r) => r.map(Body::new),
        Err(_) => return AppError::not_found("File").into_response(),
    };
    let headers = res.headers_mut();
    if let Some(inline) = crate::security::inline_media_type(&content_type) {
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(inline));
    } else {
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
        if let Ok(v) = HeaderValue::from_str(&format!("attachment; filename=\"{stored}\"")) {
            headers.insert(header::CONTENT_DISPOSITION, v);
        }
    }
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=31536000, immutable"));
    res
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Delete attachments that were uploaded but never sent (older than a day).
pub fn cleanup_orphans(st: &AppState) {
    let cutoff = now_ms() - 24 * 3_600_000;
    let ids: Vec<i64> = {
        let conn = st.conn();
        let Ok(mut stmt) = conn.prepare("SELECT id FROM attachments WHERE message_id IS NULL AND created_at < ?1") else {
            return;
        };
        let ids = stmt
            .query_map([cutoff], |r| r.get(0))
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default();
        drop(stmt);
        let _ = conn.execute("DELETE FROM attachments WHERE message_id IS NULL AND created_at < ?1", [cutoff]);
        ids
    };
    if !ids.is_empty() {
        tracing::info!("removed {} unsent attachments", ids.len());
    }
    remove_attachment_files(st, &ids);
}

/// Serve a custom emoji by id alone (`/media/e/{id}`), so message markup and
/// reactions don't need to know the file extension.
pub async fn serve_emoji(State(st): State<AppState>, Path(id): Path<String>, req: Request) -> Response {
    let Some(id) = crate::ids::parse(&id) else {
        return AppError::not_found("Emoji").into_response();
    };
    let file: Option<String> = st
        .conn()
        .query_row("SELECT file FROM emojis WHERE id = ?1", [id], |r| r.get(0))
        .optional()
        .ok()
        .flatten();
    let Some(file) = file else {
        return AppError::not_found("Emoji").into_response();
    };
    match ServeFile::new(st.dir("emoji").join(file)).oneshot(req).await {
        Ok(r) => {
            let mut res = r.map(Body::new);
            res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=86400"));
            res
        }
        Err(_) => AppError::not_found("Emoji").into_response(),
    }
}
