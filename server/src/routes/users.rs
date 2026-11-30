//! Instance info, registration, login, sessions, profile and instance admin.

use crate::auth::{self, AuthUser};
use crate::config::Registration;
use crate::error::{AppError, AppResult};
use crate::hub::event;
use crate::ids::{self, now_ms};
use crate::models::{self, s};
use crate::routes::spaces::{invite_space, join_space};
use crate::state::AppState;
use crate::uploads;
use axum::{
    extract::{ConnectInfo, Multipart, Path, State},
    http::{header, HeaderMap},
    Json,
};
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::time::Duration;

fn user_agent(headers: &HeaderMap) -> String {
    headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string()
}

pub async fn instance_info(State(st): State<AppState>) -> AppResult<Json<Value>> {
    let users: i64 = st.conn().query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
    Ok(Json(json!({
        "name": st.cfg.instance_name,
        "registration": st.cfg.registration,
        "needs_setup": users == 0,
        "allow_space_creation": st.cfg.allow_space_creation,
        "gifs_enabled": st.cfg.tenor_api_key.is_some(),
        "max_upload_mb": st.cfg.max_upload_mb,
        "version": env!("CARGO_PKG_VERSION"),
    })))
}

#[derive(Deserialize)]
pub struct RegisterBody {
    username: String,
    password: String,
    display_name: Option<String>,
    invite: Option<String>,
}

pub async fn register(
    State(st): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<RegisterBody>,
) -> AppResult<Json<Value>> {
    let ip = crate::security::client_ip(addr, &headers);
    if !st.limiter.check(&format!("register:{ip}"), 10, Duration::from_secs(3600)) {
        return Err(AppError::too_many());
    }
    let username = body.username.trim().to_string();
    if !auth::valid_username(&username) {
        return Err(AppError::bad(
            "Username must be 2-32 characters: letters, numbers, _ or .",
        ));
    }
    if body.password.chars().count() < 8 {
        return Err(AppError::bad("Password must be at least 8 characters"));
    }
    if body.password.len() > 256 {
        return Err(AppError::bad("Password is too long"));
    }
    let display_name = body
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .unwrap_or(&username)
        .chars()
        .take(32)
        .collect::<String>();
    let invite = body.invite.as_deref().map(str::trim).filter(|c| !c.is_empty()).map(String::from);
    let pw_hash = auth::hash_password(body.password).await?;

    let conn = st.conn();
    let user_count: i64 = conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
    let first = user_count == 0;

    // Work out what the invite code (if any) refers to.
    let instance_invite = match &invite {
        Some(code) => conn
            .query_row(
                "SELECT code FROM instance_invites WHERE code = ?1 AND used_by IS NULL",
                [code],
                |r| r.get::<_, String>(0),
            )
            .optional()?,
        None => None,
    };
    let space_invite = match (&invite, &instance_invite) {
        (Some(code), None) => invite_space(&conn, code).ok(),
        _ => None,
    };
    if invite.is_some() && instance_invite.is_none() && space_invite.is_none() {
        return Err(AppError::bad("That invite is invalid or has expired"));
    }
    if !first {
        match st.cfg.registration {
            Registration::Open => {}
            Registration::Invite if instance_invite.is_some() || space_invite.is_some() => {}
            Registration::Invite => {
                return Err(AppError::forbidden(
                    "Registration on this server requires an invite",
                ))
            }
            Registration::Closed => {
                return Err(AppError::forbidden("Registration on this server is closed"))
            }
        }
    }

    let taken: bool = conn
        .query_row("SELECT 1 FROM users WHERE username = ?1", [&username], |_| Ok(()))
        .optional()?
        .is_some();
    if taken {
        return Err(AppError::conflict("That username is taken"));
    }

    let id = ids::new_id();
    conn.execute(
        "INSERT INTO users (id, username, display_name, password_hash, instance_role, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, username, display_name, pw_hash, if first { "owner" } else { "user" }, now_ms()],
    )?;
    if let Some(code) = &instance_invite {
        conn.execute(
            "UPDATE instance_invites SET used_by = ?1 WHERE code = ?2",
            params![id, code],
        )?;
    }
    if let (Some(code), Some(space_id)) = (&invite, space_invite) {
        join_space(&conn, &st.hub, space_id, id, Some(code))?;
    }
    let token = auth::create_session(&conn, id, &user_agent(&headers))?;
    tracing::info!("registered user {username} ({id}){}", if first { " as instance owner" } else { "" });
    Ok(Json(json!({ "token": token, "user": models::me_json(&conn, id)? })))
}

