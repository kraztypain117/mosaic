use crate::error::{AppError, AppResult};
use crate::ids;
use crate::state::AppState;
use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::{extract::FromRequestParts, http::request::Parts};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

/// The authenticated caller, extracted from `Authorization: Bearer <token>`.
#[derive(Debug, Clone, Copy)]
pub struct AuthUser {
    pub id: i64,
    pub is_admin: bool,
}

/// Sessions unused for 30 days stop working.
const SESSION_IDLE_MS: i64 = 30 * 24 * 3_600_000;

pub fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

pub async fn hash_password(password: String) -> AppResult<String> {
    tokio::task::spawn_blocking(move || {
        let salt = SaltString::generate(&mut OsRng);
        Argon2::default()
            .hash_password(password.as_bytes(), &salt)
            .map(|h| h.to_string())
            .map_err(AppError::internal)
    })
    .await
    .map_err(AppError::internal)?
}

pub async fn verify_password(password: String, hash: String) -> bool {
    tokio::task::spawn_blocking(move || {
        PasswordHash::new(&hash)
            .map(|parsed| Argon2::default().verify_password(password.as_bytes(), &parsed).is_ok())
            .unwrap_or(false)
    })
    .await
    .unwrap_or(false)
}

/// Create a session and return the plaintext token (only the hash is stored).
pub fn create_session(conn: &Connection, user_id: i64, user_agent: &str) -> AppResult<String> {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let token = hex::encode(bytes);
    let now = ids::now_ms();
    conn.execute(
        "INSERT INTO sessions (token_hash, user_id, user_agent, created_at, last_used) VALUES (?1, ?2, ?3, ?4, ?4)",
        params![hash_token(&token), user_id, &user_agent.chars().take(200).collect::<String>(), now],
    )?;
    Ok(token)
}

/// Resolve a plaintext token to a user. Refreshes `last_used` at most once a minute.
pub fn user_for_token(conn: &Connection, token: &str) -> AppResult<AuthUser> {
    let hash = hash_token(token);
    let row = conn
        .query_row(
            "SELECT s.user_id, s.last_used, u.instance_role, u.disabled FROM sessions s
             JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1",
            [&hash],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            },
        )
        .optional()?;
    let (id, last_used, role, disabled) = row.ok_or_else(AppError::unauthorized)?;
    if disabled {
        return Err(AppError::forbidden("This account has been disabled"));
    }
    let now = ids::now_ms();
    if now - last_used > SESSION_IDLE_MS {
        let _ = conn.execute("DELETE FROM sessions WHERE token_hash = ?1", [&hash]);
        return Err(AppError::unauthorized());
    }
    if now - last_used > 60_000 {
        let _ = conn.execute(
            "UPDATE sessions SET last_used = ?1 WHERE token_hash = ?2",
            params![now, hash],
        );
    }
    Ok(AuthUser {
        id,
        is_admin: role == "owner" || role == "admin",
    })
}

pub fn bearer(parts: &Parts) -> Option<String> {
    parts
        .headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .map(|t| t.trim().to_string())
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let token = bearer(parts).ok_or_else(AppError::unauthorized)?;
        let conn = state.conn();
        user_for_token(&conn, &token)
    }
}

pub fn valid_username(name: &str) -> bool {
    (2..=32).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
}
