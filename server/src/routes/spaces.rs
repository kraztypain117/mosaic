//! Spaces (the Discord "server" equivalent): invites, members, bans, roles,
//! categories, channels and custom emoji.

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::hub::{event, Hub};
use crate::ids::{self, new_id, now_ms};
use crate::models::{self, audit, s};
use crate::perms::{self, require};
use crate::state::AppState;
use crate::uploads;
use axum::{
    extract::{Multipart, Path, State},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

pub fn pid(raw: &str, what: &str) -> AppResult<i64> {
    ids::parse(raw).ok_or_else(|| AppError::not_found(what))
}

fn clean_name(name: &str, max: usize) -> AppResult<String> {
    let n = name.trim();
    if n.is_empty() || n.chars().count() > max {
        return Err(AppError::bad(format!("Name must be 1-{max} characters")));
    }
    Ok(n.to_string())
}

/// Text channel names are lowercase with dashes, like Discord.
fn channel_name(name: &str, kind: &str) -> AppResult<String> {
    let n = clean_name(name, 100)?;
    if kind == "voice" {
        return Ok(n);
    }
    let slug: String = n
        .to_lowercase()
        .chars()
        .map(|c| if c.is_whitespace() { '-' } else { c })
        .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if slug.is_empty() {
        return Err(AppError::bad("Channel name needs at least one letter or number"));
    }
    Ok(slug)
}

// ---- Spaces ---------------------------------------------------------------

#[derive(Deserialize)]
pub struct NewSpace {
    name: String,
}

pub async fn create_space(State(st): State<AppState>, u: AuthUser, Json(b): Json<NewSpace>) -> AppResult<Json<Value>> {
    if !st.cfg.allow_space_creation && !u.is_admin {
        return Err(AppError::forbidden("Only instance admins can create spaces here"));
    }
    if !st.limiter.check(&format!("space-create:{}", u.id), 5, std::time::Duration::from_secs(3600)) {
        return Err(AppError::too_many());
    }
    let name = clean_name(&b.name, 100)?;
    let conn = st.conn();
    let now = now_ms();
    let space_id = new_id();
    conn.execute(
        "INSERT INTO spaces (id, name, owner_id, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![space_id, name, u.id, now],
    )?;
    conn.execute(
        "INSERT INTO roles (id, space_id, name, position, permissions, is_default) VALUES (?1, ?2, '@everyone', 0, ?3, 1)",
        params![new_id(), space_id, perms::DEFAULT_EVERYONE],
    )?;
    conn.execute(
        "INSERT INTO members (space_id, user_id, joined_at) VALUES (?1, ?2, ?3)",
        params![space_id, u.id, now],
    )?;
    let text_cat = new_id();
    let voice_cat = new_id();
    conn.execute(
        "INSERT INTO categories (id, space_id, name, position) VALUES (?1, ?2, 'Text Channels', 0), (?3, ?2, 'Voice Channels', 1)",
        params![text_cat, space_id, voice_cat],
    )?;
    conn.execute(
        "INSERT INTO channels (id, space_id, category_id, kind, name, position) VALUES (?1, ?2, ?3, 'text', 'general', 0)",
        params![new_id(), space_id, text_cat],
    )?;
    conn.execute(
        "INSERT INTO channels (id, space_id, category_id, kind, name, position) VALUES (?1, ?2, ?3, 'voice', 'General', 1)",
        params![new_id(), space_id, voice_cat],
    )?;
    let full = models::space_full(&conn, &st.hub, space_id, u.id)?;
    st.hub.send_user(u.id, &event("SPACE_UPSERT", full.clone()));
    Ok(Json(full))
}

pub async fn get_space(State(st): State<AppState>, u: AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    Ok(Json(models::space_full(&st.conn(), &st.hub, space_id, u.id)?))
}

#[derive(Deserialize)]
pub struct SpacePatch {
    name: Option<String>,
}

pub async fn update_space(
    State(st): State<AppState>,
    u: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<SpacePatch>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::MANAGE_SPACE)?;
    if let Some(name) = b.name {
        let name = clean_name(&name, 100)?;
        conn.execute("UPDATE spaces SET name = ?1 WHERE id = ?2", params![name, space_id])?;
        audit(&conn, space_id, u.id, "space_update", None, &format!("name={name}"));
    }
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "ok": true })))
}

