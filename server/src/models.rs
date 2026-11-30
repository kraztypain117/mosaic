//! JSON views of database rows. IDs are serialized as strings because
//! JavaScript numbers can't represent 63-bit integers exactly.

use crate::error::{AppError, AppResult};
use crate::hub::Hub;
use crate::perms;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub fn s(id: i64) -> String {
    id.to_string()
}

fn opt_s(id: Option<i64>) -> Value {
    id.map(|v| Value::String(v.to_string())).unwrap_or(Value::Null)
}

pub fn avatar_url(file: Option<String>) -> Value {
    file.map(|f| Value::String(format!("/media/avatars/{f}")))
        .unwrap_or(Value::Null)
}

pub fn icon_url(file: Option<String>) -> Value {
    file.map(|f| Value::String(format!("/media/icons/{f}")))
        .unwrap_or(Value::Null)
}

pub fn user_json(conn: &Connection, id: i64) -> AppResult<Value> {
    conn.query_row(
        "SELECT username, display_name, avatar, bio FROM users WHERE id = ?1",
        [id],
        |r| {
            Ok(json!({
                "id": s(id),
                "username": r.get::<_, String>(0)?,
                "display_name": r.get::<_, String>(1)?,
                "avatar_url": avatar_url(r.get(2)?),
                "bio": r.get::<_, String>(3)?,
            }))
        },
    )
    .optional()?
    .ok_or_else(|| AppError::not_found("User"))
}

/// The signed-in user's own view, including instance role.
pub fn me_json(conn: &Connection, id: i64) -> AppResult<Value> {
    let mut v = user_json(conn, id)?;
    let role: String = conn.query_row(
        "SELECT instance_role FROM users WHERE id = ?1",
        [id],
        |r| r.get(0),
    )?;
    v["instance_role"] = Value::String(role);
    Ok(v)
}

pub fn attachment_json(
    id: i64,
    secret: &str,
    filename: &str,
    content_type: &str,
    size: i64,
    width: Option<i64>,
    height: Option<i64>,
) -> Value {
    json!({
        "id": s(id),
        "filename": filename,
        "content_type": content_type,
        "size": size,
        "width": width,
        "height": height,
        "url": format!("/media/attachments/{id}/{secret}/{filename}"),
    })
}

