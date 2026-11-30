//! WebSocket gateway: `GET /api/gateway`
//!
//! The client's first message must be `{"op":"identify","token":"..."}` (within
//! 10 s). The token is never put in the URL, so it can't end up in proxy logs.
//! The server then sends `READY` with the user, all their spaces and read states,
//! and pushes events (`{"t": "...", "d": {...}}`). Clients may send
//! `{"op":"ping"}` and get `{"t":"PONG"}` back.

use crate::auth;
use crate::error::AppError;
use crate::hub::event;
use crate::models::{self, s};
use crate::state::AppState;
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Deserialize)]
struct Identify {
    op: String,
    token: String,
}

const MAX_CONNECTIONS_PER_USER: usize = 10;

pub async fn gateway(State(st): State<AppState>, ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(64 * 1024)
        .on_upgrade(move |socket| identify_then_run(socket, st))
        .into_response()
}

async fn identify_then_run(mut socket: WebSocket, st: AppState) {
    let first = tokio::time::timeout(Duration::from_secs(10), socket.recv()).await;
    let Ok(Some(Ok(Message::Text(text)))) = first else {
        return;
    };
    let user = match serde_json::from_str::<Identify>(&text) {
        Ok(id) if id.op == "identify" => {
            let conn = st.conn();
            auth::user_for_token(&conn, &id.token)
        }
        _ => Err(AppError::unauthorized()),
    };
    let user = match user {
        Ok(u) => u,
        Err(e) => {
            let msg = json!({ "t": "INVALID_SESSION", "d": { "status": e.0.as_u16(), "error": e.1 } });
            let _ = socket.send(Message::Text(msg.to_string().into())).await;
            let _ = socket.close().await;
            return;
        }
    };
    if st.hub.connection_count(user.id) >= MAX_CONNECTIONS_PER_USER {
        let msg = json!({ "t": "INVALID_SESSION", "d": { "status": 429, "error": "Too many open connections" } });
        let _ = socket.send(Message::Text(msg.to_string().into())).await;
        return;
    }
    run(socket, st, user.id).await
}

fn ready_payload(st: &AppState, user_id: i64) -> Result<String, AppError> {
    let conn = st.conn();
    let me = models::me_json(&conn, user_id)?;
    let spaces: Vec<Value> = models::user_space_ids(&conn, user_id)?
        .into_iter()
        .filter_map(|sid| models::space_full(&conn, &st.hub, sid, user_id).ok())
        .collect();
    let mut stmt = conn.prepare("SELECT channel_id, last_read_id FROM read_states WHERE user_id = ?1")?;
    let read_states: serde_json::Map<String, Value> = stmt
        .query_map([user_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
        .filter_map(Result::ok)
        .map(|(c, m)| (s(c), Value::String(s(m))))
        .collect();
    Ok(event(
        "READY",
        json!({
            "user": me,
            "spaces": spaces,
            "read_states": read_states,
            "instance": { "name": st.cfg.instance_name, "gifs_enabled": st.cfg.tenor_api_key.is_some() },
        }),
    )
    .to_string())
}

async fn run(socket: WebSocket, st: AppState, user_id: i64) {
    let (conn_id, mut rx, first) = st.hub.register(user_id);
    let (mut sink, mut stream) = socket.split();

    match ready_payload(&st, user_id) {
        Ok(ready) => {
            if sink.send(Message::Text(ready.into())).await.is_err() {
                cleanup(&st, user_id, conn_id);
                return;
            }
        }
        Err(e) => {
            tracing::warn!("failed to build READY for {user_id}: {}", e.1);
            cleanup(&st, user_id, conn_id);
            return;
        }
    }
    if first {
        st.hub.broadcast_presence(&st.conn(), user_id, true);
    }

    let mut heartbeat = tokio::time::interval(Duration::from_secs(25));
    heartbeat.tick().await;
    loop {
        tokio::select! {
            outgoing = rx.recv() => {
                // None means the hub dropped us (e.g. account disabled).
                let Some(text) = outgoing else { break };
                if sink.send(Message::Text(text.into())).await.is_err() { break; }
            }
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if text.contains("\"ping\"") {
                            let _ = sink.send(Message::Text(r#"{"t":"PONG","d":null}"#.into())).await;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
            _ = heartbeat.tick() => {
                if sink.send(Message::Ping(Vec::new().into())).await.is_err() { break; }
            }
        }
    }
    let _ = sink.close().await;
    cleanup(&st, user_id, conn_id);
}

fn cleanup(st: &AppState, user_id: i64, conn_id: u64) {
    if st.hub.unregister(user_id, conn_id) {
        let conn = st.conn();
        crate::voice::disconnect_user(st, &conn, user_id);
        st.hub.broadcast_presence(&conn, user_id, false);
    }
}