pub async fn upload_icon(
    State(st): State<AppState>,
    u: AuthUser,
    Path(id): Path<String>,
    mp: Multipart,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    require(&st.conn(), space_id, u.id, perms::MANAGE_SPACE)?;
    let form = uploads::read_form(mp, 8 * 1024 * 1024).await?;
    let file = form.file.ok_or_else(|| AppError::bad("No file uploaded"))?;
    let (ext, _) = uploads::sniff_image(&file.bytes)
        .ok_or_else(|| AppError::bad("Icon must be a PNG, JPEG, GIF or WebP image"))?;
    let name = format!("{space_id}_{}.{ext}", ids::random_code(8));
    tokio::fs::write(st.dir("icons").join(&name), &file.bytes).await?;
    let conn = st.conn();
    let old: Option<String> = conn.query_row("SELECT icon FROM spaces WHERE id = ?1", [space_id], |r| r.get(0))?;
    conn.execute("UPDATE spaces SET icon = ?1 WHERE id = ?2", params![name, space_id])?;
    if let Some(old) = old {
        let _ = std::fs::remove_file(st.dir("icons").join(old));
    }
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete_space(State(st): State<AppState>, u: AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let conn = st.conn();
    if perms::space_owner(&conn, space_id)? != u.id {
        return Err(AppError::forbidden("Only the owner can delete a space"));
    }
    crate::voice::disconnect_where(&st, &conn, |v| v.space_id == space_id);
    let members = models::space_member_ids(&conn, space_id)?;
    let attachments = attachment_ids_in_space(&conn, space_id)?;
    conn.execute("DELETE FROM spaces WHERE id = ?1", [space_id])?;
    remove_attachment_files(&st, &attachments);
    st.hub.send_users(&members, &event("SPACE_DELETE", json!({ "id": s(space_id) })));
    Ok(Json(json!({ "ok": true })))
}

fn attachment_ids_in_space(conn: &Connection, space_id: i64) -> AppResult<Vec<i64>> {
    let mut stmt = conn.prepare(
        "SELECT a.id FROM attachments a JOIN messages m ON m.id = a.message_id
         JOIN channels c ON c.id = m.channel_id WHERE c.space_id = ?1",
    )?;
    let ids = stmt.query_map([space_id], |r| r.get(0))?.collect::<Result<_, _>>()?;
    Ok(ids)
}

pub fn remove_attachment_files(st: &AppState, ids: &[i64]) {
    for id in ids {
        let _ = std::fs::remove_dir_all(st.dir("attachments").join(id.to_string()));
    }
}

pub async fn audit_log(State(st): State<AppState>, u: AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::MANAGE_SPACE)?;
    let mut stmt = conn.prepare(
        "SELECT id, actor_id, action, target_id, detail, created_at FROM audit_log
         WHERE space_id = ?1 ORDER BY id DESC LIMIT 200",
    )?;
    let rows: Vec<Value> = stmt
        .query_map([space_id], |r| {
            Ok(json!({
                "id": s(r.get(0)?),
                "actor_id": s(r.get(1)?),
                "action": r.get::<_, String>(2)?,
                "target_id": r.get::<_, Option<i64>>(3)?.map(s),
                "detail": r.get::<_, String>(4)?,
                "created_at": r.get::<_, i64>(5)?,
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(Json(Value::Array(rows)))
}

// ---- Invites & membership ------------------------------------------------

/// Validate a space invite code and return its space id.
pub fn invite_space(conn: &Connection, code: &str) -> AppResult<i64> {
    let row = conn
        .query_row(
            "SELECT space_id, uses, max_uses, expires_at FROM invites WHERE code = ?1",
            [code],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, Option<i64>>(3)?)),
        )
        .optional()?;
    let (space_id, uses, max_uses, expires_at) =
        row.ok_or_else(|| AppError::not_found("Invite"))?;
    if expires_at.is_some_and(|t| t < now_ms()) || max_uses.is_some_and(|m| uses >= m) {
        return Err(AppError::bad("That invite has expired"));
    }
    Ok(space_id)
}

/// Add a user to a space (no-op if already a member) and notify everyone.
pub fn join_space(conn: &Connection, hub: &Hub, space_id: i64, user_id: i64, code: Option<&str>) -> AppResult<()> {
    let banned = conn
        .query_row(
            "SELECT 1 FROM bans WHERE space_id = ?1 AND user_id = ?2",
            params![space_id, user_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if banned {
        return Err(AppError::forbidden("You are banned from this space"));
    }
    if perms::is_member(conn, space_id, user_id)? {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO members (space_id, user_id, joined_at) VALUES (?1, ?2, ?3)",
        params![space_id, user_id, now_ms()],
    )?;
    if let Some(code) = code {
        conn.execute("UPDATE invites SET uses = uses + 1 WHERE code = ?1", [code])?;
    }
    audit(conn, space_id, user_id, "member_join", Some(user_id), code.unwrap_or(""));
    hub.sync_space(conn, space_id);
    Ok(())
}

#[derive(Deserialize)]
pub struct NewInvite {
    max_uses: Option<i64>,
    expires_in_secs: Option<i64>,
}

pub async fn create_invite(
    State(st): State<AppState>,
    u: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<NewInvite>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    if !st.limiter.check(&format!("invite-create:{}", u.id), 30, std::time::Duration::from_secs(3600)) {
        return Err(AppError::too_many());
    }
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::CREATE_INVITE)?;
    let code = ids::random_code(8);
    let expires = b.expires_in_secs.filter(|s| *s > 0).map(|s| now_ms() + s * 1000);
    let max_uses = b.max_uses.filter(|m| *m > 0);
    conn.execute(
        "INSERT INTO invites (code, space_id, creator_id, max_uses, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![code, space_id, u.id, max_uses, expires, now_ms()],
    )?;
    Ok(Json(json!({ "code": code, "max_uses": max_uses, "expires_at": expires })))
}

pub async fn list_invites(State(st): State<AppState>, u: AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::MANAGE_SPACE)?;
    let mut stmt = conn.prepare(
        "SELECT code, creator_id, uses, max_uses, expires_at, created_at FROM invites WHERE space_id = ?1 ORDER BY created_at DESC",
    )?;
    let rows: Vec<Value> = stmt
        .query_map([space_id], |r| {
            Ok(json!({
                "code": r.get::<_, String>(0)?,
                "creator_id": s(r.get(1)?),
                "uses": r.get::<_, i64>(2)?,
                "max_uses": r.get::<_, Option<i64>>(3)?,
                "expires_at": r.get::<_, Option<i64>>(4)?,
                "created_at": r.get::<_, i64>(5)?,
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(Json(Value::Array(rows)))
}

pub async fn delete_invite(State(st): State<AppState>, u: AuthUser, Path(code): Path<String>) -> AppResult<Json<Value>> {
    let conn = st.conn();
    let space_id: i64 = conn
        .query_row("SELECT space_id FROM invites WHERE code = ?1", [&code], |r| r.get(0))
        .optional()?
        .ok_or_else(|| AppError::not_found("Invite"))?;
    require(&conn, space_id, u.id, perms::MANAGE_SPACE)?;
    conn.execute("DELETE FROM invites WHERE code = ?1", [&code])?;
    Ok(Json(json!({ "ok": true })))
}

/// Public preview of an invite (no auth), shown before signing up or joining.
pub async fn preview_invite(
    State(st): State<AppState>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    headers: axum::http::HeaderMap,
    Path(code): Path<String>,
) -> AppResult<Json<Value>> {
    // Invite codes are 8 random characters; throttle guessing.
    let ip = crate::security::client_ip(peer, &headers);
    if !st.limiter.check(&format!("invite-peek:{ip}"), 30, std::time::Duration::from_secs(60)) {
        return Err(AppError::too_many());
    }
    let conn = st.conn();
    let space_id = invite_space(&conn, &code)?;
    let (name, icon, count): (String, Option<String>, i64) = conn.query_row(
        "SELECT name, icon, (SELECT COUNT(*) FROM members WHERE space_id = spaces.id) FROM spaces WHERE id = ?1",
        [space_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    Ok(Json(json!({
        "code": code,
        "space": { "id": s(space_id), "name": name, "icon_url": models::icon_url(icon), "member_count": count },
        "instance_name": st.cfg.instance_name,
    })))
}

pub async fn accept_invite(State(st): State<AppState>, u: AuthUser, Path(code): Path<String>) -> AppResult<Json<Value>> {
    if !st.limiter.check(&format!("invite-join:{}", u.id), 10, std::time::Duration::from_secs(60)) {
        return Err(AppError::too_many());
    }
    let conn = st.conn();
    let space_id = invite_space(&conn, &code)?;
    join_space(&conn, &st.hub, space_id, u.id, Some(&code))?;
    Ok(Json(models::space_full(&conn, &st.hub, space_id, u.id)?))
}

/// Remove a member and notify: the removed user loses the space; others get a sync.
fn remove_member(st: &AppState, conn: &Connection, space_id: i64, user_id: i64) -> AppResult<()> {
    crate::voice::disconnect_where(st, conn, |v| v.user_id == user_id && v.space_id == space_id);
    conn.execute(
        "DELETE FROM members WHERE space_id = ?1 AND user_id = ?2",
        params![space_id, user_id],
    )?;
    st.hub.send_user(user_id, &event("SPACE_DELETE", json!({ "id": s(space_id) })));
    st.hub.send_space(
        conn,
        space_id,
        &event("MEMBER_REMOVE", json!({ "space_id": s(space_id), "user_id": s(user_id) })),
    );
    Ok(())
}

pub async fn leave_space(State(st): State<AppState>, u: AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let conn = st.conn();
    if perms::space_owner(&conn, space_id)? == u.id {
        return Err(AppError::bad("The owner can't leave; delete the space or transfer it first"));
    }
    if !perms::is_member(&conn, space_id, u.id)? {
        return Err(AppError::not_found("Space"));
    }
    remove_member(&st, &conn, space_id, u.id)?;
    audit(&conn, space_id, u.id, "member_leave", Some(u.id), "");
    Ok(Json(json!({ "ok": true })))
}

pub async fn kick_member(
    State(st): State<AppState>,
    u: AuthUser,
    Path((id, uid)): Path<(String, String)>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let target = pid(&uid, "Member")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::KICK_MEMBERS)?;
    if !perms::is_member(&conn, space_id, target)? {
        return Err(AppError::not_found("Member"));
    }
    perms::require_outranks(&conn, space_id, u.id, target)?;
    remove_member(&st, &conn, space_id, target)?;
    audit(&conn, space_id, u.id, "member_kick", Some(target), "");
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
pub struct BanBody {
    #[serde(default)]
    reason: String,
    /// Delete the user's messages from the last N hours (0-168).
    #[serde(default)]
    purge_hours: i64,
}

pub async fn ban_member(
    State(st): State<AppState>,
    u: AuthUser,
    Path((id, uid)): Path<(String, String)>,
    body: Option<Json<BanBody>>,
) -> AppResult<Json<Value>> {
    let b = body.map(|j| j.0).unwrap_or_default();
    let space_id = pid(&id, "Space")?;
    let target = pid(&uid, "User")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::BAN_MEMBERS)?;
    perms::require_outranks(&conn, space_id, u.id, target)?;
    let reason: String = b.reason.chars().take(500).collect();
    conn.execute(
        "INSERT OR REPLACE INTO bans (space_id, user_id, reason, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![space_id, target, reason, now_ms()],
    )?;
    let hours = b.purge_hours.clamp(0, 168);
    if hours > 0 {
        let since = now_ms() - hours * 3_600_000;
        let mut stmt = conn.prepare(
            "SELECT m.id, m.channel_id FROM messages m JOIN channels c ON c.id = m.channel_id
             WHERE c.space_id = ?1 AND m.author_id = ?2 AND m.created_at >= ?3",
        )?;
        let msgs: Vec<(i64, i64)> = stmt
            .query_map(params![space_id, target, since], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        for (mid, cid) in msgs {
            conn.execute("DELETE FROM messages WHERE id = ?1", [mid])?;
            st.hub.send_space_viewers(
                &conn,
                space_id,
                &event("MESSAGE_DELETE", json!({ "id": s(mid), "channel_id": s(cid), "space_id": s(space_id) })),
            );
        }
    }
    if perms::is_member(&conn, space_id, target)? {
        remove_member(&st, &conn, space_id, target)?;
    }
    audit(&conn, space_id, u.id, "member_ban", Some(target), &reason);
    Ok(Json(json!({ "ok": true })))
}

pub async fn unban_member(
    State(st): State<AppState>,
    u: AuthUser,
    Path((id, uid)): Path<(String, String)>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let target = pid(&uid, "User")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::BAN_MEMBERS)?;
    conn.execute("DELETE FROM bans WHERE space_id = ?1 AND user_id = ?2", params![space_id, target])?;
    audit(&conn, space_id, u.id, "member_unban", Some(target), "");
    Ok(Json(json!({ "ok": true })))
}

pub async fn list_bans(State(st): State<AppState>, u: AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::BAN_MEMBERS)?;
    let mut stmt = conn.prepare("SELECT user_id, reason, created_at FROM bans WHERE space_id = ?1")?;
    let rows: Vec<(i64, String, i64)> = stmt
        .query_map([space_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_, _>>()?;
    let out: Vec<Value> = rows
        .into_iter()
        .map(|(uid, reason, at)| {
            json!({ "user": models::user_json(&conn, uid).ok(), "reason": reason, "created_at": at })
        })
        .collect();
    Ok(Json(Value::Array(out)))
}

#[derive(Deserialize)]
pub struct NickBody {
    nickname: Option<String>,
}

pub async fn set_nickname(
    State(st): State<AppState>,
    u: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<NickBody>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::CHANGE_NICKNAME)?;
    let nick = b
        .nickname
        .map(|n| n.trim().chars().take(32).collect::<String>())
        .filter(|n| !n.is_empty());
    conn.execute(
        "UPDATE members SET nickname = ?1 WHERE space_id = ?2 AND user_id = ?3",
        params![nick, space_id, u.id],
    )?;
    let member = models::member_json(&conn, &st.hub, space_id, u.id)?;
    st.hub.send_space(&conn, space_id, &event("MEMBER_UPDATE", json!({ "space_id": s(space_id), "member": member })));
    Ok(Json(json!({ "ok": true })))
}

// ---- Roles ----------------------------------------------------------------

#[derive(Deserialize)]
pub struct RoleBody {
    name: Option<String>,
    color: Option<i64>,
    permissions: Option<i64>,
    position: Option<i64>,
    hoist: Option<bool>,
}

fn role_space(conn: &Connection, role_id: i64) -> AppResult<(i64, i64, bool)> {
    conn.query_row(
        "SELECT space_id, position, is_default FROM roles WHERE id = ?1",
        [role_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .optional()?
    .ok_or_else(|| AppError::not_found("Role"))
}

pub async fn create_role(
    State(st): State<AppState>,
    u: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<RoleBody>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let conn = st.conn();
    let mine = require(&conn, space_id, u.id, perms::MANAGE_ROLES)?;
    let name = clean_name(b.name.as_deref().unwrap_or("new role"), 64)?;
    let permissions = b.permissions.unwrap_or(0) & mine & perms::ALL;
    let top = perms::top_position(&conn, space_id, u.id)?;
    let max_pos: i64 = conn.query_row("SELECT COALESCE(MAX(position), 0) FROM roles WHERE space_id = ?1", [space_id], |r| r.get(0))?;
    // New roles go directly below the creator's top role.
    let position = if top == i64::MAX { max_pos + 1 } else { top.max(1) };
    if top != i64::MAX {
        conn.execute(
            "UPDATE roles SET position = position + 1 WHERE space_id = ?1 AND position >= ?2 AND is_default = 0",
            params![space_id, position],
        )?;
    }
    let role_id = new_id();
    conn.execute(
        "INSERT INTO roles (id, space_id, name, color, position, permissions, hoist) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![role_id, space_id, name, b.color.unwrap_or(0) & 0xFFFFFF, position, permissions, b.hoist.unwrap_or(false)],
    )?;
    audit(&conn, space_id, u.id, "role_create", Some(role_id), &name);
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "id": s(role_id) })))
}

pub async fn update_role(
    State(st): State<AppState>,
    u: AuthUser,
    Path(rid): Path<String>,
    Json(b): Json<RoleBody>,
) -> AppResult<Json<Value>> {
    let role_id = pid(&rid, "Role")?;
    let conn = st.conn();
    let (space_id, position, is_default) = role_space(&conn, role_id)?;
    let mine = require(&conn, space_id, u.id, perms::MANAGE_ROLES)?;
    let top = perms::top_position(&conn, space_id, u.id)?;
    if !is_default && position >= top {
        return Err(AppError::forbidden("You can only edit roles below your highest role"));
    }
    if let Some(name) = b.name {
        if is_default {
            return Err(AppError::bad("The @everyone role can't be renamed"));
        }
        conn.execute("UPDATE roles SET name = ?1 WHERE id = ?2", params![clean_name(&name, 64)?, role_id])?;
    }
    if let Some(color) = b.color {
        conn.execute("UPDATE roles SET color = ?1 WHERE id = ?2", params![color & 0xFFFFFF, role_id])?;
    }
    if let Some(hoist) = b.hoist {
        conn.execute("UPDATE roles SET hoist = ?1 WHERE id = ?2", params![hoist, role_id])?;
    }
    if let Some(p) = b.permissions {
        // You can't grant permissions you don't have yourself.
        let current: i64 = conn.query_row("SELECT permissions FROM roles WHERE id = ?1", [role_id], |r| r.get(0))?;
        let requested = p & perms::ALL;
        let added = requested & !current;
        if added & !mine != 0 {
            return Err(AppError::forbidden("You can't grant permissions you don't have"));
        }
        conn.execute("UPDATE roles SET permissions = ?1 WHERE id = ?2", params![requested, role_id])?;
    }
    if let Some(pos) = b.position {
        if is_default {
            return Err(AppError::bad("The @everyone role is always at the bottom"));
        }
        if pos < 1 || pos >= top {
            return Err(AppError::forbidden("You can only move roles below your highest role"));
        }
        conn.execute("UPDATE roles SET position = ?1 WHERE id = ?2", params![pos, role_id])?;
    }
    audit(&conn, space_id, u.id, "role_update", Some(role_id), "");
    crate::voice::refresh_permissions(&st, &conn, space_id);
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete_role(State(st): State<AppState>, u: AuthUser, Path(rid): Path<String>) -> AppResult<Json<Value>> {
    let role_id = pid(&rid, "Role")?;
    let conn = st.conn();
    let (space_id, position, is_default) = role_space(&conn, role_id)?;
    require(&conn, space_id, u.id, perms::MANAGE_ROLES)?;
    if is_default {
        return Err(AppError::bad("The @everyone role can't be deleted"));
    }
    if position >= perms::top_position(&conn, space_id, u.id)? {
        return Err(AppError::forbidden("You can only delete roles below your highest role"));
    }
    conn.execute("DELETE FROM roles WHERE id = ?1", [role_id])?;
    audit(&conn, space_id, u.id, "role_delete", Some(role_id), "");
    crate::voice::refresh_permissions(&st, &conn, space_id);
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "ok": true })))
}

fn member_role_change(st: &AppState, u: &AuthUser, id: &str, uid: &str, rid: &str, add: bool) -> AppResult<()> {
    let space_id = pid(id, "Space")?;
    let target = pid(uid, "Member")?;
    let role_id = pid(rid, "Role")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::MANAGE_ROLES)?;
    let (role_space_id, position, is_default) = role_space(&conn, role_id)?;
    if role_space_id != space_id || is_default {
        return Err(AppError::not_found("Role"));
    }
    if position >= perms::top_position(&conn, space_id, u.id)? {
        return Err(AppError::forbidden("You can only assign roles below your highest role"));
    }
    if !perms::is_member(&conn, space_id, target)? {
        return Err(AppError::not_found("Member"));
    }
    if add {
        conn.execute(
            "INSERT OR IGNORE INTO member_roles (space_id, user_id, role_id) VALUES (?1, ?2, ?3)",
            params![space_id, target, role_id],
        )?;
    } else {
        conn.execute(
            "DELETE FROM member_roles WHERE space_id = ?1 AND user_id = ?2 AND role_id = ?3",
            params![space_id, target, role_id],
        )?;
    }
    audit(&conn, space_id, u.id, if add { "member_role_add" } else { "member_role_remove" }, Some(target), rid);
    crate::voice::refresh_permissions(st, &conn, space_id);
    st.hub.sync_space(&conn, space_id);
    Ok(())
}

pub async fn add_member_role(
    State(st): State<AppState>,
    u: AuthUser,
    Path((id, uid, rid)): Path<(String, String, String)>,
) -> AppResult<Json<Value>> {
    member_role_change(&st, &u, &id, &uid, &rid, true)?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn remove_member_role(
    State(st): State<AppState>,
    u: AuthUser,
    Path((id, uid, rid)): Path<(String, String, String)>,
) -> AppResult<Json<Value>> {
    member_role_change(&st, &u, &id, &uid, &rid, false)?;
    Ok(Json(json!({ "ok": true })))
}

// ---- Categories & channels -----------------------------------------------

#[derive(Deserialize)]
pub struct CategoryBody {
    name: Option<String>,
    position: Option<i64>,
}

pub async fn create_category(
    State(st): State<AppState>,
    u: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<CategoryBody>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::MANAGE_CHANNELS)?;
    let name = clean_name(b.name.as_deref().unwrap_or(""), 100)?;
    let pos = match b.position {
        Some(p) => p,
        None => conn.query_row("SELECT COALESCE(MAX(position), -1) + 1 FROM categories WHERE space_id = ?1", [space_id], |r| r.get(0))?,
    };
    let cat_id = new_id();
    conn.execute(
        "INSERT INTO categories (id, space_id, name, position) VALUES (?1, ?2, ?3, ?4)",
        params![cat_id, space_id, name, pos],
    )?;
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "id": s(cat_id) })))
}