#[derive(Deserialize)]
pub struct LoginBody {
    username: String,
    password: String,
}

pub async fn login(
    State(st): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> AppResult<Json<Value>> {
    let window = Duration::from_secs(15 * 60);
    let user_key = format!("login-user:{}", body.username.to_lowercase());
    let ip = crate::security::client_ip(addr, &headers);
    if !st.limiter.check(&format!("login-ip:{ip}"), 30, window)
        || !st.limiter.check(&user_key, 10, window)
    {
        return Err(AppError::too_many());
    }
    let row = st
        .conn()
        .query_row(
            "SELECT id, password_hash, disabled FROM users WHERE username = ?1",
            [body.username.trim()],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, bool>(2)?)),
        )
        .optional()?;
    let Some((id, hash, disabled)) = row else {
        // Spend the same Argon2 time as a real check so timing doesn't reveal
        // whether the username exists.
        let _ = auth::hash_password(body.password).await;
        return Err(AppError(
            axum::http::StatusCode::UNAUTHORIZED,
            "Wrong username or password".into(),
        ));
    };
    if !auth::verify_password(body.password, hash).await {
        return Err(AppError(
            axum::http::StatusCode::UNAUTHORIZED,
            "Wrong username or password".into(),
        ));
    }
    if disabled {
        return Err(AppError::forbidden("This account has been disabled"));
    }
    st.limiter.reset(&user_key);
    let conn = st.conn();
    let token = auth::create_session(&conn, id, &user_agent(&headers))?;
    Ok(Json(json!({ "token": token, "user": models::me_json(&conn, id)? })))
}

pub async fn logout(State(st): State<AppState>, _u: AuthUser, headers: HeaderMap) -> AppResult<Json<Value>> {
    if let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    {
        st.conn()
            .execute("DELETE FROM sessions WHERE token_hash = ?1", [auth::hash_token(token.trim())])?;
    }
    Ok(Json(json!({ "ok": true })))
}

pub async fn me(State(st): State<AppState>, u: AuthUser) -> AppResult<Json<Value>> {
    Ok(Json(models::me_json(&st.conn(), u.id)?))
}

pub async fn get_user(State(st): State<AppState>, _u: AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    let id = ids::parse(&id).ok_or_else(|| AppError::not_found("User"))?;
    Ok(Json(models::user_json(&st.conn(), id)?))
}

#[derive(Deserialize)]
pub struct UpdateMe {
    display_name: Option<String>,
    bio: Option<String>,
    current_password: Option<String>,
    new_password: Option<String>,
}

pub async fn update_me(
    State(st): State<AppState>,
    u: AuthUser,
    headers: HeaderMap,
    Json(b): Json<UpdateMe>,
) -> AppResult<Json<Value>> {
    if let Some(new_pw) = b.new_password {
        if new_pw.chars().count() < 8 || new_pw.len() > 256 {
            return Err(AppError::bad("Password must be 8 to 256 characters"));
        }
        let current = b.current_password.unwrap_or_default();
        let hash: String = st
            .conn()
            .query_row("SELECT password_hash FROM users WHERE id = ?1", [u.id], |r| r.get(0))?;
        if !auth::verify_password(current, hash).await {
            return Err(AppError::bad("Current password is wrong"));
        }
        let new_hash = auth::hash_password(new_pw).await?;
        // Changing the password signs out every other device.
        let current = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(|t| auth::hash_token(t.trim()))
            .unwrap_or_default();
        let conn = st.conn();
        conn.execute("UPDATE users SET password_hash = ?1 WHERE id = ?2", params![new_hash, u.id])?;
        conn.execute("DELETE FROM sessions WHERE user_id = ?1 AND token_hash != ?2", params![u.id, current])?;
    }
    let conn = st.conn();
    if let Some(name) = b.display_name {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 32 {
            return Err(AppError::bad("Display name must be 1-32 characters"));
        }
        conn.execute("UPDATE users SET display_name = ?1 WHERE id = ?2", params![name, u.id])?;
    }
    if let Some(bio) = b.bio {
        let bio: String = bio.chars().take(190).collect();
        conn.execute("UPDATE users SET bio = ?1 WHERE id = ?2", params![bio, u.id])?;
    }
    broadcast_user(&st, &conn, u.id);
    Ok(Json(models::me_json(&conn, u.id)?))
}

