//! Space permissions. Mirrors Discord's model: a 64-bit bitfield per role; a
//! member's permissions are the union of the default role and their roles. The
//! owner and anyone with ADMINISTRATOR have everything.

use crate::error::{AppError, AppResult};
use rusqlite::{params, Connection, OptionalExtension};

pub const VIEW_CHANNELS: i64 = 1 << 0;
pub const SEND_MESSAGES: i64 = 1 << 1;
pub const MANAGE_MESSAGES: i64 = 1 << 2;
pub const ATTACH_FILES: i64 = 1 << 3;
pub const ADD_REACTIONS: i64 = 1 << 4;
#[allow(dead_code)] // enforced client-side for now
pub const MENTION_EVERYONE: i64 = 1 << 5;
pub const MANAGE_CHANNELS: i64 = 1 << 6;
pub const MANAGE_ROLES: i64 = 1 << 7;
pub const MANAGE_EMOJI: i64 = 1 << 8;
pub const KICK_MEMBERS: i64 = 1 << 9;
pub const BAN_MEMBERS: i64 = 1 << 10;
pub const CREATE_INVITE: i64 = 1 << 11;
pub const MANAGE_SPACE: i64 = 1 << 12;
pub const CONNECT: i64 = 1 << 13;
pub const SPEAK: i64 = 1 << 14;
pub const VIDEO: i64 = 1 << 15;
pub const MUTE_MEMBERS: i64 = 1 << 16;
pub const CHANGE_NICKNAME: i64 = 1 << 17;
pub const ADMINISTRATOR: i64 = 1 << 30;

pub const ALL: i64 = (1 << 31) - 1;

pub const DEFAULT_EVERYONE: i64 = VIEW_CHANNELS
    | SEND_MESSAGES
    | ATTACH_FILES
    | ADD_REACTIONS
    | CREATE_INVITE
    | CONNECT
    | SPEAK
    | VIDEO
    | CHANGE_NICKNAME;

pub fn is_member(conn: &Connection, space_id: i64, user_id: i64) -> AppResult<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM members WHERE space_id = ?1 AND user_id = ?2",
            params![space_id, user_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

pub fn space_owner(conn: &Connection, space_id: i64) -> AppResult<i64> {
    conn.query_row(
        "SELECT owner_id FROM spaces WHERE id = ?1",
        [space_id],
        |r| r.get(0),
    )
    .optional()?
    .ok_or_else(|| AppError::not_found("Space"))
}

/// Effective permissions of `user_id` in a space. Errors with 404 if not a member,
/// so non-members can't probe for a space's existence.
pub fn space_perms(conn: &Connection, space_id: i64, user_id: i64) -> AppResult<i64> {
    let owner = space_owner(conn, space_id)?;
    if !is_member(conn, space_id, user_id)? {
        return Err(AppError::not_found("Space"));
    }
    if owner == user_id {
        return Ok(ALL);
    }
    // Bitwise OR of the default role and every assigned role.
    let mut acc: i64 = conn.query_row(
        "SELECT COALESCE(permissions, 0) FROM roles WHERE space_id = ?1 AND is_default = 1",
        [space_id],
        |r| r.get::<_, i64>(0),
    )
    .optional()?
    .unwrap_or(0);
    let mut stmt = conn.prepare_cached(
        "SELECT r.permissions FROM roles r JOIN member_roles mr ON mr.role_id = r.id
         WHERE mr.space_id = ?1 AND mr.user_id = ?2",
    )?;
    for p in stmt.query_map(params![space_id, user_id], |r| r.get::<_, i64>(0))? {
        acc |= p?;
    }
    if acc & ADMINISTRATOR != 0 {
        return Ok(ALL);
    }
    Ok(acc)
}

/// Require a permission bit; returns the full permission set on success.
pub fn require(conn: &Connection, space_id: i64, user_id: i64, bit: i64) -> AppResult<i64> {
    let p = space_perms(conn, space_id, user_id)?;
    if p & bit == 0 {
        return Err(AppError::forbidden("You don't have permission to do that"));
    }
    Ok(p)
}

pub fn channel_space(conn: &Connection, channel_id: i64) -> AppResult<i64> {
    conn.query_row(
        "SELECT space_id FROM channels WHERE id = ?1",
        [channel_id],
        |r| r.get(0),
    )
    .optional()?
    .ok_or_else(|| AppError::not_found("Channel"))
}

/// Position of a member's highest role (owner = i64::MAX, no roles = 0).
pub fn top_position(conn: &Connection, space_id: i64, user_id: i64) -> AppResult<i64> {
    if space_owner(conn, space_id)? == user_id {
        return Ok(i64::MAX);
    }
    Ok(conn.query_row(
        "SELECT COALESCE(MAX(r.position), 0) FROM roles r JOIN member_roles mr ON mr.role_id = r.id
         WHERE mr.space_id = ?1 AND mr.user_id = ?2",
        params![space_id, user_id],
        |r| r.get(0),
    )?)
}

/// Actor must outrank target (used for kick, ban, role assignment).
pub fn require_outranks(conn: &Connection, space_id: i64, actor: i64, target: i64) -> AppResult<()> {
    if actor == target {
        return Err(AppError::bad("You can't do that to yourself"));
    }
    if top_position(conn, space_id, actor)? <= top_position(conn, space_id, target)? {
        return Err(AppError::forbidden("That member's role is equal to or higher than yours"));
    }
    Ok(())
}
