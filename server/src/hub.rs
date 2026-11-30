//! Tracks live gateway connections and fans events out to them.

use crate::models;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

#[derive(Default)]
pub struct Hub {
    pub voice: crate::voice::VoiceRegistry,
    conns: Mutex<HashMap<i64, Vec<(u64, UnboundedSender<String>)>>>,
    next_id: AtomicU64,
}

pub fn event(t: &str, d: Value) -> Value {
    json!({ "t": t, "d": d })
}

impl Hub {
    /// Register a connection. Returns (connection id, receiver, was_first_connection).
    pub fn register(&self, user_id: i64) -> (u64, UnboundedReceiver<String>, bool) {
        let (tx, rx) = unbounded_channel();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut conns = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        let list = conns.entry(user_id).or_default();
        let first = list.is_empty();
        list.push((id, tx));
        (id, rx, first)
    }

    /// Remove a connection. Returns true if it was the user's last one.
    pub fn unregister(&self, user_id: i64, conn_id: u64) -> bool {
        let mut conns = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(list) = conns.get_mut(&user_id) {
            list.retain(|(id, _)| *id != conn_id);
            if list.is_empty() {
                conns.remove(&user_id);
                return true;
            }
        }
        false
    }

    pub fn online(&self, user_id: i64) -> bool {
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(&user_id)
    }

    /// Close every live connection of a user (e.g. after logout everywhere / disable).
    pub fn disconnect_user(&self, user_id: i64) {
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&user_id);
    }

    pub fn send_users(&self, users: &[i64], ev: &Value) {
        let text = ev.to_string();
        let conns = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        for uid in users {
            if let Some(list) = conns.get(uid) {
                for (_, tx) in list {
                    let _ = tx.send(text.clone());
                }
            }
        }
    }

    pub fn send_user(&self, user: i64, ev: &Value) {
        self.send_users(&[user], ev);
    }

    /// Send an event only to members allowed to view channels (messages, typing…).
    pub fn send_space_viewers(&self, conn: &Connection, space_id: i64, ev: &Value) {
        let members = models::space_member_ids(conn, space_id).unwrap_or_default();
        let viewers: Vec<i64> = members
            .into_iter()
            .filter(|uid| self.online(*uid))
            .filter(|uid| {
                crate::perms::space_perms(conn, space_id, *uid)
                    .is_ok_and(|p| p & crate::perms::VIEW_CHANNELS != 0)
            })
            .collect();
        self.send_users(&viewers, ev);
    }

    pub fn connection_count(&self, user_id: i64) -> usize {
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&user_id)
            .map_or(0, Vec::len)
    }

    /// Send an event to every member of a space.
    pub fn send_space(&self, conn: &Connection, space_id: i64, ev: &Value) {
        let members = models::space_member_ids(conn, space_id).unwrap_or_default();
        self.send_users(&members, ev);
    }

    /// Re-send the full space (channels, roles, members, emoji, permissions) to every
    /// online member. Used after structural changes; each viewer gets their own
    /// permission-filtered copy.
    pub fn sync_space(&self, conn: &Connection, space_id: i64) {
        let members = models::space_member_ids(conn, space_id).unwrap_or_default();
        for uid in members {
            if !self.online(uid) {
                continue;
            }
            if let Ok(full) = models::space_full(conn, self, space_id, uid) {
                self.send_user(uid, &event("SPACE_UPSERT", full));
            }
        }
    }

    /// Tell everyone who shares a space with `user_id` about their presence.
    pub fn broadcast_presence(&self, conn: &Connection, user_id: i64, online: bool) {
        let peers = models::co_member_ids(conn, user_id).unwrap_or_default();
        let ev = event(
            "PRESENCE_UPDATE",
            json!({ "user_id": user_id.to_string(), "status": if online { "online" } else { "offline" } }),
        );
        self.send_users(&peers, &ev);
    }
}