fn broadcast_user(st: &AppState, conn: &rusqlite::Connection, user_id: i64) {
    if let Ok(user) = models::user_json(conn, user_id) {
        let peers = models::co_member_ids(conn, user_id).unwrap_or_else(|_| vec![user_id]);
        let mut peers = peers;
        if !peers.contains(&user_id) {
            peers.push(user_id);
        }
        st.hub.send_users(&peers, &event("USER_UPDATE", user));
    }
}

pub async fn upload_avatar(State(st): State<AppState>, u: AuthUser, mp: Multipart) -> AppResult<Json<Value>> {
    let form = uploads::read_form(mp, 8 * 1024 * 1024).await?;
    let file = form.file.ok_or_else(|| AppError::bad("No file uploaded"))?;
    let (ext, _) = uploads::sniff_image(&file.bytes)
        .ok_or_else(|| AppError::bad("Avatar must be a PNG, JPEG, GIF or WebP image"))?;
    let name = format!("{}_{}.{ext}", u.id, ids::random_code(8));
    tokio::fs::write(st.dir("avatars").join(&name), &file.bytes).await?;
    let conn = st.conn();
    let old: Option<String> = conn.query_row("SELECT avatar FROM users WHERE id = ?1", [u.id], |r| r.get(0))?;
    conn.execute("UPDATE users SET avatar = ?1 WHERE id = ?2", params![name, u.id])?;
    if let Some(old) = old {
        let _ = std::fs::remove_file(st.dir("avatars").join(old));
    }
    broadcast_user(&st, &conn, u.id);
    Ok(Json(models::me_json(&conn, u.id)?))
}

pub async fn delete_avatar(State(st): State<AppState>, u: AuthUser) -> AppResult<Json<Value>> {
    let conn = st.conn();
    let old: Option<String> = conn.query_row("SELECT avatar FROM users WHERE id = ?1", [u.id], |r| r.get(0))?;
    conn.execute("UPDATE users SET avatar = NULL WHERE id = ?1", [u.id])?;
    if let Some(old) = old {
        let _ = std::fs::remove_file(st.dir("avatars").join(old));
    }
    broadcast_user(&st, &conn, u.id);
    Ok(Json(models::me_json(&conn, u.id)?))
}

