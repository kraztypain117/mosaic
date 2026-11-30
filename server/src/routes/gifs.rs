//! GIF search, proxied through the server so the operator's API key stays
//! private and clients only talk to this instance for search.

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;
use axum::{
    extract::{Query, State},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Deserialize)]
pub struct GifQuery {
    q: Option<String>,
    pos: Option<String>,
}

pub async fn search(State(st): State<AppState>, u: AuthUser, Query(q): Query<GifQuery>) -> AppResult<Json<Value>> {
    let Some(key) = st.cfg.tenor_api_key.clone() else {
        return Ok(Json(json!({ "enabled": false, "results": [], "next": null })));
    };
    if !st.limiter.check(&format!("gif:{}", u.id), 30, Duration::from_secs(60)) {
        return Err(AppError::too_many());
    }
    let term = q.q.as_deref().map(str::trim).unwrap_or("");
    let endpoint = if term.is_empty() { "featured" } else { "search" };
    let mut params = vec![
        ("key", key),
        ("client_key", "mosaic".to_string()),
        ("limit", "30".to_string()),
        ("media_filter", "gif,tinygif".to_string()),
        ("contentfilter", "off".to_string()),
    ];
    if !term.is_empty() {
        params.push(("q", term.chars().take(100).collect()));
    }
    if let Some(pos) = q.pos.filter(|p| !p.is_empty()) {
        params.push(("pos", pos));
    }
    let resp: Value = st
        .http
        .get(format!("https://tenor.googleapis.com/v2/{endpoint}"))
        .query(&params)
        .send()
        .await
        .map_err(|e| AppError(axum::http::StatusCode::BAD_GATEWAY, format!("GIF search failed: {e}")))?
        .json()
        .await
        .map_err(|e| AppError(axum::http::StatusCode::BAD_GATEWAY, format!("GIF search failed: {e}")))?;
    let results: Vec<Value> = resp["results"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|it| {
                    let full = &it["media_formats"]["gif"];
                    let tiny = &it["media_formats"]["tinygif"];
                    Some(json!({
                        "id": it["id"],
                        "title": it["content_description"],
                        "url": full["url"].as_str()?,
                        "preview": tiny["url"].as_str().or(full["url"].as_str())?,
                        "width": full["dims"][0],
                        "height": full["dims"][1],
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(Json(json!({ "enabled": true, "results": results, "next": resp["next"] })))
}