pub fn message_json(conn: &Connection, id: i64) -> AppResult<Value> {
    let row = conn
        .query_row(
            "SELECT m.channel_id, m.author_id, m.content, m.reply_to, m.pinned, m.created_at, m.edited_at, c.space_id
             FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<i64>>(3)?,
                    r.get::<_, bool>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, Option<i64>>(6)?,
                    r.get::<_, i64>(7)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::not_found("Message"))?;
    let (channel_id, author_id, content, reply_to, pinned, created_at, edited_at, space_id) = row;

    let reply = match reply_to {
        None => Value::Null,
        Some(rid) => {
            let parent = conn
                .query_row(
                    "SELECT author_id, content FROM messages WHERE id = ?1",
                    [rid],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()?;
            match parent {
                Some((aid, text)) => json!({
                    "id": s(rid),
                    "author": user_json(conn, aid).ok(),
                    "content": text.chars().take(120).collect::<String>(),
                }),
                None => json!({ "id": s(rid), "deleted": true }),
            }
        }
    };

    let mut stmt = conn.prepare_cached(
        "SELECT id, secret, filename, content_type, size, width, height FROM attachments WHERE message_id = ?1 ORDER BY id",
    )?;
    let attachments: Vec<Value> = stmt
        .query_map([id], |r| {
            Ok(attachment_json(
                r.get(0)?,
                &r.get::<_, String>(1)?,
                &r.get::<_, String>(2)?,
                &r.get::<_, String>(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
            ))
        })?
        .collect::<Result<_, _>>()?;

    Ok(json!({
        "id": s(id),
        "channel_id": s(channel_id),
        "space_id": s(space_id),
        "author": user_json(conn, author_id)?,
        "content": content,
        "reply_to": reply,
        "pinned": pinned,
        "created_at": created_at,
        "edited_at": edited_at,
        "attachments": attachments,
        "reactions": reactions_json(conn, id)?,
    }))
}

/// Reactions grouped by emoji, in first-reacted order: [{emoji, user_ids}]
pub fn reactions_json(conn: &Connection, message_id: i64) -> AppResult<Value> {
    let mut stmt = conn.prepare_cached(
        "SELECT emoji, user_id FROM reactions WHERE message_id = ?1 ORDER BY created_at",
    )?;
    let mut groups: Vec<(String, Vec<String>)> = Vec::new();
    for row in stmt.query_map([message_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
        let (emoji, uid) = row?;
        match groups.iter_mut().find(|(e, _)| *e == emoji) {
            Some((_, users)) => users.push(s(uid)),
            None => groups.push((emoji, vec![s(uid)])),
        }
    }
    Ok(Value::Array(
        groups
            .into_iter()
            .map(|(emoji, user_ids)| json!({ "emoji": emoji, "user_ids": user_ids }))
            .collect(),
    ))
}

pub fn emoji_json(id: i64, name: &str, animated: bool, file: &str, space_id: i64) -> Value {
    json!({
        "id": s(id),
        "space_id": s(space_id),
        "name": name,
        "animated": animated,
        "url": format!("/media/emoji/{file}"),
    })
}

pub fn member_json(conn: &Connection, hub: &Hub, space_id: i64, user_id: i64) -> AppResult<Value> {
    let (nickname, joined_at): (Option<String>, i64) = conn.query_row(
        "SELECT nickname, joined_at FROM members WHERE space_id = ?1 AND user_id = ?2",
        params![space_id, user_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut stmt = conn.prepare_cached(
        "SELECT role_id FROM member_roles WHERE space_id = ?1 AND user_id = ?2",
    )?;
    let role_ids: Vec<String> = stmt
        .query_map(params![space_id, user_id], |r| r.get::<_, i64>(0))?
        .map(|r| r.map(s))
        .collect::<Result<_, _>>()?;
    Ok(json!({
        "user": user_json(conn, user_id)?,
        "nickname": nickname,
        "joined_at": joined_at,
        "role_ids": role_ids,
        "status": if hub.online(user_id) { "online" } else { "offline" },
    }))
}

pub fn channel_json(conn: &Connection, id: i64) -> AppResult<Value> {
    conn.query_row(
        "SELECT space_id, category_id, kind, name, topic, position,
                (SELECT MAX(id) FROM messages WHERE channel_id = channels.id), bitrate, user_limit
         FROM channels WHERE id = ?1",
        [id],
        |r| {
            Ok(json!({
                "id": s(id),
                "space_id": s(r.get(0)?),
                "category_id": opt_s(r.get(1)?),
                "kind": r.get::<_, String>(2)?,
                "name": r.get::<_, String>(3)?,
                "topic": r.get::<_, String>(4)?,
                "position": r.get::<_, i64>(5)?,
                "last_message_id": opt_s(r.get(6)?),
                "bitrate": r.get::<_, i64>(7)?,
                "user_limit": r.get::<_, i64>(8)?,
            }))
        },
    )
    .optional()?
    .ok_or_else(|| AppError::not_found("Channel"))
}

/// Everything a client needs to render a space, from `viewer`'s point of view.
pub fn space_full(conn: &Connection, hub: &Hub, space_id: i64, viewer: i64) -> AppResult<Value> {
    let my_perms = perms::space_perms(conn, space_id, viewer)?;
    let (name, icon, owner_id): (String, Option<String>, i64) = conn.query_row(
        "SELECT name, icon, owner_id FROM spaces WHERE id = ?1",
        [space_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;

    let mut stmt = conn.prepare_cached(
        "SELECT id, name, color, position, permissions, is_default, hoist FROM roles
         WHERE space_id = ?1 ORDER BY position DESC, id",
    )?;
    let roles: Vec<Value> = stmt
        .query_map([space_id], |r| {
            Ok(json!({
                "id": s(r.get(0)?),
                "name": r.get::<_, String>(1)?,
                "color": r.get::<_, i64>(2)?,
                "position": r.get::<_, i64>(3)?,
                "permissions": r.get::<_, i64>(4)?,
                "is_default": r.get::<_, bool>(5)?,
                "hoist": r.get::<_, bool>(6)?,
            }))
        })?
        .collect::<Result<_, _>>()?;

    let mut stmt = conn.prepare_cached(
        "SELECT id, name, position FROM categories WHERE space_id = ?1 ORDER BY position, id",
    )?;
    let categories: Vec<Value> = stmt
        .query_map([space_id], |r| {
            Ok(json!({ "id": s(r.get(0)?), "name": r.get::<_, String>(1)?, "position": r.get::<_, i64>(2)? }))
        })?
        .collect::<Result<_, _>>()?;

    let channels: Vec<Value> = if my_perms & perms::VIEW_CHANNELS != 0 {
        let mut stmt = conn.prepare_cached(
            "SELECT id FROM channels WHERE space_id = ?1 ORDER BY position, id",
        )?;
        let ids: Vec<i64> = stmt
            .query_map([space_id], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        ids.into_iter()
            .map(|id| channel_json(conn, id))
            .collect::<AppResult<_>>()?
    } else {
        vec![]
    };

    let members: Vec<Value> = space_member_ids(conn, space_id)?
        .into_iter()
        .map(|uid| member_json(conn, hub, space_id, uid))
        .collect::<AppResult<_>>()?;

    let mut stmt = conn.prepare_cached(
        "SELECT id, name, animated, file FROM emojis WHERE space_id = ?1 ORDER BY name",
    )?;
    let emojis: Vec<Value> = stmt
        .query_map([space_id], |r| {
            Ok(emoji_json(
                r.get(0)?,
                &r.get::<_, String>(1)?,
                r.get(2)?,
                &r.get::<_, String>(3)?,
                space_id,
            ))
        })?
        .collect::<Result<_, _>>()?;

    Ok(json!({
        "id": s(space_id),
        "name": name,
        "icon_url": icon_url(icon),
        "owner_id": s(owner_id),
        "my_permissions": my_perms,
        "roles": roles,
        "categories": categories,
        "channels": channels,
        "members": members,
        "emojis": emojis,
        "voice_states": crate::voice::space_voice_states(hub, space_id),
    }))
}

pub fn space_member_ids(conn: &Connection, space_id: i64) -> AppResult<Vec<i64>> {
    let mut stmt = conn.prepare_cached(
        "SELECT user_id FROM members WHERE space_id = ?1 ORDER BY joined_at",
    )?;
    let ids = stmt
        .query_map([space_id], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(ids)
}

pub fn user_space_ids(conn: &Connection, user_id: i64) -> AppResult<Vec<i64>> {
    let mut stmt = conn.prepare_cached(
        "SELECT space_id FROM members WHERE user_id = ?1 ORDER BY joined_at",
    )?;
    let ids = stmt
        .query_map([user_id], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(ids)
}

/// Everyone who shares at least one space with `user_id` (including themselves).
pub fn co_member_ids(conn: &Connection, user_id: i64) -> AppResult<Vec<i64>> {
    let mut stmt = conn.prepare_cached(
        "SELECT DISTINCT m2.user_id FROM members m1 JOIN members m2 ON m1.space_id = m2.space_id
         WHERE m1.user_id = ?1",
    )?;
    let ids = stmt
        .query_map([user_id], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(ids)
}

pub fn audit(conn: &Connection, space_id: i64, actor: i64, action: &str, target: Option<i64>, detail: &str) {
    let _ = conn.execute(
        "INSERT INTO audit_log (id, space_id, actor_id, action, target_id, detail, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![crate::ids::new_id(), space_id, actor, action, target, detail, crate::ids::now_ms()],
    );
}