pub async fn list_sessions(State(st): State<AppState>, u: AuthUser, headers: HeaderMap) -> AppResult<Json<Value>> {
    let current = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(|t| auth::hash_token(t.trim()))
        .unwrap_or_default();
    let conn = st.conn();
    let mut stmt = conn.prepare(
        "SELECT token_hash, user_agent, created_at, last_used FROM sessions WHERE user_id = ?1 ORDER BY last_used DESC",
    )?;
    let rows: Vec<Value> = stmt
        .query_map([u.id], |r| {
            let hash: String = r.get(0)?;
            Ok(json!({
                "id": &hash[..16],
                "current": hash == current,
                "user_agent": r.get::<_, String>(1)?,
                "created_at": r.get::<_, i64>(2)?,
                "last_used": r.get::<_, i64>(3)?,
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(Json(Value::Array(rows)))
}

pub async fn revoke_session(State(st): State<AppState>, u: AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    if id.len() != 16 || !id.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(AppError::not_found("Session"));
    }
    st.conn().execute(
        "DELETE FROM sessions WHERE user_id = ?1 AND substr(token_hash, 1, 16) = ?2",
        params![u.id, id],
    )?;
    Ok(Json(json!({ "ok": true })))
}

// ---- Instance admin -------------------------------------------------------

fn require_admin(u: &AuthUser) -> AppResult<()> {
    if !u.is_admin {
        return Err(AppError::forbidden("Instance admins only"));
    }
    Ok(())
}

pub async fn admin_users(State(st): State<AppState>, u: AuthUser) -> AppResult<Json<Value>> {
    require_admin(&u)?;
    let conn = st.conn();
    let mut stmt = conn.prepare(
        "SELECT id, username, display_name, instance_role, disabled, created_at FROM users ORDER BY created_at",
    )?;
    let rows: Vec<Value> = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": s(r.get(0)?),
                "username": r.get::<_, String>(1)?,
                "display_name": r.get::<_, String>(2)?,
                "instance_role": r.get::<_, String>(3)?,
                "disabled": r.get::<_, bool>(4)?,
                "created_at": r.get::<_, i64>(5)?,
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(Json(Value::Array(rows)))
}

#[derive(Deserialize)]
pub struct AdminUserPatch {
    disabled: Option<bool>,
    instance_role: Option<String>,
}

pub async fn admin_update_user(
    State(st): State<AppState>,
    u: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<AdminUserPatch>,
) -> AppResult<Json<Value>> {
    require_admin(&u)?;
    let target = ids::parse(&id).ok_or_else(|| AppError::not_found("User"))?;
    let conn = st.conn();
    let target_role: String = conn.query_row("SELECT instance_role FROM users WHERE id = ?1", [target], |r| r.get(0))?;
    let my_role: String = conn.query_row("SELECT instance_role FROM users WHERE id = ?1", [u.id], |r| r.get(0))?;
    if target_role == "owner" {
        return Err(AppError::forbidden("The instance owner can't be changed"));
    }
    if let Some(disabled) = b.disabled {
        conn.execute("UPDATE users SET disabled = ?1 WHERE id = ?2", params![disabled, target])?;
        if disabled {
            conn.execute("DELETE FROM sessions WHERE user_id = ?1", [target])?;
            crate::voice::disconnect_user(&st, &conn, target);
            st.hub.disconnect_user(target);
            st.hub.broadcast_presence(&conn, target, false);
        }
    }
    if let Some(role) = b.instance_role {
        if my_role != "owner" {
            return Err(AppError::forbidden("Only the instance owner can change admin roles"));
        }
        if role != "admin" && role != "user" {
            return Err(AppError::bad("Role must be admin or user"));
        }
        conn.execute("UPDATE users SET instance_role = ?1 WHERE id = ?2", params![role, target])?;
    }
    Ok(Json(json!({ "ok": true })))
}

pub async fn admin_create_invite(State(st): State<AppState>, u: AuthUser) -> AppResult<Json<Value>> {
    require_admin(&u)?;
    let code = ids::random_code(10);
    st.conn().execute(
        "INSERT INTO instance_invites (code, creator_id, created_at) VALUES (?1, ?2, ?3)",
        params![code, u.id, now_ms()],
    )?;
    Ok(Json(json!({ "code": code })))
}

pub async fn admin_list_invites(State(st): State<AppState>, u: AuthUser) -> AppResult<Json<Value>> {
    require_admin(&u)?;
    let conn = st.conn();
    let mut stmt = conn.prepare(
        "SELECT code, used_by, created_at FROM instance_invites ORDER BY created_at DESC",
    )?;
    let rows: Vec<Value> = stmt
        .query_map([], |r| {
            Ok(json!({
                "code": r.get::<_, String>(0)?,
                "used_by": r.get::<_, Option<i64>>(1)?.map(s),
                "created_at": r.get::<_, i64>(2)?,
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(Json(Value::Array(rows)))
}