pub async fn update_category(
    State(st): State<AppState>,
    u: AuthUser,
    Path(cid): Path<String>,
    Json(b): Json<CategoryBody>,
) -> AppResult<Json<Value>> {
    let cat_id = pid(&cid, "Category")?;
    let conn = st.conn();
    let space_id: i64 = conn
        .query_row("SELECT space_id FROM categories WHERE id = ?1", [cat_id], |r| r.get(0))
        .optional()?
        .ok_or_else(|| AppError::not_found("Category"))?;
    require(&conn, space_id, u.id, perms::MANAGE_CHANNELS)?;
    if let Some(name) = b.name {
        conn.execute("UPDATE categories SET name = ?1 WHERE id = ?2", params![clean_name(&name, 100)?, cat_id])?;
    }
    if let Some(pos) = b.position {
        conn.execute("UPDATE categories SET position = ?1 WHERE id = ?2", params![pos, cat_id])?;
    }
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete_category(State(st): State<AppState>, u: AuthUser, Path(cid): Path<String>) -> AppResult<Json<Value>> {
    let cat_id = pid(&cid, "Category")?;
    let conn = st.conn();
    let space_id: i64 = conn
        .query_row("SELECT space_id FROM categories WHERE id = ?1", [cat_id], |r| r.get(0))
        .optional()?
        .ok_or_else(|| AppError::not_found("Category"))?;
    require(&conn, space_id, u.id, perms::MANAGE_CHANNELS)?;
    // Channels inside fall back to "no category" (ON DELETE SET NULL).
    conn.execute("DELETE FROM categories WHERE id = ?1", [cat_id])?;
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct ChannelBody {
    name: Option<String>,
    kind: Option<String>,
    category_id: Option<String>,
    topic: Option<String>,
    position: Option<i64>,
    /// Voice channels: Opus bitrate in bits/s (8000-510000).
    bitrate: Option<i64>,
    /// Voice channels: max participants (0 = unlimited).
    user_limit: Option<i64>,
}

pub async fn create_channel(
    State(st): State<AppState>,
    u: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<ChannelBody>,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    let conn = st.conn();
    require(&conn, space_id, u.id, perms::MANAGE_CHANNELS)?;
    let kind = b.kind.as_deref().unwrap_or("text");
    if !["text", "voice", "announcement"].contains(&kind) {
        return Err(AppError::bad("Channel kind must be text, voice or announcement"));
    }
    let name = channel_name(b.name.as_deref().unwrap_or(""), kind)?;
    let category = match b.category_id.as_deref().filter(|c| !c.is_empty()) {
        Some(c) => {
            let cid = pid(c, "Category")?;
            let ok: bool = conn
                .query_row("SELECT 1 FROM categories WHERE id = ?1 AND space_id = ?2", params![cid, space_id], |_| Ok(()))
                .optional()?
                .is_some();
            if !ok {
                return Err(AppError::not_found("Category"));
            }
            Some(cid)
        }
        None => None,
    };
    let pos = match b.position {
        Some(p) => p,
        None => conn.query_row("SELECT COALESCE(MAX(position), -1) + 1 FROM channels WHERE space_id = ?1", [space_id], |r| r.get(0))?,
    };
    let topic: String = b.topic.unwrap_or_default().chars().take(1024).collect();
    let channel_id = new_id();
    conn.execute(
        "INSERT INTO channels (id, space_id, category_id, kind, name, topic, position) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![channel_id, space_id, category, kind, name, topic, pos],
    )?;
    audit(&conn, space_id, u.id, "channel_create", Some(channel_id), &name);
    st.hub.sync_space(&conn, space_id);
    Ok(Json(models::channel_json(&conn, channel_id)?))
}

pub async fn update_channel(
    State(st): State<AppState>,
    u: AuthUser,
    Path(cid): Path<String>,
    Json(b): Json<ChannelBody>,
) -> AppResult<Json<Value>> {
    let channel_id = pid(&cid, "Channel")?;
    let conn = st.conn();
    let space_id = perms::channel_space(&conn, channel_id)?;
    require(&conn, space_id, u.id, perms::MANAGE_CHANNELS)?;
    let kind: String = conn.query_row("SELECT kind FROM channels WHERE id = ?1", [channel_id], |r| r.get(0))?;
    if let Some(name) = b.name {
        conn.execute("UPDATE channels SET name = ?1 WHERE id = ?2", params![channel_name(&name, &kind)?, channel_id])?;
    }
    if let Some(topic) = b.topic {
        let topic: String = topic.chars().take(1024).collect();
        conn.execute("UPDATE channels SET topic = ?1 WHERE id = ?2", params![topic, channel_id])?;
    }
    if let Some(pos) = b.position {
        conn.execute("UPDATE channels SET position = ?1 WHERE id = ?2", params![pos, channel_id])?;
    }
    if let Some(br) = b.bitrate {
        if !(8_000..=510_000).contains(&br) {
            return Err(AppError::bad("Bitrate must be between 8 and 510 kbps"));
        }
        conn.execute("UPDATE channels SET bitrate = ?1 WHERE id = ?2", params![br, channel_id])?;
    }
    if let Some(limit) = b.user_limit {
        if !(0..=99).contains(&limit) {
            return Err(AppError::bad("User limit must be 0-99 (0 = no limit)"));
        }
        conn.execute("UPDATE channels SET user_limit = ?1 WHERE id = ?2", params![limit, channel_id])?;
    }
    if let Some(cat) = b.category_id {
        let cat_id = if cat.is_empty() { None } else { Some(pid(&cat, "Category")?) };
        if let Some(c) = cat_id {
            let same_space = conn
                .query_row("SELECT 1 FROM categories WHERE id = ?1 AND space_id = ?2", params![c, space_id], |_| Ok(()))
                .optional()?
                .is_some();
            if !same_space {
                return Err(AppError::not_found("Category"));
            }
        }
        conn.execute("UPDATE channels SET category_id = ?1 WHERE id = ?2", params![cat_id, channel_id])?;
    }
    audit(&conn, space_id, u.id, "channel_update", Some(channel_id), "");
    st.hub.sync_space(&conn, space_id);
    Ok(Json(models::channel_json(&conn, channel_id)?))
}

pub async fn delete_channel(State(st): State<AppState>, u: AuthUser, Path(cid): Path<String>) -> AppResult<Json<Value>> {
    let channel_id = pid(&cid, "Channel")?;
    let conn = st.conn();
    let space_id = perms::channel_space(&conn, channel_id)?;
    require(&conn, space_id, u.id, perms::MANAGE_CHANNELS)?;
    let mut stmt = conn.prepare(
        "SELECT a.id FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.channel_id = ?1",
    )?;
    let files: Vec<i64> = stmt.query_map([channel_id], |r| r.get(0))?.collect::<Result<_, _>>()?;
    drop(stmt);
    crate::voice::disconnect_where(&st, &conn, |v| v.channel_id == channel_id);
    conn.execute("DELETE FROM channels WHERE id = ?1", [channel_id])?;
    remove_attachment_files(&st, &files);
    audit(&conn, space_id, u.id, "channel_delete", Some(channel_id), "");
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "ok": true })))
}

// ---- Custom emoji ---------------------------------------------------------

fn valid_emoji_name(name: &str) -> bool {
    (2..=32).contains(&name.len()) && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub async fn upload_emoji(
    State(st): State<AppState>,
    u: AuthUser,
    Path(id): Path<String>,
    mp: Multipart,
) -> AppResult<Json<Value>> {
    let space_id = pid(&id, "Space")?;
    require(&st.conn(), space_id, u.id, perms::MANAGE_EMOJI)?;
    let max = (st.cfg.max_emoji_kb * 1024) as usize;
    let form = uploads::read_form(mp, max).await?;
    let file = form.file.ok_or_else(|| AppError::bad("No file uploaded"))?;
    let name = form
        .fields
        .get("name")
        .cloned()
        .unwrap_or_else(|| file.filename.rsplit_once('.').map(|(b, _)| b.to_string()).unwrap_or(file.filename.clone()));
    let name: String = name.trim().replace(['-', ' '], "_");
    if !valid_emoji_name(&name) {
        return Err(AppError::bad("Emoji names must be 2-32 letters, numbers or underscores"));
    }
    let (ext, animated) = uploads::sniff_image(&file.bytes)
        .ok_or_else(|| AppError::bad("Emoji must be a PNG, GIF, WebP or JPEG image"))?;
    let emoji_id = new_id();
    let filename = format!("{emoji_id}.{ext}");
    {
        let conn = st.conn();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM emojis WHERE space_id = ?1", [space_id], |r| r.get(0))?;
        if count >= st.cfg.max_emoji_per_space {
            return Err(AppError::bad(format!("This space already has {count} emoji (the limit)")));
        }
        let exists = conn
            .query_row("SELECT 1 FROM emojis WHERE space_id = ?1 AND name = ?2", params![space_id, name], |_| Ok(()))
            .optional()?
            .is_some();
        if exists {
            return Err(AppError::conflict(format!(":{name}: already exists in this space")));
        }
    }
    tokio::fs::write(st.dir("emoji").join(&filename), &file.bytes).await?;
    let conn = st.conn();
    conn.execute(
        "INSERT INTO emojis (id, space_id, name, animated, file, creator_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![emoji_id, space_id, name, animated, filename, u.id, now_ms()],
    )?;
    audit(&conn, space_id, u.id, "emoji_create", Some(emoji_id), &name);
    st.hub.sync_space(&conn, space_id);
    Ok(Json(models::emoji_json(emoji_id, &name, animated, &filename, space_id)))
}

#[derive(Deserialize)]
pub struct EmojiPatch {
    name: String,
}

fn emoji_space(conn: &Connection, emoji_id: i64) -> AppResult<(i64, String)> {
    conn.query_row("SELECT space_id, file FROM emojis WHERE id = ?1", [emoji_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?
        .ok_or_else(|| AppError::not_found("Emoji"))
}

pub async fn rename_emoji(
    State(st): State<AppState>,
    u: AuthUser,
    Path(eid): Path<String>,
    Json(b): Json<EmojiPatch>,
) -> AppResult<Json<Value>> {
    let emoji_id = pid(&eid, "Emoji")?;
    let conn = st.conn();
    let (space_id, _) = emoji_space(&conn, emoji_id)?;
    require(&conn, space_id, u.id, perms::MANAGE_EMOJI)?;
    if !valid_emoji_name(&b.name) {
        return Err(AppError::bad("Emoji names must be 2-32 letters, numbers or underscores"));
    }
    conn.execute("UPDATE emojis SET name = ?1 WHERE id = ?2", params![b.name, emoji_id])
        .map_err(|_| AppError::conflict("That name is taken"))?;
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete_emoji(State(st): State<AppState>, u: AuthUser, Path(eid): Path<String>) -> AppResult<Json<Value>> {
    let emoji_id = pid(&eid, "Emoji")?;
    let conn = st.conn();
    let (space_id, file) = emoji_space(&conn, emoji_id)?;
    require(&conn, space_id, u.id, perms::MANAGE_EMOJI)?;
    conn.execute("DELETE FROM emojis WHERE id = ?1", [emoji_id])?;
    let _ = std::fs::remove_file(st.dir("emoji").join(file));
    audit(&conn, space_id, u.id, "emoji_delete", Some(emoji_id), "");
    st.hub.sync_space(&conn, space_id);
    Ok(Json(json!({ "ok": true })))
}
